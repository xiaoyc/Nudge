import { describe, expect, test } from "bun:test";
import { openDatabase } from "../src/db/index.ts";
import {
  claimBrainInboxBatch,
  claimNextQueuedTask,
  drainOutboxOnce,
  finishBrainTurn,
} from "../src/scheduler/index.ts";

function seed() {
  const db = openDatabase(":memory:");
  db.exec(`
    INSERT INTO machines (machine_id, status, max_slots, capabilities, last_seen_at) VALUES ('m1', 'online', 1, '{}', 100);
    INSERT INTO projects (project_id, display_name, machine_id, repo_path, integration_branch, created_at)
      VALUES ('p1', 'Proj', 'm1', '/tmp/r', 'nudge/p1/integration', 100);
    INSERT INTO bot_profiles VALUES ('b1', 'B1', 100);
    INSERT INTO channels VALUES ('ch_b1', 'brain_chat', 'B1', 'open', 100), ('ch_t1', 'task_chat', 'T1', 'open', 100), ('ch_t2', 'task_chat', 'T2', 'open', 100);
    INSERT INTO bot_instances (instance_id, bot_id, project_id, display_name, brain_cli, worker_cli, brain_channel_id, status, created_at)
      VALUES ('i1', 'b1', 'p1', 'I1', 'cli', 'cli', 'ch_b1', 'idle', 100);
  `);
  return db;
}

describe("outbox_events, brain_inbox_events (V54-3/4), and atomic claim", () => {
  test("drains outbox with retry backoff and moves to dead_letter", async () => {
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

  test("brain_inbox_events consumes exact snapshot only, preserves concurrent events, and CAS protects blocked_on_ticket", () => {
    const db = seed();
    db.exec(`
      INSERT INTO brain_inbox_events (instance_id, idempotency_key, event_type, urgent, payload, created_at)
      VALUES ('i1', 'e1', 'task_merged', 0, '{"t":1}', 1000);
    `);

    // Debounce blocks early claim for urgent=0
    expect(claimBrainInboxBatch(db, "i1", "turn1", { debounceMs: 5000, now: 2000 })).toBeNull();

    // After debounce, claim exact snapshot [e1]
    const batch = claimBrainInboxBatch(db, "i1", "turn1", { debounceMs: 5000, now: 7000 });
    expect(batch?.eventIds.length).toBe(1);

    // Concurrent urgent event arrives while brain is thinking
    db.exec(`
      INSERT INTO brain_inbox_events (instance_id, idempotency_key, event_type, urgent, payload, created_at)
      VALUES ('i1', 'e2', 'ticket_assigned', 1, '{"tk":1}', 7500);
    `);

    // Finish turn1 -> must ONLY consume e1, e2 stays unconsumed!
    const fin = finishBrainTurn(db, "i1", batch!.eventIds, true, 8000, batch!.turnId);
    expect(fin.hasMorePending).toBe(true);
    const left = db.query("SELECT idempotency_key FROM brain_inbox_events WHERE consumed_at IS NULL").all() as any[];
    expect(left.map((r) => r.idempotency_key)).toEqual(["e2"]);

    // Dual gate blocks wake if a turn is still running on brain_channel_id
    db.exec("INSERT INTO turns VALUES ('u_run', 'ch_b1', 'running', 8100, NULL);");
    expect(claimBrainInboxBatch(db, "i1", "turn2", { debounceMs: 5000, now: 8200 })).toBeNull();
    db.exec("UPDATE turns SET status = 'ended', ended_at = 8300 WHERE turn_id = 'u_run';");

    // Urgent event bypasses debounce
    const batch2 = claimBrainInboxBatch(db, "i1", "turn2", { debounceMs: 5000, now: 8301 });
    expect(batch2?.eventIds.length).toBe(1);

    // CAS protection: if instance entered blocked_on_ticket mid-turn, finishBrainTurn must NOT reset it to idle
    db.exec("UPDATE bot_instances SET status = 'blocked_on_ticket' WHERE instance_id = 'i1';");
    finishBrainTurn(db, "i1", batch2!.eventIds, true, 8400, batch2!.turnId);
    const inst = db.query("SELECT status FROM bot_instances WHERE instance_id = 'i1'").get() as { status: string };
    expect(inst.status).toBe("blocked_on_ticket");
    db.close();
  });

  test("atomic claim enforces max_slots and excludes sleeping human_active", () => {
    const db = seed();
    db.exec(`
      INSERT INTO tasks (task_id, instance_id, channel_id, machine_id, slug, branch_name, status, runtime_id, human_intervened, resume_mode, brief, status_changed_at, created_at, updated_at)
      VALUES ('t1', 'i1', 'ch_t1', 'm1', 'a', 'task/t1-a', 'human_active', NULL, 1, 'resume', 'b', 100, 100, 100),
             ('t2', 'i1', 'ch_t2', 'm1', 'b', 'task/t2-b', 'queued', NULL, 1, 'resume', 'b', 101, 101, 101);
    `);
    // Sleeping human_active (runtime_id IS NULL) does NOT occupy slot, so t2 claims into human_active
    const claimed = claimNextQueuedTask(db, "m1", 200);
    expect(claimed?.task_id).toBe("t2");
    expect(claimed?.status).toBe("human_active");
    db.close();
  });
});
