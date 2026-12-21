import { existsSync } from "node:fs";
import type { Database } from "bun:sqlite";
import type { TaskRow } from "@nudge/shared";
import { withImmediateTransaction } from "../db/index.ts";
import type { ScopeResolver } from "../mcp/index.ts";
import type { ExecutorTransport } from "../transport/index.ts";
import { initProjectBrainWorktree, type ProjectRow } from "./prepare.ts";
import { teardownTaskWorktree } from "./merge.ts";
import { findWorktreePathByBranch, gitRevParse, listWorktrees, runGit, type WtRunnerOptions } from "./wt.ts";

export interface ReconcileSummary {
  cancelledTurns: number;
  expiredPermissions: number;
  resetBusySessions: number;
  reconciledTasks: number;
  recoveredMergedTasks: number;
  requeuedOutbox: number;
  revokedMcpSessions: number;
}

/**
 * 6-step Hub startup reconciliation (v5.4 §6.3):
 * 1) Clean zombie running turns, pending permissions, busy instances (keep blocked_on_ticket)
 * 2) Heal _brain_ro, reconcile preparing/running/cancelling/merging tasks (refresh base/head SHA on merging rollback)
 * 3) Requeue expired in_flight outbox_events
 * 4) Clear stale claimed_turn_id on unconsumed brain_inbox_events
 * 5) Revoke all active mcp_sessions
 * 6) Surface unrecoverable tasks as failed in Inbox
 */
