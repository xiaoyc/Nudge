import { createHash } from "node:crypto";
import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative, resolve } from "node:path";
import type { Database } from "bun:sqlite";

export function getSkillsRegistryRoot(): string {
  return process.env.NUDGE_SKILLS_REGISTRY ?? join(homedir(), ".nudge", "skills_registry");
}

function collectFilesSorted(root: string, dir = root, acc: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) collectFilesSorted(root, full, acc);
    else if (st.isFile()) acc.push(relative(root, full));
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
  const clone = Bun.spawnSync(["git", "clone", "--no-checkout", input.gitUrl, dst], { stdin: "ignore" });
  if (clone.exitCode !== 0) throw new Error(`git clone failed: ${clone.stderr.toString()}`);
  const checkout = Bun.spawnSync(["git", "-C", dst, "checkout", input.commitSha], { stdin: "ignore" });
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

export function readBoundSkill(
  db: Database,
  instanceId: string,
  skillId: string,
  filePath = "SKILL.md",
  registryRoot = getSkillsRegistryRoot()
): string {
  const row = db
    .query(
      `SELECT isx.skill_version, s.status, s.content_hash
       FROM instance_skills isx
       JOIN skills s ON s.skill_id = isx.skill_id AND s.version = isx.skill_version
       WHERE isx.instance_id = ? AND isx.skill_id = ? AND isx.enabled = 1 AND isx.scope IN ('brain', 'both')`
    )
    .get(instanceId, skillId) as { skill_version: string; status: string; content_hash: string } | null;
  if (!row || row.status !== "approved") {
    throw new Error(`Skill ${skillId} is not bound or not approved for this instance`);
  }
  const baseDir = resolve(registryRoot, skillId, row.skill_version);
  if (computeDirectoryHash(baseDir) !== row.content_hash) {
    throw new Error(`Skill integrity mismatch (content_hash) for ${skillId}@${row.skill_version}`);
  }
  const target = resolve(baseDir, filePath);
  if (!target.startsWith(baseDir + "/")) {
    throw new Error("Path traversal blocked");
  }
  return readFileSync(target, "utf8");
}

/**
 * Copies worker/both approved skills into worktree .nudge/skills/ with file-only chmod a-w (v5.4 V53-3).
 */
export function mountWorkerSkills(
  db: Database,
  instanceId: string,
  worktreePath: string,
  registryRoot = getSkillsRegistryRoot()
): number {
  const rows = db
    .query(
      `SELECT isx.skill_id, isx.skill_version, s.content_hash
       FROM instance_skills isx
       JOIN skills s ON s.skill_id = isx.skill_id AND s.version = isx.skill_version
       WHERE isx.instance_id = ? AND isx.enabled = 1 AND isx.scope IN ('worker', 'both') AND s.status = 'approved'`
    )
    .all(instanceId) as Array<{ skill_id: string; skill_version: string; content_hash: string }>;

  for (const r of rows) {
    const src = join(registryRoot, r.skill_id, r.skill_version);
    if (!existsSync(src)) continue;
    if (computeDirectoryHash(src) !== r.content_hash) {
      throw new Error(`Skill integrity check failed before mount: ${r.skill_id}@${r.skill_version}`);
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
