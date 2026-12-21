import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StructuredCardSchema } from "@nudge/shared";
import { openAgySession } from "../src/acp/index.ts";
import { openDatabase } from "../src/db/index.ts";
import { scanGuardrails } from "../src/scheduler/index.ts";
import { LocalTransport } from "../src/transport/index.ts";
import { initProjectBrainWorktree, resolveIntegrationAlert, syncUpstream } from "../src/worktree/index.ts";

describe("Phase 1b: agy adapter, sync_upstream, dual guardrails, structured cards", () => {
  test("validates 3 fixed StructuredCard schemas", () => {
    expect(
      StructuredCardSchema.parse({
        cardType: "clarification_form",
        title: "需求澄清",
        questions: [{ id: "q1", label: "选择数据库", type: "single", options: ["SQLite", "PG"] }],
      }).cardType
    ).toBe("clarification_form");
    const report = StructuredCardSchema.parse({
      cardType: "report_summary",
      title: "测试报告",
      status: "pass",
      metrics: [{ label: "通过率", value: "100%" }],
    });
    expect(report.cardType === "report_summary" && report.status).toBe("pass");
    const approval = StructuredCardSchema.parse({
      cardType: "param_approval",
      title: "推送确认",
      action: "promote",
      params: { branch: "nudge/p1/integration" },
      risk: "high",
    });
    expect(approval.cardType === "param_approval" && approval.risk).toBe("high");
  });

  test("scanGuardrails flags stalled task, triggers paused_guardrail, and sleeps idle human_active", () => {
    const db = openDatabase(":memory:");
    const now = 1_000_000;
    db.exec(`
      INSERT INTO machines (machine_id, status, capabilities, last_seen_at) VALUES ('local', 'online', '{}', ${now});
      INSERT INTO projects (project_id, display_name, machine_id, repo_path, integration_branch, created_at)
        VALUES ('p1', 'Proj', 'local', '/tmp/r', 'nudge/p1/integration', ${now});
      INSERT INTO bot_profiles VALUES ('b1', 'B', ${now});
      INSERT INTO channels VALUES ('ch_b', 'brain_chat', 'B', 'open', ${now}), ('ch_1', 'task_chat', '1', 'open', ${now}), ('ch_2', 'task_chat', '2', 'open', ${now}), ('ch_3', 'task_chat', '3', 'open', ${now}), ('ch_4', 'task_chat', '4', 'open', ${now});
      INSERT INTO bot_instances (instance_id, bot_id, project_id, display_name, brain_cli, worker_cli, brain_channel_id, created_at)
        VALUES ('i1', 'b1', 'p1', 'I1', 'cli', 'cli', 'ch_b', ${now});
      INSERT INTO turns VALUES ('u1', 'ch_1', 'running', ${now - 900_000}, NULL), ('u4', 'ch_4', 'running', ${now - 900_000}, NULL);
      INSERT INTO tasks (task_id, instance_id, channel_id, machine_id, slug, branch_name, status, runtime_id, tool_call_count, brief, last_activity_at, status_changed_at, created_at, updated_at)
        VALUES ('t1', 'i1', 'ch_1', 'local', 'stalled', 'task/t1-stalled', 'running', 'local:1', 1, 'b', ${now - 900_000}, ${now - 900_000}, ${now - 900_000}, ${now - 900_000}),
               ('t2', 'i1', 'ch_2', 'local', 'looper', 'task/t2-looper', 'running', 'local:2', 99, 'b', ${now}, ${now}, ${now}, ${now}),
               ('t3', 'i1', 'ch_3', 'local', 'idle-human', 'task/t3-idle-human', 'human_active', 'local:3', 0, 'b', ${now - 900_000}, ${now - 900_000}, ${now - 900_000}, ${now - 900_000}),
               ('t4', 'i1', 'ch_4', 'local', 'waiting-perm', 'task/t4-waiting-perm', 'running', 'local:4', 0, 'b', ${now - 900_000}, ${now - 900_000}, ${now - 900_000}, ${now - 900_000});
      INSERT INTO permission_requests VALUES ('pr4', 'ch_4', 't4', 'i1', 'bash', '{}', 'pending', NULL, ${now}, NULL);
    `);
    const res = scanGuardrails(db, { stallTimeoutMs: 600_000, humanIdleSleepMs: 600_000, maxToolCalls: 80 }, now);
    expect(res.stalledTaskIds).toEqual(["t1"]);
    expect(res.guardrailTriggeredTaskIds).toEqual(["t2"]);
    expect(res.sleepHumanActiveTaskIds).toEqual(["t3"]);
    expect(res.stalledTaskIds).not.toContain("t4");
    db.close();
  });

  test("syncUpstream resets promoted tree, merges diverged commits, and alerts on conflict", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "nudge-sync-test-"));
    const repo = join(tmp, "repo");
    const db = openDatabase(":memory:");
    const transport = new LocalTransport();
    try {
      Bun.spawnSync(["mkdir", "-p", repo]);
      Bun.spawnSync(["git", "init", "-b", "main"], { cwd: repo });
      Bun.spawnSync(["git", "config", "user.name", "T"], { cwd: repo });
      Bun.spawnSync(["git", "config", "user.email", "t@n.local"], { cwd: repo });
      writeFileSync(join(repo, "f.txt"), "v1\n");
      Bun.spawnSync(["git", "add", "."], { cwd: repo });
      Bun.spawnSync(["git", "commit", "-m", "v1"], { cwd: repo });

      const now = Date.now();
      db.exec(`
        INSERT INTO machines (machine_id, status, capabilities, last_seen_at) VALUES ('local', 'online', '{}', ${now});
        INSERT INTO projects (project_id, display_name, machine_id, repo_path, base_branch, integration_branch, created_at)
          VALUES ('p1', 'S', 'local', '${repo}', 'main', 'nudge/p1/integration', ${now});
      `);
      await initProjectBrainWorktree(db, transport, "p1", join(tmp, "wt.toml"));

      // Advance main with a conflicting change relative to integration
      writeFileSync(join(repo, "f.txt"), "main-v2\n");
      Bun.spawnSync(["git", "commit", "-am", "main-v2"], { cwd: repo });

      // Put integration branch ahead with conflicting commit via temp worktree
      const tempWt = join(tmp, "int-wt");
      Bun.spawnSync(["git", "worktree", "add", tempWt, "nudge/p1/integration"], { cwd: repo });
      writeFileSync(join(tempWt, "f.txt"), "int-v2\n");
      Bun.spawnSync(["git", "commit", "-am", "int-v2"], { cwd: tempWt });
      Bun.spawnSync(["git", "worktree", "remove", "--force", tempWt], { cwd: repo });

      const conflict = await syncUpstream(db, transport, "p1");
      expect(conflict.outcome).toBe("conflict");
      const proj = db.query("SELECT integration_alert FROM projects WHERE project_id = 'p1'").get() as any;
      expect(proj.integration_alert).toContain("冲突");

      await resolveIntegrationAlert(db, transport, "p1", "accept");
      const cleared = db.query("SELECT integration_alert FROM projects WHERE project_id = 'p1'").get() as any;
      expect(cleared.integration_alert).toBeNull();

      const reset = await syncUpstream(db, transport, "p1", { forceReset: true });
      expect(reset.outcome).toBe("reset_promoted");
    } finally {
      db.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("live agy acp initialize handshake works via openAgySession", async () => {
    const db = openDatabase(":memory:");
    const now = Date.now();
    db.exec(`
      INSERT INTO machines (machine_id, status, capabilities, last_seen_at) VALUES ('local', 'online', '{}', ${now});
      INSERT INTO projects (project_id, display_name, machine_id, repo_path, integration_branch, created_at)
        VALUES ('p1', 'Agy', 'local', '/tmp', 'nudge/p1/integration', ${now});
      INSERT INTO bot_profiles VALUES ('b1', 'B', ${now});
      INSERT INTO channels VALUES ('ch_b', 'brain_chat', 'B', 'open', ${now});
      INSERT INTO bot_instances (instance_id, bot_id, project_id, display_name, brain_cli, worker_cli, brain_channel_id, created_at)
        VALUES ('i1', 'b1', 'p1', 'I1', 'agy acp', 'agy acp', 'ch_b', ${now});
    `);
    const transport = new LocalTransport();
    const cwd = mkdtempSync(join(tmpdir(), "nudge-agy-"));
    try {
      const opened = await openAgySession({
        db,
        transport,
        machine: "local",
        cwd,
        channelId: "ch_b",
        role: "brain",
        senderId: "i1",
        command: "/Users/yung/.local/bin/agy",
        requestTimeoutMs: 15_000,
      });
      expect(opened.capabilities.mcpHttp).toBe(true);
      expect(opened.capabilities.loadSession).toBe(true);
      expect(opened.mode).toBe("plan");
      await opened.client.stop();
    } finally {
      rmSync(cwd, { recursive: true, force: true });
      db.close();
    }
  }, 30_000);
});
