import { mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { Database } from "bun:sqlite";
import type { MemoryDocRow } from "./store.ts";

/**
 * Exports SQLite SSOT memory docs to read-only markdown mirror under ~/.nudge/memory/.
 */
export function exportMemoryMirror(
  db: Database,
  mirrorRoot = join(homedir(), ".nudge", "memory")
): number {
  const docs = db.query("SELECT * FROM memory_docs ORDER BY scope, rel_path").all() as MemoryDocRow[];
  for (const d of docs) {
    let target: string;
    if (d.scope === "shared") {
      target = join(mirrorRoot, "shared", d.rel_path);
    } else if (d.scope === "global") {
      target = join(mirrorRoot, "bots", d.bot_id!, "global", d.rel_path);
    } else {
      target = join(mirrorRoot, "bots", d.bot_id!, "projects", d.project_id!, d.rel_path);
    }
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, d.content, "utf8");
  }
  return docs.length;
}
