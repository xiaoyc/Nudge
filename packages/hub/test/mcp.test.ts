import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_OPENCODE_MODEL, openOpenCodeSession } from "../src/acp/index.ts";
import { insertMessage, openDatabase } from "../src/db/index.ts";
import { callPhase1Tool, ScopeResolver, startMcpServer } from "../src/mcp/index.ts";
import { LocalTransport } from "../src/transport/index.ts";

function setup() {
  const db = openDatabase(":memory:");
  db.exec(`
    INSERT INTO machines (machine_id, status, capabilities, last_seen_at) VALUES ('m1', 'online', '{}', 100);
    INSERT INTO projects (project_id, display_name, machine_id, repo_path, integration_branch, created_at)
      VALUES ('p1', 'Proj', 'm1', '/tmp/repo', 'nudge/p1/integration', 100);
    INSERT INTO bot_profiles VALUES ('b1', 'Bot1', 100);
    INSERT INTO channels VALUES ('ch_b1', 'brain_chat', 'B1', 'open', 100);
    INSERT INTO bot_instances (instance_id, bot_id, project_id, display_name, brain_cli, worker_cli, brain_channel_id, created_at)
      VALUES ('i1', 'b1', 'p1', 'I1', 'opencode acp', 'opencode acp', 'ch_b1', 100);
  `);
  const resolver = new ScopeResolver(db, "test-secret");
  return { db, resolver };
}

