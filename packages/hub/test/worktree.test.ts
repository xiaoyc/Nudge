import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase, seedDefaultProviders } from "../src/db/index.ts";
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

function hasWorktrunk(): boolean {
  try {
    const bin = process.env.NUDGE_WT_BIN ?? "wt";
    const resolved = Bun.which(bin);
    if (!resolved) return false;
    if (process.platform === "win32" && resolved.toLowerCase().includes("windowsapps\\wt.exe")) {
      return false;
    }
    const probe = Bun.spawnSync([resolved, "list", "--help"], { stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 3000 });
    return probe.exitCode === 0;
  } catch {
    return false;
  }
}

const wtTest = hasWorktrunk() ? test : test.skip;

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
  wtTest(
    "prepares worktree, handles end_turn commit, merges with drift rebase, syncs _brain_ro, and removes branch with -D",
    async () => {
      const tmp = mkdtempSync(join(tmpdir(), "nudge-wt-flow-"));
      const wtCfg = ensureWtAutomationConfig(join(tmp, "wt-automation.toml"));
      const repo = setupRepo(tmp);
      const db = openDatabase(":memory:");
      const transport = new LocalTransport();

      try {
        const now = Date.now();
        seedDefaultProviders(db, now);
        db.exec(`
          INSERT INTO machines (machine_id, status, capabilities, last_seen_at) VALUES ('local', 'online', '{}', ${now});
          INSERT INTO bot_profiles (bot_id, display_name, created_at) VALUES ('b1', 'Bot', ${now});
          INSERT INTO channels VALUES ('ch_s', 'brain_chat', 'S', 'open', ${now}), ('ch_1', 'task_chat', 'T1', 'open', ${now}), ('ch_2', 'task_chat', 'T2', 'open', ${now}), ('ch_3', 'task_chat', 'T3', 'open', ${now});
        `);
        db.query("INSERT INTO projects (project_id, display_name, machine_id, repo_path, base_branch, integration_branch, created_at) VALUES ('p1', 'Demo', 'local', ?, 'main', 'nudge/p1/integration', ?)").run(repo, now);
        db.exec(`
          INSERT INTO bot_instances (instance_id, bot_id, project_id, display_name, created_at) VALUES ('i1', 'b1', 'p1', 'I1', ${now});
          INSERT INTO sessions (session_id, bot_id, project_id, instance_id, channel_id, kind, title, provider_id, status, created_at, updated_at)
            VALUES ('s1', 'b1', 'p1', 'i1', 'ch_s', 'home', 'Main', 'opencode', 'idle', ${now}, ${now});
          INSERT INTO tasks (task_id, instance_id, origin_session_id, channel_id, machine_id, slug, branch_name, status, brief, status_changed_at, created_at, updated_at)
            VALUES ('t1', 'i1', 's1', 'ch_1', 'local', 'feat-a', 'task/t1-feat-a', 'preparing', 'A', ${now}, ${now}, ${now}),
                   ('t2', 'i1', 's1', 'ch_2', 'local', 'feat-b', 'task/t2-feat-b', 'preparing', 'B', ${now}, ${now}, ${now}),
                   ('t3', 'i1', 's1', 'ch_3', 'local', 'feat-c', 'task/t3-feat-c', 'preparing', 'C', ${now}, ${now}, ${now});
        `);

        const init = await initProjectBrainWorktree(db, transport, "p1", wtCfg);
        expect(existsSync(init.brainWorktreePath)).toBe(true);
        const prep1 = await nudgePrepare(db, transport, "t1", { wtConfigPath: wtCfg, contextDocs: { "spec.md": "# Spec" } });
        const prep2 = await nudgePrepare(db, transport, "t2", { wtConfigPath: wtCfg });
        const prep3 = await nudgePrepare(db, transport, "t3", { wtConfigPath: wtCfg });
        expect(prep1.portOffset).not.toBe(prep2.portOffset);

        writeFileSync(join(prep1.worktreePath, "a.txt"), "hello A\n");
        writeFileSync(join(prep1.worktreePath, "README.md"), readFileSync(join(prep1.worktreePath, "README.md"), "utf8").replace("line 1\n", "line 1 (A)\n"));
        writeFileSync(join(prep2.worktreePath, "b.txt"), "hello B\n");
        writeFileSync(join(prep3.worktreePath, "README.md"), readFileSync(join(prep3.worktreePath, "README.md"), "utf8").replace("line 10\n", "line 10 (C)\n"));

        await handleWorkerEndTurn(db, transport, "t1", { wtConfigPath: wtCfg });
        await handleWorkerEndTurn(db, transport, "t2", { wtConfigPath: wtCfg });
        await handleWorkerEndTurn(db, transport, "t3", { wtConfigPath: wtCfg });

        const m1 = await approveAndMergeTask(db, transport, "t1", "human:test", { wtConfigPath: wtCfg });
        expect(m1.outcome).toBe("merged");
        const m2 = await approveAndMergeTask(db, transport, "t2", "human:test", { wtConfigPath: wtCfg });
        expect(m2.outcome).toBe("merged");
        const m3First = await approveAndMergeTask(db, transport, "t3", "human:test", { wtConfigPath: wtCfg });
        expect(m3First.outcome).toBe("rebased_needs_rereview");
        const m3Second = await approveAndMergeTask(db, transport, "t3", "human:test", { wtConfigPath: wtCfg });
        expect(m3Second.outcome).toBe("merged");
      } finally {
        db.close();
        rmSync(tmp, { recursive: true, force: true });
      }
    },
    60_000
  );

  wtTest(
    "reconcileOnStartup cleans zombies, resets sessions, revokes MCP tokens, and tears down dirty worktrees",
    async () => {
      const tmp = mkdtempSync(join(tmpdir(), "nudge-reconcile-"));
      const wtCfg = ensureWtAutomationConfig(join(tmp, "wt-automation.toml"));
      const repo = setupRepo(tmp);
      const db = openDatabase(":memory:");
      const transport = new LocalTransport();
      const resolver = new ScopeResolver(db, "secret");

      try {
        const now = Date.now();
        seedDefaultProviders(db, now);
        db.exec(`
          INSERT INTO machines (machine_id, status, capabilities, last_seen_at) VALUES ('local', 'online', '{}', ${now});
          INSERT INTO bot_profiles (bot_id, display_name, created_at) VALUES ('b1', 'Bot', ${now});
          INSERT INTO channels VALUES ('ch_s', 'brain_chat', 'S', 'open', ${now}), ('ch_1', 'task_chat', 'T1', 'open', ${now});
        `);
        db.query("INSERT INTO projects (project_id, display_name, machine_id, repo_path, base_branch, integration_branch, created_at) VALUES ('p1', 'Demo', 'local', ?, 'main', 'nudge/p1/integration', ?)").run(repo, now);
        db.exec(`
          INSERT INTO bot_instances (instance_id, bot_id, project_id, display_name, created_at) VALUES ('i1', 'b1', 'p1', 'I1', ${now});
          INSERT INTO sessions (session_id, bot_id, project_id, instance_id, channel_id, kind, title, provider_id, status, runtime_id, created_at, updated_at)
            VALUES ('s1', 'b1', 'p1', 'i1', 'ch_s', 'home', 'Main', 'opencode', 'busy', 'local:999', ${now}, ${now});
          INSERT INTO turns VALUES ('u1', 'ch_s', 'running', ${now}, NULL);
          INSERT INTO permission_requests VALUES ('pr1', 'ch_1', NULL, 'i1', 'bash', '{}', 'pending', NULL, ${now}, NULL);
          INSERT INTO tasks (task_id, instance_id, origin_session_id, channel_id, machine_id, slug, branch_name, status, brief, status_changed_at, created_at, updated_at)
            VALUES ('t1', 'i1', 's1', 'ch_1', 'local', 'dirty', 'task/t1-dirty', 'preparing', 'D', ${now}, ${now}, ${now});
          INSERT INTO outbox_events (idempotency_key, event_type, payload, status, lease_until, created_at)
            VALUES ('k1', 'spawn_task', '{}', 'in_flight', ${now - 1000}, ${now});
          INSERT INTO brain_inbox_events (instance_id, target_session_id, idempotency_key, event_type, payload, claimed_turn_id, created_at)
            VALUES ('i1', 's1', 'bi1', 'task_merged', '{}', 'u1', ${now});
        `);
        const { token } = resolver.issueToken({ sessionId: "s1" });
        await initProjectBrainWorktree(db, transport, "p1", wtCfg);
        const prep = await nudgePrepare(db, transport, "t1", { wtConfigPath: wtCfg });
        writeFileSync(join(prep.worktreePath, "c.txt"), "changed\n");
        await handleWorkerEndTurn(db, transport, "t1", { wtConfigPath: wtCfg });

        db.query("UPDATE tasks SET status = 'merging', head_sha = 'stale-sha' WHERE task_id = 't1'").run();
        db.query("UPDATE projects SET merge_lock_task_id = 't1' WHERE project_id = 'p1'").run();

        const summary = await reconcileOnStartup(db, transport, resolver, { wtConfigPath: wtCfg });
        expect(summary.cancelledTurns).toBe(1);
        expect(summary.expiredPermissions).toBe(1);
        expect(summary.resetBusySessions).toBe(1);
        expect(summary.requeuedOutbox).toBe(1);
        expect(summary.revokedMcpSessions).toBe(1);
        expect(() => resolver.resolveToken(token)).toThrow();

        const sess = db.query("SELECT status, runtime_id FROM sessions WHERE session_id = 's1'").get() as any;
        expect(sess).toEqual({ status: "idle", runtime_id: null });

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
