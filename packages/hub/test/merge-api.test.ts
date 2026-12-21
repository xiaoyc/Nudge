import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../src/db/index.ts";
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
  test(
    "auto-merges disjoint drift in one click, pauses on overlapping files, broadcasts task_status, keeps diff readable, and returns 409 ALREADY_MERGED",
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
      const { server } = createConsoleServer({
        db,
        transport,
        orchestrator,
        auth,
        port: 0,
        wtConfigPath: wtCfg,
      });
      const base = `http://127.0.0.1:${server.port}`;

      try {
        const now = Date.now();
        db.exec(`
          INSERT INTO machines (machine_id, status, capabilities, last_seen_at) VALUES ('local', 'online', '{}', ${now});
          INSERT INTO projects (project_id, display_name, machine_id, repo_path, base_branch, integration_branch, created_at)
            VALUES ('p1', 'Demo', 'local', '${repo}', 'main', 'nudge/p1/integration', ${now});
          INSERT INTO bot_profiles VALUES ('b1', 'Bot', ${now});
          INSERT INTO channels VALUES
            ('ch_b', 'brain_chat', 'B', 'open', ${now}),
            ('ch_1', 'task_chat', 'T1', 'open', ${now}),
            ('ch_2', 'task_chat', 'T2', 'open', ${now}),
            ('ch_3', 'task_chat', 'T3', 'open', ${now}),
            ('ch_4', 'task_chat', 'T4', 'open', ${now});
          INSERT INTO bot_instances (instance_id, bot_id, project_id, display_name, brain_cli, worker_cli, brain_channel_id, created_at)
            VALUES ('i1', 'b1', 'p1', 'I1', 'opencode acp', 'opencode acp', 'ch_b', ${now});
          INSERT INTO tasks (task_id, instance_id, channel_id, machine_id, slug, branch_name, status, brief, status_changed_at, created_at, updated_at)
            VALUES
              ('t1', 'i1', 'ch_1', 'local', 'feat-a', 'task/t1-feat-a', 'preparing', 'A', ${now}, ${now}, ${now}),
              ('t2', 'i1', 'ch_2', 'local', 'feat-b', 'task/t2-feat-b', 'preparing', 'B', ${now}, ${now}, ${now}),
              ('t3', 'i1', 'ch_3', 'local', 'hist-c', 'task/t3-hist-c', 'merged', 'C', ${now}, ${now}, ${now}),
              ('t4', 'i1', 'ch_4', 'local', 'overlap-d', 'task/t4-overlap-d', 'preparing', 'D', ${now}, ${now}, ${now});
          UPDATE tasks SET diff_summary = 'old.txt | 1 +' WHERE task_id = 't3';
        `);

        await initProjectBrainWorktree(db, transport, "p1", wtCfg);
        const prep1 = await nudgePrepare(db, transport, "t1", { wtConfigPath: wtCfg });
        const prep2 = await nudgePrepare(db, transport, "t2", { wtConfigPath: wtCfg });
        const prep4 = await nudgePrepare(db, transport, "t4", { wtConfigPath: wtCfg });

        writeFileSync(join(prep1.worktreePath, "a.txt"), "hello A\n");
        const readmeA = readFileSync(join(prep1.worktreePath, "README.md"), "utf8").replace("line 1\n", "line 1 (A)\n");
        writeFileSync(join(prep1.worktreePath, "README.md"), readmeA);

        writeFileSync(join(prep2.worktreePath, "b.txt"), "hello B\n");

        const readmeD = readFileSync(join(prep4.worktreePath, "README.md"), "utf8").replace("line 10\n", "line 10 (D)\n");
        writeFileSync(join(prep4.worktreePath, "README.md"), readmeD);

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

        const wsEvents: Array<{ type: string; taskId?: string; status?: string }> = [];
        const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws`, {
          headers: { cookie },
        } as any);
        await new Promise<void>((resolve, reject) => {
          ws.onopen = () => resolve();
          ws.onerror = (e) => reject(e);
        });
        ws.onmessage = (ev) => {
          try {
            wsEvents.push(JSON.parse(String(ev.data)));
          } catch {
            // ignore
          }
        };

        // 1. Merge t1 first
        const a1 = await fetch(`${base}/api/tasks/t1/approve`, { method: "POST", headers });
        expect(a1.status).toBe(200);
        const j1 = (await a1.json()) as { outcome: string; mergedSha: string };
        expect(j1.outcome).toBe("merged");

        // 2. t2 has disjoint file (b.txt) -> auto-rebase + merge in ONE click!
        const a2 = await fetch(`${base}/api/tasks/t2/approve`, { method: "POST", headers });
        expect(a2.status).toBe(200);
        const j2 = (await a2.json()) as { outcome: string; mergedSha: string; autoRebased?: boolean };
        expect(j2.outcome).toBe("merged");
        expect(j2.autoRebased).toBe(true);

        // Allow WS frame delivery
        await Bun.sleep(50);
        expect(
          wsEvents.some((e) => e.type === "task_status" && e.taskId === "t2" && e.status === "merged")
        ).toBe(true);

        // 3. t4 overlaps README.md (non-conflicting hunk) -> pauses for re-review
        const a4First = await fetch(`${base}/api/tasks/t4/approve`, { method: "POST", headers });
        expect(a4First.status).toBe(200);
        const j4First = (await a4First.json()) as {
          outcome: string;
          reason?: string;
          overlappingFiles?: string[];
        };
        expect(j4First.outcome).toBe("rebased_needs_rereview");
        expect(j4First.reason).toBe("overlapping_files");
        expect(j4First.overlappingFiles).toEqual(["README.md"]);

        // Re-approving t4 merges cleanly
        const a4Second = await fetch(`${base}/api/tasks/t4/approve`, { method: "POST", headers });
        expect(a4Second.status).toBe(200);
        const j4Second = (await a4Second.json()) as { outcome: string };
        expect(j4Second.outcome).toBe("merged");

        // 4. GET diff after merge + branch deletion returns status=merged, mergedSha, and non-empty diff
        const d2 = await fetch(`${base}/api/tasks/t2/diff`, { headers });
        expect(d2.status).toBe(200);
        const d2Json = (await d2.json()) as {
          status: string;
          mergedSha: string;
          diff: string;
        };
        expect(d2Json.status).toBe("merged");
        expect(d2Json.mergedSha).toBe(j2.mergedSha);
        expect(d2Json.diff).toContain("hello B");

        // 5. Historical merged task with NULL SHAs returns 200 safely
        const d3 = await fetch(`${base}/api/tasks/t3/diff`, { headers });
        expect(d3.status).toBe(200);
        const d3Json = (await d3.json()) as { status: string; stat: string; diff: string };
        expect(d3Json.status).toBe("merged");
        expect(d3Json.stat).toBe("old.txt | 1 +");
        expect(d3Json.diff).toBe("");

        // 6. Approving already-merged t2 returns 409 ALREADY_MERGED
        const a2Third = await fetch(`${base}/api/tasks/t2/approve`, { method: "POST", headers });
        expect(a2Third.status).toBe(409);
        const j2Third = (await a2Third.json()) as { code: string; status: string; mergedSha: string };
        expect(j2Third.code).toBe("ALREADY_MERGED");
        expect(j2Third.status).toBe("merged");
        expect(j2Third.mergedSha).toBe(j2.mergedSha);

        // 7. Rejecting already-merged t2 returns 409 INVALID_STATUS
        const r2 = await fetch(`${base}/api/tasks/t2/reject`, {
          method: "POST",
          headers,
          body: JSON.stringify({ feedback: "too late" }),
        });
        expect(r2.status).toBe(409);
        const r2Json = (await r2.json()) as { code: string; status: string };
        expect(r2Json.code).toBe("INVALID_STATUS");
        expect(r2Json.status).toBe("merged");

        ws.close();
      } finally {
        server.stop(true);
        db.close();
        rmSync(tmp, { recursive: true, force: true });
      }
    },
    60_000
  );

  test(
    "pauses for re-review with reason=checks_failed when checksCmd fails after auto-rebase",
    async () => {
      const tmp = mkdtempSync(join(tmpdir(), "nudge-merge-checks-"));
      const wtCfg = ensureWtAutomationConfig(join(tmp, "wt-automation.toml"));
      const repo = setupRepo(tmp);
      const db = openDatabase(":memory:");
      const transport = new LocalTransport();

      try {
        const now = Date.now();
        const cfg = JSON.stringify({ checksCmd: "test ! -f fail-after-drift.txt" });
        db.exec(`
          INSERT INTO machines (machine_id, status, capabilities, last_seen_at) VALUES ('local', 'online', '{}', ${now});
          INSERT INTO projects (project_id, display_name, machine_id, repo_path, base_branch, integration_branch, config_json, created_at)
            VALUES ('p1', 'ChecksDemo', 'local', '${repo}', 'main', 'nudge/p1/integration', '${cfg}', ${now});
          INSERT INTO bot_profiles VALUES ('b1', 'Bot', ${now});
          INSERT INTO channels VALUES ('ch_b', 'brain_chat', 'B', 'open', ${now}), ('ch_1', 'task_chat', 'T1', 'open', ${now}), ('ch_2', 'task_chat', 'T2', 'open', ${now});
          INSERT INTO bot_instances (instance_id, bot_id, project_id, display_name, brain_cli, worker_cli, brain_channel_id, created_at)
            VALUES ('i1', 'b1', 'p1', 'I1', 'opencode acp', 'opencode acp', 'ch_b', ${now});
          INSERT INTO tasks (task_id, instance_id, channel_id, machine_id, slug, branch_name, status, brief, status_changed_at, created_at, updated_at)
            VALUES
              ('t1', 'i1', 'ch_1', 'local', 'add-blocker', 'task/t1-add-blocker', 'preparing', 'A', ${now}, ${now}, ${now}),
              ('t2', 'i1', 'ch_2', 'local', 'disjoint-b', 'task/t2-disjoint-b', 'preparing', 'B', ${now}, ${now}, ${now});
        `);

        await initProjectBrainWorktree(db, transport, "p1", wtCfg);
        const prep1 = await nudgePrepare(db, transport, "t1", { wtConfigPath: wtCfg });
        const prep2 = await nudgePrepare(db, transport, "t2", { wtConfigPath: wtCfg });

        writeFileSync(join(prep1.worktreePath, "fail-after-drift.txt"), "boom\n");
        writeFileSync(join(prep2.worktreePath, "b.txt"), "ok on old base\n");

        await handleWorkerEndTurn(db, transport, "t1", { wtConfigPath: wtCfg });
        await handleWorkerEndTurn(db, transport, "t2", { wtConfigPath: wtCfg });

        const m1 = await approveAndMergeTask(db, transport, "t1", "human:test", { wtConfigPath: wtCfg });
        expect(m1.outcome).toBe("merged");

        // t2 has disjoint files, but rebase pulls in fail-after-drift.txt -> checksCmd fails!
        const m2 = await approveAndMergeTask(db, transport, "t2", "human:test", { wtConfigPath: wtCfg });
        expect(m2.outcome).toBe("rebased_needs_rereview");
        if (m2.outcome === "rebased_needs_rereview") {
          expect(m2.reason).toBe("checks_failed");
          expect(m2.overlappingFiles).toEqual([]);
        }
      } finally {
        db.close();
        rmSync(tmp, { recursive: true, force: true });
      }
    },
    60_000
  );
});