describe("ScopeResolver, write gate (§6.1.3), and Phase 1 MCP tools", () => {
  test("issues, verifies, and revokes tokens", () => {
    const { db, resolver } = setup();
    const { token, nonce } = resolver.issueToken({ instanceId: "i1" });
    const scope = resolver.resolveFromHeader(`Bearer ${token}`);
    expect(scope.instanceId).toBe("i1");
    expect(scope.projectId).toBe("p1");

    resolver.revokeNonce(nonce);
    expect(() => resolver.resolveFromHeader(`Bearer ${token}`)).toThrow(/revoked/i);
    expect(() => resolver.resolveFromHeader("Bearer tampered.sig")).toThrow();
    db.close();
  });

  test("redirect rejects write tool WITHOUT marking absorbed_at; steer rejects WITH verbatim text and marks absorbed_at; queued never blocks", () => {
    const { db, resolver } = setup();
    const { token } = resolver.issueToken({ instanceId: "i1" });
    const scope = resolver.resolveToken(token);

    // queued does not block
    insertMessage(db, {
      channelId: "ch_b1",
      senderRole: "human",
      senderId: "h",
      content: "later note",
      delivery: "queued",
    });
    const r0 = callPhase1Tool({ db }, scope, "delegate_task", { slug: "First Task", brief: "do it" });
    expect(r0.isError).toBeUndefined();
    const task0 = JSON.parse(r0.content[0]!.text);

    // redirect MUST reject and MUST NOT mark absorbed_at
    const redir = insertMessage(db, {
      channelId: "ch_b1",
      senderRole: "human",
      senderId: "h",
      content: "STOP RIGHT NOW",
      delivery: "redirect",
    });
    const rRedir = callPhase1Tool({ db }, scope, "delegate_task", { slug: "blocked-by-redir", brief: "no" });
    expect(rRedir.isError).toBe(true);
    const redirAfter = db.query("SELECT absorbed_at FROM messages WHERE id = ?").get(redir.id) as {
      absorbed_at: number | null;
    };
    expect(redirAfter.absorbed_at).toBeNull();

    // simulate interrupt prompt delivered -> absorbed
    db.query("UPDATE messages SET absorbed_at = ? WHERE id = ?").run(Date.now(), redir.id);

    // steer rejects with full verbatim text and marks absorbed_at
    const absorbed: number[] = [];
    const steer = insertMessage(db, {
      channelId: "ch_b1",
      senderRole: "human",
      senderId: "h",
      content: "请改用 SQLite 而不是 Postgres",
      delivery: "steer",
    });
    const rSteer = callPhase1Tool(
      { db, onSteerAbsorbed: (ids) => absorbed.push(...ids) },
      scope,
      "delegate_task",
      { slug: "steer-test", brief: "old plan" }
    );
    expect(rSteer.isError).toBe(true);
    expect(rSteer.content[0]!.text).toContain("请改用 SQLite 而不是 Postgres");
    expect(absorbed).toEqual([steer.id]);

    const steerAfter = db.query("SELECT absorbed_at FROM messages WHERE id = ?").get(steer.id) as {
      absorbed_at: number | null;
    };
    expect(steerAfter.absorbed_at).not.toBeNull();

    // retry now succeeds
    const rRetry = callPhase1Tool({ db }, scope, "delegate_task", { slug: "steer-test", brief: "new sqlite plan" });
    expect(rRetry.isError).toBeUndefined();

    // resume_task allows paused_guardrail & resets tool_call_count, rejects human_active
    db.query("UPDATE tasks SET status = 'paused_guardrail', tool_call_count = 42 WHERE task_id = ?").run(task0.task_id);
    const rResume = callPhase1Tool({ db }, scope, "resume_task", { task_id: task0.task_id, feedback: "continue" });
    expect(rResume.isError).toBeUndefined();
    const afterResume = db.query("SELECT status, tool_call_count FROM tasks WHERE task_id = ?").get(task0.task_id) as {
      status: string;
      tool_call_count: number;
    };
    expect(afterResume).toEqual({ status: "queued", tool_call_count: 0 });

    db.query("UPDATE tasks SET status = 'human_active' WHERE task_id = ?").run(task0.task_id);
    expect(callPhase1Tool({ db }, scope, "resume_task", { task_id: task0.task_id, feedback: "nope" }).isError).toBe(true);

    // cancel_task rejects merging
    db.query("UPDATE tasks SET status = 'merging' WHERE task_id = ?").run(task0.task_id);
    expect(callPhase1Tool({ db }, scope, "cancel_task", { task_id: task0.task_id, reason: "late" }).isError).toBe(true);

    db.close();
  });

  test("HTTP MCP server enforces 401 and serves tools/list + tools/call", async () => {
    const { db, resolver } = setup();
    const { token } = resolver.issueToken({ instanceId: "i1" });
    const server = startMcpServer({ db, scopeResolver: resolver });
    try {
      const url = `http://127.0.0.1:${server.port}/mcp`;
      const unauth = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
      expect(unauth.status).toBe(401);

      const listRes = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
      expect(listRes.status).toBe(200);
      const listJson = (await listRes.json()) as any;
      expect(listJson.result.tools.map((t: any) => t.name)).toEqual([
        "memory_read_topic",
        "memory_search",
        "skill_read",
        "delegate_task",
        "resume_task",
        "get_task_result",
        "list_tasks",
        "cancel_task",
        "request_help",
        "resolve_help",
      ]);

      const callRes = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "list_tasks", arguments: {} },
        }),
      });
      const callJson = (await callRes.json()) as any;
      expect(callJson.result.content[0].text).toContain('"tasks"');
    } finally {
      server.stop(true);
      db.close();
    }
  });

  test(
    "live opencode acp connects to Nudge HTTP MCP server via Bearer header and calls list_tasks",
    async () => {
      const { db, resolver } = setup();
      const { token } = resolver.issueToken({ instanceId: "i1" });
      const server = startMcpServer({ db, scopeResolver: resolver });
      const transport = new LocalTransport();
      const cwd = mkdtempSync(join(tmpdir(), "nudge-oc-mcp-"));
      try {
        const opened = await openOpenCodeSession({
          db,
          transport,
          machine: "local",
          cwd,
          channelId: "ch_b1",
          role: "brain",
          senderId: "i1",
          model: DEFAULT_OPENCODE_MODEL,
          command: "/Users/yung/.opencode/bin/opencode",
          mcp: { url: `http://127.0.0.1:${server.port}/mcp`, token, name: "nudge" },
          requestTimeoutMs: 45_000,
        });

        const res = await opened.client.prompt(
          "mcp-turn-1",
          "请调用 nudge MCP 的 list_tasks 工具查询任务列表，并一句话汇报结果。"
        );
        expect(res.stopReason).toBe("end_turn");

        const toolCalls = db
          .query("SELECT content, meta FROM messages WHERE channel_id = 'ch_b1' AND kind = 'tool_call'")
          .all() as Array<{ content: string; meta: string }>;
        console.log("[LIVE opencode MCP tool calls]:", JSON.stringify(toolCalls));
        expect(toolCalls.length).toBeGreaterThanOrEqual(1);
        await opened.client.stop();
      } finally {
        server.stop(true);
        rmSync(cwd, { recursive: true, force: true });
        db.close();
      }
    },
    60_000
  );
});
