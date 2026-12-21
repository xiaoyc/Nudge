import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { ExecutorTransport } from "../transport/index.ts";

export interface WtListItem {
  branch?: string;
  worktree?: { path?: string };
}

export function getDefaultWtConfigPath(): string {
  return process.env.NUDGE_WT_CONFIG ?? join(homedir(), ".nudge", "wt-automation.toml");
}

/**
 * Isolated Worktrunk automation config (v5.4 §5.1):
 * - Disables host [commit.generation]
 * - Pins [list] json-schema = 2 and deterministic worktree-path template
 */
export function ensureWtAutomationConfig(configPath = getDefaultWtConfigPath()): string {
  if (!existsSync(configPath)) {
    mkdirSync(dirname(configPath), { recursive: true });
    writeFileSync(
      configPath,
      [
        'worktree-path = "{{ repo_path }}/../{{ repo }}.{{ branch | sanitize }}"',
        "",
        "[list]",
        "json-schema = 2",
        "",
      ].join("\n"),
      "utf8"
    );
  }
  return configPath;
}

export interface WtRunnerOptions {
  transport: ExecutorTransport;
  machine: string;
  configPath?: string;
}

export async function runWt(
  opts: WtRunnerOptions,
  cwd: string,
  args: string[],
  timeoutMs = 120_000
) {
  const cfgPath = ensureWtAutomationConfig(opts.configPath);
  const res = await opts.transport.exec(opts.machine, ["wt", ...args], {
    cwd,
    env: { WORKTRUNK_CONFIG_PATH: cfgPath },
    timeoutMs,
  });
  return res;
}

export async function runGit(
  opts: WtRunnerOptions,
  cwd: string,
  args: string[],
  timeoutMs = 60_000
) {
  return opts.transport.exec(opts.machine, ["git", ...args], {
    cwd,
    timeoutMs,
  });
}

/**
 * Phase 0 empirical rule #2: wt list --format=json (Schema 2) stores path at items[].worktree.path.
 */
export async function listWorktrees(opts: WtRunnerOptions, repoPath: string): Promise<WtListItem[]> {
  const res = await runWt(opts, repoPath, ["list", "--format=json"]);
  if (res.code !== 0) {
    throw new Error(`wt list --format=json failed (${res.code}): ${res.stderr || res.stdout}`);
  }
  const parsed = JSON.parse(res.stdout) as { items?: WtListItem[] } | WtListItem[];
  return Array.isArray(parsed) ? parsed : (parsed.items ?? []);
}

export function findWorktreePathByBranch(items: WtListItem[], branch: string): string | null {
  const found = items.find((i) => i.branch === branch);
  return found?.worktree?.path ?? null;
}

export async function gitRevParse(
  opts: WtRunnerOptions,
  cwd: string,
  ref: string
): Promise<string> {
  const res = await runGit(opts, cwd, ["rev-parse", ref]);
  if (res.code !== 0) {
    throw new Error(`git rev-parse ${ref} failed (${res.code}): ${res.stderr}`);
  }
  return res.stdout.trim();
}
