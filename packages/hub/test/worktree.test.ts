import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../src/db/index.ts";
import { ScopeResolver } from "../src/mcp/index.ts";
import { LocalTransport } from "../src/transport/index.ts";
import {
  approveAndMergeTask,
  ensureWtAutomationConfig,
  handleWorkerEndTurn,
  initProjectBrainWorktree,
  nudgePrepare,
  reconcileOnStartup,
  teardownTaskWorktree,
} from "../src/worktree/index.ts";

function setupRepo(tmp: string) {
  const repo = join(tmp, "repo");
  mkdirSync(join(repo, ".config"), { recursive: true });
  Bun.spawnSync(["git", "init", "-b", "main"], { cwd: repo });
  Bun.spawnSync(["git", "config", "user.name", "Test"], { cwd: repo });
  Bun.spawnSync(["git", "config", "user.email", "t@nudge.local"], { cwd: repo });
  writeFileSync(join(repo, ".gitignore"), ".env\n.nudge/\n");
  writeFileSync(join(repo, ".worktreeinclude"), ".env\n");
  writeFileSync(join(repo, ".config/wt.toml"), '[pre-start]\ncopy = "wt step copy-ignored"\n');
  writeFileSync(
    join(repo, "README.md"),
    Array.from({ length: 10 }, (_, i) => `line ${i + 1}`).join("\n") + "\n"
  );
  writeFileSync(join(repo, ".env"), "FOO=bar\n");
  Bun.spawnSync(["git", "add", "."], { cwd: repo });
  Bun.spawnSync(["git", "commit", "-m", "init"], { cwd: repo });
  return repo;
}

