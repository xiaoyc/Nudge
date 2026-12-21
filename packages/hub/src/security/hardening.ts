import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { Database } from "bun:sqlite";

/**
 * §12 Optional Security Hardening Switches (all disabled by default in Phase 1).
 */
export interface HardeningConfig {
  enableTipTamperCheck: boolean;
  enableReadOnlyCommandFilter: boolean;
  enableOsSandbox: boolean;
  enablePasskey: boolean;
}

export const DEFAULT_HARDENING_CONFIG: HardeningConfig = {
  enableTipTamperCheck: false,
  enableReadOnlyCommandFilter: false,
  enableOsSandbox: false,
  enablePasskey: false,
};

const DANGEROUS_RO_PATTERNS: RegExp[] = [
  /\brg\b.*\s--pre\b/,
  /\bfd\b.*\s(-x|--exec)\b/,
  /\bgit\b.*\s-c\s+/,
  /\bgit\s+diff\b.*\s(--output|--ext-diff)\b/,
  /(?:^|\s)[12]?>>?\s*\S/,
];

export function checkReadOnlyShellCommand(cmd: string): { allowed: boolean; reason?: string } {
  for (const re of DANGEROUS_RO_PATTERNS) {
    if (re.test(cmd)) {
      return { allowed: false, reason: `Read-only policy blocked dangerous argument matching ${re}` };
    }
  }
  return { allowed: true };
}

export function verifyIntegrationTipUnchanged(
  db: Database,
  projectId: string,
  actualTipSha: string
): boolean {
  const row = db
    .query("SELECT integration_tip_sha FROM projects WHERE project_id = ?")
    .get(projectId) as { integration_tip_sha: string | null } | null;
  if (!row?.integration_tip_sha) return true;
  if (row.integration_tip_sha !== actualTipSha) {
    db.query(
      "UPDATE projects SET integration_alert = ?, integration_alert_at = ? WHERE project_id = ?"
    ).run(
      `防篡改拦截：集成分支 tip (${actualTipSha.slice(0, 7)}) 与 Hub 账本 (${row.integration_tip_sha.slice(0, 7)}) 不一致`,
      Date.now(),
      projectId
    );
    return false;
  }
  return true;
}

export function buildOsSandboxWrapper(platform = process.platform): string[] {
  if (platform === "darwin") return ["sandbox-exec", "-f", "~/.nudge/sandbox.sb"];
  if (platform === "linux") return ["bwrap", "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc"];
  return [];
}

export function backupDatabaseVacuumInto(db: Database, destPath: string): void {
  mkdirSync(dirname(destPath), { recursive: true });
  const escaped = destPath.replace(/'/g, "''");
  db.exec(`VACUUM INTO '${escaped}'`);
}
