import { randomUUID } from "node:crypto";
import type { Database } from "bun:sqlite";
import { withImmediateTransaction } from "../db/index.ts";

export interface TicketRow {
  ticket_id: string;
  channel_id: string;
  from_instance_id: string;
  to_instance_id: string;
  blocking: number;
  title: string;
  details: string;
  result: string | null;
  status: "open" | "in_progress" | "resolved" | "cancelled" | "timed_out";
  timeout_at: number | null;
  created_at: number;
  updated_at: number;
}

/**
 * Multi-hop DFS wait-for cycle detection (v5.4 §6.2, R19).
 * Returns true if adding edge (from -> to) creates a cycle among active blocking tickets.
 */
export function wouldCreateWaitCycle(db: Database, fromId: string, toId: string): boolean {
  if (fromId === toId) return true;
  const edges = db
    .query(
      "SELECT from_instance_id, to_instance_id FROM tickets WHERE blocking = 1 AND status IN ('open', 'in_progress')"
    )
    .all() as Array<{ from_instance_id: string; to_instance_id: string }>;

  const adj = new Map<string, string[]>();
  for (const e of edges) {
    const list = adj.get(e.from_instance_id) ?? [];
    list.push(e.to_instance_id);
    adj.set(e.from_instance_id, list);
  }

  // Check if 'fromId' is already reachable starting from 'toId'
  const visited = new Set<string>();
  const stack = [toId];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (cur === fromId) return true;
    if (visited.has(cur)) continue;
    visited.add(cur);
    for (const nxt of adj.get(cur) ?? []) {
      stack.push(nxt);
    }
  }
  return false;
}

function syncTicketBlockedFlag(db: Database, instanceId: string): void {
  const row = db
    .query(
      "SELECT COUNT(*) AS c FROM tickets WHERE from_instance_id = ? AND blocking = 1 AND status IN ('open', 'in_progress')"
    )
    .get(instanceId) as { c: number };
  db.query("UPDATE bot_instances SET ticket_blocked = ? WHERE instance_id = ?").run(
    row.c > 0 ? 1 : 0,
    instanceId
  );
}

function getHomeSessionId(db: Database, instanceId: string): string | null {
  const row = db
    .query("SELECT session_id FROM sessions WHERE instance_id = ? AND kind = 'home' LIMIT 1")
    .get(instanceId) as { session_id: string } | null;
  return row?.session_id ?? null;
}

export function createTicketInTx(
  db: Database,
  input: {
    fromInstanceId: string;
    toInstanceId: string;
    title: string;
    details: string;
    blocking?: boolean;
    timeoutMs?: number;
  }
): TicketRow {
  const blocking = input.blocking !== false;
  if (blocking && wouldCreateWaitCycle(db, input.fromInstanceId, input.toInstanceId)) {
    throw new Error(`阻塞工单成环，已拒绝（${input.fromInstanceId} -> ${input.toInstanceId}）`);
  }
  const now = Date.now();
  const ticketId = `tk_${randomUUID().slice(0, 8)}`;
  const channelId = `ch_${ticketId}`;
  const timeoutAt = input.timeoutMs ? now + input.timeoutMs : now + 30 * 60_000;

  db.query(
    "INSERT INTO channels (channel_id, type, title, status, created_at) VALUES (?, 'ticket', ?, 'open', ?)"
  ).run(channelId, input.title, now);

  const row = db
    .query(
      `INSERT INTO tickets (
        ticket_id, channel_id, from_instance_id, to_instance_id, blocking,
        title, details, status, timeout_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?)
      RETURNING *`
    )
    .get(
      ticketId,
      channelId,
      input.fromInstanceId,
      input.toInstanceId,
      blocking ? 1 : 0,
      input.title,
      input.details,
      timeoutAt,
      now,
      now
    ) as TicketRow;

  if (blocking) {
    db.query("UPDATE bot_instances SET ticket_blocked = 1 WHERE instance_id = ?").run(
      input.fromInstanceId
    );
  }

  db.query(
    `INSERT OR IGNORE INTO brain_inbox_events (instance_id, target_session_id, idempotency_key, event_type, urgent, payload, created_at)
     VALUES (?, ?, ?, 'ticket_assigned', 1, ?, ?)`
  ).run(
    input.toInstanceId,
    getHomeSessionId(db, input.toInstanceId),
    `ticket_assigned:${ticketId}`,
    JSON.stringify({ ticket_id: ticketId, from: input.fromInstanceId, title: input.title }),
    now
  );

  return row;
}

