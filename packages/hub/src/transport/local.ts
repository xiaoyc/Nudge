import { cpSync, existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname } from "node:path";
import type {
  ExecOptions,
  ExecResult,
  ExecutorTransport,
  RuntimeHandle,
  SpawnSpec,
  TransportExitEvent,
  TransportLineEvent,
} from "./types.ts";

interface LocalEntry {
  proc: Bun.Subprocess<"pipe", "pipe", "pipe">;
  seq: number;
  eventCbs: Set<(ev: TransportLineEvent) => void>;
  exitCbs: Set<(ev: TransportExitEvent) => void>;
  exited: boolean;
}

function sha256File(path: string): string {
  const hash = createHash("sha256");
  hash.update(readFileSync(path));
  return hash.digest("hex");
}

function signalCodeToName(sig: number | NodeJS.Signals | null): string | null {
  if (sig === null || sig === undefined) return null;
  return String(sig);
}

/**
 * Phase 1~2 default ExecutorTransport (v5.4 §2.4):
 * Direct non-PTY stdio spawn with detached process group so kill(-pid) reaps child trees.
 */
export class LocalTransport implements ExecutorTransport {
  private entries = new Map<string, LocalEntry>();

  async spawn(machine: string, spec: SpawnSpec): Promise<RuntimeHandle> {
    const argv = spec.wrapper?.length ? [...spec.wrapper, ...spec.argv] : [...spec.argv];
    if (argv.length === 0) throw new Error("LocalTransport.spawn requires non-empty argv");

    const proc = Bun.spawn(argv, {
      cwd: spec.cwd,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      env: spec.env ? { ...process.env, ...spec.env } : process.env,
      detached: true,
    });

    const runtimeId = `local:${proc.pid}`;
    const entry: LocalEntry = {
      proc,
      seq: 0,
      eventCbs: new Set(),
      exitCbs: new Set(),
      exited: false,
    };
    this.entries.set(runtimeId, entry);

    const pump = async (streamName: "stdout" | "stderr", readable: ReadableStream<Uint8Array>) => {
      const decoder = new TextDecoder();
      const reader = readable.getReader();
      let buf = "";
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          let idx: number;
          while ((idx = buf.indexOf("\n")) >= 0) {
            const line = buf.slice(0, idx).replace(/\r$/, "");
            buf = buf.slice(idx + 1);
            const ev: TransportLineEvent = { seq: ++entry.seq, stream: streamName, line };
            for (const cb of entry.eventCbs) cb(ev);
          }
        }
        if (buf.length > 0) {
          const ev: TransportLineEvent = {
            seq: ++entry.seq,
            stream: streamName,
            line: buf.replace(/\r$/, ""),
          };
          for (const cb of entry.eventCbs) cb(ev);
        }
      } catch {
        // stream closed on kill/exit
      }
    };

    const stdoutPump = pump("stdout", proc.stdout);
    const stderrPump = pump("stderr", proc.stderr);

    proc.exited.then(async (code) => {
      await Promise.allSettled([stdoutPump, stderrPump]);
      entry.exited = true;
      const ev: TransportExitEvent = {
        code: typeof code === "number" ? code : null,
        signal: signalCodeToName(proc.signalCode ?? null),
      };
      for (const cb of entry.exitCbs) cb(ev);
      this.entries.delete(runtimeId);
    });

    return { runtimeId, machine, pid: proc.pid };
  }

  async send(h: RuntimeHandle, line: string): Promise<void> {
    const entry = this.entries.get(h.runtimeId);
    if (!entry || entry.exited) {
      throw new Error(`Runtime not active: ${h.runtimeId}`);
    }
    const payload = line.endsWith("\n") ? line : `${line}\n`;
    entry.proc.stdin.write(payload);
    entry.proc.stdin.flush();
  }

  onEvent(h: RuntimeHandle, cb: (ev: TransportLineEvent) => void): void {
    const entry = this.entries.get(h.runtimeId);
    if (!entry) throw new Error(`Unknown runtime: ${h.runtimeId}`);
    entry.eventCbs.add(cb);
  }

  onExit(h: RuntimeHandle, cb: (ev: TransportExitEvent) => void): void {
    const entry = this.entries.get(h.runtimeId);
    if (!entry) throw new Error(`Unknown runtime: ${h.runtimeId}`);
    entry.exitCbs.add(cb);
  }

  async kill(h: RuntimeHandle, signal: NodeJS.Signals = "SIGTERM"): Promise<void> {
    const entry = this.entries.get(h.runtimeId);
    if (!entry || entry.exited) return;

    const killGroup = (sig: NodeJS.Signals) => {
      try {
        process.kill(-h.pid, sig);
      } catch {
        try {
          entry.proc.kill(sig);
        } catch {
          // already exited
        }
      }
    };

    killGroup(signal);
    const waitResult = await Promise.race([
      entry.proc.exited.then(() => "exited" as const),
      Bun.sleep(1500).then(() => "timeout" as const),
    ]);
    if (waitResult === "timeout" && !entry.exited) {
      killGroup("SIGKILL");
      await Promise.race([entry.proc.exited, Bun.sleep(1500)]);
    }
  }

  async exec(_machine: string, argv: string[], opts?: ExecOptions): Promise<ExecResult> {
    // Always close stdin (Phase 0 wt v0.85.1 rule: prevent interactive LLM prompts)
    const proc = Bun.spawn(argv, {
      cwd: opts?.cwd,
      env: opts?.env ? { ...process.env, ...opts.env } : process.env,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      detached: true,
    });

    let timer: ReturnType<typeof setTimeout> | undefined;
    if (opts?.timeoutMs && opts.timeoutMs > 0) {
      timer = setTimeout(() => {
        try {
          process.kill(-proc.pid, "SIGKILL");
        } catch {
          proc.kill("SIGKILL");
        }
      }, opts.timeoutMs);
    }

    try {
      const [stdout, stderr, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      return { code, stdout, stderr };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async put(_machine: string, localPath: string, remotePath: string, sha256?: string): Promise<void> {
    if (!existsSync(localPath)) {
      throw new Error(`put source does not exist: ${localPath}`);
    }
    const st = statSync(localPath);
    if (st.isFile() && sha256) {
      const actual = sha256File(localPath);
      if (actual !== sha256.toLowerCase()) {
        throw new Error(`sha256 mismatch for ${localPath}: expected ${sha256}, got ${actual}`);
      }
    }
    if (st.isDirectory()) {
      mkdirSync(remotePath, { recursive: true });
      cpSync(localPath, remotePath, { recursive: true, force: true });
    } else {
      mkdirSync(dirname(remotePath), { recursive: true });
      cpSync(localPath, remotePath, { force: true });
    }
  }
}
