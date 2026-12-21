import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import type { Database } from "bun:sqlite";
import type { SessionRow, TaskRow } from "@nudge/shared";
import { withImmediateTransaction } from "../db/index.ts";
import { isPathInside, makeDirLink, removeDirRecursiveSafe } from "../platform/index.ts";
import { mountWorkerSkills } from "../skills/index.ts";
import type { ExecutorTransport } from "../transport/index.ts";
import {
  createWorktreeBranch,
  findWorktreePathByBranch,
  gitRevParse,
  listWorktrees,
  removeWorktreeBranch,
  runGit,
  type WtRunnerOptions,
} from "./wt.ts";

export interface ProjectRow {
  project_id: string;
  display_name: string;
  machine_id: string;
  repo_path: string;
  base_branch: string;
  integration_branch: string;
  brain_worktree_path: string | null;
  integration_tip_sha: string | null;
  last_promoted_sha: string | null;
  merge_lock_task_id: string | null;
  integration_alert: string | null;
  integration_alert_at: number | null;
  config_json: string;
  created_at: number;
}

export function defaultBrainWorktreePath(repoPath: string): string {
  return join(dirname(repoPath), `${basename(repoPath)}._brain_ro`);
}

export function ensureGitExcludeNudge(repoPath: string): void {
  const excludePath = join(repoPath, ".git", "info", "exclude");
  if (!existsSync(dirname(excludePath))) return;
  const current = existsSync(excludePath) ? readFileSync(excludePath, "utf8") : "";
  if (!current.split(/\r?\n/).includes(".nudge/")) {
    const prefix = current && !current.endsWith("\n") ? "\n" : "";
    appendFileSync(excludePath, `${prefix}.nudge/\n`, "utf8");
  }
}

/**
 * Ensures the project's shared integration branch and detached _brain_ro worktree exist.
 */
export async function initProjectBrainWorktree(
  db: Database,
  transport: ExecutorTransport,
  projectId: string,
  wtConfigPath?: string
): Promise<{ brainWorktreePath: string; integrationTipSha: string }> {
  const project = db
    .query("SELECT * FROM projects WHERE project_id = ?")
    .get(projectId) as ProjectRow | null;
  if (!project) throw new Error(`Project not found: ${projectId}`);

  const runner: WtRunnerOptions = { transport, machine: project.machine_id, configPath: wtConfigPath };
  ensureGitExcludeNudge(project.repo_path);

  // Create integration_branch from base_branch if it does not exist yet
  const verify = await runGit(runner, project.repo_path, [
    "show-ref",
    "--verify",
    "--quiet",
    `refs/heads/${project.integration_branch}`,
  ]);
  if (verify.code !== 0) {
    const baseRes = await runGit(runner, project.repo_path, [
      "branch",
      project.integration_branch,
      project.base_branch,
    ]);
    if (baseRes.code !== 0) {
      throw new Error(
        `Failed to create integration branch ${project.integration_branch} from ${project.base_branch}: ${baseRes.stderr}`
      );
    }
  }

  const tipSha = await gitRevParse(runner, project.repo_path, project.integration_branch);
  const brainPath = project.brain_worktree_path ?? defaultBrainWorktreePath(project.repo_path);

  if (!existsSync(join(brainPath, ".git"))) {
    // Prune stale git worktree metadata if directory vanished
    await runGit(runner, project.repo_path, ["worktree", "prune"]);
    const addRes = await runGit(runner, project.repo_path, [
      "worktree",
      "add",
      "--detach",
      brainPath,
      project.integration_branch,
    ]);
    if (addRes.code !== 0) {
      throw new Error(`Failed to create _brain_ro at ${brainPath}: ${addRes.stderr}`);
    }
  }

  db.query(
    "UPDATE projects SET brain_worktree_path = ?, integration_tip_sha = COALESCE(integration_tip_sha, ?) WHERE project_id = ?"
  ).run(brainPath, tipSha, project.project_id);

  return { brainWorktreePath: brainPath, integrationTipSha: tipSha };
}

export function cleanNudgeDir(worktreePath: string): void {
  const nudgeDir = join(worktreePath, ".nudge");
  removeDirRecursiveSafe(nudgeDir);
}

interface ProjectPrepareConfig {
  copyFiles?: string[];
  sharedDirectories?: string[];
}

function parseProjectPrepareConfig(configJson: string): ProjectPrepareConfig {
  try {
    return JSON.parse(configJson || "{}") as ProjectPrepareConfig;
  } catch {
    return {};
  }
}

function applyProjectWorkspacePrep(
  repoPath: string,
  worktreePath: string,
  configJson: string
): void {
  const cfg = parseProjectPrepareConfig(configJson);
  const copyFiles = cfg.copyFiles?.length ? cfg.copyFiles : [".env"];
  for (const relFile of copyFiles) {
    const src = resolve(repoPath, relFile);
    const dst = resolve(worktreePath, relFile);
    if (!isPathInside(src, repoPath) || !isPathInside(dst, worktreePath)) continue;
    if (existsSync(src) && !existsSync(dst)) {
      mkdirSync(dirname(dst), { recursive: true });
      writeFileSync(dst, readFileSync(src));
    }
  }
  for (const relDir of cfg.sharedDirectories ?? []) {
    const src = resolve(repoPath, relDir);
    const dst = resolve(worktreePath, relDir);
    if (!isPathInside(src, repoPath) || !isPathInside(dst, worktreePath)) continue;
    makeDirLink(src, dst);
  }
}

