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
  instance_id: string;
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
    instanceId: string;
    actionType: "update_memory" | "upsert_topic" | "archive_compact";
    diffPreview: string;
    changes: MemoryProposalChange[];
  }
): MemoryProposalRow {
  const proposalId = `mp_${randomUUID().slice(0, 8)}`;
  const now = Date.now();
  return db
    .query(
      `INSERT INTO memory_proposals (proposal_id, instance_id, action_type, diff_preview, changes_json, status, created_at)
       VALUES (?, ?, ?, ?, ?, 'pending', ?)
       RETURNING *`
    )
    .get(
      proposalId,
      input.instanceId,
      input.actionType,
      input.diffPreview,
      JSON.stringify(input.changes),
      now
    ) as MemoryProposalRow;
}

/**
 * Atomic multi-file proposal approval with optimistic concurrency control (v5.4 §4.3, V53-9).
 * If ANY target doc's current version !== base_version, the entire proposal is marked 'stale'.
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

    const inst = db
      .query("SELECT bot_id, project_id FROM bot_instances WHERE instance_id = ?")
      .get(proposal.instance_id) as { bot_id: string; project_id: string } | null;
    if (!inst) throw new Error(`Instance not found: ${proposal.instance_id}`);

    const changes = JSON.parse(proposal.changes_json) as MemoryProposalChange[];
    const now = Date.now();

    // 1) Validate versions and resident size caps before applying anything
    for (const ch of changes) {
      const botId = ch.target_scope === "shared" ? null : inst.bot_id;
      const projectId = ch.target_scope === "project" ? inst.project_id : null;
      const current = getMemoryDoc(db, ch.target_scope, botId, projectId, ch.target_path);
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
            : ch.target_path.endsWith("BOT.md")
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
      const botId = ch.target_scope === "shared" ? null : inst.bot_id;
      const projectId = ch.target_scope === "project" ? inst.project_id : null;
      const inferredKind =
        ch.kind ??
        (ch.target_path.endsWith("MEMORY.md")
          ? "memory"
          : ch.target_path.endsWith("USER.md")
            ? "user_profile"
            : ch.target_path.endsWith("BOT.md")
              ? "bot_card"
              : "topic");
      upsertMemoryDoc(db, {
        scope: ch.target_scope,
        botId,
        projectId,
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
