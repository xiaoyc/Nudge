import { describe, expect, test } from "bun:test";
import { insertMessage, openDatabase, seedDefaultProviders } from "../src/db/index.ts";
import { callPhase1Tool, getToolDefinitionsForScope, ScopeResolver, startMcpServer } from "../src/mcp/index.ts";
import { upsertMemoryDoc } from "../src/memory/index.ts";

function setup() {
  const db = openDatabase(":memory:");
  seedDefaultProviders(db, 100);
  db.exec(`
    INSERT INTO machines (machine_id, status, capabilities, last_seen_at) VALUES ('m1', 'online', '{}', 100);
    INSERT INTO projects (project_id, display_name, machine_id, repo_path, integration_branch, created_at)
      VALUES ('p1', 'Proj', 'm1', '/tmp/repo', 'nudge/p1/integration', 100),
             ('p2', 'Proj2', 'm1', '/tmp/repo2', 'nudge/p2/integration', 100);
    INSERT INTO bot_profiles (bot_id, display_name, created_at) VALUES ('b1', 'Bot1', 100);
    INSERT INTO channels VALUES
      ('ch_s1', 'brain_chat', 'S1', 'open', 100),
      ('ch_s2', 'brain_chat', 'S2', 'open', 100),
      ('ch_s3', 'brain_chat', 'S3', 'open', 100),
      ('ch_sg', 'brain_chat', 'Global', 'open', 100);
    INSERT INTO bot_instances (instance_id, bot_id, project_id, display_name, created_at)
      VALUES ('i1', 'b1', 'p1', 'I1', 100);
    INSERT INTO sessions (session_id, bot_id, project_id, instance_id, channel_id, kind, title, provider_id, status, created_at, updated_at)
      VALUES ('s1', 'b1', 'p1', 'i1', 'ch_s1', 'home', 'OpenCode Chat', 'opencode', 'idle', 100, 100),
             ('s2', 'b1', 'p1', 'i1', 'ch_s2', 'chat', 'Codex Chat', 'codex', 'idle', 100, 100),
             ('s3', 'b1', 'p1', 'i1', 'ch_s3', 'chat', 'Claude Chat', 'claude', 'idle', 100, 100),
             ('sg', 'b1', NULL, NULL, 'ch_sg', 'home', 'Global Home', 'opencode', 'idle', 100, 100);
  `);
  const resolver = new ScopeResolver(db, "test-secret");
  return { db, resolver };
}

