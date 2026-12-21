import type { Database } from "bun:sqlite";
import type { MessageRow, SessionProviderThreadRow } from "@nudge/shared";
import { insertMessage } from "../db/index.ts";
import { buildObjectiveStateSnapshot } from "../memory/prefix.ts";

/**
 * Budget-bounded cross-provider handoff (ui.md §4.4).
 * Never invokes an LLM to write lossy summaries — strictly packs raw structured
 * ledger entries from `messages` plus the objective DB snapshot.
 */

export const DEFAULT_HANDOFF_BUDGET_CHARS = 48_000; // ~12k tokens

export function getProviderThread(
  db: Database,
  sessionId: string,
  providerId: string
): SessionProviderThreadRow | null {
  return db
    .query("SELECT * FROM session_provider_threads WHERE session_id = ? AND provider_id = ?")
    .get(sessionId, providerId) as SessionProviderThreadRow | null;
}

export function upsertProviderThread(
  db: Database,
  sessionId: string,
  providerId: string,
  threadRef: string,
  lastSyncedSeq: number,
  now = Date.now()
): void {
  db.query(
    `INSERT INTO session_provider_threads (session_id, provider_id, thread_ref, last_synced_seq, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(session_id, provider_id) DO UPDATE SET
       thread_ref = excluded.thread_ref,
       last_synced_seq = MAX(session_provider_threads.last_synced_seq, excluded.last_synced_seq),
       updated_at = excluded.updated_at`
  ).run(sessionId, providerId, threadRef, lastSyncedSeq, now);
}

export function getChannelMaxSeq(db: Database, channelId: string): number {
  const row = db
    .query("SELECT COALESCE(MAX(seq), 0) AS m FROM messages WHERE channel_id = ?")
    .get(channelId) as { m: number };
  return row.m;
}

function formatMessageEntry(msg: MessageRow): string {
  const role = msg.sender_role.toUpperCase();
  if (msg.kind === "tool_call") {
    let status = "";
    if (msg.meta) {
      try {
        const parsed = JSON.parse(msg.meta) as Record<string, unknown>;
        if (parsed.status) status = ` [${String(parsed.status)}]`;
      } catch {
        // ignore
      }
    }
    return `[#${msg.seq} ${role} TOOL]${status} ${msg.content}`;
  }
  if (msg.kind === "system") {
    return `[#${msg.seq} SYSTEM] ${msg.content}`;
  }
  return `[#${msg.seq} ${role}] ${msg.content}`;
}

export function buildHandoffPrelude(
  db: Database,
  instanceId: string | null,
  channelId: string,
  fromProviderId: string,
  toProviderId: string,
  budgetChars = DEFAULT_HANDOFF_BUDGET_CHARS
): string | null {
  const rows = db
    .query(
      "SELECT * FROM messages WHERE channel_id = ? AND kind IN ('text', 'tool_call', 'system') ORDER BY seq DESC LIMIT 80"
    )
    .all(channelId) as MessageRow[];
  if (rows.length === 0) return null;

  const snapshot = buildObjectiveStateSnapshot(db, instanceId);
  const header = [
    `[Nudge Provider Handoff: ${fromProviderId} -> ${toProviderId}]`,
    "以下为同一会话在切换前已落库的原始结构化记录与客观状态快照，请直接在此基础上继续，无需重复询问已完成内容：",
    snapshot,
    "--- Recent Conversation (chronological) ---",
  ].join("\n");

  const picked: string[] = [];
  let used = header.length + 32;
  for (const r of rows) {
    const line = formatMessageEntry(r);
    if (used + line.length + 1 > budgetChars) {
      if (picked.length === 0) {
        picked.push(line.slice(0, Math.max(200, budgetChars - used)));
      }
      break;
    }
    picked.push(line);
    used += line.length + 1;
  }
  picked.reverse();

  return `${header}\n${picked.join("\n")}\n[/Nudge Provider Handoff]`;
}

export function buildDeltaPrelude(
  db: Database,
  channelId: string,
  afterSeq: number,
  fromProviderId: string,
  toProviderId: string,
  budgetChars = DEFAULT_HANDOFF_BUDGET_CHARS
): string | null {
  const rows = db
    .query(
      "SELECT * FROM messages WHERE channel_id = ? AND seq > ? AND kind IN ('text', 'tool_call', 'system') ORDER BY seq ASC LIMIT 120"
    )
    .all(channelId, afterSeq) as MessageRow[];
  if (rows.length === 0) return null;

  const header = [
    `[Nudge Provider Resume Delta: ${fromProviderId} -> ${toProviderId}]`,
    `你在离开本会话期间（seq > ${afterSeq}）新增了以下记录，请同步上下文后继续：`,
  ].join("\n");

  const lines: string[] = [];
  let used = header.length + 32;
  for (const r of rows) {
    const line = formatMessageEntry(r);
    if (used + line.length + 1 > budgetChars) {
      lines.push("...(后续历史已按预算截断)");
      break;
    }
    lines.push(line);
    used += line.length + 1;
  }

  return `${header}\n${lines.join("\n")}\n[/Nudge Provider Resume Delta]`;
}

export function insertProviderSwitchDivider(
  db: Database,
  channelId: string,
  fromProviderId: string,
  toProviderId: string,
  model: string | null
): MessageRow {
  const suffix = model ? ` (${model})` : "";
  return insertMessage(db, {
    channelId,
    kind: "system",
    senderRole: "system",
    senderId: "hub",
    content: `已从 ${fromProviderId} 切换至 ${toProviderId}${suffix}`,
    meta: {
      event: "provider_switched",
      fromProviderId,
      toProviderId,
      model,
    },
  });
}
