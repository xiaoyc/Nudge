import { existsSync } from "node:fs";
import type { Database } from "bun:sqlite";
import type { TaskRow } from "@nudge/shared";
import { withImmediateTransaction } from "../db/index.ts";
import type { ExecutorTransport } from "../transport/index.ts";
import { cleanNudgeDir, type ProjectRow } from "./prepare.ts";
import { gitRevParse, runGit, runWt, type WtRunnerOptions } from "./wt.ts";

function loadTaskAndProject(db: Database, taskId: string): { task: TaskRow; project: ProjectRow } {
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
  return { task, project };
}

function parseProjectConfig(configJson: string): { checksCmd?: string; autoCommit?: boolean } {
  try {
    return JSON.parse(configJson || "{}") as { checksCmd?: string; autoCommit?: boolean };
  } catch {
    return {};
  }
}

/**
 * Syncs shared _brain_ro detached worktree with index.lock backoff retry (v5.4 §5.3 Step 5).
 */
export async function syncBrainWorktree(
  db: Database,
  runner: WtRunnerOptions,
  project: ProjectRow,
  targetSha: string
): Promise<void> {
  const brainPath = project.brain_worktree_path;
  if (!brainPath || !existsSync(brainPath)) return;

  const statusRes = await runGit(runner, brainPath, ["status", "--porcelain"]);
  if (statusRes.code === 0 && statusRes.stdout.trim().length > 0) {
    db.query(
      "INSERT INTO audit_log (actor, action, ref_type, ref_id, detail, created_at) VALUES ('hub', 'brain_ro_dirty_reset', 'project', ?, ?, ?)"
    ).run(project.project_id, JSON.stringify({ dirty: statusRes.stdout.trim().slice(0, 1000) }), Date.now());
  }

  for (let attempt = 0; attempt < 5; attempt++) {
    const r1 = await runGit(runner, brainPath, ["reset", "--hard", targetSha]);
    if (r1.code === 0) {
      await runGit(runner, brainPath, ["clean", "-fd"]);
      return;
    }
    if ((r1.stderr || "").includes("index.lock") && attempt < 4) {
      await Bun.sleep(100);
      continue;
    }
    throw new Error(`Failed to sync _brain_ro (${r1.code}): ${r1.stderr}`);
  }
}

/**
 * Subagent end_turn commit contract (v5.4 §5.3):
 * Archives uncommitted changes with wt step commit --yes, runs optional checks,
 * writes head_sha & diff_summary, and transitions to waiting_review.
 */
export async function handleWorkerEndTurn(
  db: Database,
  transport: ExecutorTransport,
  taskId: string,
  opts?: { wtConfigPath?: string }
): Promise<{ status: "waiting_review"; headSha: string; diffSummary: string }> {
  const { task, project } = loadTaskAndProject(db, taskId);
  if (!task.worktree_path || !existsSync(task.worktree_path)) {
    throw new Error(`Task worktree missing for ${taskId}`);
  }
  const runner: WtRunnerOptions = {
    transport,
    machine: project.machine_id,
    configPath: opts?.wtConfigPath,
  };
  const cfg = parseProjectConfig(project.config_json);

  const dirty = await runGit(runner, task.worktree_path, ["status", "--porcelain"]);
  if (dirty.code === 0 && dirty.stdout.trim().length > 0 && cfg.autoCommit !== false) {
    const commitRes = await runWt(runner, task.worktree_path, ["step", "commit", "--yes"]);
    if (commitRes.code !== 0) {
      throw new Error(`wt step commit failed (${commitRes.code}): ${commitRes.stderr || commitRes.stdout}`);
    }
  }

  const headSha = await gitRevParse(runner, task.worktree_path, "HEAD");
  const baseRef = task.base_sha ?? project.integration_branch;
  const statRes = await runGit(runner, project.repo_path, ["diff", "--stat", `${baseRef}..${headSha}`]);
  const diffSummary = statRes.code === 0 ? statRes.stdout.trim() : "";

  let checksResult: string | null = null;
  if (cfg.checksCmd) {
    const checkRes = await transport.exec(project.machine_id, ["sh", "-c", cfg.checksCmd], {
      cwd: task.worktree_path,
      timeoutMs: 180_000,
    });
    checksResult = JSON.stringify({
      passed: checkRes.code === 0,
      code: checkRes.code,
      output: (checkRes.stdout + checkRes.stderr).slice(0, 4000),
    });
  }

  const now = Date.now();
  db.query(
    `UPDATE tasks SET
      status = 'waiting_review',
      head_sha = ?,
      diff_summary = ?,
      checks_result = COALESCE(?, checks_result),
      runtime_id = NULL,
      stall_alert_at = NULL,
      status_changed_at = ?,
      updated_at = ?
     WHERE task_id = ?`
  ).run(headSha, diffSummary, checksResult, now, now, taskId);

  return { status: "waiting_review", headSha, diffSummary };
}

