import type { Database } from "bun:sqlite";
import type { BrainInboxEventType } from "@nudge/shared";
import { withImmediateTransaction } from "../db/index.ts";

export interface BrainInboxRow {
  id: number;
  instance_id: string;
  target_session_id: string | null;
  idempotency_key: string;
  event_type: BrainInboxEventType;
  urgent: number;
  payload: string;
  claimed_turn_id: string | null;
  attempts: number;
  last_error: string | null;
  created_at: number;
  consumed_at: number | null;
}

export interface ClaimedBrainBatch {
  sessionId: string;
  instanceId: string;
  turnId: string;
  eventIds: number[];
  events: BrainInboxRow[];
  promptText: string;
}

/**
 * Per-session Brain Inbox delivery (v6):
 * 1) Dual gate: session.status === 'idle' AND ticket_blocked === 0 AND no running turn on session.channel_id
 * 2) Routes events with target_session_id directly to that session, and NULL events to the instance's home session
 * 3) Debounce: urgent=1 bypasses debounce; urgent=0 waits debounceMs from earliest unconsumed event
 * 4) Exact snapshot claim: binds claimed_turn_id ONLY to the exact event IDs returned
 */
export function claimBrainInboxBatch(
  db: Database,
  sessionId: string,
  turnId: string,
  opts?: { debounceMs?: number; now?: number }
): ClaimedBrainBatch | null {
  const now = opts?.now ?? Date.now();
  const debounceMs = opts?.debounceMs ?? 5000;

  return withImmediateTransaction(db, () => {
    const sess = db
      .query(
        `SELECT s.session_id, s.instance_id, s.channel_id, s.kind, s.status, i.ticket_blocked
         FROM sessions s
         JOIN bot_instances i ON i.instance_id = s.instance_id
         WHERE s.session_id = ?`
      )
      .get(sessionId) as {
      session_id: string;
      instance_id: string;
      channel_id: string;
      kind: "home" | "chat";
      status: string;
      ticket_blocked: number;
    } | null;
    if (!sess || sess.status !== "idle" || sess.ticket_blocked === 1) return null;

    const running = db
      .query("SELECT 1 FROM turns WHERE channel_id = ? AND status = 'running' LIMIT 1")
      .get(sess.channel_id);
    if (running) return null;

    const pending = db
      .query(
        sess.kind === "home"
          ? `SELECT * FROM brain_inbox_events
             WHERE instance_id = ? AND (target_session_id = ? OR target_session_id IS NULL)
               AND consumed_at IS NULL AND claimed_turn_id IS NULL
             ORDER BY id ASC`
          : `SELECT * FROM brain_inbox_events
             WHERE target_session_id = ? AND consumed_at IS NULL AND claimed_turn_id IS NULL
             ORDER BY id ASC`
      )
      .all(...(sess.kind === "home" ? [sess.instance_id, sessionId] : [sessionId])) as BrainInboxRow[];
    if (pending.length === 0) return null;

    const hasUrgent = pending.some((e) => e.urgent === 1);
    const earliest = pending[0]!.created_at;
    if (!hasUrgent && now - earliest < debounceMs) {
      return null;
    }

    db.query(
      "INSERT OR IGNORE INTO turns (turn_id, channel_id, status, started_at, ended_at) VALUES (?, ?, 'running', ?, NULL)"
    ).run(turnId, sess.channel_id, now);

    const ids = pending.map((e) => e.id);
    const placeholders = ids.map(() => "?").join(", ");
    db.query(`UPDATE brain_inbox_events SET claimed_turn_id = ? WHERE id IN (${placeholders})`).run(
      turnId,
      ...ids
    );
    // CAS transition idle -> busy on THIS session only
    db.query("UPDATE sessions SET status = 'busy', updated_at = ? WHERE session_id = ? AND status = 'idle'").run(
      now,
      sessionId
    );

    const lines = pending.map((ev, i) => `${i + 1}. [${ev.event_type}] ${ev.payload}`);
    const promptText = `[Nudge Brain Inbox] 收到 ${pending.length} 条新事件汇总，请基于当前项目状态决定下一步行动：\n${lines.join("\n")}`;

    return {
      sessionId,
      instanceId: sess.instance_id,
      turnId,
      eventIds: ids,
      events: pending,
      promptText,
    };
  });
}

