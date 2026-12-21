import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync, appendFileSync, mkdirSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import type { Database } from "bun:sqlite";
import type { TaskRow } from "@nudge/shared";
import { withImmediateTransaction } from "../db/index.ts";
import { mountWorkerSkills } from "../skills/index.ts";
import type { ExecutorTransport } from "../transport/index.ts";
import {
  findWorktreePathByBranch,
  gitRevParse,
  listWorktrees,
  runGit,
  runWt,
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
  if (!existsSync(nudgeDir)) return;
  try {
    chmodSync(nudgeDir, 0o755);
  } catch {
    // ignore
  }
  const restoreWritable = (dir: string) => {
    const proc = Bun.spawnSync(["chmod", "-R", "u+w", dir], { stdin: "ignore" });
    if (proc.exitCode !== 0) {
      // ignore permission errors on missing paths
    }
  };
  restoreWritable(nudgeDir);
  rmSync(nudgeDir, { recursive: true, force: true });
}

function copyDotEnvFiles(repoPath: string, worktreePath: string): void {
  const envFile = ".env";
  const src = resolve(repoPath, envFile);
  const dst = resolve(worktreePath, envFile);
  if (!dst.startsWith(resolve(worktreePath) + "/")) return;
  if (existsSync(src) && !existsSync(dst)) {
    writeFileSync(dst, readFileSync(src));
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
        const res = await runWt(runner, project.repo_path, [
          "switch",
          "-c",
          task.branch_name,
          "--base",
          project.integration_branch,
          "--yes",
          "--no-cd",
        ]);
        if (res.code !== 0) {
          throw new Error(`wt switch -c failed (${res.code}): ${res.stderr || res.stdout}`);
        }
        const refreshed = await listWorktrees(runner, project.repo_path);
        existingPath = findWorktreePathByBranch(refreshed, task.branch_name);
      }
      if (!existingPath) {
        throw new Error(`Could not resolve worktree path for branch ${task.branch_name}`);
      }
      worktreePath = existingPath;
      baseSha = await gitRevParse(runner, project.repo_path, project.integration_branch);
      db.query(
        "UPDATE tasks SET worktree_path = ?, base_sha = ?, head_sha = ?, prep_step = 1, updated_at = ? WHERE task_id = ?"
      ).run(worktreePath, baseSha, baseSha, Date.now(), taskId);
    }

    // Step 2: copy .env fallback
    if (task.prep_step < 2) {
      copyDotEnvFiles(project.repo_path, worktreePath!);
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
    await runWt(runner, project.repo_path, [
      "remove",
      "-f",
      "-D",
      "--foreground",
      task.branch_name,
      "--yes",
    ]).catch(() => {});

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
        `INSERT OR IGNORE INTO brain_inbox_events (instance_id, idempotency_key, event_type, urgent, payload, created_at)
         VALUES (?, ?, 'task_failed', 0, ?, ?)`
      ).run(
        task.instance_id,
        `task_failed:${taskId}:prep:${task.attempt}`,
        JSON.stringify({ task_id: taskId, slug: task.slug, error: message }),
        now
      );
    });
    throw err;
  }
}
