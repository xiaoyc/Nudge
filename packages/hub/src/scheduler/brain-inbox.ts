import type { Database } from "bun:sqlite";
import type { BrainInboxEventType } from "@nudge/shared";
import { withImmediateTransaction } from "../db/index.ts";

export interface BrainInboxRow {
  id: number;
  instance_id: string;
  idempotency_key: string;
  event_type: BrainInboxEventType;
  urgent: number;
  payload: string;
  claimed_turn_id: string | null;
  created_at: number;
  consumed_at: number | null;
}

export interface ClaimedBrainBatch {
  instanceId: string;
  turnId: string;
  eventIds: number[];
  events: BrainInboxRow[];
  promptText: string;
}

/**
 * Checks whether an instance is eligible to receive brain_inbox_events (v5.4 §6.1 / §6.2):
 * 1) Dual gate: bot_instances.status === 'idle' AND no running turn on brain_channel_id
 * 2) Debounce: urgent=1 bypasses debounce; urgent=0 waits debounceMs from earliest unconsumed event
 * 3) Exact snapshot claim: binds claimed_turn_id ONLY to the exact event IDs returned
 */
export function claimBrainInboxBatch(
  db: Database,
  instanceId: string,
  turnId: string,
  opts?: { debounceMs?: number; now?: number }
): ClaimedBrainBatch | null {
  const now = opts?.now ?? Date.now();
  const debounceMs = opts?.debounceMs ?? 5000;

  return withImmediateTransaction(db, () => {
    const inst = db
      .query("SELECT status, brain_channel_id FROM bot_instances WHERE instance_id = ?")
      .get(instanceId) as { status: string; brain_channel_id: string } | null;
    if (!inst || inst.status !== "idle") return null;

    const running = db
      .query("SELECT 1 FROM turns WHERE channel_id = ? AND status = 'running' LIMIT 1")
      .get(inst.brain_channel_id);
    if (running) return null;

    const pending = db
      .query(
        "SELECT * FROM brain_inbox_events WHERE instance_id = ? AND consumed_at IS NULL AND claimed_turn_id IS NULL ORDER BY id ASC"
      )
      .all(instanceId) as BrainInboxRow[];
    if (pending.length === 0) return null;

    const hasUrgent = pending.some((e) => e.urgent === 1);
    const earliest = pending[0]!.created_at;
    if (!hasUrgent && now - earliest < debounceMs) {
      return null;
    }

    // Ensure turns row exists before referencing it via brain_inbox_events.claimed_turn_id FK
    db.query(
      "INSERT OR IGNORE INTO turns (turn_id, channel_id, status, started_at, ended_at) VALUES (?, ?, 'running', ?, NULL)"
    ).run(turnId, inst.brain_channel_id, now);

    const ids = pending.map((e) => e.id);
    const placeholders = ids.map(() => "?").join(", ");
    db.query(`UPDATE brain_inbox_events SET claimed_turn_id = ? WHERE id IN (${placeholders})`).run(
      turnId,
      ...ids
    );
    // CAS transition idle -> busy
    db.query("UPDATE bot_instances SET status = 'busy' WHERE instance_id = ? AND status = 'idle'").run(
      instanceId
    );

    const lines = pending.map(
      (ev, i) => `${i + 1}. [${ev.event_type}] ${ev.payload}`
    );
    const promptText = `[Nudge Brain Inbox] 收到 ${pending.length} 条新事件汇总，请基于当前项目状态决定下一步行动：\n${lines.join("\n")}`;

    return { instanceId, turnId, eventIds: ids, events: pending, promptText };
  });
}

/**
 * Exact-snapshot consumption (v5.4 V54-3 & V54-4):
 * - Marks consumed_at ONLY on the exact eventIds delivered to this turn (never by instance_id!)
 * - CAS releases bot_instances.status ONLY when status='busy' (never clobbers blocked_on_ticket!)
 */
export function finishBrainTurn(
  db: Database,
  instanceId: string,
  deliveredEventIds: number[],
  completedCleanly: boolean,
  now = Date.now(),
  turnId?: string | null
): { hasMorePending: boolean } {
  return withImmediateTransaction(db, () => {
    if (deliveredEventIds.length > 0) {
      const placeholders = deliveredEventIds.map(() => "?").join(", ");
      if (completedCleanly) {
        db.query(
          `UPDATE brain_inbox_events SET consumed_at = ? WHERE id IN (${placeholders})`
        ).run(now, ...deliveredEventIds);
      } else {
        db.query(
          `UPDATE brain_inbox_events SET claimed_turn_id = NULL WHERE id IN (${placeholders}) AND consumed_at IS NULL`
        ).run(...deliveredEventIds);
      }
    }

    if (turnId) {
      db.query("UPDATE turns SET status = ?, ended_at = ? WHERE turn_id = ? AND status = 'running'").run(
        completedCleanly ? "ended" : "cancelled",
        now,
        turnId
      );
    }

    // CAS: never overwrite blocked_on_ticket back to idle
    db.query("UPDATE bot_instances SET status = 'idle' WHERE instance_id = ? AND status = 'busy'").run(
      instanceId
    );

    const more = db
      .query(
        "SELECT 1 FROM brain_inbox_events WHERE instance_id = ? AND consumed_at IS NULL AND claimed_turn_id IS NULL LIMIT 1"
      )
      .get(instanceId);
    return { hasMorePending: Boolean(more) };
  });
}

export function listInstancesWithPendingBrainInbox(db: Database): string[] {
  const rows = db
    .query(
      "SELECT DISTINCT instance_id FROM brain_inbox_events WHERE consumed_at IS NULL AND claimed_turn_id IS NULL"
    )
    .all() as Array<{ instance_id: string }>;
  return rows.map((r) => r.instance_id);
}
