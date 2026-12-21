import { existsSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import {
  buildShellCommand,
  getSpawnPlatformOptions,
  killProcessTree,
  resolveSpawnCommand,
} from "../platform/index.ts";
import type {
  ExecOptions,
  ExecResult,
  ExecutorTransport,
  RuntimeHandle,
  SpawnSpec,
  TransportExitEvent,
  TransportLineEvent,
} from "./types.ts";

/**
 * Phase 3 optional cloud adapter over herdr-core (hc) adhering strictly to v5.4 §2.4:
 * - spawn uses hc stream --on <machine> --cwd <cwd> (non-PTY binary pipe)
 * - exec uses hc exec --on <machine>
 * - put uses tar -czf - | hc exec -i --on <machine> (NOT hc put, which targets PTY terminals only)
 * - forward maps remote loopback preview ports to local loopback (ssh -L semantics)
 */
export class HcTransport implements ExecutorTransport {
  private entries = new Map<
    string,
    {
      proc: Bun.Subprocess<"pipe", "pipe", "pipe">;
      seq: number;
      eventCbs: Set<(ev: TransportLineEvent) => void>;
      exitCbs: Set<(ev: TransportExitEvent) => void>;
      exited: boolean;
    }
  >();

  constructor(private readonly hcBin = "hc") {}

  async spawn(machine: string, spec: SpawnSpec): Promise<RuntimeHandle> {
    const cmdArgv = spec.wrapper?.length ? [...spec.wrapper, ...spec.argv] : [...spec.argv];
    const argv = [this.hcBin, "stream", "--on", machine, "--cwd", spec.cwd, "--", ...cmdArgv];
    const resolved = resolveSpawnCommand(argv, spec.env);
    const proc = Bun.spawn(resolved.argv, {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      env: resolved.env,
      ...getSpawnPlatformOptions(),
    });
    const runtimeId = `hc:${machine}:${proc.pid}`;
    const entry = {
      proc,
      seq: 0,
      eventCbs: new Set<(ev: TransportLineEvent) => void>(),
      exitCbs: new Set<(ev: TransportExitEvent) => void>(),
      exited: false,
    };
    this.entries.set(runtimeId, entry);

    const pump = async (stream: "stdout" | "stderr", readable: ReadableStream<Uint8Array>) => {
      const dec = new TextDecoder();
      const reader = readable.getReader();
      let buf = "";
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          let idx: number;
          while ((idx = buf.indexOf("\n")) >= 0) {
            const line = buf.slice(0, idx).replace(/\r$/, "");
            buf = buf.slice(idx + 1);
            for (const cb of entry.eventCbs) cb({ seq: ++entry.seq, stream, line });
          }
        }
      } catch {
        // closed
      }
    };
    const p1 = pump("stdout", proc.stdout);
    const p2 = pump("stderr", proc.stderr);
    proc.exited.then(async (code) => {
      await Promise.allSettled([p1, p2]);
      entry.exited = true;
      for (const cb of entry.exitCbs) {
        cb({ code: typeof code === "number" ? code : null, signal: proc.signalCode ? String(proc.signalCode) : null });
      }
      this.entries.delete(runtimeId);
    });

    return { runtimeId, machine, pid: proc.pid };
  }

  async send(h: RuntimeHandle, line: string): Promise<void> {
    const entry = this.entries.get(h.runtimeId);
    if (!entry || entry.exited) throw new Error(`HcTransport runtime inactive: ${h.runtimeId}`);
    entry.proc.stdin.write(line.endsWith("\n") ? line : `${line}\n`);
    entry.proc.stdin.flush();
  }

  onEvent(h: RuntimeHandle, cb: (ev: TransportLineEvent) => void): void {
    this.entries.get(h.runtimeId)?.eventCbs.add(cb);
  }

  onExit(h: RuntimeHandle, cb: (ev: TransportExitEvent) => void): void {
    this.entries.get(h.runtimeId)?.exitCbs.add(cb);
  }

  async kill(h: RuntimeHandle, signal: NodeJS.Signals = "SIGTERM"): Promise<void> {
    const entry = this.entries.get(h.runtimeId);
    if (!entry || entry.exited) return;
    await killProcessTree(h.pid, entry.proc, signal);
  }

  async exec(machine: string, argv: string[], opts?: ExecOptions): Promise<ExecResult> {
    const args = [this.hcBin, "exec", "--on", machine];
    if (opts?.cwd) args.push("--cwd", opts.cwd);
    args.push("--", ...argv);
    const resolved = resolveSpawnCommand(args, opts?.env);
    const proc = Bun.spawn(resolved.argv, {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      env: resolved.env,
      ...getSpawnPlatformOptions(),
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { code, stdout, stderr };
  }

  /**
   * Streams directory/file over tar | hc exec -i with optional sha256 verification.
   */
  async put(machine: string, localPath: string, remotePath: string, sha256?: string): Promise<void> {
    if (!existsSync(localPath)) throw new Error(`Missing source: ${localPath}`);
    if (sha256) {
      const actual = createHash("sha256").update(readFileSync(localPath)).digest("hex");
      if (actual !== sha256.toLowerCase()) throw new Error(`sha256 mismatch for ${localPath}`);
    }
    const cmd = `tar -czf - -C ${JSON.stringify(localPath)} . | ${JSON.stringify(this.hcBin)} exec -i --on ${JSON.stringify(machine)} -- sh -c ${JSON.stringify(`mkdir -p ${remotePath} && tar -xzf - -C ${remotePath}`)}`;
    const proc = Bun.spawn(buildShellCommand(cmd), {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      ...getSpawnPlatformOptions(),
    });
    const code = await proc.exited;
    if (code !== 0) {
      throw new Error(`HcTransport.put failed (${code}): ${await new Response(proc.stderr).text()}`);
    }
  }

  async forward(machine: string, localPort: number, remotePort: number): Promise<Bun.Subprocess> {
    const resolved = resolveSpawnCommand([this.hcBin, "forward", machine, `${localPort}:${remotePort}`]);
    return Bun.spawn(resolved.argv, {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      env: resolved.env,
      ...getSpawnPlatformOptions(),
    });
  }
}
