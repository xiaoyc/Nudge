import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

let customSqliteConfigured = false;
let activeSqliteLib = "default";

export function configureCustomSqlite(): string {
  if (customSqliteConfigured) return activeSqliteLib;
  customSqliteConfigured = true;
  if (process.platform !== "darwin") {
    activeSqliteLib = "platform-default";
    return activeSqliteLib;
  }
  const candidates = [
    process.env.NUDGE_SQLITE_LIB,
    "/opt/homebrew/opt/sqlite/lib/libsqlite3.dylib",
    "/usr/local/opt/sqlite/lib/libsqlite3.dylib",
  ].filter(Boolean) as string[];

  for (const lib of candidates) {
    if (existsSync(lib)) {
      Database.setCustomSQLite(lib);
      activeSqliteLib = lib;
      return activeSqliteLib;
    }
  }
  activeSqliteLib = "system-libsqlite3";
  return activeSqliteLib;
}

export function applyConnectionPragmas(db: Database): void {
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA synchronous = NORMAL;");
  db.exec("PRAGMA foreign_keys = ON;");
  db.exec("PRAGMA busy_timeout = 5000;");
}

function assertFts5Trigram(db: Database): void {
  db.exec("CREATE VIRTUAL TABLE temp.fts_probe USING fts5(x, tokenize='trigram');");
  db.exec("INSERT INTO temp.fts_probe VALUES ('微信支付回调幂等测试');");
  const row = db
    .query("SELECT COUNT(*) AS c FROM temp.fts_probe WHERE fts_probe MATCH '回调幂等'")
    .get() as { c: number };
  db.exec("DROP TABLE temp.fts_probe;");
  if (row.c !== 1) {
    throw new Error("SQLite FTS5 trigram self-check failed");
  }
}

export function migrateDatabase(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version    TEXT PRIMARY KEY,
      applied_at INTEGER NOT NULL
    );
  `);
  const existing = db
    .query("SELECT version FROM schema_migrations WHERE version = ?")
    .get("v6.1.0") as { version: string } | null;
  if (existing) return;

  const schemaPath = resolve(import.meta.dir, "schema.sql");
  const sql = readFileSync(schemaPath, "utf8");
  db.exec(sql);
  db.query("INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)").run(
    "v6.1.0",
    Date.now()
  );
}

export function openDatabase(dbPath: string, opts?: { migrate?: boolean }): Database {
  configureCustomSqlite();
  if (dbPath !== ":memory:") {
    mkdirSync(dirname(dbPath), { recursive: true });
  }
  const db = new Database(dbPath);
  applyConnectionPragmas(db);
  assertFts5Trigram(db);
  if (opts?.migrate !== false) {
    migrateDatabase(db);
  }
  return db;
}

let txDepth = 0;

export function withImmediateTransaction<T>(db: Database, fn: () => T): T {
  if (db.inTransaction) {
    const sp = `nudge_sp_${++txDepth}`;
    db.exec(`SAVEPOINT ${sp}`);
    try {
      const result = fn();
      db.exec(`RELEASE SAVEPOINT ${sp}`);
      return result;
    } catch (err) {
      try {
        db.exec(`ROLLBACK TO SAVEPOINT ${sp}`);
        db.exec(`RELEASE SAVEPOINT ${sp}`);
      } catch {
        // ignore
      }
      throw err;
    }
  }
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // ignore rollback errors if SQLite already auto-rolled back
    }
    throw err;
  }
}
