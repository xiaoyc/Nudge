import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  type Stats,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, win32 } from "node:path";

/**
 * Unified cross-platform OS primitives (AGENTS.md §2).
 * All platform differences are confined to this module; business layers must never
 * hardcode POSIX assumptions (`process.kill(-pid)`, `sh -c`, `chmod -R`, `"/"`).
 */

export interface PlatformSpawnOptions {
  detached: boolean;
  windowsHide: boolean;
}

export function getSpawnPlatformOptions(
  platform: NodeJS.Platform = process.platform
): PlatformSpawnOptions {
  if (platform === "win32") {
    return { detached: false, windowsHide: true };
  }
  return { detached: true, windowsHide: true };
}

export function getSpawnSyncPlatformOptions(): { windowsHide: true } {
  return { windowsHide: true };
}

export function withLocalhostNoProxy(
  env?: Record<string, string | undefined>,
  baseEnv: Record<string, string | undefined> = process.env
): Record<string, string | undefined> {
  const merged: Record<string, string | undefined> = { ...env };
  const rawList = [
    baseEnv.NO_PROXY,
    baseEnv.no_proxy,
    env?.NO_PROXY,
    env?.no_proxy,
  ]
    .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
    .flatMap((v) => v.split(","))
    .map((s) => s.trim())
    .filter(Boolean);
  const seen = new Set(rawList.map((s) => s.toLowerCase()));
  for (const host of ["127.0.0.1", "localhost"]) {
    if (!seen.has(host)) {
      rawList.push(host);
      seen.add(host);
    }
  }
  const value = rawList.join(",");
  merged.NO_PROXY = value;
  merged.no_proxy = value;
  return merged;
}

export function resolveChildEnv(
  overrides?: Record<string, string | undefined>,
  baseEnv: Record<string, string | undefined> = process.env,
  platform: NodeJS.Platform = process.platform
): Record<string, string | undefined> {
  if (!overrides) return { ...baseEnv };
  const result: Record<string, string | undefined> = { ...baseEnv };

  if (platform === "win32") {
    const overrideKeysLower = new Set(Object.keys(overrides).map((k) => k.toLowerCase()));
    for (const key of Object.keys(result)) {
      if (overrideKeysLower.has(key.toLowerCase())) {
        delete result[key];
      }
    }
  }

  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) {
      delete result[key];
    } else {
      result[key] = value;
    }
  }
  return result;
}

// --- Windows .cmd/.bat shim bypass (aligned with Orca process-host/windows-cmd-shim-resolution.ts) ---