export async function reconcileOnStartup(
  db: Database,
  transport: ExecutorTransport,
  scopeResolver: ScopeResolver,
  opts?: { wtConfigPath?: string }
): Promise<ReconcileSummary> {
  const now = Date.now();
  const summary: ReconcileSummary = {
    cancelledTurns: 0,
    expiredPermissions: 0,
    resetBusySessions: 0,
    reconciledTasks: 0,
    recoveredMergedTasks: 0,
    requeuedOutbox: 0,
    revokedMcpSessions: 0,
  };

  // Step 1: clean zombie runtime states (stdio pipes cannot survive Hub restart)
  withImmediateTransaction(db, () => {
    summary.cancelledTurns = db
      .query("UPDATE turns SET status = 'cancelled', ended_at = ? WHERE status = 'running'")
      .run(now).changes;
    summary.expiredPermissions = db
      .query("UPDATE permission_requests SET status = 'expired', decided_at = ? WHERE status = 'pending'")
      .run(now).changes;
    summary.resetBusySessions = db
      .query("UPDATE sessions SET status = 'idle', runtime_id = NULL WHERE status = 'busy' OR runtime_id IS NOT NULL")
      .run().changes;
    db.query("UPDATE tasks SET runtime_id = NULL WHERE runtime_id IS NOT NULL").run();
  });

  // Step 2: heal _brain_ro and reconcile tasks
  const projects = db.query("SELECT * FROM projects").all() as ProjectRow[];
  const projectMap = new Map(projects.map((p) => [p.project_id, p]));
  for (const project of projects) {
    if (existsSync(project.repo_path)) {
      await initProjectBrainWorktree(db, transport, project.project_id, opts?.wtConfigPath).catch(() => {});
    }
  }

  const activeTasks = db
    .query("SELECT * FROM tasks WHERE status IN ('preparing', 'running', 'cancelling', 'merging')")
    .all() as TaskRow[];

  for (const task of activeTasks) {
    summary.reconciledTasks++;
    const inst = db
      .query("SELECT project_id FROM bot_instances WHERE instance_id = ?")
      .get(task.instance_id) as { project_id: string } | null;
    const project = inst ? projectMap.get(inst.project_id) : undefined;
    if (!project || !existsSync(project.repo_path)) {
      db.query(
        "UPDATE tasks SET status = 'failed', error_message = '项目仓库不存在，无法对账恢复', status_changed_at = ?, updated_at = ? WHERE task_id = ?"
      ).run(now, now, task.task_id);
      continue;
    }

    const runner: WtRunnerOptions = {
      transport,
      machine: project.machine_id,
      configPath: opts?.wtConfigPath,
    };

    if (task.status === "merging") {
      const actualTip = await gitRevParse(runner, project.repo_path, project.integration_branch);
      if (project.integration_tip_sha && actualTip === project.integration_tip_sha) {
        // Not yet fast-forwarded: abort stale rebase and REFRESH base_sha/head_sha (v5.4 P1-01)
        if (task.worktree_path && existsSync(task.worktree_path)) {
          await runGit(runner, task.worktree_path, ["rebase", "--abort"]).catch(() => {});
        }
        const headSha = await gitRevParse(runner, project.repo_path, task.branch_name).catch(
          () => task.head_sha
        );
        const mbRes = await runGit(runner, project.repo_path, [
          "merge-base",
          project.integration_branch,
          task.branch_name,
        ]);
        const baseSha = mbRes.code === 0 ? mbRes.stdout.trim() : task.base_sha;
        db.query(
          "UPDATE tasks SET status = 'waiting_review', base_sha = ?, head_sha = ?, error_message = 'Hub 重启，合并已中断并退回复审', status_changed_at = ?, updated_at = ? WHERE task_id = ?"
        ).run(baseSha, headSha, now, now, task.task_id);
      } else {
        // Integration branch advanced under exclusive lock: check tree equality
        const diffRes = await runGit(runner, project.repo_path, [
          "diff",
          "--quiet",
          task.branch_name,
          project.integration_branch,
        ]);
        if (diffRes.code === 0) {
          summary.recoveredMergedTasks++;
          withImmediateTransaction(db, () => {
            db.query(
              "UPDATE tasks SET status = 'merged', merged_sha = ?, head_sha = ?, status_changed_at = ?, updated_at = ? WHERE task_id = ?"
            ).run(actualTip, actualTip, now, now, task.task_id);
            db.query("UPDATE projects SET integration_tip_sha = ? WHERE project_id = ?").run(
              actualTip,
              project.project_id
            );
            db.query(
              `INSERT OR IGNORE INTO brain_inbox_events (instance_id, target_session_id, idempotency_key, event_type, urgent, payload, created_at)
               VALUES (?, COALESCE(?, (SELECT session_id FROM sessions WHERE instance_id = ? AND kind = 'home' LIMIT 1)), ?, 'task_merged', 0, ?, ?)`
            ).run(
              task.instance_id,
              task.origin_session_id ?? null,
              task.instance_id,
              `task_merged:${task.task_id}:${actualTip}`,
              JSON.stringify({ task_id: task.task_id, slug: task.slug, merged_sha: actualTip }),
              now
            );
          });
          await teardownTaskWorktree(db, transport, task.task_id, {
            wtConfigPath: opts?.wtConfigPath,
            targetStatus: "cancelled",
          }).catch(() => {});
          // Keep status='merged' after worktree removal
          db.query("UPDATE tasks SET status = 'merged', merged_sha = ? WHERE task_id = ?").run(
            actualTip,
            task.task_id
          );
        } else {
          db.query(
            "UPDATE projects SET integration_alert = ?, integration_alert_at = ? WHERE project_id = ?"
          ).run(
            `合并对账异常：集成分支已前进至 ${actualTip.slice(0, 7)}，但内容树与 ${task.branch_name} 不一致`,
            now,
            project.project_id
          );
          db.query(
            "UPDATE tasks SET status = 'waiting_review', error_message = '合并对账发现集成分支异常，请检查', status_changed_at = ?, updated_at = ? WHERE task_id = ?"
          ).run(now, now, task.task_id);
        }
      }
      continue;
    }

    if (task.status === "cancelling") {
      await teardownTaskWorktree(db, transport, task.task_id, {
        wtConfigPath: opts?.wtConfigPath,
        targetStatus: "cancelled",
      });
      continue;
    }

    if (task.status === "preparing") {
      const items = await listWorktrees(runner, project.repo_path).catch(() => []);
      const wtPath = findWorktreePathByBranch(items, task.branch_name);
      if (wtPath && existsSync(wtPath)) {
        db.query(
          "UPDATE tasks SET status = 'queued', resume_mode = 'prepare', worktree_path = ?, status_changed_at = ?, updated_at = ? WHERE task_id = ?"
        ).run(wtPath, now, now, task.task_id);
      } else {
        db.query(
          "UPDATE tasks SET status = 'failed', error_message = 'Hub 重启，准备阶段 worktree 未完成', resources_released_at = ?, status_changed_at = ?, updated_at = ? WHERE task_id = ?"
        ).run(now, now, now, task.task_id);
      }
      continue;
    }

    if (task.status === "running") {
      if (task.cli_session_id && task.worktree_path && existsSync(task.worktree_path)) {
        db.query(
          "UPDATE tasks SET status = 'queued', resume_mode = 'resume', status_changed_at = ?, updated_at = ? WHERE task_id = ?"
        ).run(now, now, task.task_id);
      } else {
        db.query(
          "UPDATE tasks SET status = 'failed', error_message = 'Hub 重启，运行态任务无可用会话存档', status_changed_at = ?, updated_at = ? WHERE task_id = ?"
        ).run(now, now, task.task_id);
      }
    }
  }

  db.query("UPDATE projects SET merge_lock_task_id = NULL WHERE merge_lock_task_id IS NOT NULL").run();

  // Step 3: reset expired in_flight outbox_events
  summary.requeuedOutbox = db
    .query(
      "UPDATE outbox_events SET status = 'pending', lease_until = NULL WHERE status = 'in_flight' AND (lease_until IS NULL OR lease_until < ?)"
    )
    .run(now).changes;

  // Step 4: clear stale claimed_turn_id on unconsumed brain_inbox_events
  db.query(
    "UPDATE brain_inbox_events SET claimed_turn_id = NULL WHERE consumed_at IS NULL AND claimed_turn_id IS NOT NULL"
  ).run();

  // Step 5: revoke all legacy mcp_sessions
  const beforeRevoke = db
    .query("SELECT COUNT(*) AS c FROM mcp_sessions WHERE revoked_at IS NULL")
    .get() as { c: number };
  scopeResolver.revokeAllTokens();
  summary.revokedMcpSessions = beforeRevoke.c;

  return summary;
}