export async function getTaskRealDiff(
  transport: ExecutorTransport,
  project: ProjectRow,
  task: TaskRow
): Promise<{ baseSha: string; headSha: string; stat: string; diff: string }> {
  const runner: WtRunnerOptions = { transport, machine: project.machine_id };
  const baseSha = task.base_sha ?? (await gitRevParse(runner, project.repo_path, project.integration_branch));
  const headSha = task.head_sha ?? (await gitRevParse(runner, project.repo_path, task.branch_name));
  const [statRes, diffRes] = await Promise.all([
    runGit(runner, project.repo_path, ["diff", "--stat", `${baseSha}..${headSha}`]),
    runGit(runner, project.repo_path, ["diff", `${baseSha}..${headSha}`]),
  ]);
  return {
    baseSha,
    headSha,
    stat: statRes.stdout,
    diff: diffRes.stdout,
  };
}

export type ApproveMergeResult =
  | { outcome: "merged"; mergedSha: string }
  | { outcome: "rebased_needs_rereview"; baseSha: string; headSha: string }
  | { outcome: "conflict"; message: string };

/**
 * 6-step Worktrunk merge flow (v5.4 §5.3 & §5.4):
 * - Atomic project-level merge lock
 * - Drift check + wt step rebase (re-review on drift, conflict -> merge_conflict)
 * - wt merge --no-remove (with --no-hooks if base unchanged and checks already passed)
 * - Atomic SQLite ledger commit (merged_sha, integration_tip_sha, brain_inbox_events)
 * - _brain_ro fast-forward sync with index.lock backoff
 * - wt remove -D --foreground + resources_released_at
 */