function allocatePortOffset(db: Database, taskId: string, machineId: string): number {
  return withImmediateTransaction(db, () => {
    const existing = db
      .query("SELECT port_offset FROM tasks WHERE task_id = ?")
      .get(taskId) as { port_offset: number | null } | null;
    if (existing?.port_offset !== null && existing?.port_offset !== undefined) {
      return existing.port_offset;
    }
    const usedRows = db
      .query(
        "SELECT port_offset FROM tasks WHERE machine_id = ? AND port_offset IS NOT NULL AND resources_released_at IS NULL"
      )
      .all(machineId) as Array<{ port_offset: number }>;
    const used = new Set(usedRows.map((r) => r.port_offset));
    let offset = 1;
    while (used.has(offset)) offset++;
    db.query("UPDATE tasks SET port_offset = ?, updated_at = ? WHERE task_id = ?").run(
      offset,
      Date.now(),
      taskId
    );
    return offset;
  });
}

/**
 * 4-step idempotent nudge-prepare wrapper over Worktrunk (v5.4 §5.1).
 * Persists tasks.prep_step after each step and rolls back with wt remove -f -D --foreground on failure.
 */
export async function nudgePrepare(
  db: Database,
  transport: ExecutorTransport,
  taskId: string,
  opts?: { wtConfigPath?: string; contextDocs?: Record<string, string> }
): Promise<{ worktreePath: string; baseSha: string; portOffset: number }> {
  const task = db.query("SELECT * FROM tasks WHERE task_id = ?").get(taskId) as TaskRow | null;
  if (!task) throw new Error(`Task not found: ${taskId}`);
  const inst = db
    .query("SELECT project_id FROM bot_instances WHERE instance_id = ?")
    .get(task.instance_id) as { project_id: string } | null;
  if (!inst) throw new Error(`Instance not found: ${task.instance_id}`);
  const project = db
    .query("SELECT * FROM projects WHERE project_id = ?")
    .get(inst.project_id) as ProjectRow | null;
  if (!project) throw new Error(`Project not found: ${inst.project_id}`);

  const runner: WtRunnerOptions = {
    transport,
    machine: project.machine_id,
    configPath: opts?.wtConfigPath,
  };

  let worktreePath = task.worktree_path;
  let baseSha = task.base_sha;

  try {
    ensureGitExcludeNudge(project.repo_path);

    // Step 1: create worktree & branch via wt switch -c --no-cd
    if (task.prep_step < 1 || !worktreePath || !existsSync(worktreePath)) {
      const items = await listWorktrees(runner, project.repo_path);
      let existingPath = findWorktreePathByBranch(items, task.branch_name);
      if (!existingPath) {
        existingPath = await createWorktreeBranch(
          runner,
          project.repo_path,
          task.branch_name,
          project.integration_branch
        );
      }
      worktreePath = existingPath;
      baseSha = await gitRevParse(runner, project.repo_path, project.integration_branch);
      db.query(
        "UPDATE tasks SET worktree_path = ?, base_sha = ?, head_sha = ?, prep_step = 1, updated_at = ? WHERE task_id = ?"
      ).run(worktreePath, baseSha, baseSha, Date.now(), taskId);
    }

    // Step 2: copy configured files (.env fallback) and link shared directories
    if (task.prep_step < 2) {
      applyProjectWorkspacePrep(project.repo_path, worktreePath!, project.config_json);
      db.query("UPDATE tasks SET prep_step = 2, updated_at = ? WHERE task_id = ?").run(
        Date.now(),
        taskId
      );
    }

    // Step 3: mount .nudge/skills (file-level chmod a-w only) and .nudge/context
    if (task.prep_step < 3) {
      const skillsDir = join(worktreePath!, ".nudge", "skills");
      const ctxDir = join(worktreePath!, ".nudge", "context");
      mkdirSync(skillsDir, { recursive: true });
      mkdirSync(ctxDir, { recursive: true });
      mountWorkerSkills(db, task.instance_id, worktreePath!);
      if (opts?.contextDocs) {
        for (const [filename, content] of Object.entries(opts.contextDocs)) {
          const safeName = basename(filename);
          const target = join(ctxDir, safeName);
          writeFileSync(target, content, "utf8");
          chmodSync(target, 0o444);
        }
      }
      db.query("UPDATE tasks SET prep_step = 3, updated_at = ? WHERE task_id = ?").run(
        Date.now(),
        taskId
      );
    }

    // Step 4: allocate unique port offset
    const portOffset = allocatePortOffset(db, taskId, project.machine_id);
    db.query("UPDATE tasks SET prep_step = 4, updated_at = ? WHERE task_id = ?").run(
      Date.now(),
      taskId
    );

    return {
      worktreePath: worktreePath!,
      baseSha: baseSha ?? (await gitRevParse(runner, project.repo_path, project.integration_branch)),
      portOffset,
    };
  } catch (err) {
    // Reverse rollback with -f -D --foreground
    if (worktreePath && existsSync(worktreePath)) {
      cleanNudgeDir(worktreePath);
    }
    await removeWorktreeBranch(runner, project.repo_path, task.branch_name, worktreePath, true);

    const now = Date.now();
    const message = err instanceof Error ? err.message : String(err);
    withImmediateTransaction(db, () => {
      db.query(
        `UPDATE tasks SET
          status = 'failed',
          error_message = ?,
          resources_released_at = ?,
          runtime_id = NULL,
          stall_alert_at = NULL,
          status_changed_at = ?,
          updated_at = ?
         WHERE task_id = ?`
      ).run(message, now, now, now, taskId);
      db.query(
        `INSERT OR IGNORE INTO brain_inbox_events (instance_id, target_session_id, idempotency_key, event_type, urgent, payload, created_at)
         VALUES (?, COALESCE(?, (SELECT session_id FROM sessions WHERE instance_id = ? AND kind = 'home' LIMIT 1)), ?, 'task_failed', 0, ?, ?)`
      ).run(
        task.instance_id,
        task.origin_session_id ?? null,
        task.instance_id,
        `task_failed:${taskId}:prep:${task.attempt}`,
        JSON.stringify({ task_id: taskId, slug: task.slug, error: message }),
        now
      );
    });
    throw err;
  }
}

