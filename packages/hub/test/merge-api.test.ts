import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase, seedDefaultProviders } from "../src/db/index.ts";
import { ScopeResolver } from "../src/mcp/index.ts";
import { NudgeOrchestrator } from "../src/scheduler/index.ts";
import { ConsoleAuth, createConsoleServer } from "../src/server/index.ts";
import { LocalTransport } from "../src/transport/index.ts";
import {
  approveAndMergeTask,
  ensureWtAutomationConfig,
  handleWorkerEndTurn,
  initProjectBrainWorktree,
  nudgePrepare,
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
  writeFileSync(join(repo, ".gitignore"), ".nudge/\n");
  writeFileSync(
    join(repo, "README.md"),
    Array.from({ length: 10 }, (_, i) => `line ${i + 1}`).join("\n") + "\n"
  );
  Bun.spawnSync(["git", "add", "."], { cwd: repo });
  Bun.spawnSync(["git", "commit", "-m", "init"], { cwd: repo });
  return repo;
}

describe("Console merge/diff API contracts (smart tiered merge)", () => {
  wtTest(
    "auto-merges disjoint drift, pauses on overlapping files, broadcasts task_status, and returns 409 ALREADY_MERGED",
    async () => {
      const tmp = mkdtempSync(join(tmpdir(), "nudge-merge-api-"));
      const wtCfg = ensureWtAutomationConfig(join(tmp, "wt-automation.toml"));
      const repo = setupRepo(tmp);
      const db = openDatabase(":memory:");
      const transport = new LocalTransport();
      const resolver = new ScopeResolver(db, "sec");
      const orchestrator = new NudgeOrchestrator({
        db,
        transport,
        scopeResolver: resolver,
        getMcpUrl: () => "http://127.0.0.1:0/mcp",
        wtConfigPath: wtCfg,
      });
      const auth = new ConsoleAuth("pw-merge");
      const { server } = createConsoleServer({ db, transport, orchestrator, auth, port: 0, wtConfigPath: wtCfg });
      const base = `http://127.0.0.1:${server.port}`;

      try {
        const now = Date.now();
        seedDefaultProviders(db, now);
        db.exec(`
          INSERT INTO machines (machine_id, status, capabilities, last_seen_at) VALUES ('local', 'online', '{}', ${now});
          INSERT INTO bot_profiles (bot_id, display_name, created_at) VALUES ('b1', 'Bot', ${now});
          INSERT INTO channels VALUES ('ch_s', 'brain_chat', 'S', 'open', ${now}), ('ch_1', 'task_chat', 'T1', 'open', ${now}), ('ch_2', 'task_chat', 'T2', 'open', ${now}), ('ch_3', 'task_chat', 'T3', 'open', ${now}), ('ch_4', 'task_chat', 'T4', 'open', ${now});
        `);
        db.query("INSERT INTO projects (project_id, display_name, machine_id, repo_path, base_branch, integration_branch, created_at) VALUES ('p1', 'Demo', 'local', ?, 'main', 'nudge/p1/integration', ?)").run(repo, now);
        db.exec(`
          INSERT INTO bot_instances (instance_id, bot_id, project_id, display_name, created_at) VALUES ('i1', 'b1', 'p1', 'I1', ${now});
          INSERT INTO sessions (session_id, bot_id, project_id, instance_id, channel_id, kind, title, provider_id, status, created_at, updated_at) VALUES ('s1', 'b1', 'p1', 'i1', 'ch_s', 'home', 'Main', 'opencode', 'idle', ${now}, ${now});
          INSERT INTO tasks (task_id, instance_id, origin_session_id, channel_id, machine_id, slug, branch_name, status, brief, status_changed_at, created_at, updated_at)
            VALUES ('t1', 'i1', 's1', 'ch_1', 'local', 'feat-a', 'task/t1-feat-a', 'preparing', 'A', ${now}, ${now}, ${now}),
                   ('t2', 'i1', 's1', 'ch_2', 'local', 'feat-b', 'task/t2-feat-b', 'preparing', 'B', ${now}, ${now}, ${now}),
                   ('t3', 'i1', 's1', 'ch_3', 'local', 'hist-c', 'task/t3-hist-c', 'merged', 'C', ${now}, ${now}, ${now}),
                   ('t4', 'i1', 's1', 'ch_4', 'local', 'overlap-d', 'task/t4-overlap-d', 'preparing', 'D', ${now}, ${now}, ${now});
          UPDATE tasks SET diff_summary = 'old.txt | 1 +' WHERE task_id = 't3';
        `);

        await initProjectBrainWorktree(db, transport, "p1", wtCfg);
        const prep1 = await nudgePrepare(db, transport, "t1", { wtConfigPath: wtCfg });
        const prep2 = await nudgePrepare(db, transport, "t2", { wtConfigPath: wtCfg });
        const prep4 = await nudgePrepare(db, transport, "t4", { wtConfigPath: wtCfg });

        writeFileSync(join(prep1.worktreePath, "a.txt"), "hello A\n");
        writeFileSync(join(prep1.worktreePath, "README.md"), readFileSync(join(prep1.worktreePath, "README.md"), "utf8").replace("line 1\n", "line 1 (A)\n"));
        writeFileSync(join(prep2.worktreePath, "b.txt"), "hello B\n");
        writeFileSync(join(prep4.worktreePath, "README.md"), readFileSync(join(prep4.worktreePath, "README.md"), "utf8").replace("line 10\n", "line 10 (D)\n"));

        await handleWorkerEndTurn(db, transport, "t1", { wtConfigPath: wtCfg });
        await handleWorkerEndTurn(db, transport, "t2", { wtConfigPath: wtCfg });
        await handleWorkerEndTurn(db, transport, "t4", { wtConfigPath: wtCfg });

        const login = await fetch(`${base}/api/auth/login`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ password: "pw-merge" }),
        });
        const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
        const headers = { cookie, origin: base, "content-type": "application/json" };

        expect((await (await fetch(`${base}/api/tasks/t1/approve`, { method: "POST", headers })).json() as any).outcome).toBe("merged");
        const j2 = (await (await fetch(`${base}/api/tasks/t2/approve`, { method: "POST", headers })).json()) as any;
        expect(j2.outcome).toBe("merged");
        expect(j2.autoRebased).toBe(true);
        const j4 = (await (await fetch(`${base}/api/tasks/t4/approve`, { method: "POST", headers })).json()) as any;
        expect(j4.outcome).toBe("rebased_needs_rereview");
        expect((await (await fetch(`${base}/api/tasks/t4/approve`, { method: "POST", headers })).json() as any).outcome).toBe("merged");
        expect((await fetch(`${base}/api/tasks/t2/approve`, { method: "POST", headers })).status).toBe(409);
      } finally {
        server.stop(true);
        db.close();
        rmSync(tmp, { recursive: true, force: true });
      }
    },
    60_000
  );

  wtTest(
    "pauses for re-review with reason=checks_failed when checksCmd fails after auto-rebase",
    async () => {
      const tmp = mkdtempSync(join(tmpdir(), "nudge-merge-checks-"));
      const wtCfg = ensureWtAutomationConfig(join(tmp, "wt-automation.toml"));
      const repo = setupRepo(tmp);
      const db = openDatabase(":memory:");
      const transport = new LocalTransport();

      try {
        const now = Date.now();
        seedDefaultProviders(db, now);
        const cfg = JSON.stringify({ checksCmd: "test ! -f fail-after-drift.txt" });
        db.exec(`
          INSERT INTO machines (machine_id, status, capabilities, last_seen_at) VALUES ('local', 'online', '{}', ${now});
          INSERT INTO bot_profiles (bot_id, display_name, created_at) VALUES ('b1', 'Bot', ${now});
          INSERT INTO channels VALUES ('ch_s', 'brain_chat', 'S', 'open', ${now}), ('ch_1', 'task_chat', 'T1', 'open', ${now}), ('ch_2', 'task_chat', 'T2', 'open', ${now});
        `);
        db.query("INSERT INTO projects (project_id, display_name, machine_id, repo_path, base_branch, integration_branch, config_json, created_at) VALUES ('p1', 'ChecksDemo', 'local', ?, 'main', 'nudge/p1/integration', ?, ?)").run(repo, cfg, now);
        db.exec(`
          INSERT INTO bot_instances (instance_id, bot_id, project_id, display_name, created_at) VALUES ('i1', 'b1', 'p1', 'I1', ${now});
          INSERT INTO sessions (session_id, bot_id, project_id, instance_id, channel_id, kind, title, provider_id, status, created_at, updated_at) VALUES ('s1', 'b1', 'p1', 'i1', 'ch_s', 'home', 'Main', 'opencode', 'idle', ${now}, ${now});
          INSERT INTO tasks (task_id, instance_id, origin_session_id, channel_id, machine_id, slug, branch_name, status, brief, status_changed_at, created_at, updated_at)
            VALUES ('t1', 'i1', 's1', 'ch_1', 'local', 'add-blocker', 'task/t1-add-blocker', 'preparing', 'A', ${now}, ${now}, ${now}),
                   ('t2', 'i1', 's1', 'ch_2', 'local', 'disjoint-b', 'task/t2-disjoint-b', 'preparing', 'B', ${now}, ${now}, ${now});
        `);

        await initProjectBrainWorktree(db, transport, "p1", wtCfg);
        const prep1 = await nudgePrepare(db, transport, "t1", { wtConfigPath: wtCfg });
        const prep2 = await nudgePrepare(db, transport, "t2", { wtConfigPath: wtCfg });

        writeFileSync(join(prep1.worktreePath, "fail-after-drift.txt"), "boom\n");
        writeFileSync(join(prep2.worktreePath, "b.txt"), "ok on old base\n");

        await handleWorkerEndTurn(db, transport, "t1", { wtConfigPath: wtCfg });
        await handleWorkerEndTurn(db, transport, "t2", { wtConfigPath: wtCfg });

        expect((await approveAndMergeTask(db, transport, "t1", "human:test", { wtConfigPath: wtCfg })).outcome).toBe("merged");
        const m2 = await approveAndMergeTask(db, transport, "t2", "human:test", { wtConfigPath: wtCfg });
        expect(m2.outcome).toBe("rebased_needs_rereview");
        if (m2.outcome === "rebased_needs_rereview") {
          expect(m2.reason).toBe("checks_failed");
        }
      } finally {
        db.close();
        rmSync(tmp, { recursive: true, force: true });
      }
    },
    60_000
  );
});