/**
 * Exact-snapshot consumption for a session turn.
 * Bounds repeated failures (maxAttempts, default 3) so broken events cannot spin forever.
 */
export function finishBrainTurn(
  db: Database,
  sessionId: string,
  deliveredEventIds: number[],
  completedCleanly: boolean,
  now = Date.now(),
  turnId?: string | null,
  opts?: { errorMessage?: string | null; maxAttempts?: number; retryable?: boolean }
): { hasMorePending: boolean; deadLettered: boolean } {
  const maxAttempts = opts?.retryable === false ? 1 : (opts?.maxAttempts ?? 3);
  const errText = opts?.errorMessage ?? null;
  let deadLettered = false;

  return withImmediateTransaction(db, () => {
    if (deliveredEventIds.length > 0) {
      const placeholders = deliveredEventIds.map(() => "?").join(", ");
      if (completedCleanly) {
        db.query(`UPDATE brain_inbox_events SET consumed_at = ?, last_error = NULL WHERE id IN (${placeholders})`).run(
          now,
          ...deliveredEventIds
        );
      } else {
        db.query(
          `UPDATE brain_inbox_events
           SET attempts = attempts + 1,
               last_error = COALESCE(?, last_error),
               claimed_turn_id = CASE WHEN attempts + 1 >= ? THEN claimed_turn_id ELSE NULL END,
               consumed_at = CASE WHEN attempts + 1 >= ? THEN ? ELSE consumed_at END
           WHERE id IN (${placeholders}) AND consumed_at IS NULL`
        ).run(errText, maxAttempts, maxAttempts, now, ...deliveredEventIds);
        const deadRow = db
          .query(
            `SELECT COUNT(*) AS c FROM brain_inbox_events
             WHERE id IN (${placeholders}) AND consumed_at = ? AND attempts >= ?`
          )
          .get(...deliveredEventIds, now, maxAttempts) as { c: number };
        deadLettered = deadRow.c > 0;
      }
    }

    if (turnId) {
      db.query("UPDATE turns SET status = ?, ended_at = ? WHERE turn_id = ? AND status = 'running'").run(
        completedCleanly ? "ended" : "cancelled",
        now,
        turnId
      );
    }

    db.query("UPDATE sessions SET status = 'idle', updated_at = ? WHERE session_id = ? AND status = 'busy'").run(
      now,
      sessionId
    );

    const sess = db
      .query("SELECT instance_id, kind FROM sessions WHERE session_id = ?")
      .get(sessionId) as { instance_id: string | null; kind: "home" | "chat" } | null;
    if (!sess || !sess.instance_id) return { hasMorePending: false, deadLettered };

    const more = db
      .query(
        sess.kind === "home"
          ? `SELECT 1 FROM brain_inbox_events
             WHERE instance_id = ? AND (target_session_id = ? OR target_session_id IS NULL)
               AND consumed_at IS NULL AND claimed_turn_id IS NULL
             LIMIT 1`
          : `SELECT 1 FROM brain_inbox_events
             WHERE target_session_id = ? AND consumed_at IS NULL AND claimed_turn_id IS NULL
             LIMIT 1`
      )
      .get(...(sess.kind === "home" ? [sess.instance_id, sessionId] : [sessionId]));
    return { hasMorePending: Boolean(more), deadLettered };
  });
}

export function listSessionsWithPendingBrainInbox(db: Database): string[] {
  const rows = db
    .query(
      `SELECT DISTINCT COALESCE(
         e.target_session_id,
         (SELECT s.session_id FROM sessions s WHERE s.instance_id = e.instance_id AND s.kind = 'home' LIMIT 1)
       ) AS session_id
       FROM brain_inbox_events e
       WHERE e.consumed_at IS NULL AND e.claimed_turn_id IS NULL`
    )
    .all() as Array<{ session_id: string | null }>;
  return rows.map((r) => r.session_id).filter((id): id is string => Boolean(id));
}
