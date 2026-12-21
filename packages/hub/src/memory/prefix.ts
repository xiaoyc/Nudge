import { createHash } from "node:crypto";
import type { Database } from "bun:sqlite";
import { listEffectiveSkills } from "../skills/registry.ts";
import { listScopedMemoryDocs, utf8ByteSize } from "./store.ts";

export const FROZEN_PREFIX_BUDGET_BYTES = 48 * 1024; // 48 KiB (v5.4 §4.2)

export interface FrozenPrefixResult {
  text: string;
  hash: string;
  byteSize: number;
  truncated: boolean;
  stateSnapshot: Record<string, number>;
}

export interface FrozenPrefixTarget {
  botId: string;
  projectId: string | null;
  instanceId?: string | null;
}

export function assembleFrozenPrefix(
  db: Database,
  target: FrozenPrefixTarget,
  budgetBytes = FROZEN_PREFIX_BUDGET_BYTES
): FrozenPrefixResult {
  let instanceId = target.instanceId ?? null;
  if (target.projectId !== null && instanceId === null) {
    const inst = db
      .query("SELECT instance_id FROM bot_instances WHERE bot_id = ? AND project_id = ?")
      .get(target.botId, target.projectId) as { instance_id: string } | null;
    instanceId = inst?.instance_id ?? null;
  }

  const docs = listScopedMemoryDocs(db, target.botId, target.projectId);
  const stateSnapshot: Record<string, number> = {};
  for (const d of docs) stateSnapshot[d.doc_id] = d.version;

  const coreSections: string[] = [];
  const topicIndexLines: string[] = [];
  for (const d of docs) {
    if (d.kind === "topic") {
      if (d.status === "active") {
        topicIndexLines.push(`- ${d.rel_path} (${d.title}): ${d.summary || "(no summary)"}`);
      }
      continue;
    }
    if (["user_profile", "bot_card", "memory"].includes(d.kind)) {
      coreSections.push(`## [${d.scope}] ${d.rel_path}\n${d.content}`);
    }
  }

  const skills = listEffectiveSkills(db, target.botId, instanceId, ["brain", "both"]);

  let projectsSection = "";
  if (target.projectId === null) {
    const projRows = db
      .query(
        `SELECT DISTINCT p.project_id, p.display_name
         FROM projects p
         WHERE EXISTS (SELECT 1 FROM bot_instances i WHERE i.bot_id = ? AND i.project_id = p.project_id)
            OR EXISTS (SELECT 1 FROM memory_docs m WHERE m.bot_id = ? AND m.scope = 'project' AND m.project_id = p.project_id)
         ORDER BY p.display_name ASC`
      )
      .all(target.botId, target.botId) as Array<{ project_id: string; display_name: string }>;
    if (projRows.length > 0) {
      projectsSection = `## Accessible Projects\n${projRows.map((p) => `- ${p.project_id}: ${p.display_name}`).join("\n")}`;
    }
  }

  let topicSection = topicIndexLines.length ? `## Active Topics\n${topicIndexLines.join("\n")}` : "";
  let skillSection = skills.length
    ? `## Bound Skills\n${skills.map((s) => `- ${s.skill_id}@${s.version}: ${s.description}`).join("\n")}`
    : "";

  const executionPolicySection =
    target.projectId === null
      ? "## Execution Mode\nYou are in a global session without a bound Git repository. Answer directly using your memory and tools; ask the user to open a project-bound session for code edits or Subagent work."
      : "## Execution Mode\nYou run inside your own isolated Git worktree with edit and shell tools. Handle tasks directly by default. Only call `delegate_task` to spawn a Subagent when the user explicitly asks to delegate, parallelize, isolate work, or use another CLI engine (call `list_providers` first if you need exact provider IDs or models).";

  let truncated = false;
  const joinAll = () =>
    [...coreSections, executionPolicySection, projectsSection, topicSection, skillSection]
      .filter(Boolean)
      .join("\n\n");
  let text = joinAll();

  if (utf8ByteSize(text) > budgetBytes && topicSection) {
    truncated = true;
    topicSection = `## Active Topics (titles only)\n${docs.filter((d) => d.kind === "topic" && d.status === "active").map((d) => `- ${d.rel_path}`).join("\n")}`;
    text = joinAll();
  }
  if (utf8ByteSize(text) > budgetBytes && skillSection) {
    truncated = true;
    skillSection = `## Bound Skills (ids only)\n${skills.map((s) => `- ${s.skill_id}`).join("\n")}`;
    text = joinAll();
  }

  const hash = createHash("sha256").update(text).digest("hex").slice(0, 16);
  return { text, hash, byteSize: utf8ByteSize(text), truncated, stateSnapshot };
}

/**
 * Tail incremental injection (v5.4 §4.2, V53-15):
 * Preserves Prompt Cache by appending changed memory/skill diffs at the tail of the prompt.
 */
export function buildTailSystemUpdate(
  db: Database,
  sessionId: string
): { updateBlock: string | null; nextStateSnapshot: Record<string, number> } {
  const row = db
    .query("SELECT bot_id, project_id, applied_state FROM sessions WHERE session_id = ?")
    .get(sessionId) as {
    bot_id: string;
    project_id: string | null;
    applied_state: string | null;
  } | null;
  if (!row) return { updateBlock: null, nextStateSnapshot: {} };

  let prev: Record<string, number> = {};
  try {
    prev = row.applied_state ? JSON.parse(row.applied_state) : {};
  } catch {
    prev = {};
  }

  const docs = listScopedMemoryDocs(db, row.bot_id, row.project_id);
  const nextStateSnapshot: Record<string, number> = {};
  const changed: string[] = [];
  for (const d of docs) {
    nextStateSnapshot[d.doc_id] = d.version;
    if (prev[d.doc_id] !== d.version && ["user_profile", "bot_card", "memory"].includes(d.kind)) {
      changed.push(`### ${d.rel_path} (v${d.version})\n${d.content}`);
    }
  }

  if (changed.length === 0) return { updateBlock: null, nextStateSnapshot };
  const updateBlock = [
    "[Nudge System Update]",
    "以下记忆已更新，以本条内容为准，覆盖开场前缀中的对应段落：",
    ...changed,
    "[/Nudge System Update]",
  ].join("\n\n");

  return { updateBlock, nextStateSnapshot };
}

export function buildObjectiveStateSnapshot(db: Database, instanceId: string | null): string {
  if (instanceId === null) {
    return [
      "### Objective DB Snapshot",
      "Global session (no bound Git repository; no project worktree tasks or tickets).",
    ].join("\n");
  }
  const openTasks = db
    .query("SELECT task_id, slug, status FROM tasks WHERE instance_id = ? AND status NOT IN ('merged','cancelled') ORDER BY updated_at DESC LIMIT 20")
    .all(instanceId) as Array<{ task_id: string; slug: string; status: string }>;
  const openTickets = db
    .query("SELECT ticket_id, title, status FROM tickets WHERE (from_instance_id = ? OR to_instance_id = ?) AND status IN ('open','in_progress')")
    .all(instanceId, instanceId) as Array<{ ticket_id: string; title: string; status: string }>;
  return [
    "### Objective DB Snapshot",
    `Open tasks (${openTasks.length}): ${openTasks.map((t) => `${t.task_id}/${t.slug}[${t.status}]`).join(", ") || "none"}`,
    `Open tickets (${openTickets.length}): ${openTickets.map((t) => `${t.ticket_id}[${t.status}]`).join(", ") || "none"}`,
  ].join("\n");
}