export function resolveTicketInTx(
  db: Database,
  ticketId: string,
  callerInstanceId: string,
  result: string
): TicketRow {
  const ticket = db.query("SELECT * FROM tickets WHERE ticket_id = ?").get(ticketId) as TicketRow | null;
  if (!ticket) throw new Error(`Ticket not found: ${ticketId}`);
  if (ticket.to_instance_id !== callerInstanceId) {
    throw new Error("Only the target instance (to_instance_id) can resolve this ticket");
  }
  if (ticket.status !== "open" && ticket.status !== "in_progress") {
    throw new Error(`Cannot resolve ticket in status '${ticket.status}'`);
  }

  const now = Date.now();
  const updated = db
    .query(
      "UPDATE tickets SET status = 'resolved', result = ?, updated_at = ? WHERE ticket_id = ? RETURNING *"
    )
    .get(result, now, ticketId) as TicketRow;

  if (ticket.blocking === 1) {
    syncTicketBlockedFlag(db, ticket.from_instance_id);
  }
  db.query(
    `INSERT OR IGNORE INTO brain_inbox_events (instance_id, target_session_id, idempotency_key, event_type, urgent, payload, created_at)
     VALUES (?, ?, ?, 'ticket_resolved', 1, ?, ?)`
  ).run(
    ticket.from_instance_id,
    getHomeSessionId(db, ticket.from_instance_id),
    `ticket_resolved:${ticketId}`,
    JSON.stringify({ ticket_id: ticketId, title: ticket.title, result }),
    now
  );
  return updated;
}

export function cancelTicket(db: Database, ticketId: string): TicketRow {
  return withImmediateTransaction(db, () => {
    const ticket = db.query("SELECT * FROM tickets WHERE ticket_id = ?").get(ticketId) as TicketRow | null;
    if (!ticket) throw new Error(`Ticket not found: ${ticketId}`);
    if (["resolved", "cancelled", "timed_out"].includes(ticket.status)) {
      return ticket;
    }
    const now = Date.now();
    const updated = db
      .query("UPDATE tickets SET status = 'cancelled', updated_at = ? WHERE ticket_id = ? RETURNING *")
      .get(now, ticketId) as TicketRow;
    if (ticket.blocking === 1) {
      syncTicketBlockedFlag(db, ticket.from_instance_id);
    }
    db.query(
      `INSERT OR IGNORE INTO brain_inbox_events (instance_id, target_session_id, idempotency_key, event_type, urgent, payload, created_at)
       VALUES (?, ?, ?, 'ticket_cancelled', 1, ?, ?)`
    ).run(
      ticket.from_instance_id,
      getHomeSessionId(db, ticket.from_instance_id),
      `ticket_cancelled:${ticketId}`,
      JSON.stringify({ ticket_id: ticketId, title: ticket.title }),
      now
    );
    return updated;
  });
}

/**
 * Unified timeout semantics (v5.4 §6.2, V53-7):
 * Automatically marks timed_out, unblocks initiator back to 'idle', and wakes with urgent=1.
 */
export function scanExpiredTickets(db: Database, now = Date.now()): string[] {
  return withImmediateTransaction(db, () => {
    const expired = db
      .query(
        "SELECT * FROM tickets WHERE status IN ('open', 'in_progress') AND timeout_at IS NOT NULL AND timeout_at <= ?"
      )
      .all(now) as TicketRow[];

    for (const tk of expired) {
      db.query("UPDATE tickets SET status = 'timed_out', updated_at = ? WHERE ticket_id = ?").run(
        now,
        tk.ticket_id
      );
      if (tk.blocking === 1) {
        syncTicketBlockedFlag(db, tk.from_instance_id);
      }
      db.query(
        `INSERT OR IGNORE INTO brain_inbox_events (instance_id, target_session_id, idempotency_key, event_type, urgent, payload, created_at)
         VALUES (?, ?, ?, 'ticket_timed_out', 1, ?, ?)`
      ).run(
        tk.from_instance_id,
        getHomeSessionId(db, tk.from_instance_id),
        `ticket_timed_out:${tk.ticket_id}`,
        JSON.stringify({ ticket_id: tk.ticket_id, title: tk.title }),
        now
      );
    }
    return expired.map((e) => e.ticket_id);
  });
}
