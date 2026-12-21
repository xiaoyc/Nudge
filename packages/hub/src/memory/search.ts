import type { Database } from "bun:sqlite";
import type { MemoryDocRow } from "./store.ts";

/**
 * Isolated memory search (v5.4 §4.3):
 * - Enforces (bot_id, project_id) scope isolation
 * - Searches BOTH 'active' and 'sleeping' topics
 * - Uses LIKE fallback whenever ANY query term is shorter than 3 chars (2-char CJK or DB/PR/UI/Go/ID/wt)
 * - Uses FTS5 trigram otherwise
 */
export function needsLikeFallback(query: string): boolean {
  const terms = query.trim().split(/\s+/).filter(Boolean);
  if (terms.length === 0) return true;
  return terms.some((t) => [...t].length < 3);
}

export function searchMemory(
  db: Database,
  botId: string,
  projectId: string | null,
  rawQuery: string,
  limit = 10
): Array<{
  doc_id: string;
  scope: string;
  project_id: string | null;
  kind: string;
  rel_path: string;
  title: string;
  status: string;
  snippet: string;
}> {
  const query = rawQuery.trim();
  if (!query) return [];
  const cap = Math.max(1, Math.min(limit, 50));

  const scopeWhere =
    projectId === null
      ? "(scope = 'shared' OR (scope = 'global' AND bot_id = ?))"
      : "(scope = 'shared' OR (scope = 'global' AND bot_id = ?) OR (scope = 'project' AND bot_id = ? AND project_id = ?))";
  const scopeParams = projectId === null ? [botId] : [botId, botId, projectId];

  if (needsLikeFallback(query)) {
    const pattern = `%${query.replace(/[%_]/g, "")}%`;
    const rows = db
      .query(
        `SELECT doc_id, scope, project_id, kind, rel_path, title, status, substr(content, 1, 240) AS snippet
         FROM memory_docs
         WHERE ${scopeWhere}
           AND (title LIKE ? OR content LIKE ?)
         ORDER BY updated_at DESC LIMIT ?`
      )
      .all(...scopeParams, pattern, pattern, cap) as Array<{
      doc_id: string;
      scope: string;
      project_id: string | null;
      kind: string;
      rel_path: string;
      title: string;
      status: string;
      snippet: string;
    }>;
    return rows;
  }

  const safeMatch = `"${query.replace(/"/g, '""')}"`;
  const ftsScopeWhere =
    projectId === null
      ? "(d.scope = 'shared' OR (d.scope = 'global' AND d.bot_id = ?))"
      : "(d.scope = 'shared' OR (d.scope = 'global' AND d.bot_id = ?) OR (d.scope = 'project' AND d.bot_id = ? AND d.project_id = ?))";
  const rows = db
    .query(
      `SELECT d.doc_id, d.scope, d.project_id, d.kind, d.rel_path, d.title, d.status,
              snippet(memory_fts, 1, '[', ']', '...', 18) AS snippet
       FROM memory_fts
       JOIN memory_docs d ON d.id = memory_fts.rowid
       WHERE memory_fts MATCH ?
         AND ${ftsScopeWhere}
       LIMIT ?`
    )
    .all(safeMatch, ...scopeParams, cap) as Array<{
    doc_id: string;
    scope: string;
    project_id: string | null;
    kind: string;
    rel_path: string;
    title: string;
    status: string;
    snippet: string;
  }>;
  return rows;
}

export function readProjectTopic(
  db: Database,
  botId: string,
  projectId: string | null,
  topicName: string
): MemoryDocRow | null {
  const clean = topicName.replace(/^topics\//, "");
  if (projectId !== null) {
    const projDoc = db
      .query(
        `SELECT * FROM memory_docs
         WHERE scope = 'project' AND bot_id = ? AND project_id = ? AND kind = 'topic'
           AND (rel_path = ? OR rel_path = ? OR title = ?)
         LIMIT 1`
      )
      .get(botId, projectId, clean, `topics/${clean}`, topicName) as MemoryDocRow | null;
    if (projDoc) return projDoc;
  }
  return db
    .query(
      `SELECT * FROM memory_docs
       WHERE scope = 'global' AND bot_id = ? AND kind = 'topic'
         AND (rel_path = ? OR rel_path = ? OR title = ?)
       LIMIT 1`
    )
    .get(botId, clean, `topics/${clean}`, topicName) as MemoryDocRow | null;
}
