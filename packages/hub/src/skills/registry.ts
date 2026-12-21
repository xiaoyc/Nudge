import { createHash } from "node:crypto";
import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative, resolve } from "node:path";
import type { Database } from "bun:sqlite";
import { getSpawnSyncPlatformOptions, isPathInside } from "../platform/index.ts";

export function getSkillsRegistryRoot(): string {
  return process.env.NUDGE_SKILLS_REGISTRY ?? join(homedir(), ".nudge", "skills_registry");
}

function collectFilesSorted(root: string, dir = root, acc: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) collectFilesSorted(root, full, acc);
    else if (st.isFile()) acc.push(relative(root, full).replace(/\\/g, "/"));
  }
  return acc.sort();
}

export function computeDirectoryHash(dirPath: string): string {
  const hash = createHash("sha256");
  for (const rel of collectFilesSorted(dirPath)) {
    hash.update(rel + "\0");
    hash.update(readFileSync(join(dirPath, rel)));
    hash.update("\0");
  }
  return hash.digest("hex");
}

export function importLocalSkill(
  db: Database,
  input: {
    skillId: string;
    version: string;
    name: string;
    description: string;
    sourceDir: string;
    registryRoot?: string;
  }
) {
  if (!existsSync(input.sourceDir)) throw new Error(`Skill source dir not found: ${input.sourceDir}`);
  const root = input.registryRoot ?? getSkillsRegistryRoot();
  const dst = join(root, input.skillId, input.version);
  mkdirSync(dst, { recursive: true });
  cpSync(input.sourceDir, dst, { recursive: true, force: true });
  const contentHash = computeDirectoryHash(dst);
  const now = Date.now();
  return db
    .query(
      `INSERT INTO skills (skill_id, version, name, description, source_type, source_url, content_hash, status, created_at)
       VALUES (?, ?, ?, ?, 'local', ?, ?, 'pending_review', ?)
       RETURNING *`
    )
    .get(input.skillId, input.version, input.name, input.description, input.sourceDir, contentHash, now);
}

/**
 * Phase 3 P3-02: Import a skill from Git URL locked to a specific commit SHA.
 */
export function importGitSkill(
  db: Database,
  input: {
    skillId: string;
    version: string;
    name: string;
    description: string;
    gitUrl: string;
    commitSha: string;
    registryRoot?: string;
  }
) {
  if (!/^[0-9a-f]{7,40}$/i.test(input.commitSha)) {
    throw new Error(`Invalid commit SHA: ${input.commitSha}`);
  }
  const root = input.registryRoot ?? getSkillsRegistryRoot();
  const dst = join(root, input.skillId, input.version);
  mkdirSync(dst, { recursive: true });
  const clone = Bun.spawnSync(["git", "clone", "--no-checkout", input.gitUrl, dst], {
    stdin: "ignore",
    ...getSpawnSyncPlatformOptions(),
  });
  if (clone.exitCode !== 0) throw new Error(`git clone failed: ${clone.stderr.toString()}`);
  const checkout = Bun.spawnSync(["git", "-C", dst, "checkout", input.commitSha], {
    stdin: "ignore",
    ...getSpawnSyncPlatformOptions(),
  });
  if (checkout.exitCode !== 0) throw new Error(`git checkout ${input.commitSha} failed`);

  const contentHash = computeDirectoryHash(dst);
  const now = Date.now();
  return db
    .query(
      `INSERT INTO skills (skill_id, version, name, description, source_type, source_url, content_hash, status, created_at)
       VALUES (?, ?, ?, ?, 'git', ?, ?, 'pending_review', ?)
       RETURNING *`
    )
    .get(input.skillId, input.version, input.name, input.description, `${input.gitUrl}#${input.commitSha}`, contentHash, now);
}

export function setSkillStatus(
  db: Database,
  skillId: string,
  version: string,
  status: "approved" | "disabled"
): void {
  db.query("UPDATE skills SET status = ? WHERE skill_id = ? AND version = ?").run(status, skillId, version);
}

export function bindSkillToBot(
  db: Database,
  botId: string,
  skillId: string,
  skillVersion: string,
  scope: "brain" | "worker" | "both" = "both"
): void {
  const skill = db
    .query("SELECT status FROM skills WHERE skill_id = ? AND version = ?")
    .get(skillId, skillVersion) as { status: string } | null;
  if (!skill || skill.status !== "approved") {
    throw new Error(`Skill ${skillId}@${skillVersion} must be approved before binding`);
  }
  db.query(
    `INSERT INTO bot_profile_skills (bot_id, skill_id, skill_version, scope)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(bot_id, skill_id) DO UPDATE SET skill_version = excluded.skill_version, scope = excluded.scope`
  ).run(botId, skillId, skillVersion, scope);
}

export function unbindSkillFromBot(db: Database, botId: string, skillId: string): void {
  db.query("DELETE FROM bot_profile_skills WHERE bot_id = ? AND skill_id = ?").run(botId, skillId);
}

