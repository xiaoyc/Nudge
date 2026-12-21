import { createHash } from "node:crypto";
import type { Database } from "bun:sqlite";
import { listScopedMemoryDocs, utf8ByteSize } from "./store.ts";

export const FROZEN_PREFIX_BUDGET_BYTES = 48 * 1024; // 48 KiB (v5.4 §4.2)

export interface FrozenPrefixResult {
  text: string;
  hash: string;
  byteSize: number;
  truncated: boolean;
  stateSnapshot: Record<string, number>;
}

export function assembleFrozenPrefix(
  db: Database,
  instanceId: string,
  budgetBytes = FROZEN_PREFIX_BUDGET_BYTES
): FrozenPrefixResult {
  const inst = db
    .query("SELECT bot_id, project_id FROM bot_instances WHERE instance_id = ?")
    .get(instanceId) as { bot_id: string; project_id: string } | null;
  if (!inst) throw new Error(`Instance not found: ${instanceId}`);

  const docs = listScopedMemoryDocs(db, inst.bot_id, inst.project_id);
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

  const skills = db
    .query(
      `SELECT s.skill_id, s.version, s.name, s.description
       FROM instance_skills isx
       JOIN skills s ON s.skill_id = isx.skill_id AND s.version = isx.skill_version
       WHERE isx.instance_id = ? AND isx.enabled = 1 AND isx.scope IN ('brain', 'both') AND s.status = 'approved'`
    )
    .all(instanceId) as Array<{ skill_id: string; version: string; name: string; description: string }>;

  let topicSection = topicIndexLines.length ? `## Active Topics\n${topicIndexLines.join("\n")}` : "";
  let skillSection = skills.length
    ? `## Bound Skills\n${skills.map((s) => `- ${s.skill_id}@${s.version}: ${s.description}`).join("\n")}`
    : "";

  let truncated = false;
  const joinAll = () => [...coreSections, topicSection, skillSection].filter(Boolean).join("\n\n");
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
  instanceId: string
): { updateBlock: string | null; nextStateSnapshot: Record<string, number> } {
  const inst = db
    .query("SELECT bot_id, project_id, brain_applied_state FROM bot_instances WHERE instance_id = ?")
    .get(instanceId) as { bot_id: string; project_id: string; brain_applied_state: string | null } | null;
  if (!inst) return { updateBlock: null, nextStateSnapshot: {} };

  let prev: Record<string, number> = {};
  try {
    prev = inst.brain_applied_state ? JSON.parse(inst.brain_applied_state) : {};
  } catch {
    prev = {};
  }

  const docs = listScopedMemoryDocs(db, inst.bot_id, inst.project_id);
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

export function buildObjectiveStateSnapshot(db: Database, instanceId: string): string {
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
