import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Database } from "bun:sqlite";
import type { ExecutorTransport } from "../transport/index.ts";
import { syncBrainWorktree } from "./merge.ts";
import type { ProjectRow } from "./prepare.ts";
import { gitRevParse, runGit, type WtRunnerOptions } from "./wt.ts";

export interface SyncUpstreamResult {
  outcome: "reset_promoted" | "merged" | "conflict";
  tipSha: string;
  message?: string;
}

/**
 * Upstream sync (v5.4 §5.3):
 * - Supports local-only base_branch ('main') and remote tracking ('origin/main')
 * - Uses content-tree equality (git diff --quiet) to detect PR-squashed promotes
 * - Otherwise merges inside a temporary detached worktree and flags integration_alert on conflict
 */
export async function syncUpstream(
  db: Database,
  transport: ExecutorTransport,
  projectId: string,
  opts?: { forceReset?: boolean }
): Promise<SyncUpstreamResult> {
  const project = db
    .query("SELECT * FROM projects WHERE project_id = ?")
    .get(projectId) as ProjectRow | null;
  if (!project) throw new Error(`Project not found: ${projectId}`);
  const runner: WtRunnerOptions = { transport, machine: project.machine_id };

  if (project.base_branch.includes("/")) {
    const remote = project.base_branch.split("/")[0]!;
    await runGit(runner, project.repo_path, ["fetch", remote]);
  }

  const baseSha = await gitRevParse(runner, project.repo_path, project.base_branch);
  const tipRef = project.integration_tip_sha ?? project.integration_branch;
  const treeEqual = (
    await runGit(runner, project.repo_path, ["diff", "--quiet", tipRef, project.base_branch])
  ).code === 0;

  if (opts?.forceReset || treeEqual) {
    await runGit(runner, project.repo_path, ["branch", "-f", project.integration_branch, baseSha]);
    db.query(
      "UPDATE projects SET integration_tip_sha = ?, integration_alert = NULL, integration_alert_at = NULL WHERE project_id = ?"
    ).run(baseSha, projectId);
    await syncBrainWorktree(db, runner, project, baseSha);
    return { outcome: "reset_promoted", tipSha: baseSha };
  }

  const tmp = mkdtempSync(join(tmpdir(), "nudge-sync-"));
  const tempWt = join(tmp, "wt");
  try {
    const add = await runGit(runner, project.repo_path, [
      "worktree",
      "add",
      tempWt,
      project.integration_branch,
    ]);
    if (add.code !== 0) throw new Error(`temp worktree add failed: ${add.stderr}`);

    const merge = await runGit(runner, tempWt, ["merge", "--no-edit", project.base_branch]);
    if (merge.code !== 0) {
      await runGit(runner, tempWt, ["merge", "--abort"]).catch(() => {});
      const now = Date.now();
      const msg = `sync_upstream 与 ${project.base_branch} 合并冲突: ${(merge.stderr || merge.stdout).slice(0, 500)}`;
      db.query(
        "UPDATE projects SET integration_alert = ?, integration_alert_at = ? WHERE project_id = ?"
      ).run(msg, now, projectId);
      return { outcome: "conflict", tipSha: await gitRevParse(runner, project.repo_path, project.integration_branch), message: msg };
    }

    const newTip = await gitRevParse(runner, tempWt, "HEAD");
    db.query(
      "UPDATE projects SET integration_tip_sha = ?, integration_alert = NULL, integration_alert_at = NULL WHERE project_id = ?"
    ).run(newTip, projectId);
    await syncBrainWorktree(db, runner, project, newTip);
    return { outcome: "merged", tipSha: newTip };
  } finally {
    await runGit(runner, project.repo_path, ["worktree", "remove", "--force", tempWt]).catch(() => {});
    rmSync(tmp, { recursive: true, force: true });
  }
}

export async function resolveIntegrationAlert(
  db: Database,
  transport: ExecutorTransport,
  projectId: string,
  action: "accept" | "reset"
): Promise<{ tipSha: string }> {
  const project = db
    .query("SELECT * FROM projects WHERE project_id = ?")
    .get(projectId) as ProjectRow | null;
  if (!project) throw new Error(`Project not found: ${projectId}`);
  const runner: WtRunnerOptions = { transport, machine: project.machine_id };

  let tipSha: string;
  if (action === "accept") {
    tipSha = await gitRevParse(runner, project.repo_path, project.integration_branch);
  } else {
    tipSha = project.integration_tip_sha ?? (await gitRevParse(runner, project.repo_path, project.base_branch));
    await runGit(runner, project.repo_path, ["branch", "-f", project.integration_branch, tipSha]);
  }
  db.query(
    "UPDATE projects SET integration_tip_sha = ?, integration_alert = NULL, integration_alert_at = NULL WHERE project_id = ?"
  ).run(tipSha, projectId);
  await syncBrainWorktree(db, runner, project, tipSha);
  return { tipSha };
}