describe("Worktrunk orchestration, merge, cleanup, and 6-step reconcile", () => {
  test(
    "prepares worktree, handles end_turn commit, merges with drift rebase, syncs _brain_ro, and removes branch with -D",
    async () => {
      const tmp = mkdtempSync(join(tmpdir(), "nudge-wt-flow-"));
      const wtCfg = ensureWtAutomationConfig(join(tmp, "wt-automation.toml"));
      const repo = setupRepo(tmp);
      const db = openDatabase(":memory:");
      const transport = new LocalTransport();

      try {
        const now = Date.now();
        db.exec(`
          INSERT INTO machines (machine_id, status, capabilities, last_seen_at) VALUES ('local', 'online', '{}', ${now});
          INSERT INTO projects (project_id, display_name, machine_id, repo_path, base_branch, integration_branch, created_at)
            VALUES ('p1', 'Demo', 'local', '${repo}', 'main', 'nudge/p1/integration', ${now});
          INSERT INTO bot_profiles VALUES ('b1', 'Bot', ${now});
          INSERT INTO channels VALUES ('ch_b', 'brain_chat', 'B', 'open', ${now}), ('ch_1', 'task_chat', 'T1', 'open', ${now}), ('ch_2', 'task_chat', 'T2', 'open', ${now}), ('ch_3', 'task_chat', 'T3', 'open', ${now});
          INSERT INTO bot_instances (instance_id, bot_id, project_id, display_name, brain_cli, worker_cli, brain_channel_id, created_at)
            VALUES ('i1', 'b1', 'p1', 'I1', 'opencode acp', 'opencode acp', 'ch_b', ${now});
          INSERT INTO tasks (task_id, instance_id, channel_id, machine_id, slug, branch_name, status, brief, status_changed_at, created_at, updated_at)
            VALUES ('t1', 'i1', 'ch_1', 'local', 'feat-a', 'task/t1-feat-a', 'preparing', 'A', ${now}, ${now}, ${now}),
                   ('t2', 'i1', 'ch_2', 'local', 'feat-b', 'task/t2-feat-b', 'preparing', 'B', ${now}, ${now}, ${now}),
                   ('t3', 'i1', 'ch_3', 'local', 'feat-c', 'task/t3-feat-c', 'preparing', 'C', ${now}, ${now}, ${now});
        `);

        const init = await initProjectBrainWorktree(db, transport, "p1", wtCfg);
        expect(existsSync(init.brainWorktreePath)).toBe(true);
        expect(readFileSync(join(repo, ".git/info/exclude"), "utf8")).toContain(".nudge/");

        const prep1 = await nudgePrepare(db, transport, "t1", {
          wtConfigPath: wtCfg,
          contextDocs: { "spec.md": "# Spec" },
        });
        const prep2 = await nudgePrepare(db, transport, "t2", { wtConfigPath: wtCfg });
        const prep3 = await nudgePrepare(db, transport, "t3", { wtConfigPath: wtCfg });
        expect(prep1.portOffset).not.toBe(prep2.portOffset);
        expect(existsSync(join(prep1.worktreePath, ".env"))).toBe(true);
        expect(existsSync(join(prep1.worktreePath, ".nudge/context/spec.md"))).toBe(true);

        writeFileSync(join(prep1.worktreePath, "a.txt"), "hello A\n");
        const readmeA = readFileSync(join(prep1.worktreePath, "README.md"), "utf8").replace("line 1\n", "line 1 (A)\n");
        writeFileSync(join(prep1.worktreePath, "README.md"), readmeA);
        writeFileSync(join(prep2.worktreePath, "b.txt"), "hello B\n");
        const readmeC = readFileSync(join(prep3.worktreePath, "README.md"), "utf8").replace("line 10\n", "line 10 (C)\n");
        writeFileSync(join(prep3.worktreePath, "README.md"), readmeC);

        await handleWorkerEndTurn(db, transport, "t1", { wtConfigPath: wtCfg });
        await handleWorkerEndTurn(db, transport, "t2", { wtConfigPath: wtCfg });
        await handleWorkerEndTurn(db, transport, "t3", { wtConfigPath: wtCfg });

        // Merge t1 first
        const m1 = await approveAndMergeTask(db, transport, "t1", "human:test", { wtConfigPath: wtCfg });
        expect(m1.outcome).toBe("merged");
        if (m1.outcome === "merged") {
          expect(existsSync(join(init.brainWorktreePath, "a.txt"))).toBe(true);
        }
        // Verify task branch deleted by wt remove -D --foreground
        const ref1 = Bun.spawnSync(["git", "show-ref", "--verify", "--quiet", "refs/heads/task/t1-feat-a"], { cwd: repo });
        expect(ref1.exitCode).not.toBe(0);
        const t1Row = db.query("SELECT status, resources_released_at FROM tasks WHERE task_id = 't1'").get() as any;
        expect(t1Row.status).toBe("merged");
        expect(t1Row.resources_released_at).not.toBeNull();

        // t2 touched disjoint file (b.txt) -> smart tiered merge auto-rebases and merges in ONE click
        const m2 = await approveAndMergeTask(db, transport, "t2", "human:test", { wtConfigPath: wtCfg });
        expect(m2.outcome).toBe("merged");
        if (m2.outcome === "merged") {
          expect(m2.autoRebased).toBe(true);
        }
        expect(existsSync(join(init.brainWorktreePath, "b.txt"))).toBe(true);

        // t3 touched overlapping file (README.md, non-conflicting hunk) -> pauses for re-review
        const m3First = await approveAndMergeTask(db, transport, "t3", "human:test", { wtConfigPath: wtCfg });
        expect(m3First.outcome).toBe("rebased_needs_rereview");
        if (m3First.outcome === "rebased_needs_rereview") {
          expect(m3First.reason).toBe("overlapping_files");
          expect(m3First.overlappingFiles).toEqual(["README.md"]);
        }

        // Second approval merges t3 cleanly
        const m3Second = await approveAndMergeTask(db, transport, "t3", "human:test", { wtConfigPath: wtCfg });
        expect(m3Second.outcome).toBe("merged");
        expect(readFileSync(join(init.brainWorktreePath, "README.md"), "utf8")).toContain("line 10 (C)");

        // Check brain_inbox_events received all 3 task_merged entries
        const evCount = (db.query("SELECT COUNT(*) AS c FROM brain_inbox_events WHERE event_type = 'task_merged'").get() as { c: number }).c;
        expect(evCount).toBe(3);
      } finally {
        db.close();
        rmSync(tmp, { recursive: true, force: true });
      }
    },
    60_000
  );

  test(
    "reconcileOnStartup cleans zombies, revokes MCP tokens, refreshes SHA on merging rollback, and tears down dirty worktrees",
    async () => {
      const tmp = mkdtempSync(join(tmpdir(), "nudge-reconcile-"));
      const wtCfg = ensureWtAutomationConfig(join(tmp, "wt-automation.toml"));
      const repo = setupRepo(tmp);
      const db = openDatabase(":memory:");
      const transport = new LocalTransport();
      const resolver = new ScopeResolver(db, "secret");

      try {
        const now = Date.now();
        db.exec(`
          INSERT INTO machines (machine_id, status, capabilities, last_seen_at) VALUES ('local', 'online', '{}', ${now});
          INSERT INTO projects (project_id, display_name, machine_id, repo_path, base_branch, integration_branch, created_at)
            VALUES ('p1', 'Demo', 'local', '${repo}', 'main', 'nudge/p1/integration', ${now});
          INSERT INTO bot_profiles VALUES ('b1', 'Bot', ${now});
          INSERT INTO channels VALUES ('ch_b', 'brain_chat', 'B', 'open', ${now}), ('ch_1', 'task_chat', 'T1', 'open', ${now});
          INSERT INTO bot_instances (instance_id, bot_id, project_id, display_name, brain_cli, worker_cli, brain_channel_id, status, brain_runtime_id, created_at)
            VALUES ('i1', 'b1', 'p1', 'I1', 'opencode acp', 'opencode acp', 'ch_b', 'busy', 'local:999', ${now});
          INSERT INTO turns VALUES ('u1', 'ch_b', 'running', ${now}, NULL);
          INSERT INTO permission_requests VALUES ('pr1', 'ch_1', NULL, 'i1', 'bash', '{}', 'pending', NULL, ${now}, NULL);
          INSERT INTO tasks (task_id, instance_id, channel_id, machine_id, slug, branch_name, status, brief, status_changed_at, created_at, updated_at)
            VALUES ('t1', 'i1', 'ch_1', 'local', 'dirty', 'task/t1-dirty', 'preparing', 'D', ${now}, ${now}, ${now});
          INSERT INTO outbox_events (idempotency_key, event_type, payload, status, lease_until, created_at)
            VALUES ('k1', 'spawn_task', '{}', 'in_flight', ${now - 1000}, ${now});
          INSERT INTO brain_inbox_events (instance_id, idempotency_key, event_type, payload, claimed_turn_id, created_at)
            VALUES ('i1', 'bi1', 'task_merged', '{}', 'u1', ${now});
        `);
        const { token } = resolver.issueToken({ instanceId: "i1" });
        await initProjectBrainWorktree(db, transport, "p1", wtCfg);
        const prep = await nudgePrepare(db, transport, "t1", { wtConfigPath: wtCfg });
        writeFileSync(join(prep.worktreePath, "c.txt"), "changed\n");
        await handleWorkerEndTurn(db, transport, "t1", { wtConfigPath: wtCfg });

        // Simulate crash mid-merge before integration branch moved
        db.query("UPDATE tasks SET status = 'merging', head_sha = 'stale-sha' WHERE task_id = 't1'").run();
        db.query("UPDATE projects SET merge_lock_task_id = 't1' WHERE project_id = 'p1'").run();

        const summary = await reconcileOnStartup(db, transport, resolver, { wtConfigPath: wtCfg });
        expect(summary.cancelledTurns).toBe(1);
        expect(summary.expiredPermissions).toBe(1);
        expect(summary.requeuedOutbox).toBe(1);
        expect(summary.revokedMcpSessions).toBe(1);
        expect(() => resolver.resolveToken(token)).toThrow();

        const t1 = db.query("SELECT status, head_sha FROM tasks WHERE task_id = 't1'").get() as any;
        expect(t1.status).toBe("waiting_review");
        expect(t1.head_sha).not.toBe("stale-sha");

        const inst = db.query("SELECT status, brain_runtime_id FROM bot_instances WHERE instance_id = 'i1'").get() as any;
        expect(inst).toEqual({ status: "idle", brain_runtime_id: null });

        const bi = db.query("SELECT claimed_turn_id FROM brain_inbox_events WHERE idempotency_key = 'bi1'").get() as any;
        expect(bi.claimed_turn_id).toBeNull();

        // Dirty teardown via -f -D
        writeFileSync(join(prep.worktreePath, "untracked.txt"), "dirty");
        await teardownTaskWorktree(db, transport, "t1", { wtConfigPath: wtCfg, targetStatus: "cancelled" });
        const afterCancel = db.query("SELECT status, resources_released_at FROM tasks WHERE task_id = 't1'").get() as any;
        expect(afterCancel.status).toBe("cancelled");
        expect(afterCancel.resources_released_at).not.toBeNull();
      } finally {
        db.close();
        rmSync(tmp, { recursive: true, force: true });
      }
    },
    60_000
  );
});