const MAX_SHIM_BYTES = 64 * 1024;
const SHIM_CACHE_LIMIT = 256;
const DEFAULT_PATHEXT = ".COM;.EXE;.BAT;.CMD;.VBS;.VBE;.JS;.JSE;.WSF;.WSH;.MSC";
const DIRECT_TARGET_EXTENSIONS = [".exe", ".com"];
const UNSAFE_SHIM_PATH = /[%^&|<>":\r\n]/;

const DP0 = String.raw`(?:%~dp0|%dp0%)\\?`;
const DP0_NODE_EXE = `"${DP0}node\\.exe"`;
const dp0Path = (group: string): string => `"${DP0}(?<${group}>[^"\\r\\n]+)"`;

const ECHO_OFF = String.raw`@echo off\n`;
const FIND_DP0 = String.raw`GOTO start\n:find_dp0\nSET dp0=%~dp0\nEXIT /b\n:start\nSETLOCAL\nCALL :find_dp0\n`;
const NODE_PATH_BLOCK = String.raw`(?:@IF NOT DEFINED NODE_PATH \(\n@SET "NODE_PATH=(?<nodePath>[^"\r\n]*)"\n\) ELSE \(\n@SET "NODE_PATH=(?<nodePathElse>[^"\r\n]*)"\n\)\n)?`;
const PATHEXT_STRIP = String.raw`SET PATHEXT=%PATHEXT:;\.JS;=;%`;

const NPM_PROG_NODE_SHIM = new RegExp(
  String.raw`^${ECHO_OFF}${FIND_DP0}IF EXIST ${DP0_NODE_EXE} \(\nSET "_prog=${DP0}node\.exe"\n\) ELSE \(\nSET "_prog=node"\n${PATHEXT_STRIP}\n\)\nendLocal & goto #_undefined_# 2>NUL \|\| title %COMSPEC% & "%_prog%" +${dp0Path("script")} +%\*$`,
  "i"
);

const BRANCHED_NODE_SHIM = new RegExp(
  String.raw`^(?:@SETLOCAL\n)?${NODE_PATH_BLOCK}@?IF EXIST ${DP0_NODE_EXE} \(\n${DP0_NODE_EXE} +${dp0Path("script")} +%\*\n\) ELSE \(\n(?:@?SETLOCAL\n)?@?${PATHEXT_STRIP}\nnode +${dp0Path("scriptElse")} +%\*\n\)$`,
  "i"
);

const NPM_DIRECT_SHIM = new RegExp(
  String.raw`^${ECHO_OFF}(?:${FIND_DP0})?${dp0Path("target")} +%\*$`,
  "i"
);

const PNPM_DIRECT_SHIM = new RegExp(String.raw`^(?:@SETLOCAL\n)?@?${dp0Path("target")} +%\*$`, "i");

export type ParsedWindowsCmdShim =
  | { kind: "node"; script: string; nodePathPrefix?: string }
  | { kind: "direct"; target: string };

export interface WindowsCmdShimResolution {
  program: string;
  prefixArgs: string[];
  env?: Record<string, string | undefined>;
}

const shimParseCache = new Map<
  string,
  { mtimeMs: number; size: number; parsed: ParsedWindowsCmdShim | null }
>();
const shimNodeCache = new Map<string, string | null>();

function isPlainRelativeWinPath(spelled: string): boolean {
  return !UNSAFE_SHIM_PATH.test(spelled) && !win32.isAbsolute(spelled);
}

function canonicalizeShim(contents: string): string {
  return contents
    .replace(/^\uFEFF/, "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .join("\n");
}

function statRegularFile(filePath: string): Stats | null {
  try {
    const st = statSync(filePath);
    return st.isFile() ? st : null;
  } catch {
    return null;
  }
}

function firstEnvKey(env: Record<string, string | undefined>, name: string): string | undefined {
  const lower = name.toLowerCase();
  return Object.keys(env).find((key) => key.toLowerCase() === lower && env[key] !== undefined);
}

export function parseWindowsCmdShim(contents: string): ParsedWindowsCmdShim | null {
  const canonical = canonicalizeShim(contents);

  const prog = NPM_PROG_NODE_SHIM.exec(canonical)?.groups;
  if (prog?.script) {
    return isPlainRelativeWinPath(prog.script) ? { kind: "node", script: prog.script } : null;
  }

  const branched = BRANCHED_NODE_SHIM.exec(canonical)?.groups;
  if (branched?.script) {
    if (branched.script !== branched.scriptElse || !isPlainRelativeWinPath(branched.script)) {
      return null;
    }
    const nodePath = branched.nodePath;
    if (nodePath === undefined) {
      return { kind: "node", script: branched.script };
    }
    if (nodePath.includes("%") || branched.nodePathElse !== `${nodePath};%NODE_PATH%`) {
      return null;
    }
    return { kind: "node", script: branched.script, nodePathPrefix: nodePath };
  }

  for (const pattern of [NPM_DIRECT_SHIM, PNPM_DIRECT_SHIM]) {
    const target = pattern.exec(canonical)?.groups?.target;
    if (target) {
      return isPlainRelativeWinPath(target) ? { kind: "direct", target } : null;
    }
  }
  return null;
}

function probeShimNode(directory: string, pathValue: string, pathExtValue: string): string | null {
  const sibling = win32.join(directory, "node.exe");
  if (statRegularFile(sibling)) return sibling;

  const extensions = pathExtValue
    .split(";")
    .map((ext) => ext.trim().toLowerCase())
    .filter((ext) => ext.startsWith("."));

  for (const entry of pathValue.split(";")) {
    const trimmed = entry.trim().replace(/^"(.*)"$/, "$1");
    if (!trimmed || !win32.isAbsolute(trimmed)) continue;
    for (const ext of extensions) {
      const candidate = win32.join(trimmed, `node${ext}`);
      if (!statRegularFile(candidate)) continue;
      return ext === ".exe" ? candidate : null;
    }
  }
  return null;
}

function resolveShimNode(directory: string, env: Record<string, string | undefined>): string | null {
  const pathKey = firstEnvKey(env, "PATH");
  const pathValue = (pathKey ? env[pathKey] : undefined) ?? "";
  const pathExtKey = firstEnvKey(env, "PATHEXT");
  const pathExtValue = (pathExtKey ? env[pathExtKey] : undefined) || DEFAULT_PATHEXT;
  const cacheKey = `${directory}\n${pathValue}\n${pathExtValue}`;
  const cached = shimNodeCache.get(cacheKey);
  if (cached !== undefined && (cached === null || statRegularFile(cached))) {
    return cached;
  }
  const resolved = probeShimNode(directory, pathValue, pathExtValue);
  if (shimNodeCache.size >= SHIM_CACHE_LIMIT) shimNodeCache.clear();
  shimNodeCache.set(cacheKey, resolved);
  return resolved;
}

export function resolveWindowsCmdShim(
  program: string,
  env: Record<string, string | undefined> = process.env
): WindowsCmdShimResolution | null {
  if (!win32.isAbsolute(program)) return null;
  const st = statRegularFile(program);
  if (!st || st.size > MAX_SHIM_BYTES) return null;

  const cached = shimParseCache.get(program);
  let parsed: ParsedWindowsCmdShim | null;
  if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
    parsed = cached.parsed;
  } else {
    let contents: string;
    try {
      contents = readFileSync(program, "utf8");
    } catch {
      return null;
    }
    parsed = parseWindowsCmdShim(contents);
    if (shimParseCache.size >= SHIM_CACHE_LIMIT) shimParseCache.clear();
    shimParseCache.set(program, { mtimeMs: st.mtimeMs, size: st.size, parsed });
  }
  if (!parsed) return null;

  const directory = win32.dirname(program);
  if (parsed.kind === "direct") {
    const target = win32.resolve(directory, parsed.target);
    const lower = target.toLowerCase();
    if (!DIRECT_TARGET_EXTENSIONS.some((ext) => lower.endsWith(ext))) return null;
    return statRegularFile(target) ? { program: target, prefixArgs: [] } : null;
  }

  const script = win32.resolve(directory, parsed.script);
  if (!statRegularFile(script)) return null;
  const node = resolveShimNode(directory, env);
  if (!node) return null;

  if (!parsed.nodePathPrefix) {
    return { program: node, prefixArgs: [script] };
  }
  const nodePathKey = firstEnvKey(env, "NODE_PATH") ?? "NODE_PATH";
  const existing = env[nodePathKey];
  const nextEnv: Record<string, string | undefined> = {
    ...env,
    [nodePathKey]: existing ? `${parsed.nodePathPrefix};${existing}` : parsed.nodePathPrefix,
  };
  return { program: node, prefixArgs: [script], env: nextEnv };
}

export function resolveSpawnCommand(
  argv: string[],
  env?: Record<string, string | undefined>,
  platform: NodeJS.Platform = process.platform
): { argv: string[]; env: Record<string, string | undefined> } {
  const mergedEnv = resolveChildEnv(env, process.env, platform);
  if (platform !== "win32" || argv.length === 0) {
    return { argv, env: mergedEnv };
  }
  const resolved = resolveExecutable(argv[0]!) ?? argv[0]!;
  if (/\.(cmd|bat)$/i.test(resolved)) {
    const shim = resolveWindowsCmdShim(resolved, mergedEnv);
    if (shim) {
      return {
        argv: [shim.program, ...shim.prefixArgs, ...argv.slice(1)],
        env: shim.env ? resolveChildEnv(shim.env, mergedEnv, platform) : mergedEnv,
      };
    }
  }
  return { argv: [resolved, ...argv.slice(1)], env: mergedEnv };
}

export async function killProcessTree(
  pid: number,
  proc?: { kill: (sig?: NodeJS.Signals | number) => unknown; exited?: Promise<unknown> },
  signal: NodeJS.Signals = "SIGTERM"
): Promise<void> {
  if (!Number.isFinite(pid) || pid <= 0) return;

  if (process.platform === "win32") {
    const sysTaskkill = join(process.env.SystemRoot || "C:\\Windows", "System32", "taskkill.exe");
    const taskkillBin = existsSync(sysTaskkill) ? sysTaskkill : "taskkill";
    let killed = false;
    try {
      const res = Bun.spawnSync([taskkillBin, "/PID", String(pid), "/T", "/F"], {
        stdin: "ignore",
        stdout: "ignore",
        stderr: "ignore",
        ...getSpawnSyncPlatformOptions(),
      });
      killed = res.exitCode === 0;
    } catch {
      killed = false;
    }
    if (!killed) {
      try {
        proc?.kill(signal);
      } catch {
        // already exited
      }
      try {
        process.kill(pid, signal);
      } catch {
        // already exited
      }
    }
    if (proc?.exited) {
      await Promise.race([proc.exited.catch(() => {}), Bun.sleep(1500)]);
    }
    return;
  }

  const killGroup = (sig: NodeJS.Signals) => {
    try {
      process.kill(-pid, sig);
    } catch {
      try {
        proc?.kill(sig);
      } catch {
        // already exited
      }
    }
  };

  killGroup(signal);
  if (proc?.exited) {
    const waitResult = await Promise.race([
      proc.exited.then(() => "exited" as const).catch(() => "exited" as const),
      Bun.sleep(1500).then(() => "timeout" as const),
    ]);
    if (waitResult === "timeout") {
      killGroup("SIGKILL");
      await Promise.race([proc.exited.catch(() => {}), Bun.sleep(1500)]);
    }
  }
}

export function buildShellCommand(cmd: string): string[] {
  if (process.platform === "win32") {
    return ["cmd.exe", "/d", "/s", "/c", cmd];
  }
  return ["sh", "-c", cmd];
}

export function makeDirLink(target: string, linkPath: string): void {
  const absTarget = resolve(target);
  const absLink = resolve(linkPath);
  if (!existsSync(absTarget) || existsSync(absLink)) return;
  mkdirSync(dirname(absLink), { recursive: true });
  const linkType = process.platform === "win32" ? "junction" : "dir";
  symlinkSync(absTarget, absLink, linkType);
}

export function isPathInside(childPath: string, parentPath: string): boolean {
  const rel = relative(resolve(parentPath), resolve(childPath));
  return rel.length > 0 && !rel.startsWith("..") && !isAbsolute(rel);
}

export function makeTreeWritable(dirPath: string): void {
  if (!existsSync(dirPath)) return;
  const st = lstatSync(dirPath);
  if (st.isSymbolicLink()) return;
  try {
    chmodSync(dirPath, st.isDirectory() ? 0o755 : 0o644);
  } catch {
    // ignore permission errors on unreachable entries
  }
  if (!st.isDirectory()) return;
  let entries: string[];
  try {
    entries = readdirSync(dirPath);
  } catch {
    return;
  }
  for (const entry of entries) {
    makeTreeWritable(join(dirPath, entry));
  }
}

export function removeDirRecursiveSafe(dirPath: string): void {
  if (!existsSync(dirPath)) return;
  makeTreeWritable(dirPath);
  rmSync(dirPath, { recursive: true, force: true });
}

export function resolveExecutable(binaryPath: string): string | null {
  const trimmed = binaryPath.trim();
  if (!trimmed) return null;
  if (existsSync(trimmed)) return resolve(trimmed);
  const found = Bun.which(trimmed);
  return found ?? null;
}

/**
 * Resolves a local Worktrunk binary, avoiding Windows Terminal's `WindowsApps\wt.exe` collision.
 */
export function resolveLocalWorktrunkBinary(binaryName = "wt"): string | null {
  const resolved = resolveExecutable(binaryName);
  if (!resolved) return null;
  if (process.platform === "win32" && /\\windowsapps\\wt(\.exe)?$/i.test(resolved)) {
    return null;
  }
  return resolved;
}
