import { describe, expect, test } from "bun:test";
import {
  insertMessage,
  listMessagesSinceRev,
  openDatabase,
  seedDefaultProviders,
  upsertToolCallMessage,
  withImmediateTransaction,
} from "../src/db/index.ts";

function seedBasic(db: ReturnType<typeof openDatabase>) {
  seedDefaultProviders(db, 100);
  db.exec(`
    INSERT INTO machines (machine_id, status, capabilities, last_seen_at) VALUES ('m1', 'online', '{}', 100);
    INSERT INTO projects (project_id, display_name, machine_id, repo_path, integration_branch, created_at)
      VALUES ('p1', 'Proj', 'm1', '/tmp/repo', 'nudge/p1/integration', 100);
    INSERT INTO bot_profiles (bot_id, display_name, created_at) VALUES ('b1', 'Bot1', 100), ('b2', 'Bot2', 100);
    INSERT INTO channels VALUES
      ('ch_s1', 'brain_chat', 'S1', 'open', 100),
      ('ch_s2', 'brain_chat', 'S2', 'open', 100),
      ('ch_t1', 'task_chat', 'T1', 'open', 100),
      ('ch_t2', 'task_chat', 'T2', 'open', 100),
      ('ch_tk', 'ticket', 'TK', 'open', 100);
    INSERT INTO bot_instances (instance_id, bot_id, project_id, display_name, created_at)
      VALUES ('i1', 'b1', 'p1', 'I1', 100),
             ('i2', 'b2', 'p1', 'I2', 100);
    INSERT INTO sessions (session_id, bot_id, project_id, instance_id, channel_id, kind, title, provider_id, status, created_at, updated_at)
      VALUES ('s1', 'b1', 'p1', 'i1', 'ch_s1', 'home', 'Home1', 'opencode', 'idle', 100, 100),
             ('s2', 'b2', 'p1', 'i2', 'ch_s2', 'home', 'Home2', 'opencode', 'idle', 100, 100);
    INSERT INTO turns (turn_id, channel_id, status, started_at) VALUES ('u1', 'ch_s1', 'running', 100);
    INSERT INTO tasks (task_id, instance_id, origin_session_id, channel_id, machine_id, provider_id, slug, branch_name, status, brief, stall_alert_at, status_changed_at, created_at, updated_at)
      VALUES ('t1', 'i1', 's1', 'ch_t1', 'm1', 'opencode', 'fix-pay', 'task/t1-fix-pay', 'running', 'b', 150, 100, 100, 150),
             ('t2', 'i1', 's1', 'ch_t2', 'm1', 'codex', 'fix-auth', 'task/t2-fix-auth', 'paused_guardrail', 'b', NULL, 160, 100, 160);
  `);
}

