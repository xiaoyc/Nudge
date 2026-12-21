import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../src/db/index.ts";
import { ScopeResolver, callMcpTool } from "../src/mcp/index.ts";
import {
  approveMemoryProposal,
  assembleFrozenPrefix,
  buildTailSystemUpdate,
  createMemoryProposal,
  exportMemoryMirror,
  searchMemory,
  upsertMemoryDoc,
} from "../src/memory/index.ts";
import { bindSkillToInstance, importLocalSkill, mountWorkerSkills, setSkillStatus } from "../src/skills/index.ts";

function setup() {
  const db = openDatabase(":memory:");
  const now = Date.now();
  db.exec(`
    INSERT INTO machines (machine_id, status, capabilities, last_seen_at) VALUES ('local', 'online', '{}', ${now});
    INSERT INTO projects (project_id, display_name, machine_id, repo_path, integration_branch, created_at)
      VALUES ('p1', 'P1', 'local', '/tmp/p1', 'nudge/p1/integration', ${now}),
             ('p2', 'P2', 'local', '/tmp/p2', 'nudge/p2/integration', ${now});
    INSERT INTO bot_profiles VALUES ('b1', 'B1', ${now}), ('b2', 'B2', ${now});
    INSERT INTO channels VALUES ('ch_1', 'brain_chat', 'B1@P1', 'open', ${now});
    INSERT INTO bot_instances (instance_id, bot_id, project_id, display_name, brain_cli, worker_cli, brain_channel_id, created_at)
      VALUES ('i1', 'b1', 'p1', 'B1@P1', 'opencode acp', 'opencode acp', 'ch_1', ${now});
  `);
  return { db, resolver: new ScopeResolver(db, "sec") };
}

describe("Phase 2: SSOT Memory, Proposals, Rotation Prefix, and Skill Isolation", () => {
  test("isolates memory search by (bot_id, project_id), supports <3 char LIKE fallback and sleeping topics", () => {
    const { db } = setup();
    upsertMemoryDoc(db, { scope: "shared", kind: "user_profile", relPath: "USER.md", title: "用户偏好", content: "偏好简洁中文" });
    upsertMemoryDoc(db, { scope: "project", botId: "b1", projectId: "p1", kind: "topic", relPath: "topics/db.md", title: "DB 选型", status: "sleeping", content: "本项目使用 SQLite WAL 与 FTS5 trigram" });
    upsertMemoryDoc(db, { scope: "project", botId: "b1", projectId: "p2", kind: "topic", relPath: "topics/secret.md", title: "DB 机密", content: "另一个项目的 DB 配置" });
    upsertMemoryDoc(db, { scope: "global", botId: "b2", kind: "memory", relPath: "MEMORY.md", title: "其它 Bot", content: "B2 专属支付知识" });

    // <3 char English short term "DB" and 2-char Chinese "支付"
    const dbHits = searchMemory(db, "b1", "p1", "DB");
    expect(dbHits.length).toBe(1);
    expect(dbHits[0]?.rel_path).toBe("topics/db.md");
    expect(dbHits[0]?.status).toBe("sleeping");

    const ftsHits = searchMemory(db, "b1", "p1", "trigram");
    expect(ftsHits.length).toBe(1);

    // Must NOT leak b2's memory
    expect(searchMemory(db, "b1", "p1", "支付").length).toBe(0);
    db.close();
  });

  test("handles multi-file archive_compact proposals atomically and detects stale optimistic concurrency", () => {
    const { db } = setup();
    const mem = upsertMemoryDoc(db, { scope: "global", botId: "b1", kind: "memory", relPath: "MEMORY.md", content: "old memory" });

    const p1 = createMemoryProposal(db, {
      instanceId: "i1",
      actionType: "archive_compact",
      diffPreview: "archive old details",
      changes: [
        { target_scope: "global", target_path: "MEMORY.md", kind: "memory", base_version: mem.version, proposed_body: "compact summary" },
        { target_scope: "project", target_path: "topics/archive-1.md", kind: "topic", title: "归档1", base_version: null, proposed_body: "archived details" },
      ],
    });
    const pStale = createMemoryProposal(db, {
      instanceId: "i1",
      actionType: "update_memory",
      diffPreview: "conflicting update",
      changes: [
        { target_scope: "global", target_path: "MEMORY.md", kind: "memory", base_version: mem.version, proposed_body: "should fail stale" },
      ],
    });

    expect(approveMemoryProposal(db, p1.proposal_id).outcome).toBe("approved");
    expect(approveMemoryProposal(db, pStale.proposal_id).outcome).toBe("stale");

    // Prefix + tail incremental update + mirror export
    const prefix = assembleFrozenPrefix(db, "i1");
    expect(prefix.text).toContain("compact summary");
    const tail = buildTailSystemUpdate(db, "i1");
    expect(tail.updateBlock).toContain("[Nudge System Update]");

    const mirrorDir = mkdtempSync(join(tmpdir(), "nudge-mirror-"));
    try {
      expect(exportMemoryMirror(db, mirrorDir)).toBe(2);
      expect(readFileSync(join(mirrorDir, "bots/b1/global/MEMORY.md"), "utf8")).toBe("compact summary");
    } finally {
      rmSync(mirrorDir, { recursive: true, force: true });
    }
    db.close();
  });

  test("locks skill hash on import, rejects unapproved binding, mounts file-only read-only copy, and exposes MCP skill_read", () => {
    const tmp = mkdtempSync(join(tmpdir(), "nudge-skill-"));
    const src = join(tmp, "src-skill");
    const reg = join(tmp, "registry");
    const wt = join(tmp, "wt");
    mkdirSync(src, { recursive: true });
    mkdirSync(wt, { recursive: true });
    writeFileSync(join(src, "SKILL.md"), "# My Skill\nUse concise tests.");

    const { db, resolver } = setup();
    const { token } = resolver.issueToken({ instanceId: "i1" });
    const scope = resolver.resolveToken(token);

    try {
      importLocalSkill(db, { skillId: "tdd", version: "1.0.0", name: "TDD", description: "TDD guide", sourceDir: src, registryRoot: reg });
      expect(() => bindSkillToInstance(db, "i1", "tdd", "1.0.0", "both")).toThrow(/approved/);

      setSkillStatus(db, "tdd", "1.0.0", "approved");
      bindSkillToInstance(db, "i1", "tdd", "1.0.0", "both");

      const mounted = mountWorkerSkills(db, "i1", wt, reg);
      expect(mounted).toBe(1);
      const mountedFile = join(wt, ".nudge/skills/tdd/SKILL.md");
      expect(existsSync(mountedFile)).toBe(true);
      expect(statSync(mountedFile).mode & 0o222).toBe(0); // file is read-only

      // Directory stays writable so cleanup works after chmod -R u+w
      const mcpRes = callMcpTool({ db, registryRoot: reg }, scope, "skill_read", { skill_id: "tdd" });
      expect(mcpRes.isError).toBeUndefined();
      expect(mcpRes.content[0]?.text).toContain("My Skill");

      chmodSync(mountedFile, 0o644);
    } finally {
      db.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
