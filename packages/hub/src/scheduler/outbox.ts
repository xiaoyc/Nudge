import type { Database } from "bun:sqlite";
import type { OutboxEventType } from "@nudge/shared";
import { withImmediateTransaction } from "../db/index.ts";

export interface OutboxRow {
  event_id: number;
  idempotency_key: string;
  target_machine_id: string | null;
  event_type: OutboxEventType;
  payload: string;
  status: string;
  lease_until: number | null;
  retry_count: number;
  next_retry_at: number;
  last_error: string | null;
  created_at: number;
  delivered_at: number | null;
}

export type OutboxHandler = (ev: OutboxRow) => Promise<void>;

/**
 * Minimal ~40-line BEGIN IMMEDIATE lease poller over outbox_events (v5.4 §6.1).
 * Replaces third-party kvet/queuert with zero external dependencies.
 */
export function claimNextOutboxEvent(
  db: Database,
  now = Date.now(),
  leaseMs = 30_000
): OutboxRow | null {
  return withImmediateTransaction(db, () => {
    const candidate = db
      .query(
        `SELECT * FROM outbox_events
         WHERE (status = 'pending' AND next_retry_at <= ?)
            OR (status = 'in_flight' AND lease_until IS NOT NULL AND lease_until < ?)
         ORDER BY event_id ASC LIMIT 1`
      )
      .get(now, now) as OutboxRow | null;
    if (!candidate) return null;
    db.query("UPDATE outbox_events SET status = 'in_flight', lease_until = ? WHERE event_id = ?").run(
      now + leaseMs,
      candidate.event_id
    );
    return { ...candidate, status: "in_flight", lease_until: now + leaseMs };
  });
}

export function completeOutboxEvent(db: Database, eventId: number, now = Date.now()): void {
  db.query(
    "UPDATE outbox_events SET status = 'delivered', lease_until = NULL, delivered_at = ? WHERE event_id = ?"
  ).run(now, eventId);
}

export function failOutboxEvent(
  db: Database,
  ev: OutboxRow,
  err: unknown,
  maxRetries = 5,
  now = Date.now()
): "retry" | "dead_letter" {
  const msg = err instanceof Error ? err.message : String(err);
  const nextRetry = ev.retry_count + 1;
  if (nextRetry >= maxRetries) {
    db.query(
      "UPDATE outbox_events SET status = 'failed', lease_until = NULL, retry_count = ?, last_error = ? WHERE event_id = ?"
    ).run(nextRetry, msg.slice(0, 2000), ev.event_id);
    return "dead_letter";
  }
  const backoffMs = Math.min(60_000, 1000 * 2 ** nextRetry);
  db.query(
    "UPDATE outbox_events SET status = 'pending', lease_until = NULL, retry_count = ?, next_retry_at = ?, last_error = ? WHERE event_id = ?"
  ).run(nextRetry, now + backoffMs, msg.slice(0, 2000), ev.event_id);
  return "retry";
}

export async function drainOutboxOnce(
  db: Database,
  handler: OutboxHandler,
  maxItems = 10
): Promise<number> {
  let processed = 0;
  for (let i = 0; i < maxItems; i++) {
    const ev = claimNextOutboxEvent(db);
    if (!ev) break;
    processed++;
    try {
      await handler(ev);
      completeOutboxEvent(db, ev.event_id);
    } catch (err) {
      failOutboxEvent(db, ev, err);
    }
  }
  return processed;
}

export function pauseOfflineMachineEvents(db: Database, machineId: string): number {
  return db
    .query("UPDATE outbox_events SET status = 'paused_offline', lease_until = NULL WHERE target_machine_id = ? AND status = 'pending'")
    .run(machineId).changes;
}

export function resumeOnlineMachineEvents(db: Database, machineId: string): number {
  return db
    .query("UPDATE outbox_events SET status = 'pending', next_retry_at = 0 WHERE target_machine_id = ? AND status = 'paused_offline'")
    .run(machineId).changes;
}