describe("ScopeResolver (session-scoped), write gate, and MCP tools", () => {
  test("issues, verifies, and isolates tokens across 3 concurrent sessions of the same instance", () => {
    const { db, resolver } = setup();
    const t1 = resolver.issueToken({ sessionId: "s1" });
    const t2 = resolver.issueToken({ sessionId: "s2" });
    const t3 = resolver.issueToken({ sessionId: "s3" });

    const s1 = resolver.resolveFromHeader(`Bearer ${t1.token}`);
    const s2 = resolver.resolveFromHeader(`Bearer ${t2.token}`);
    const s3 = resolver.resolveFromHeader(`Bearer ${t3.token}`);
    expect(s1.sessionId).toBe("s1");
    expect(s2.sessionId).toBe("s2");
    expect(s3.sessionId).toBe("s3");
    expect(s1.instanceId).toBe("i1");
    expect(s2.sessionProviderId).toBe("codex");

    // list_providers exposes enabled providers + current session provider
    const listRes = callPhase1Tool({ db }, s2, "list_providers", {});
    expect(listRes.isError).toBeUndefined();
    const listJson = JSON.parse(listRes.content[0]!.text) as {
      providers: Array<{ provider_id: string }>;
      current_session_provider_id: string;
    };
    expect(listJson.current_session_provider_id).toBe("codex");
    expect(listJson.providers.some((p) => p.provider_id === "opencode")).toBe(true);
    expect(listJson.providers.some((p) => p.provider_id === "codex")).toBe(true);

    // Revoking s1 MUST NOT revoke s2 or s3
    resolver.revokeSessionTokens("s1");
    expect(() => resolver.resolveFromHeader(`Bearer ${t1.token}`)).toThrow(/revoked/i);
    expect(resolver.resolveFromHeader(`Bearer ${t2.token}`).sessionId).toBe("s2");
    expect(resolver.resolveFromHeader(`Bearer ${t3.token}`).sessionId).toBe("s3");

    expect(() => resolver.resolveFromHeader("Bearer tampered.sig")).toThrow();
    db.close();
  });

  test("write gate is isolated per session channel; delegate_task records origin_session_id and provider_id", () => {
    const { db, resolver } = setup();
    const scope1 = resolver.resolveToken(resolver.issueToken({ sessionId: "s1" }).token);
    const scope2 = resolver.resolveToken(resolver.issueToken({ sessionId: "s2" }).token);

    // redirect on s1 blocks s1 ONLY — s2 can still delegate!
    const redir = insertMessage(db, {
      channelId: "ch_s1",
      senderRole: "human",
      senderId: "h",
      content: "STOP S1",
      delivery: "redirect",
    });
    const rBlocked = callPhase1Tool({ db }, scope1, "delegate_task", { slug: "blocked-s1", brief: "no" });
    expect(rBlocked.isError).toBe(true);
    const redirAfter = db.query("SELECT absorbed_at FROM messages WHERE id = ?").get(redir.id) as { absorbed_at: number | null };
    expect(redirAfter.absorbed_at).toBeNull();

    const rS2 = callPhase1Tool({ db }, scope2, "delegate_task", {
      slug: "codex-task",
      brief: "run on codex",
      provider_id: "codex",
      model: "gpt-5.3",
    });
    expect(rS2.isError).toBeUndefined();
    const task2 = JSON.parse(rS2.content[0]!.text);
    const row2 = db.query("SELECT origin_session_id, provider_id, model FROM tasks WHERE task_id = ?").get(task2.task_id) as any;
    expect(row2).toEqual({ origin_session_id: "s2", provider_id: "codex", model: "gpt-5.3" });

    // Deliver interrupt on s1 -> clear redirect
    db.query("UPDATE messages SET absorbed_at = ? WHERE id = ?").run(Date.now(), redir.id);

    // steer rejects with verbatim text and marks absorbed_at
    const absorbed: number[] = [];
    const steer = insertMessage(db, {
      channelId: "ch_s1",
      senderRole: "human",
      senderId: "h",
      content: "请改用 SQLite 而不是 Postgres",
      delivery: "steer",
    });
    const rSteer = callPhase1Tool(
      { db, onSteerAbsorbed: (ids) => absorbed.push(...ids) },
      scope1,
      "delegate_task",
      { slug: "steer-test", brief: "old plan" }
    );
    expect(rSteer.isError).toBe(true);
    expect(rSteer.content[0]!.text).toContain("请改用 SQLite 而不是 Postgres");
    expect(absorbed).toEqual([steer.id]);

    const rRetry = callPhase1Tool({ db }, scope1, "delegate_task", { slug: "steer-test", brief: "new sqlite plan" });
    expect(rRetry.isError).toBeUndefined();
    const task0 = JSON.parse(rRetry.content[0]!.text);

    // resume_task allows paused_guardrail & resets tool_call_count
    db.query("UPDATE tasks SET status = 'paused_guardrail', tool_call_count = 42 WHERE task_id = ?").run(task0.task_id);
    const rResume = callPhase1Tool({ db }, scope1, "resume_task", { task_id: task0.task_id, feedback: "continue" });
    expect(rResume.isError).toBeUndefined();
    const afterResume = db.query("SELECT status, tool_call_count FROM tasks WHERE task_id = ?").get(task0.task_id) as any;
    expect(afterResume).toEqual({ status: "queued", tool_call_count: 0 });

    db.query("UPDATE tasks SET status = 'merging' WHERE task_id = ?").run(task0.task_id);
    expect(callPhase1Tool({ db }, scope1, "cancel_task", { task_id: task0.task_id, reason: "late" }).isError).toBe(true);
    db.close();
  });

  test("HTTP MCP server enforces 401 and serves tools/list + tools/call", async () => {
    const { db, resolver } = setup();
    const { token } = resolver.issueToken({ sessionId: "s1" });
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
      expect(listJson.result.tools.map((t: any) => t.name)).toContain("delegate_task");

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

  test("global session exposes only read-only memory/skill tools and blocks task/ticket mutations", () => {
    const { db, resolver } = setup();
    upsertMemoryDoc(db, { scope: "global", botId: "b1", kind: "memory", relPath: "MEMORY.md", title: "Global", content: "cross-project keyword" });
    upsertMemoryDoc(db, { scope: "project", botId: "b1", projectId: "p1", kind: "topic", relPath: "topics/p1.md", title: "P1", content: "p1-only keyword" });
    upsertMemoryDoc(db, { scope: "project", botId: "b1", projectId: "p2", kind: "topic", relPath: "topics/p2.md", title: "P2", content: "p2-only keyword" });

    const gScope = resolver.resolveToken(resolver.issueToken({ sessionId: "sg" }).token);
    expect(gScope.projectId).toBeNull();
    expect(gScope.instanceId).toBeNull();
    expect(getToolDefinitionsForScope(gScope).map((t) => t.name).sort()).toEqual([
      "memory_read_topic",
      "memory_search",
      "skill_read",
    ]);

    expect(callPhase1Tool({ db }, gScope, "delegate_task", { slug: "nope", brief: "no" }).isError).toBe(true);
    expect(callPhase1Tool({ db }, gScope, "request_help", { target_instance: "i1", title: "t", details: "d" }).isError).toBe(true);

    // Default global search sees global only
    const gSearch = JSON.parse(callPhase1Tool({ db }, gScope, "memory_search", { query: "keyword" }).content[0]!.text);
    expect(gSearch.results.length).toBe(1);
    expect(gSearch.results[0].scope).toBe("global");

    // Explicit project_id from global session can inspect named project
    const gProjSearch = JSON.parse(
      callPhase1Tool({ db }, gScope, "memory_search", { query: "p2-only", project_id: "p2" }).content[0]!.text
    );
    expect(gProjSearch.results.length).toBe(1);
    expect(gProjSearch.results[0].project_id).toBe("p2");

    // Project P1 session CANNOT escape into P2 even with explicit project_id
    const p1Scope = resolver.resolveToken(resolver.issueToken({ sessionId: "s1" }).token);
    const p1Search = JSON.parse(
      callPhase1Tool({ db }, p1Scope, "memory_search", { query: "p2-only", project_id: "p2" }).content[0]!.text
    );
    expect(p1Search.results.length).toBe(0);
    db.close();
  });
});