/**
 * Ensures a project-bound session has its own isolated writable git worktree
 * branched from project.integration_branch via Worktrunk (never the shared _brain_ro).
 */
export async function ensureSessionWorktree(
  db: Database,
  transport: ExecutorTransport,
  sessionId: string,
  opts?: { wtConfigPath?: string }
): Promise<{ worktreePath: string; branchName: string; baseSha: string }> {
  const sess = db
    .query("SELECT * FROM sessions WHERE session_id = ?")
    .get(sessionId) as SessionRow | null;
  if (!sess) throw new Error(`Session not found: ${sessionId}`);
  if (!sess.project_id) {
    throw new Error(`Global session ${sessionId} has no bound project worktree`);
  }

  const project = db
    .query("SELECT * FROM projects WHERE project_id = ?")
    .get(sess.project_id) as ProjectRow | null;
  if (!project) throw new Error(`Project not found: ${sess.project_id}`);

  const { integrationTipSha } = await initProjectBrainWorktree(
    db,
    transport,
    project.project_id,
    opts?.wtConfigPath
  );

  const runner: WtRunnerOptions = {
    transport,
    machine: project.machine_id,
    configPath: opts?.wtConfigPath,
  };
  ensureGitExcludeNudge(project.repo_path);

  const branchName = sess.branch_name ?? `session/${sessionId}`;
  let worktreePath = sess.worktree_path;
  let baseSha = sess.base_sha;

  if (!worktreePath || !existsSync(join(worktreePath, ".git"))) {
    const items = await listWorktrees(runner, project.repo_path);
    let existingPath = findWorktreePathByBranch(items, branchName);
    if (!existingPath) {
      existingPath = await createWorktreeBranch(
        runner,
        project.repo_path,
        branchName,
        project.integration_branch
      );
    }
    worktreePath = existingPath;
    baseSha = baseSha ?? integrationTipSha;
    applyProjectWorkspacePrep(project.repo_path, worktreePath, project.config_json);
    db.query(
      "UPDATE sessions SET branch_name = ?, worktree_path = ?, base_sha = ?, head_sha = COALESCE(head_sha, ?), updated_at = ? WHERE session_id = ?"
    ).run(branchName, worktreePath, baseSha, baseSha, Date.now(), sessionId);
  }

  return {
    worktreePath,
    branchName,
    baseSha: baseSha ?? integrationTipSha,
  };
}

/**
 * Tears down a closed session's isolated worktree & branch cleanly.
 */
export async function teardownSessionWorktree(
  db: Database,
  transport: ExecutorTransport,
  sessionId: string,
  opts?: { wtConfigPath?: string; deleteBranch?: boolean }
): Promise<void> {
  const sess = db
    .query("SELECT project_id, branch_name, worktree_path FROM sessions WHERE session_id = ?")
    .get(sessionId) as { project_id: string | null; branch_name: string | null; worktree_path: string | null } | null;
  if (!sess || !sess.project_id || !sess.branch_name) return;

  const project = db
    .query("SELECT * FROM projects WHERE project_id = ?")
    .get(sess.project_id) as ProjectRow | null;
  if (!project || !existsSync(project.repo_path)) return;

  const runner: WtRunnerOptions = {
    transport,
    machine: project.machine_id,
    configPath: opts?.wtConfigPath,
  };
  if (sess.worktree_path && existsSync(sess.worktree_path)) {
    cleanNudgeDir(sess.worktree_path);
  }
  await removeWorktreeBranch(
    runner,
    project.repo_path,
    sess.branch_name,
    sess.worktree_path,
    opts?.deleteBranch !== false
  );
}
