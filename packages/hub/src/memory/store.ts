import { randomUUID } from "node:crypto";
import type { Database } from "bun:sqlite";
import { withImmediateTransaction } from "../db/index.ts";

export const RESIDENT_BYTE_LIMIT = 16 * 1024; // 16 KiB UTF-8 hard limit (v5.4 §4.3)

export type MemoryScope = "shared" | "global" | "project";
export type MemoryKind = "user_profile" | "bot_card" | "memory" | "topic" | "history";

export interface MemoryDocRow {
  id: number;
  doc_id: string;
  bot_id: string | null;
  scope: MemoryScope;
  project_id: string | null;
  kind: MemoryKind;
  rel_path: string;
  title: string;
  summary: string;
  status: "active" | "sleeping";
  version: number;
  content: string;
  byte_size: number;
  updated_at: number;
}

export function utf8ByteSize(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

export function getMemoryDoc(
  db: Database,
  scope: MemoryScope,
  botId: string | null,
  projectId: string | null,
  relPath: string
): MemoryDocRow | null {
  return db
    .query(
      `SELECT * FROM memory_docs
       WHERE scope = ? AND COALESCE(bot_id, '') = ? AND COALESCE(project_id, '') = ? AND rel_path = ?`
    )
    .get(scope, botId ?? "", projectId ?? "", relPath) as MemoryDocRow | null;
}

export function upsertMemoryDoc(
  db: Database,
  input: {
    scope: MemoryScope;
    botId?: string | null;
    projectId?: string | null;
    kind: MemoryKind;
    relPath: string;
    title?: string;
    summary?: string;
    status?: "active" | "sleeping";
    content: string;
    proposalId?: string | null;
  }
): MemoryDocRow {
  const botId = input.scope === "shared" ? null : (input.botId ?? null);
  const projectId = input.scope === "project" ? (input.projectId ?? null) : null;
  const now = Date.now();
  const bytes = utf8ByteSize(input.content);

  return withImmediateTransaction(db, () => {
    const existing = getMemoryDoc(db, input.scope, botId, projectId, input.relPath);
    if (!existing) {
      const docId = `doc_${randomUUID().slice(0, 10)}`;
      const row = db
        .query(
          `INSERT INTO memory_docs (
            doc_id, bot_id, scope, project_id, kind, rel_path, title, summary, status, version, content, byte_size, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)
          RETURNING *`
        )
        .get(
          docId,
          botId,
          input.scope,
          projectId,
          input.kind,
          input.relPath,
          input.title ?? "",
          input.summary ?? "",
          input.status ?? "active",
          input.content,
          bytes,
          now
        ) as MemoryDocRow;

      db.query(
        "INSERT INTO memory_doc_versions (doc_id, version, content, proposal_id, created_at) VALUES (?, 1, ?, ?, ?)"
      ).run(docId, input.content, input.proposalId ?? null, now);
      return row;
    }

    const nextVer = existing.version + 1;
    const row = db
      .query(
        `UPDATE memory_docs SET
          title = COALESCE(?, title),
          summary = COALESCE(?, summary),
          status = COALESCE(?, status),
          version = ?,
          content = ?,
          byte_size = ?,
          updated_at = ?
         WHERE id = ?
         RETURNING *`
      )
      .get(
        input.title ?? null,
        input.summary ?? null,
        input.status ?? null,
        nextVer,
        input.content,
        bytes,
        now,
        existing.id
      ) as MemoryDocRow;

    db.query(
      "INSERT INTO memory_doc_versions (doc_id, version, content, proposal_id, created_at) VALUES (?, ?, ?, ?, ?)"
    ).run(existing.doc_id, nextVer, input.content, input.proposalId ?? null, now);
    return row;
  });
}

export function listScopedMemoryDocs(
  db: Database,
  botId: string,
  projectId: string | null
): MemoryDocRow[] {
  if (projectId === null) {
    return db
      .query(
        `SELECT * FROM memory_docs
         WHERE scope = 'shared'
            OR (scope = 'global' AND bot_id = ?)
         ORDER BY scope ASC, rel_path ASC`
      )
      .all(botId) as MemoryDocRow[];
  }
  return db
    .query(
      `SELECT * FROM memory_docs
       WHERE scope = 'shared'
          OR (scope = 'global' AND bot_id = ?)
          OR (scope = 'project' AND bot_id = ? AND project_id = ?)
       ORDER BY scope ASC, rel_path ASC`
    )
    .all(botId, botId, projectId) as MemoryDocRow[];
}
