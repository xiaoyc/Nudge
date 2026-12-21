// Phase 0 Probe #1: Runtime SQLite FTS5 trigram + Nudge v5.4 §9.1 DDL smoke test
// Usage: bun scripts/phase0/01-sqlite-ddl.ts
import { Database } from "bun:sqlite";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

function configureCustomSqlite() {
  if (process.platform !== "darwin") return "platform-default";
  const candidates = [
    process.env.NUDGE_SQLITE_LIB,
    "/opt/homebrew/opt/sqlite/lib/libsqlite3.dylib",
    "/usr/local/opt/sqlite/lib/libsqlite3.dylib",
  ].filter(Boolean) as string[];
  for (const lib of candidates) {
    if (existsSync(lib)) {
      Database.setCustomSQLite(lib);
      return lib;
    }
  }
  return "system-libsqlite3 (WARNING: install Homebrew sqlite if FTS5 trigram fails)";
}

const sqliteLib = configureCustomSqlite();
console.log("[P0-01] sqlite lib:", sqliteLib);

const db = new Database(":memory:");
db.exec("PRAGMA foreign_keys = ON;");
db.exec("PRAGMA busy_timeout = 5000;");
db.exec("PRAGMA synchronous = NORMAL;");

const ver = db.query("SELECT sqlite_version() AS v").get() as { v: string };
console.log("[P0-01] sqlite_version:", ver.v);

// 1) FTS5 trigram probe
db.exec("CREATE VIRTUAL TABLE temp.fts_probe USING fts5(x, tokenize='trigram');");
db.exec("INSERT INTO temp.fts_probe VALUES ('微信支付回调幂等处理方案');");
const probeHit = db.query("SELECT COUNT(*) AS c FROM temp.fts_probe WHERE fts_probe MATCH '回调幂等'").get() as { c: number };
if (probeHit.c !== 1) throw new Error(`fts_probe failed: ${probeHit.c}`);
db.exec("DROP TABLE temp.fts_probe;");

