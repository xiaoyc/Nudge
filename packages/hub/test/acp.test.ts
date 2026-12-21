import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { WsEvent } from "@nudge/shared";
import { AcpClient, DEFAULT_OPENCODE_MODEL, openOpenCodeSession } from "../src/acp/index.ts";
import { openDatabase } from "../src/db/index.ts";
import { LocalTransport } from "../src/transport/index.ts";

function seedDb() {
  const db = openDatabase(":memory:");
  db.exec(`
    INSERT INTO machines (machine_id, status, capabilities, last_seen_at) VALUES ('m1', 'online', '{}', 100);
    INSERT INTO projects (project_id, display_name, machine_id, repo_path, integration_branch, created_at)
      VALUES ('p1', 'Proj', 'm1', '/tmp/repo', 'nudge/p1/integration', 100);
    INSERT INTO bot_profiles VALUES ('b1', 'Bot1', 100);
    INSERT INTO channels VALUES ('ch_b1', 'brain_chat', 'B1', 'open', 100), ('ch_t1', 'task_chat', 'T1', 'open', 100);
    INSERT INTO bot_instances (instance_id, bot_id, project_id, display_name, brain_cli, worker_cli, brain_channel_id, created_at)
      VALUES ('i1', 'b1', 'p1', 'I1', 'opencode acp', 'opencode acp', 'ch_b1', 100);
    INSERT INTO tasks (task_id, instance_id, channel_id, machine_id, slug, branch_name, status, brief, status_changed_at, created_at, updated_at)
      VALUES ('t1', 'i1', 'ch_t1', 'm1', 'demo', 'task/t1-demo', 'running', 'brief', 100, 100, 100);
  `);
  return db;
}

const MOCK_ACP_SCRIPT = [
  'const decoder = new TextDecoder();',
  'let buf = "";',
  'let permResult = null;',
  'function send(o) { process.stdout.write(JSON.stringify(o) + "\\n"); }',
  'for await (const chunk of Bun.stdin.stream()) {',
  '  buf += decoder.decode(chunk, { stream: true });',
  '  let idx;',
  '  while ((idx = buf.indexOf("\\n")) >= 0) {',
  '    const line = buf.slice(0, idx).trim();',
  '    buf = buf.slice(idx + 1);',
  '    if (!line) continue;',
  '    const msg = JSON.parse(line);',
  '    if (msg.method === "initialize") {',
  '      send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true, mcpCapabilities: { http: true } } } });',
  '    } else if (msg.method === "session/new") {',
  '      send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "mock-sess-1" } });',
  '    } else if (msg.method === "session/prompt") {',
  '      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "mock-sess-1", update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "think " } } } });',
  '      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "mock-sess-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hel" } } } });',
  '      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "mock-sess-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "lo!" } } } });',
  '      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "mock-sess-1", update: { sessionUpdate: "tool_call", toolCallId: "tc1", title: "read file", status: "pending" } } });',
  '      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "mock-sess-1", update: { sessionUpdate: "tool_call_update", toolCallId: "tc1", status: "completed" } } });',
  '      send({ jsonrpc: "2.0", id: 99, method: "session/request_permission", params: { toolCall: { title: "bash rm -rf", kind: "execute" }, options: [{ optionId: "allow_once", kind: "allow_once" }, { optionId: "reject_once", kind: "reject_once" }] } });',
  '      setTimeout(() => { send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn", permResult } }); }, 60);',
  '    } else if (msg.id === 99) {',
  '      permResult = msg.result;',
  '    }',
  '  }',
  '}',
  'export {};',
].join("\n");

describe("AcpClient (mock)", () => {
  test("streams deltas, flushes on logical boundaries, dedups tool_call_count, denies brain write, guards late cancel", async () => {
    const db = seedDb();
    const transport = new LocalTransport();
    const events: WsEvent[] = [];
    const mockDir = mkdtempSync(join(tmpdir(), "nudge-mock-acp-"));
    const mockFile = join(mockDir, "mock.ts");
    writeFileSync(mockFile, MOCK_ACP_SCRIPT);
    const client = new AcpClient({
      db,
      transport,
      machine: "local",
      cwd: mockDir,
      argv: ["bun", mockFile],
      channelId: "ch_t1",
      senderRole: "brain",
      senderId: "i1",
      taskId: "t1",
      onWsEvent: (ev) => events.push(ev),
    });

    const caps = await client.start();
    expect(caps.mcpHttp).toBe(true);
    expect(caps.loadSession).toBe(true);

    const sess = await client.createSession(tmpdir(), []);
    expect(sess.sessionId).toBe("mock-sess-1");

    // Late cancel guard before turn starts
    expect(await client.cancel("old-turn")).toBe(false);

    const res = await client.prompt("turn-1", "hi");
    expect(res.stopReason).toBe("end_turn");
    expect((res.raw.permResult as any)?.outcome?.optionId).toBe("reject_once");

    const deltas = events.filter((e) => e.type === "message_delta");
    expect(deltas.length).toBe(3);

    const msgs = db.query("SELECT kind, content, tool_call_id, rev FROM messages WHERE channel_id = 'ch_t1' ORDER BY rev ASC").all() as any[];
    expect(msgs.some((m) => m.kind === "thought" && m.content.includes("think"))).toBe(true);
    expect(msgs.some((m) => m.kind === "text" && m.content === "Hello!")).toBe(true);
    expect(msgs.filter((m) => m.kind === "tool_call").length).toBe(1);

    const task = db.query("SELECT tool_call_count FROM tasks WHERE task_id = 't1'").get() as { tool_call_count: number };
    expect(task.tool_call_count).toBe(1);

    expect(msgs.find((m) => m.kind === "tool_call")?.content).toBe("read file");
    await client.stop();
    rmSync(mockDir, { recursive: true, force: true });
    db.close();
  });
});

describe("OpenCodeAdapter (live smoke with DeepSeek V4.1 Flash 1214)", () => {
  test(
    "connects to real opencode acp, selects opencode-go/deepseek-v4.1-flash + plan mode, gets reply",
    async () => {
      const db = seedDb();
      const transport = new LocalTransport();
      const cwd = mkdtempSync(join(tmpdir(), "nudge-oc-live-"));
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
          requestTimeoutMs: 45_000,
        });
        expect(opened.capabilities.mcpHttp).toBe(true);
        expect(opened.model).toBe("opencode-go/deepseek-v4.1-flash");
        expect(opened.mode).toBe("plan");

        const res = await opened.client.prompt("live-turn-1", "请不要调用任何工具，只回复两个词：NUDGE PONG");
        expect(res.stopReason).toBe("end_turn");

        const texts = db
          .query("SELECT content FROM messages WHERE channel_id = 'ch_b1' AND kind = 'text'")
          .all() as Array<{ content: string }>;
        const combined = texts.map((r) => r.content).join("");
        console.log("[LIVE opencode-go/deepseek-v4.1-flash reply]:", combined);
        expect(combined.toUpperCase()).toContain("PONG");
        await opened.client.stop();
      } finally {
        rmSync(cwd, { recursive: true, force: true });
        db.close();
      }
    },
    60_000
  );
});