export async function approveAndMergeTask(
  db: Database,
  transport: ExecutorTransport,
  taskId: string,
  actor = "human:console",
  opts?: { wtConfigPath?: string }
): Promise<ApproveMergeResult> {
  const { task, project } = loadTaskAndProject(db, taskId);
  if (task.status !== "waiting_review") {
    throw new Error(`Task ${taskId} is not in waiting_review (current: ${task.status})`);
  }
  const runner: WtRunnerOptions = {
    transport,
    machine: project.machine_id,
    configPath: opts?.wtConfigPath,
  };

  // Step 1: acquire project-level merge lock atomically
  const locked = withImmediateTransaction(db, () => {
    const res = db
      .query(
        "UPDATE projects SET merge_lock_task_id = ? WHERE project_id = ? AND merge_lock_task_id IS NULL"
      )
      .run(taskId, project.project_id);
    if (res.changes !== 1) return false;
    const now = Date.now();
    db.query(
      "UPDATE tasks SET status = 'merging', stall_alert_at = NULL, status_changed_at = ?, updated_at = ? WHERE task_id = ?"
    ).run(now, now, taskId);
    return true;
  });
  if (!locked) {
    throw new Error(`Project ${project.project_id} merge lock is busy`);
  }

  const releaseLock = () => {
    db.query(
      "UPDATE projects SET merge_lock_task_id = NULL WHERE project_id = ? AND merge_lock_task_id = ?"
    ).run(project.project_id, taskId);
  };

  try {
    // Step 2: check integration branch drift
    const actualTip = await gitRevParse(runner, project.repo_path, project.integration_branch);
    if (task.base_sha && task.base_sha !== actualTip) {
      if (!task.worktree_path || !existsSync(task.worktree_path)) {
        throw new Error(`Task worktree missing for rebase: ${task.worktree_path}`);
      }
      const rebaseRes = await runWt(runner, task.worktree_path, [
        "step",
        "rebase",
        project.integration_branch,
        "--yes",
      ]);
      if (rebaseRes.code !== 0) {
        const now = Date.now();
        const msg = (rebaseRes.stderr || rebaseRes.stdout).slice(0, 2000);
        withImmediateTransaction(db, () => {
          db.query(
            "UPDATE tasks SET status = 'merge_conflict', error_message = ?, status_changed_at = ?, updated_at = ? WHERE task_id = ?"
          ).run(msg, now, now, taskId);
          releaseLock();
        });
        return { outcome: "conflict", message: msg };
      }

      const newHead = await gitRevParse(runner, task.worktree_path, "HEAD");
      const now = Date.now();
      withImmediateTransaction(db, () => {
        db.query(
          "UPDATE tasks SET status = 'waiting_review', base_sha = ?, head_sha = ?, error_message = '基线已变化，已自动 rebase，请复审', status_changed_at = ?, updated_at = ? WHERE task_id = ?"
        ).run(actualTip, newHead, now, now, taskId);
        releaseLock();
      });
      return { outcome: "rebased_needs_rereview", baseSha: actualTip, headSha: newHead };
    }

    // Step 3: wt merge --no-remove (skip duplicate hooks when base unchanged and checks passed)
    let checksPassed = false;
    if (task.checks_result) {
      try {
        checksPassed = Boolean(JSON.parse(task.checks_result)?.passed);
      } catch {
        checksPassed = false;
      }
    }
    const mergeArgs = [
      "merge",
      project.integration_branch,
      "--branch",
      task.branch_name,
      "--yes",
      "--no-remove",
    ];
    if (checksPassed || !parseProjectConfig(project.config_json).checksCmd) {
      mergeArgs.push("--no-hooks");
    }

    const mergeRes = await runWt(runner, project.repo_path, mergeArgs);
    if (mergeRes.code !== 0) {
      throw new Error(`wt merge failed (${mergeRes.code}): ${mergeRes.stderr || mergeRes.stdout}`);
    }

    // Step 4: atomic ledger commit
    const mergedSha = await gitRevParse(runner, project.repo_path, project.integration_branch);
    const now = Date.now();
    withImmediateTransaction(db, () => {
      db.query(
        "UPDATE tasks SET status = 'merged', merged_sha = ?, head_sha = ?, error_message = NULL, stall_alert_at = NULL, status_changed_at = ?, updated_at = ? WHERE task_id = ?"
      ).run(mergedSha, mergedSha, now, now, taskId);
      db.query(
        "UPDATE projects SET integration_tip_sha = ?, merge_lock_task_id = NULL WHERE project_id = ?"
      ).run(mergedSha, project.project_id);
      db.query(
        `INSERT OR IGNORE INTO brain_inbox_events (instance_id, idempotency_key, event_type, urgent, payload, created_at)
         VALUES (?, ?, 'task_merged', 0, ?, ?)`
      ).run(
        task.instance_id,
        `task_merged:${taskId}:${mergedSha}`,
        JSON.stringify({ task_id: taskId, slug: task.slug, merged_sha: mergedSha }),
        now
      );
      db.query(
        "INSERT INTO audit_log (actor, action, ref_type, ref_id, detail, created_at) VALUES (?, 'approve_merge', 'task', ?, ?, ?)"
      ).run(actor, taskId, JSON.stringify({ mergedSha }), now);
    });

    // Step 5: sync _brain_ro
    await syncBrainWorktree(db, runner, project, mergedSha);

    // Step 6: two-stage safe cleanup with wt remove -D --foreground
    if (task.worktree_path) cleanNudgeDir(task.worktree_path);
    const rmRes = await runWt(runner, project.repo_path, [
      "remove",
      "-D",
      "--foreground",
      task.branch_name,
      "--yes",
    ]);
    if (rmRes.code === 0) {
      db.query("UPDATE tasks SET resources_released_at = ?, updated_at = ? WHERE task_id = ?").run(
        Date.now(),
        Date.now(),
        taskId
      );
    }

    return { outcome: "merged", mergedSha };
  } catch (err) {
    const now = Date.now();
    const message = err instanceof Error ? err.message : String(err);
    withImmediateTransaction(db, () => {
      db.query(
        "UPDATE tasks SET status = 'waiting_review', error_message = ?, status_changed_at = ?, updated_at = ? WHERE task_id = ? AND status = 'merging'"
      ).run(message, now, now, taskId);
      releaseLock();
    });
    throw err;
  }
}