describe("SQLite SSOT connection and schema v6.0.0", () => {
  test("applies schema idempotently, seeds providers, passes FTS5 trigram and VACUUM", () => {
    const db = openDatabase(":memory:");
    seedBasic(db);
    const m = db.query("SELECT transport FROM machines WHERE machine_id = 'm1'").get() as { transport: string };
    expect(m.transport).toBe("local");

    const provs = db.query("SELECT provider_id FROM providers ORDER BY provider_id").all() as Array<{ provider_id: string }>;
    expect(provs.map((p) => p.provider_id)).toEqual(["agy", "claude", "codex", "opencode", "pi"]);

    db.exec(`
      INSERT INTO memory_docs (id, doc_id, bot_id, scope, project_id, kind, rel_path, title, content, byte_size, updated_at)
      VALUES (1, 'd1', 'b1', 'global', NULL, 'memory', 'MEMORY.md', '支付重试', '微信支付回调幂等处理方案', 36, 100);
      VACUUM;
    `);
    const hit = db.query("SELECT COUNT(*) AS c FROM memory_fts WHERE memory_fts MATCH '回调幂等'").get() as { c: number };
    expect(hit.c).toBe(1);
    db.close();
  });

  test("enforces integration_alert CHECK and surfaces task_stalled / task_guardrail", () => {
    const db = openDatabase(":memory:");
    seedBasic(db);
    expect(() =>
      db.exec("UPDATE projects SET integration_alert = 'oops', integration_alert_at = NULL WHERE project_id = 'p1'")
    ).toThrow();
    db.exec("UPDATE projects SET integration_alert = 'oops', integration_alert_at = 200 WHERE project_id = 'p1'");
    const rows = db.query("SELECT item_type, ref_id FROM inbox_items ORDER BY item_type, ref_id").all() as {
      item_type: string;
      ref_id: string;
    }[];
    const items = rows.map((r) => `${r.item_type}:${r.ref_id}`);
    expect(items).toContain("integration_alert:p1@200");
    expect(items).toContain("task_stalled:t1@150");
    expect(items).toContain("task_guardrail:t2#1");
    db.close();
  });

  test("enforces single home session per instance and per global bot, plus CHECK invariant", () => {
    const db = openDatabase(":memory:");
    seedBasic(db);
    db.exec(`
      INSERT INTO channels VALUES
        ('ch_c1', 'brain_chat', 'C1', 'open', 100),
        ('ch_c2', 'brain_chat', 'C2', 'open', 100),
        ('ch_g1', 'brain_chat', 'G1', 'open', 100),
        ('ch_g2', 'brain_chat', 'G2', 'open', 100),
        ('ch_bad', 'brain_chat', 'Bad', 'open', 100),
        ('ch_bad2', 'brain_chat', 'Bad2', 'open', 100);
      INSERT INTO sessions (session_id, bot_id, project_id, instance_id, channel_id, kind, title, provider_id, status, created_at, updated_at)
        VALUES ('c1', 'b1', 'p1', 'i1', 'ch_c1', 'chat', 'Codex chat', 'codex', 'idle', 100, 100),
               ('c2', 'b1', 'p1', 'i1', 'ch_c2', 'chat', 'Claude chat', 'claude', 'idle', 100, 100),
               ('g1', 'b1', NULL, NULL, 'ch_g1', 'home', 'Global Home', 'opencode', 'idle', 100, 100),
               ('g2', 'b1', NULL, NULL, 'ch_g2', 'chat', 'Global Chat', 'codex', 'idle', 100, 100);
    `);
    // Duplicate instance home rejected
    expect(() =>
      db.exec(`
        INSERT INTO sessions (session_id, bot_id, project_id, instance_id, channel_id, kind, title, provider_id, status, created_at, updated_at)
          VALUES ('bad', 'b1', 'p1', 'i1', 'ch_bad', 'home', 'Dup Home', 'opencode', 'idle', 100, 100);
      `)
    ).toThrow();
    // Duplicate global home rejected
    expect(() =>
      db.exec(`
        INSERT INTO sessions (session_id, bot_id, project_id, instance_id, channel_id, kind, title, provider_id, status, created_at, updated_at)
          VALUES ('bad2', 'b1', NULL, NULL, 'ch_bad2', 'home', 'Dup Global Home', 'opencode', 'idle', 100, 100);
      `)
    ).toThrow();
    // Mismatched project_id / instance_id rejected by CHECK constraint
    expect(() =>
      db.exec(`
        INSERT INTO sessions (session_id, bot_id, project_id, instance_id, channel_id, kind, title, provider_id, status, created_at, updated_at)
          VALUES ('bad3', 'b1', 'p1', NULL, 'ch_bad2', 'chat', 'Bad', 'opencode', 'idle', 100, 100);
      `)
    ).toThrow();
    expect(() =>
      db.exec(`
        INSERT INTO sessions (session_id, bot_id, project_id, instance_id, channel_id, kind, title, provider_id, status, created_at, updated_at)
          VALUES ('bad4', 'b1', NULL, 'i1', 'ch_bad2', 'chat', 'Bad', 'opencode', 'idle', 100, 100);
      `)
    ).toThrow();

    const count = (db.query("SELECT COUNT(*) AS c FROM sessions WHERE bot_id = 'b1'").get() as { c: number }).c;
    expect(count).toBe(5);
    db.close();
  });

  test("upserts tool_call with rev increment and counts tool_call_count once per tool_call_id", () => {
    const db = openDatabase(":memory:");
    seedBasic(db);

    const m1 = insertMessage(db, {
      channelId: "ch_t1",
      senderRole: "human",
      senderId: "human",
      content: "token=sk-proj-1234567890abcdef12345678",
    });
    expect(m1.content).toContain("[REDACTED_SECRET]");
    expect(m1.rev).toBe(1);

    const tc1 = upsertToolCallMessage(db, {
      channelId: "ch_t1",
      toolCallId: "tc-1",
      senderRole: "worker",
      senderId: "t1",
      content: "pending",
      meta: { status: "pending" },
      taskId: "t1",
    });
    expect(tc1.inserted).toBe(true);
    expect(tc1.row.rev).toBe(2);

    const tc2 = upsertToolCallMessage(db, {
      channelId: "ch_t1",
      toolCallId: "tc-1",
      senderRole: "worker",
      senderId: "t1",
      content: "completed",
      meta: { status: "completed" },
      taskId: "t1",
    });
    expect(tc2.inserted).toBe(false);
    expect(tc2.row.rev).toBe(3);

    const task = db.query("SELECT tool_call_count FROM tasks WHERE task_id = 't1'").get() as {
      tool_call_count: number;
    };
    expect(task.tool_call_count).toBe(1);
    const delta = listMessagesSinceRev(db, "ch_t1", 1);
    expect(delta.length).toBe(1);
    expect(delta[0]?.content).toBe("completed");
    db.close();
  });

  test("cascades deletes on mcp_sessions, permission_requests, tickets, and nulls messages.turn_id", () => {
    const db = openDatabase(":memory:");
    seedBasic(db);
    insertMessage(db, {
      channelId: "ch_s1",
      turnId: "u1",
      senderRole: "brain",
      senderId: "s1",
      content: "hi",
    });
    db.exec(`
      INSERT INTO mcp_sessions (nonce, session_id, role, issued_at) VALUES ('n1', 's1', 'brain', 100);
      INSERT INTO permission_requests (request_id, channel_id, task_id, instance_id, tool_name, detail, created_at)
        VALUES ('pr1', 'ch_t1', 't1', 'i1', 'bash', '{}', 100);
      INSERT INTO tickets (ticket_id, channel_id, from_instance_id, to_instance_id, title, details, created_at, updated_at)
        VALUES ('tk1', 'ch_tk', 'i1', 'i2', 'help', 'd', 100, 100);
    `);
    db.exec("DELETE FROM turns WHERE turn_id = 'u1';");
    const nullTurn = db.query("SELECT COUNT(*) AS c FROM messages WHERE turn_id IS NULL").get() as { c: number };
    expect(nullTurn.c).toBe(1);

    db.exec("DELETE FROM bot_instances WHERE instance_id = 'i1';");
    const counts = db
      .query(
        "SELECT (SELECT COUNT(*) FROM mcp_sessions) AS ms, (SELECT COUNT(*) FROM permission_requests) AS pr, (SELECT COUNT(*) FROM tickets) AS tk, (SELECT COUNT(*) FROM tasks) AS t, (SELECT COUNT(*) FROM sessions WHERE instance_id = 'i1') AS s"
      )
      .get() as { ms: number; pr: number; tk: number; t: number; s: number };
    expect(counts).toEqual({ ms: 0, pr: 0, tk: 0, t: 0, s: 0 });
    db.close();
  });

  test("rolls back BEGIN IMMEDIATE transactions on error", () => {
    const db = openDatabase(":memory:");
    seedBasic(db);
    expect(() =>
      withImmediateTransaction(db, () => {
        db.exec("INSERT INTO bot_profiles (bot_id, display_name, created_at) VALUES ('b3', 'Bot3', 100);");
        throw new Error("boom");
      })
    ).toThrow("boom");
    const row = db.query("SELECT COUNT(*) AS c FROM bot_profiles WHERE bot_id = 'b3'").get() as { c: number };
    expect(row.c).toBe(0);
    db.close();
  });
});
