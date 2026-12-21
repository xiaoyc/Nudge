import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { resolveLocalWorktrunkBinary } from "../platform/index.ts";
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

export function resolveWorktrunkBinForMachine(machine: string): string | null {
  const configured = process.env.NUDGE_WT_BIN?.trim();
  if (machine !== "local") return configured || "wt";
  return resolveLocalWorktrunkBinary(configured || "wt");
}

export async function runWt(
  opts: WtRunnerOptions,
  cwd: string,
  args: string[],
  timeoutMs = 120_000
) {
  const wtBin = resolveWorktrunkBinForMachine(opts.machine);
  if (!wtBin) {
    throw new Error(
      "未检测到 Worktrunk CLI（当前 `wt` 指向 Windows Terminal 或未安装），请安装 Worktrunk 或设置 NUDGE_WT_BIN。"
    );
  }
  const cfgPath = ensureWtAutomationConfig(opts.configPath);
  const res = await opts.transport.exec(opts.machine, [wtBin, ...args], {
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

function parseGitWorktreePorcelain(output: string): WtListItem[] {
  const items: WtListItem[] = [];
  let currentPath: string | undefined;
  let currentBranch: string | undefined;
  const flush = () => {
    if (currentPath || currentBranch) {
      items.push({
        branch: currentBranch,
        worktree: currentPath ? { path: currentPath } : undefined,
      });
    }
    currentPath = undefined;
    currentBranch = undefined;
  };
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) {
      flush();
    } else if (line.startsWith("worktree ")) {
      currentPath = line.slice("worktree ".length);
    } else if (line.startsWith("branch ")) {
      const ref = line.slice("branch ".length);
      currentBranch = ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : ref;
    }
  }
  flush();
  return items;
}

/**
 * Lists worktrees via Worktrunk (Schema 2 JSON) when installed, or native `git worktree list --porcelain`.
 */
export async function listWorktrees(opts: WtRunnerOptions, repoPath: string): Promise<WtListItem[]> {
  if (!resolveWorktrunkBinForMachine(opts.machine)) {
    const gitRes = await runGit(opts, repoPath, ["worktree", "list", "--porcelain"]);
    if (gitRes.code !== 0) {
      throw new Error(`git worktree list failed (${gitRes.code}): ${gitRes.stderr || gitRes.stdout}`);
    }
    return parseGitWorktreePorcelain(gitRes.stdout);
  }
  const res = await runWt(opts, repoPath, ["list", "--format=json"]);
  if (res.code !== 0) {
    throw new Error(`wt list --format=json failed (${res.code}): ${res.stderr || res.stdout}`);
  }
  const raw = res.stdout.trim();
  if (!raw) {
    throw new Error(
      `wt list --format=json returned empty stdout (stderr=${res.stderr.trim() || "<empty>"})`
    );
  }
  let parsed: { items?: WtListItem[] } | WtListItem[];
  try {
    parsed = JSON.parse(raw) as { items?: WtListItem[] } | WtListItem[];
  } catch (err) {
    throw new Error(
      `wt list --format=json returned invalid JSON (${err instanceof Error ? err.message : String(err)}): ${raw.slice(0, 200)}`
    );
  }
  return Array.isArray(parsed) ? parsed : (parsed.items ?? []);
}

export async function createWorktreeBranch(
  opts: WtRunnerOptions,
  repoPath: string,
  branchName: string,
  baseBranch: string
): Promise<string> {
  if (resolveWorktrunkBinForMachine(opts.machine)) {
    const res = await runWt(opts, repoPath, [
      "switch",
      "-c",
      branchName,
      "--base",
      baseBranch,
      "--yes",
      "--no-cd",
    ]);
    if (res.code !== 0) {
      throw new Error(`wt switch -c failed (${res.code}): ${res.stderr || res.stdout}`);
    }
    const refreshed = await listWorktrees(opts, repoPath);
    const existingPath = findWorktreePathByBranch(refreshed, branchName);
    if (!existingPath) {
      throw new Error(`Could not resolve worktree path for branch ${branchName}`);
    }
    return existingPath;
  }

  const sanitized = branchName.replace(/[^a-zA-Z0-9._-]+/g, "-");
  const wtPath = join(dirname(repoPath), `${basename(repoPath)}.${sanitized}`);
  await runGit(opts, repoPath, ["worktree", "prune"]);
  const hasBranch =
    (await runGit(opts, repoPath, ["show-ref", "--verify", "--quiet", `refs/heads/${branchName}`])).code === 0;
  const args = hasBranch
    ? ["worktree", "add", wtPath, branchName]
    : ["worktree", "add", "-b", branchName, wtPath, baseBranch];
  const res = await runGit(opts, repoPath, args);
  if (res.code !== 0) {
    throw new Error(`git worktree add failed (${res.code}): ${res.stderr || res.stdout}`);
  }
  return wtPath;
}

export async function removeWorktreeBranch(
  opts: WtRunnerOptions,
  repoPath: string,
  branchName: string,
  worktreePath: string | null,
  deleteBranch = true
): Promise<void> {
  if (resolveWorktrunkBinForMachine(opts.machine)) {
    const args = ["remove", "-f"];
    if (deleteBranch) args.push("-D");
    args.push("--foreground", branchName, "--yes");
    await runWt(opts, repoPath, args).catch(() => {});
    return;
  }
  if (worktreePath) {
    await runGit(opts, repoPath, ["worktree", "remove", "--force", worktreePath]).catch(() => {});
  }
  await runGit(opts, repoPath, ["worktree", "prune"]).catch(() => {});
  if (deleteBranch) {
    await runGit(opts, repoPath, ["branch", "-D", branchName]).catch(() => {});
  }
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
