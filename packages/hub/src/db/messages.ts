import type { Database } from "bun:sqlite";
import {
  redactSensitiveText,
  type MessageDelivery,
  type MessageKind,
  type MessageRow,
  type SenderRole,
} from "@nudge/shared";
import { withImmediateTransaction } from "./connection.ts";

export interface InsertMessageInput {
  channelId: string;
  turnId?: string | null;
  kind?: MessageKind;
  toolCallId?: string | null;
  senderRole: SenderRole;
  senderId: string;
  content: string;
  meta?: Record<string, unknown> | null;
  delivery?: MessageDelivery;
  absorbedAt?: number | null;
  createdAt?: number;
}

export interface UpsertToolCallInput {
  channelId: string;
  turnId?: string | null;
  toolCallId: string;
  senderRole: SenderRole;
  senderId: string;
  content: string;
  preserveExistingTitle?: boolean;
  meta?: Record<string, unknown> | null;
  taskId?: string | null;
  createdAt?: number;
}

function nextSeqAndRev(db: Database, channelId: string): { seq: number; rev: number } {
  const row = db
    .query(
      "SELECT COALESCE(MAX(seq), 0) + 1 AS next_seq, COALESCE(MAX(rev), 0) + 1 AS next_rev FROM messages WHERE channel_id = ?"
    )
    .get(channelId) as { next_seq: number; next_rev: number };
  return { seq: row.next_seq, rev: row.next_rev };
}

export function insertMessage(db: Database, input: InsertMessageInput): MessageRow {
  const now = input.createdAt ?? Date.now();
  const safeContent = redactSensitiveText(input.content);
  const safeMeta = input.meta ? redactSensitiveText(JSON.stringify(input.meta)) : null;

  return withImmediateTransaction(db, () => {
    const { seq, rev } = nextSeqAndRev(db, input.channelId);
    const row = db
      .query(
        `INSERT INTO messages (
          channel_id, seq, rev, turn_id, kind, tool_call_id,
          sender_role, sender_id, content, meta, delivery, absorbed_at, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        RETURNING *`
      )
      .get(
        input.channelId,
        seq,
        rev,
        input.turnId ?? null,
        input.kind ?? "text",
        input.toolCallId ?? null,
        input.senderRole,
        input.senderId,
        safeContent,
        safeMeta,
        input.delivery ?? "n/a",
        input.absorbedAt ?? null,
        now
      ) as MessageRow;
    return row;
  });
}

/**
 * Upserts a tool_call message using the v5.4 partial unique index predicate.
 * Only increments tasks.tool_call_count when the tool_call_id is inserted for the first time.
 */
export function upsertToolCallMessage(
  db: Database,
  input: UpsertToolCallInput
): { row: MessageRow; inserted: boolean } {
  const now = input.createdAt ?? Date.now();
  const safeContent = redactSensitiveText(input.content);
  const safeMeta = input.meta ? redactSensitiveText(JSON.stringify(input.meta)) : null;

  return withImmediateTransaction(db, () => {
    const existing = db
      .query("SELECT id FROM messages WHERE channel_id = ? AND tool_call_id = ?")
      .get(input.channelId, input.toolCallId) as { id: number } | null;
    const { seq, rev } = nextSeqAndRev(db, input.channelId);

    const row = db
      .query(
        `INSERT INTO messages (
          channel_id, seq, rev, turn_id, kind, tool_call_id,
          sender_role, sender_id, content, meta, delivery, absorbed_at, created_at
        ) VALUES (?, ?, ?, ?, 'tool_call', ?, ?, ?, ?, ?, 'n/a', NULL, ?)
        ON CONFLICT(channel_id, tool_call_id) WHERE tool_call_id IS NOT NULL
        DO UPDATE SET
          rev = excluded.rev,
          turn_id = COALESCE(excluded.turn_id, messages.turn_id),
          content = CASE WHEN ? THEN messages.content ELSE excluded.content END,
          meta = excluded.meta
        RETURNING *`
      )
      .get(
        input.channelId,
        seq,
        rev,
        input.turnId ?? null,
        input.toolCallId,
        input.senderRole,
        input.senderId,
        safeContent,
        safeMeta,
        now,
        input.preserveExistingTitle ? 1 : 0
      ) as MessageRow;

    const inserted = existing === null;
    if (inserted && input.taskId) {
      db.query(
        "UPDATE tasks SET tool_call_count = tool_call_count + 1, last_activity_at = ?, updated_at = ? WHERE task_id = ?"
      ).run(now, now, input.taskId);
    }
    return { row, inserted };
  });
}

export function listMessagesSinceRev(
  db: Database,
  channelId: string,
  afterRev: number
): MessageRow[] {
  return db
    .query("SELECT * FROM messages WHERE channel_id = ? AND rev > ? ORDER BY rev ASC")
    .all(channelId, afterRev) as MessageRow[];
}