export function bindSkillToInstance(
  db: Database,
  instanceId: string,
  skillId: string,
  skillVersion: string,
  scope: "brain" | "worker" | "both" = "both"
): void {
  const skill = db
    .query("SELECT status FROM skills WHERE skill_id = ? AND version = ?")
    .get(skillId, skillVersion) as { status: string } | null;
  if (!skill || skill.status !== "approved") {
    throw new Error(`Skill ${skillId}@${skillVersion} must be approved before binding`);
  }
  db.query(
    `INSERT INTO instance_skills (instance_id, skill_id, skill_version, scope, enabled)
     VALUES (?, ?, ?, ?, 1)
     ON CONFLICT(instance_id, skill_id) DO UPDATE SET skill_version = excluded.skill_version, scope = excluded.scope, enabled = 1`
  ).run(instanceId, skillId, skillVersion, scope);
}

export function disableSkillOnInstance(
  db: Database,
  instanceId: string,
  skillId: string,
  skillVersion: string
): void {
  db.query(
    `INSERT INTO instance_skills (instance_id, skill_id, skill_version, scope, enabled)
     VALUES (?, ?, ?, 'both', 0)
     ON CONFLICT(instance_id, skill_id) DO UPDATE SET enabled = 0`
  ).run(instanceId, skillId, skillVersion);
}

export function unbindSkillFromInstance(db: Database, instanceId: string, skillId: string): void {
  db.query("DELETE FROM instance_skills WHERE instance_id = ? AND skill_id = ?").run(
    instanceId,
    skillId
  );
}

export interface EffectiveSkill {
  skill_id: string;
  version: string;
  name: string;
  description: string;
  content_hash: string;
  scope: "brain" | "worker" | "both";
  source: "bot" | "instance";
}

export function listEffectiveSkills(
  db: Database,
  botId: string,
  instanceId: string | null,
  scopes: Array<"brain" | "worker" | "both">
): EffectiveSkill[] {
  const allowed = new Set(scopes);
  const byId = new Map<string, EffectiveSkill>();

  const botRows = db
    .query(
      `SELECT bs.skill_id, bs.skill_version AS version, s.name, s.description, s.content_hash, bs.scope
       FROM bot_profile_skills bs
       JOIN skills s ON s.skill_id = bs.skill_id AND s.version = bs.skill_version
       WHERE bs.bot_id = ? AND s.status = 'approved'`
    )
    .all(botId) as Array<Omit<EffectiveSkill, "source">>;

  for (const r of botRows) {
    if (allowed.has(r.scope)) {
      byId.set(r.skill_id, { ...r, source: "bot" });
    }
  }

  if (instanceId !== null) {
    const instRows = db
      .query(
        `SELECT isx.skill_id, isx.skill_version AS version, s.name, s.description, s.content_hash, isx.scope, isx.enabled, s.status
         FROM instance_skills isx
         JOIN skills s ON s.skill_id = isx.skill_id AND s.version = isx.skill_version
         WHERE isx.instance_id = ?`
      )
      .all(instanceId) as Array<Omit<EffectiveSkill, "source"> & { enabled: number; status: string }>;

    for (const r of instRows) {
      if (r.enabled === 0) {
        byId.delete(r.skill_id);
        continue;
      }
      if (r.status === "approved" && allowed.has(r.scope)) {
        byId.set(r.skill_id, {
          skill_id: r.skill_id,
          version: r.version,
          name: r.name,
          description: r.description,
          content_hash: r.content_hash,
          scope: r.scope,
          source: "instance",
        });
      }
    }
  }

  return Array.from(byId.values());
}

export function readBoundSkill(
  db: Database,
  botId: string,
  instanceId: string | null,
  skillId: string,
  filePath = "SKILL.md",
  registryRoot = getSkillsRegistryRoot()
): string {
  const effective = listEffectiveSkills(db, botId, instanceId, ["brain", "both"]);
  const row = effective.find((s) => s.skill_id === skillId);
  if (!row) {
    throw new Error(`Skill ${skillId} is not bound or not approved for this session`);
  }
  const baseDir = resolve(registryRoot, skillId, row.version);
  if (computeDirectoryHash(baseDir) !== row.content_hash) {
    throw new Error(`Skill integrity mismatch (content_hash) for ${skillId}@${row.version}`);
  }
  const target = resolve(baseDir, filePath);
  if (!isPathInside(target, baseDir)) {
    throw new Error("Path traversal blocked");
  }
  return readFileSync(target, "utf8");
}

/**
 * Copies worker/both approved skills (Bot-level + Instance override) into worktree .nudge/skills/.
 */
export function mountWorkerSkills(
  db: Database,
  instanceId: string,
  worktreePath: string,
  registryRoot = getSkillsRegistryRoot()
): number {
  const inst = db
    .query("SELECT bot_id FROM bot_instances WHERE instance_id = ?")
    .get(instanceId) as { bot_id: string } | null;
  if (!inst) return 0;

  const rows = listEffectiveSkills(db, inst.bot_id, instanceId, ["worker", "both"]);

  for (const r of rows) {
    const src = join(registryRoot, r.skill_id, r.version);
    if (!existsSync(src)) continue;
    if (computeDirectoryHash(src) !== r.content_hash) {
      throw new Error(`Skill integrity check failed before mount: ${r.skill_id}@${r.version}`);
    }
    const dst = join(worktreePath, ".nudge", "skills", r.skill_id);
    mkdirSync(dst, { recursive: true });
    cpSync(src, dst, { recursive: true, force: true });
    // File-level read-only ONLY (do NOT lock directory write bits so rm -rf / wt remove works)
    for (const rel of collectFilesSorted(dst)) {
      chmodSync(join(dst, rel), 0o444);
    }
  }
  return rows.length;
}