export async function teardownTaskWorktree(
  db: Database,
  transport: ExecutorTransport,
  taskId: string,
  opts?: { wtConfigPath?: string; targetStatus?: "cancelled" | "failed" }
): Promise<void> {
  const { task, project } = loadTaskAndProject(db, taskId);
  const runner: WtRunnerOptions = {
    transport,
    machine: project.machine_id,
    configPath: opts?.wtConfigPath,
  };

  if (task.worktree_path && existsSync(task.worktree_path)) {
    cleanNudgeDir(task.worktree_path);
  }
  const rmRes = await runWt(runner, project.repo_path, [
    "remove",
    "-f",
    "-D",
    "--foreground",
    task.branch_name,
    "--yes",
  ]);
  const now = Date.now();
  const nextStatus = opts?.targetStatus ?? "cancelled";
  const releasedAt = rmRes.code === 0 || !task.worktree_path || !existsSync(task.worktree_path) ? now : null;

  withImmediateTransaction(db, () => {
    db.query(
      `UPDATE tasks SET
        status = ?,
        runtime_id = NULL,
        resources_released_at = COALESCE(?, resources_released_at),
        stall_alert_at = NULL,
        status_changed_at = ?,
        updated_at = ?
       WHERE task_id = ?`
    ).run(nextStatus, releasedAt, now, now, taskId);
    if (nextStatus === "cancelled") {
      db.query(
        `INSERT OR IGNORE INTO brain_inbox_events (instance_id, idempotency_key, event_type, urgent, payload, created_at)
         VALUES (?, ?, 'task_cancelled', 0, ?, ?)`
      ).run(
        task.instance_id,
        `task_cancelled:${taskId}`,
        JSON.stringify({ task_id: taskId, slug: task.slug, reason: task.error_message }),
        now
      );
    }
  });
}

export async function promoteProject(
  db: Database,
  transport: ExecutorTransport,
  projectId: string,
  actor = "human:console",
  opts?: { mode?: "pr" | "ff-only" }
): Promise<{ promotedSha: string; mode: string; output: string }> {
  const project = db
    .query("SELECT * FROM projects WHERE project_id = ?")
    .get(projectId) as ProjectRow | null;
  if (!project) throw new Error(`Project not found: ${projectId}`);
  const runner: WtRunnerOptions = { transport, machine: project.machine_id };
  const tipSha = await gitRevParse(runner, project.repo_path, project.integration_branch);
  const mode = opts?.mode ?? "pr";

  let output = "";
  if (mode === "ff-only") {
    const clean = await runGit(runner, project.repo_path, ["status", "--porcelain"]);
    if (clean.stdout.trim()) throw new Error("Main working tree is dirty; cannot ff-only promote");
    const ff = await runGit(runner, project.repo_path, ["merge", "--ff-only", project.integration_branch]);
    if (ff.code !== 0) throw new Error(`git merge --ff-only failed: ${ff.stderr}`);
    output = ff.stdout.trim();
  } else {
    const push = await runGit(runner, project.repo_path, ["push", "-u", "origin", project.integration_branch]);
    if (push.code !== 0) throw new Error(`git push failed: ${push.stderr}`);
    const pr = await transport.exec(
      project.machine_id,
      [
        "gh",
        "pr",
        "create",
        "--head",
        project.integration_branch,
        "--title",
        `Promote ${project.display_name} (${tipSha.slice(0, 7)})`,
        "--body",
        `Promoted from Nudge integration branch \`${project.integration_branch}\` @ \`${tipSha}\`.`,
      ],
      { cwd: project.repo_path }
    );
    output = (pr.stdout + pr.stderr).trim();
  }

  const now = Date.now();
  withImmediateTransaction(db, () => {
    db.query("UPDATE projects SET last_promoted_sha = ? WHERE project_id = ?").run(tipSha, projectId);
    db.query(
      "INSERT INTO audit_log (actor, action, ref_type, ref_id, detail, created_at) VALUES (?, 'promote', 'project', ?, ?, ?)"
    ).run(actor, projectId, JSON.stringify({ promotedSha: tipSha, mode }), now);
  });

  return { promotedSha: tipSha, mode, output };
}
