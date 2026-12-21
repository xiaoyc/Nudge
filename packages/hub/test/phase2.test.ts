import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase, seedDefaultProviders } from "../src/db/index.ts";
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
import { bindSkillToBot, bindSkillToInstance, disableSkillOnInstance, importLocalSkill, listEffectiveSkills, mountWorkerSkills, setSkillStatus } from "../src/skills/index.ts";

function setup() {
  const db = openDatabase(":memory:");
  const now = Date.now();
  seedDefaultProviders(db, now);
  db.exec(`
    INSERT INTO machines (machine_id, status, capabilities, last_seen_at) VALUES ('local', 'online', '{}', ${now});
    INSERT INTO projects (project_id, display_name, machine_id, repo_path, integration_branch, created_at)
      VALUES ('p1', 'P1', 'local', '/tmp/p1', 'nudge/p1/integration', ${now}),
             ('p2', 'P2', 'local', '/tmp/p2', 'nudge/p2/integration', ${now});
    INSERT INTO bot_profiles (bot_id, display_name, created_at) VALUES ('b1', 'B1', ${now}), ('b2', 'B2', ${now});
    INSERT INTO channels VALUES ('ch_s1', 'brain_chat', 'B1@P1', 'open', ${now}), ('ch_sg', 'brain_chat', 'B1 Global', 'open', ${now});
    INSERT INTO bot_instances (instance_id, bot_id, project_id, display_name, created_at)
      VALUES ('i1', 'b1', 'p1', 'B1@P1', ${now});
    INSERT INTO sessions (session_id, bot_id, project_id, instance_id, channel_id, kind, title, provider_id, status, created_at, updated_at)
      VALUES ('s1', 'b1', 'p1', 'i1', 'ch_s1', 'home', 'Main', 'opencode', 'idle', ${now}, ${now}),
             ('sg', 'b1', NULL, NULL, 'ch_sg', 'home', 'Global', 'opencode', 'idle', ${now}, ${now});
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

    const dbHits = searchMemory(db, "b1", "p1", "DB");
    expect(dbHits.length).toBe(1);
    expect(dbHits[0]?.rel_path).toBe("topics/db.md");
    expect(dbHits[0]?.status).toBe("sleeping");

    expect(searchMemory(db, "b1", "p1", "trigram").length).toBe(1);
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

    // Prefix + session-scoped tail incremental update + mirror export
    const prefix = assembleFrozenPrefix(db, { botId: "b1", projectId: "p1", instanceId: "i1" });
    expect(prefix.text).toContain("compact summary");
    const globalPrefix = assembleFrozenPrefix(db, { botId: "b1", projectId: null });
    expect(globalPrefix.text).toContain("compact summary");
    expect(globalPrefix.text).toContain("Accessible Projects");
    expect(globalPrefix.text).not.toContain("archived details");
    const tail = buildTailSystemUpdate(db, "s1");
    expect(tail.updateBlock).toContain("[Nudge System Update]");
    const globalTail = buildTailSystemUpdate(db, "sg");
    expect(globalTail.updateBlock).toContain("[Nudge System Update]");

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
    const { token } = resolver.issueToken({ sessionId: "s1" });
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
      if (process.platform !== "win32") {
        expect(statSync(mountedFile).mode & 0o222).toBe(0);
      }

      const mcpRes = callMcpTool({ db, registryRoot: reg }, scope, "skill_read", { skill_id: "tdd" });
      expect(mcpRes.isError).toBeUndefined();
      expect(mcpRes.content[0]?.text).toContain("My Skill");

      chmodSync(mountedFile, 0o644);
    } finally {
      db.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("supports global memory proposals and bot_profile_skills inheritance with instance override", () => {
    const tmp = mkdtempSync(join(tmpdir(), "nudge-global-"));
    const src = join(tmp, "g-skill");
    const reg = join(tmp, "registry");
    mkdirSync(src, { recursive: true });
    writeFileSync(join(src, "SKILL.md"), "# Global Skill");

    const { db } = setup();
    try {
      const gp = createMemoryProposal(db, {
        botId: "b1",
        instanceId: null,
        actionType: "update_memory",
        diffPreview: "+ global note",
        changes: [
          { target_scope: "global", target_path: "MEMORY.md", kind: "memory", base_version: null, proposed_body: "global note" },
        ],
      });
      const inbox = db.query("SELECT item_type, ref_id, instance_id FROM inbox_items WHERE ref_id = ?").get(gp.proposal_id) as any;
      expect(inbox).toEqual({ item_type: "memory_review", ref_id: gp.proposal_id, instance_id: null });
      expect(approveMemoryProposal(db, gp.proposal_id).outcome).toBe("approved");

      importLocalSkill(db, { skillId: "gskill", version: "1.0.0", name: "Global", description: "G", sourceDir: src, registryRoot: reg });
      setSkillStatus(db, "gskill", "1.0.0", "approved");
      bindSkillToBot(db, "b1", "gskill", "1.0.0", "both");

      // Inherited in both global and project sessions
      expect(listEffectiveSkills(db, "b1", null, ["brain", "both"]).map((s) => s.skill_id)).toEqual(["gskill"]);
      expect(listEffectiveSkills(db, "b1", "i1", ["worker", "both"]).map((s) => s.skill_id)).toEqual(["gskill"]);

      // Disabled on instance i1 only -> global still has it
      disableSkillOnInstance(db, "i1", "gskill", "1.0.0");
      expect(listEffectiveSkills(db, "b1", "i1", ["brain", "both"])).toEqual([]);
      expect(listEffectiveSkills(db, "b1", null, ["brain", "both"]).map((s) => s.skill_id)).toEqual(["gskill"]);
    } finally {
      db.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
