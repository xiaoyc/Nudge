import { randomUUID } from "node:crypto";
import type { Database } from "bun:sqlite";
import { withImmediateTransaction } from "../db/index.ts";
import {
  getMemoryDoc,
  RESIDENT_BYTE_LIMIT,
  upsertMemoryDoc,
  utf8ByteSize,
  type MemoryKind,
  type MemoryScope,
} from "./store.ts";

export interface MemoryProposalChange {
  target_scope: MemoryScope;
  target_path: string;
  kind?: MemoryKind;
  title?: string;
  summary?: string;
  base_version: number | null; // NULL for new doc
  proposed_body: string;
}

export interface MemoryProposalRow {
  proposal_id: string;
  bot_id: string;
  instance_id: string | null;
  action_type: "update_memory" | "upsert_topic" | "archive_compact";
  diff_preview: string;
  changes_json: string;
  status: "pending" | "approved" | "rejected" | "stale";
  created_at: number;
  reviewed_at: number | null;
}

export function createMemoryProposal(
  db: Database,
  input: {
    botId?: string;
    instanceId?: string | null;
    actionType: "update_memory" | "upsert_topic" | "archive_compact";
    diffPreview: string;
    changes: MemoryProposalChange[];
  }
): MemoryProposalRow {
  let botId = input.botId ?? null;
  const instanceId = input.instanceId ?? null;

  if (instanceId !== null) {
    const inst = db
      .query("SELECT bot_id FROM bot_instances WHERE instance_id = ?")
      .get(instanceId) as { bot_id: string } | null;
    if (!inst) throw new Error(`Instance not found: ${instanceId}`);
    botId = inst.bot_id;
  } else {
    if (!botId) throw new Error("Either botId or instanceId is required for memory proposal");
    const bot = db
      .query("SELECT bot_id FROM bot_profiles WHERE bot_id = ?")
      .get(botId) as { bot_id: string } | null;
    if (!bot) throw new Error(`Bot not found: ${botId}`);
  }

  const proposalId = `mp_${randomUUID().slice(0, 8)}`;
  const now = Date.now();
  return db
    .query(
      `INSERT INTO memory_proposals (proposal_id, bot_id, instance_id, action_type, diff_preview, changes_json, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)
       RETURNING *`
    )
    .get(
      proposalId,
      botId,
      instanceId,
      input.actionType,
      input.diffPreview,
      JSON.stringify(input.changes),
      now
    ) as MemoryProposalRow;
}

/**
 * Atomic multi-file proposal approval with optimistic concurrency control (v5.4 §4.3, V53-9).
 * Supports both global Bot proposals (instance_id = NULL) and project proposals.
 */
export function approveMemoryProposal(
  db: Database,
  proposalId: string
): { outcome: "approved" | "stale" | "overflow"; message?: string } {
  return withImmediateTransaction(db, () => {
    const proposal = db
      .query("SELECT * FROM memory_proposals WHERE proposal_id = ?")
      .get(proposalId) as MemoryProposalRow | null;
    if (!proposal || proposal.status !== "pending") {
      throw new Error(`Proposal not pending: ${proposalId}`);
    }

    let projectId: string | null = null;
    if (proposal.instance_id !== null) {
      const inst = db
        .query("SELECT bot_id, project_id FROM bot_instances WHERE instance_id = ?")
        .get(proposal.instance_id) as { bot_id: string; project_id: string } | null;
      if (!inst) throw new Error(`Instance not found: ${proposal.instance_id}`);
      projectId = inst.project_id;
    }

    const botId = proposal.bot_id;
    const changes = JSON.parse(proposal.changes_json) as MemoryProposalChange[];
    const now = Date.now();

    // 1) Validate scope, versions, and resident size caps before applying anything
    for (const ch of changes) {
      if (ch.target_scope === "project" && projectId === null) {
        throw new Error(`Global proposal cannot modify project-scoped doc: ${ch.target_path}`);
      }
      const targetBotId = ch.target_scope === "shared" ? null : botId;
      const targetProjectId = ch.target_scope === "project" ? projectId : null;
      const current = getMemoryDoc(db, ch.target_scope, targetBotId, targetProjectId, ch.target_path);
      const currentVer = current ? current.version : null;

      if (currentVer !== ch.base_version) {
        db.query(
          "UPDATE memory_proposals SET status = 'stale', reviewed_at = ? WHERE proposal_id = ?"
        ).run(now, proposalId);
        return {
          outcome: "stale",
          message: `版本冲突：${ch.target_path} 当前版本 ${currentVer} != 提案基线 ${ch.base_version}`,
        };
      }

      const inferredKind =
        ch.kind ??
        (ch.target_path.endsWith("MEMORY.md")
          ? "memory"
          : ch.target_path.endsWith("USER.md")
            ? "user_profile"
            : ch.target_path.endsWith("BOT.md") || ch.target_path.endsWith("BOT_CARD.md")
              ? "bot_card"
              : "topic");
      if (inferredKind === "memory" && utf8ByteSize(ch.proposed_body) > RESIDENT_BYTE_LIMIT) {
        return {
          outcome: "overflow",
          message: `${ch.target_path} 超过 16 KiB 常驻上限，请改用 archive_compact 归档提案`,
        };
      }
    }

    // 2) Apply all changes atomically
    for (const ch of changes) {
      const targetBotId = ch.target_scope === "shared" ? null : botId;
      const targetProjectId = ch.target_scope === "project" ? projectId : null;
      const inferredKind =
        ch.kind ??
        (ch.target_path.endsWith("MEMORY.md")
          ? "memory"
          : ch.target_path.endsWith("USER.md")
            ? "user_profile"
            : ch.target_path.endsWith("BOT.md") || ch.target_path.endsWith("BOT_CARD.md")
              ? "bot_card"
              : "topic");
      upsertMemoryDoc(db, {
        scope: ch.target_scope,
        botId: targetBotId,
        projectId: targetProjectId,
        kind: inferredKind,
        relPath: ch.target_path,
        title: ch.title ?? ch.target_path,
        summary: ch.summary,
        content: ch.proposed_body,
        proposalId,
      });
    }

    db.query(
      "UPDATE memory_proposals SET status = 'approved', reviewed_at = ? WHERE proposal_id = ?"
    ).run(now, proposalId);
    return { outcome: "approved" };
  });
}

export function rejectMemoryProposal(db: Database, proposalId: string): void {
  db.query(
    "UPDATE memory_proposals SET status = 'rejected', reviewed_at = ? WHERE proposal_id = ? AND status = 'pending'"
  ).run(Date.now(), proposalId);
}