// 2) Extract §9.1 DDL from docs/DESIGN.md
const designPath = resolve(import.meta.dir, "../../docs/DESIGN.md");
const designText = readFileSync(designPath, "utf8");
const m = designText.match(/## \*\*9\.1 SQLite DDL[\s\S]*?```sql\n([\s\S]*?)```/);
if (!m) throw new Error("Failed to extract §9.1 SQLite DDL from docs/DESIGN.md");
db.exec(m[1]);

// 3) RETURNING + CHECK + partial unique upsert + inbox_items + FK cascade + VACUUM FTS5
db.exec("INSERT INTO machines (machine_id, status, capabilities, last_seen_at) VALUES ('m1', 'online', '{}', 100);");
const mRow = db.query("SELECT transport FROM machines WHERE machine_id = 'm1'").get() as { transport: string };
if (mRow.transport !== "local") throw new Error(`Expected default transport 'local', got ${mRow.transport}`);

const insertedProj = db.query(
  "INSERT INTO projects (project_id, display_name, machine_id, repo_path, integration_branch, created_at) VALUES ('p1', 'Proj', 'm1', '/tmp/repo', 'nudge/p1/integration', 100) RETURNING project_id"
).get() as { project_id: string };
if (insertedProj.project_id !== "p1") throw new Error("RETURNING failed");

let checkRejected = false;
try {
  db.exec("INSERT INTO projects (project_id, display_name, machine_id, repo_path, integration_branch, integration_alert, created_at) VALUES ('p_bad', 'Bad', 'm1', '/tmp/bad', 'nudge/bad/integration', 'boom', 100);");
} catch {
  checkRejected = true;
}
if (!checkRejected) throw new Error("Expected integration_alert CHECK to reject missing timestamp");

db.exec("UPDATE projects SET integration_alert = 'sync conflict', integration_alert_at = 200 WHERE project_id = 'p1';");
db.exec("INSERT INTO bot_profiles VALUES ('b1', 'Bot1', 100), ('b2', 'Bot2', 100);");
db.exec("INSERT INTO channels VALUES ('ch_b1', 'brain_chat', 'B1', 'open', 100), ('ch_b2', 'brain_chat', 'B2', 'open', 100), ('ch_t1', 'task_chat', 'T1', 'open', 100), ('ch_t2', 'task_chat', 'T2', 'open', 100), ('ch_tk', 'ticket', 'TK', 'open', 100);");
db.exec("INSERT INTO bot_instances (instance_id, bot_id, project_id, display_name, brain_cli, worker_cli, brain_channel_id, created_at) VALUES ('i1', 'b1', 'p1', 'I1', 'cli', 'cli', 'ch_b1', 100), ('i2', 'b2', 'p1', 'I2', 'cli', 'cli', 'ch_b2', 100);");
db.exec("INSERT INTO turns (turn_id, channel_id, status, started_at) VALUES ('u1', 'ch_b1', 'running', 100);");

db.exec("INSERT INTO messages (channel_id, seq, rev, turn_id, kind, tool_call_id, sender_role, sender_id, content, created_at) VALUES ('ch_b1', 1, 1, 'u1', 'tool_call', 'tc_1', 'brain', 'i1', 'pending', 100);");
db.exec("INSERT INTO messages (channel_id, seq, rev, turn_id, kind, tool_call_id, sender_role, sender_id, content, created_at) VALUES ('ch_b1', 2, 2, 'u1', 'tool_call', 'tc_1', 'brain', 'i1', 'completed', 101) ON CONFLICT(channel_id, tool_call_id) WHERE tool_call_id IS NOT NULL DO UPDATE SET content = excluded.content, rev = excluded.rev;");
const up = db.query("SELECT content, rev FROM messages WHERE channel_id = 'ch_b1' AND tool_call_id = 'tc_1'").get() as { content: string; rev: number };
if (up.content !== "completed" || up.rev !== 2) throw new Error(`Upsert mismatch: ${JSON.stringify(up)}`);

db.exec("INSERT INTO tasks (task_id, instance_id, channel_id, machine_id, slug, branch_name, status, brief, stall_alert_at, status_changed_at, created_at, updated_at) VALUES ('t1', 'i1', 'ch_t1', 'm1', 'fix-pay', 'task/t1-fix-pay', 'running', 'b', 150, 100, 100, 150), ('t2', 'i1', 'ch_t2', 'm1', 'fix-auth', 'task/t2-fix-auth', 'paused_guardrail', 'b', NULL, 160, 100, 160);");
const inbox = db.query("SELECT item_type || ':' || ref_id AS k FROM inbox_items ORDER BY item_type, ref_id").all() as { k: string }[];
const keys = inbox.map((r) => r.k).join(",");
if (!keys.includes("task_stalled:t1@150") || !keys.includes("task_guardrail:t2#1") || !keys.includes("integration_alert:p1@200")) {
  throw new Error(`Unexpected inbox_items: ${keys}`);
}

db.exec("INSERT INTO brain_inbox_events (instance_id, idempotency_key, event_type, payload, claimed_turn_id, created_at) VALUES ('i1', 'k1', 'task_merged', '{}', 'u1', 100), ('i1', 'k2', 'ticket_assigned', '{}', NULL, 105);");
db.exec("UPDATE brain_inbox_events SET consumed_at = 200 WHERE id IN (SELECT id FROM brain_inbox_events WHERE claimed_turn_id = 'u1');");
const unconsumed = db.query("SELECT COUNT(*) AS c FROM brain_inbox_events WHERE instance_id = 'i1' AND consumed_at IS NULL").get() as { c: number };
if (unconsumed.c !== 1) throw new Error(`Expected 1 unconsumed brain inbox event, got ${unconsumed.c}`);

db.exec("INSERT INTO permission_requests (request_id, channel_id, task_id, instance_id, tool_name, detail, created_at) VALUES ('pr1', 'ch_t1', 't1', 'i1', 'bash', '{}', 100);");
db.exec("INSERT INTO tickets (ticket_id, channel_id, from_instance_id, to_instance_id, title, details, created_at, updated_at) VALUES ('tk1', 'ch_tk', 'i1', 'i2', 'help', 'details', 100, 100);");
db.exec("DELETE FROM turns WHERE turn_id = 'u1';");
const nullTurn = db.query("SELECT COUNT(*) AS c FROM messages WHERE turn_id IS NULL").get() as { c: number };
if (nullTurn.c !== 1) throw new Error("Expected ON DELETE SET NULL on messages.turn_id");

db.exec("DELETE FROM bot_instances WHERE instance_id = 'i1';");
const counts = db.query("SELECT (SELECT COUNT(*) FROM permission_requests) AS pr, (SELECT COUNT(*) FROM tickets) AS tk, (SELECT COUNT(*) FROM tasks) AS t").get() as { pr: number; tk: number; t: number };
if (counts.pr !== 0 || counts.tk !== 0 || counts.t !== 0) throw new Error(`Cascade delete failed: ${JSON.stringify(counts)}`);

db.exec("INSERT INTO memory_docs (id, doc_id, bot_id, scope, project_id, kind, rel_path, title, content, byte_size, updated_at) VALUES (10, 'd1', 'b2', 'global', NULL, 'memory', 'MEMORY.md', '支付重试', '微信支付回调幂等处理方案', 36, 100);");
db.exec("VACUUM;");
const ftsHit = db.query("SELECT COUNT(*) AS c FROM memory_fts WHERE memory_fts MATCH '回调幂等'").get() as { c: number };
if (ftsHit.c !== 1) throw new Error("FTS5 hit failed after VACUUM");

console.log("[P0-01] PASS — all SQLite FTS5 trigram + v5.4 DDL smoke assertions passed");
