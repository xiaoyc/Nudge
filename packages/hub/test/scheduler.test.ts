import { describe, expect, test } from "bun:test";
import { openDatabase, seedDefaultProviders } from "../src/db/index.ts";
import {
  claimBrainInboxBatch,
  claimNextQueuedTask,
  drainOutboxOnce,
  finishBrainTurn,
  listSessionsWithPendingBrainInbox,
} from "../src/scheduler/index.ts";

function seed() {
  const db = openDatabase(":memory:");
  seedDefaultProviders(db, 100);
  db.exec(`
    INSERT INTO machines (machine_id, status, max_slots, capabilities, last_seen_at) VALUES ('m1', 'online', 1, '{}', 100);
    INSERT INTO projects (project_id, display_name, machine_id, repo_path, integration_branch, created_at)
      VALUES ('p1', 'Proj', 'm1', '/tmp/r', 'nudge/p1/integration', 100);
    INSERT INTO bot_profiles (bot_id, display_name, created_at) VALUES ('b1', 'B1', 100);
    INSERT INTO channels VALUES ('ch_home', 'brain_chat', 'Home', 'open', 100), ('ch_chat', 'brain_chat', 'Chat', 'open', 100), ('ch_t1', 'task_chat', 'T1', 'open', 100), ('ch_t2', 'task_chat', 'T2', 'open', 100);
    INSERT INTO bot_instances (instance_id, bot_id, project_id, display_name, ticket_blocked, created_at)
      VALUES ('i1', 'b1', 'p1', 'I1', 0, 100);
    INSERT INTO sessions (session_id, bot_id, project_id, instance_id, channel_id, kind, title, provider_id, status, created_at, updated_at)
      VALUES ('s_home', 'b1', 'p1', 'i1', 'ch_home', 'home', 'Home', 'opencode', 'idle', 100, 100),
             ('s_chat', 'b1', 'p1', 'i1', 'ch_chat', 'chat', 'Side Chat', 'codex', 'idle', 100, 100);
  `);
  return db;
}

describe("outbox_events, per-session brain_inbox_events, and atomic claim", () => {
  test("drains outbox with retry backoff", async () => {
    const db = seed();
    db.exec(`
      INSERT INTO outbox_events (idempotency_key, event_type, payload, status, created_at)
      VALUES ('ok1', 'spawn_task', '{}', 'pending', 100),
             ('bad1', 'cancel_turn', '{}', 'pending', 100);
    `);
    const handled: string[] = [];
    await drainOutboxOnce(db, async (ev) => {
      handled.push(ev.idempotency_key);
      if (ev.idempotency_key === "bad1") throw new Error("fail");
    });
    expect(handled).toEqual(["ok1", "bad1"]);
    const bad = db.query("SELECT status, retry_count FROM outbox_events WHERE idempotency_key = 'bad1'").get() as any;
    expect(bad.status).toBe("pending");
    expect(bad.retry_count).toBe(1);
    db.close();
  });

  test("routes brain_inbox_events per session, consumes exact snapshot, and respects ticket_blocked", () => {
    const db = seed();
    db.exec(`
      INSERT INTO brain_inbox_events (instance_id, target_session_id, idempotency_key, event_type, urgent, payload, created_at)
      VALUES ('i1', 's_chat', 'e1', 'task_merged', 0, '{"t":1}', 1000),
             ('i1', NULL, 'e_home', 'ticket_assigned', 1, '{"tk":1}', 1200);
    `);

    const pendingSessions = listSessionsWithPendingBrainInbox(db).sort();
    expect(pendingSessions).toEqual(["s_chat", "s_home"]);

    // Debounce blocks early claim for urgent=0 on s_chat
    expect(claimBrainInboxBatch(db, "s_chat", "turn1", { debounceMs: 5000, now: 2000 })).toBeNull();

    // After debounce, claim exact snapshot [e1] on s_chat
    const batch = claimBrainInboxBatch(db, "s_chat", "turn1", { debounceMs: 5000, now: 7000 });
    expect(batch?.eventIds.length).toBe(1);
    expect(batch?.sessionId).toBe("s_chat");

    // s_home is independent and claims urgent ticket_assigned immediately
    const homeBatch = claimBrainInboxBatch(db, "s_home", "turn_h", { debounceMs: 5000, now: 7100 });
    expect(homeBatch?.eventIds.length).toBe(1);
    finishBrainTurn(db, "s_home", homeBatch!.eventIds, true, 7200, homeBatch!.turnId);

    // Concurrent event on s_chat arrives mid-turn
    db.exec(`
      INSERT INTO brain_inbox_events (instance_id, target_session_id, idempotency_key, event_type, urgent, payload, created_at)
      VALUES ('i1', 's_chat', 'e2', 'task_failed', 1, '{"t":2}', 7500);
    `);

    const fin = finishBrainTurn(db, "s_chat", batch!.eventIds, true, 8000, batch!.turnId);
    expect(fin.hasMorePending).toBe(true);

    // ticket_blocked blocks new brain_inbox claims until unblocked
    db.exec("UPDATE bot_instances SET ticket_blocked = 1 WHERE instance_id = 'i1';");
    expect(claimBrainInboxBatch(db, "s_chat", "turn2", { debounceMs: 5000, now: 8100 })).toBeNull();
    db.exec("UPDATE bot_instances SET ticket_blocked = 0 WHERE instance_id = 'i1';");

    const batch2 = claimBrainInboxBatch(db, "s_chat", "turn2", { debounceMs: 5000, now: 8200 });
    expect(batch2?.eventIds.length).toBe(1);
    finishBrainTurn(db, "s_chat", batch2!.eventIds, true, 8300, batch2!.turnId);
    db.close();
  });

  test("atomic claim enforces max_slots and excludes sleeping human_active", () => {
    const db = seed();
    db.exec(`
      INSERT INTO tasks (task_id, instance_id, channel_id, machine_id, slug, branch_name, status, runtime_id, human_intervened, resume_mode, brief, status_changed_at, created_at, updated_at)
      VALUES ('t1', 'i1', 'ch_t1', 'm1', 'a', 'task/t1-a', 'human_active', NULL, 1, 'resume', 'b', 100, 100, 100),
             ('t2', 'i1', 'ch_t2', 'm1', 'b', 'task/t2-b', 'queued', NULL, 1, 'resume', 'b', 101, 101, 101);
    `);
    const claimed = claimNextQueuedTask(db, "m1", 200);
    expect(claimed?.task_id).toBe("t2");
    expect(claimed?.status).toBe("human_active");
    db.close();
  });

  test("finishBrainTurn bounds repeated inbox failures and dead-letters after maxAttempts", () => {
    const db = seed();
    db.exec(`
      INSERT INTO brain_inbox_events (instance_id, target_session_id, idempotency_key, event_type, urgent, payload, created_at)
      VALUES ('i1', 's_chat', 'e_flaky', 'task_failed', 1, '{"t":9}', 1000);
    `);

    const b1 = claimBrainInboxBatch(db, "s_chat", "t1", { now: 1100 });
    expect(b1?.eventIds.length).toBe(1);
    const f1 = finishBrainTurn(db, "s_chat", b1!.eventIds, false, 1200, b1!.turnId, { errorMessage: "boom1" });
    expect(f1.deadLettered).toBe(false);

    const b2 = claimBrainInboxBatch(db, "s_chat", "t2", { now: 1300 });
    expect(b2?.eventIds.length).toBe(1);
    const f2 = finishBrainTurn(db, "s_chat", b2!.eventIds, false, 1400, b2!.turnId, { errorMessage: "boom2" });
    expect(f2.deadLettered).toBe(false);

    const b3 = claimBrainInboxBatch(db, "s_chat", "t3", { now: 1500 });
    expect(b3?.eventIds.length).toBe(1);
    const f3 = finishBrainTurn(db, "s_chat", b3!.eventIds, false, 1600, b3!.turnId, { errorMessage: "boom3" });
    expect(f3.deadLettered).toBe(true);
    expect(f3.hasMorePending).toBe(false);

    // No longer re-claimed forever
    expect(claimBrainInboxBatch(db, "s_chat", "t4", { now: 99999 })).toBeNull();
    const row = db
      .query("SELECT attempts, last_error, consumed_at FROM brain_inbox_events WHERE idempotency_key = 'e_flaky'")
      .get() as { attempts: number; last_error: string; consumed_at: number | null };
    expect(row.attempts).toBe(3);
    expect(row.last_error).toBe("boom3");
    expect(row.consumed_at).toBe(1600);
    db.close();
  });

  test("finishBrainTurn fails fast on non-retryable errors without retrying 3 times", () => {
    const db = seed();
    db.exec(`
      INSERT INTO brain_inbox_events (instance_id, target_session_id, idempotency_key, event_type, urgent, payload, created_at)
      VALUES ('i1', 's_chat', 'e_auth', 'task_failed', 1, '{"t":10}', 1000);
    `);

    const b1 = claimBrainInboxBatch(db, "s_chat", "t1", { now: 1100 });
    const f1 = finishBrainTurn(db, "s_chat", b1!.eventIds, false, 1200, b1!.turnId, {
      errorMessage: "usageLimitExceeded",
      retryable: false,
    });
    expect(f1.deadLettered).toBe(true);
    expect(claimBrainInboxBatch(db, "s_chat", "t2", { now: 99999 })).toBeNull();
    const row = db
      .query("SELECT attempts, last_error, consumed_at FROM brain_inbox_events WHERE idempotency_key = 'e_auth'")
      .get() as { attempts: number; last_error: string; consumed_at: number | null };
    expect(row.attempts).toBe(1);
    expect(row.last_error).toBe("usageLimitExceeded");
    expect(row.consumed_at).toBe(1200);
    db.close();
  });
});
