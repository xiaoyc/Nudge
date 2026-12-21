import type { ProviderCapabilities } from "@nudge/shared";
import {
  getSpawnSyncPlatformOptions,
  resolveExecutable,
  resolveSpawnCommand,
} from "../../platform/index.ts";
import type { RuntimeHandle } from "../../transport/index.ts";
import {
  isRetryableProviderError,
  type AgentDriver,
  type AgentSession,
  type AgentSessionOptions,
  type AgentTurnResult,
  type ProviderProbeResult,
} from "../types.ts";
import { parsePiModelList, runDisposableJsonRpcProbe } from "./model-parsers.ts";

interface PendingTurn {
  turnId: string;
  resolve: (res: AgentTurnResult) => void;
  reject: (err: Error) => void;
}

/**
 * Native Pi RPC JSON-lines driver (`pi --mode rpc`).
 * Explicitly declares supportsNativeMcp=false & supportsReadOnlyMode=false so it cannot silently serve as Brain.
 */
class PiAgentSession implements AgentSession {
  private handle: RuntimeHandle | null = null;
  private _activeTurnId: string | null = null;
  private pendingTurn: PendingTurn | null = null;
  private lastTurnError: string | null = null;
  private reqCounter = 1;

  readonly capabilities: ProviderCapabilities = {
    supportsNativeResume: false,
    supportsModelHotSwap: true,
    supportsNativeMcp: false,
    supportsReadOnlyMode: false,
    supportsSteer: true,
  };

  constructor(private readonly opts: AgentSessionOptions) {}

  get runtimeId(): string | null {
    return this.handle?.runtimeId ?? null;
  }

  get threadRef(): string | null {
    return null;
  }

  get activeTurnId(): string | null {
    return this._activeTurnId;
  }

  async open(): Promise<void> {
    const argv = [
      this.opts.provider.binaryPath,
      ...(this.opts.provider.args.length ? this.opts.provider.args : ["--mode", "rpc"]),
    ];
    const handle = await this.opts.transport.spawn(this.opts.machine, {
      cwd: this.opts.cwd,
      argv,
      env: this.opts.env,
      mode: "stdio",
    });
    this.handle = handle;

    try {
      this.opts.transport.onEvent(handle, (ev) => {
        if (ev.stream === "stderr") {
          this.opts.onEvent({ type: "stderr_line", line: ev.line });
          return;
        }
        const line = ev.line.trim();
        if (!line) return;
        this.handleLine(line);
      });

      this.opts.transport.onExit(handle, ({ code, signal }) => {
        if (this.pendingTurn) {
          const pt = this.pendingTurn;
          this.pendingTurn = null;
          this._activeTurnId = null;
          pt.reject(new Error(`Pi RPC process exited (code=${code}, signal=${signal})`));
        }
        this.handle = null;
        this.opts.onEvent({ type: "exit", code, signal });
      });

      if (this.opts.model) {
        await this.setModel(this.opts.model).catch(() => {});
      }
    } catch (err) {
      await this.stop().catch(() => {});
      throw err;
    }
  }

  async prompt(turnId: string, text: string): Promise<AgentTurnResult> {
    if (!this.handle) throw new Error("Pi RPC process not started");
    if (this._activeTurnId) throw new Error("Another turn is already active on this Pi session");
    this._activeTurnId = turnId;
    this.lastTurnError = null;

    const donePromise = new Promise<AgentTurnResult>((resolve, reject) => {
      this.pendingTurn = { turnId, resolve, reject };
    });

    await this.opts.transport.send(
      this.handle,
      JSON.stringify({ id: `req-${this.reqCounter++}`, type: "prompt", message: text })
    );

    const timeoutMs = this.opts.promptTimeoutMs ?? 300_000;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        donePromise,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            void this.cancel(turnId).catch(() => {});
            reject(new Error(`Pi RPC turn timeout after ${timeoutMs}ms`));
          }, timeoutMs);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
      if (this._activeTurnId === turnId) {
        this._activeTurnId = null;
        this.pendingTurn = null;
      }
    }
  }

  async steer(text: string): Promise<boolean> {
    if (!this.handle) return false;
    await this.opts.transport.send(
      this.handle,
      JSON.stringify({ id: `req-${this.reqCounter++}`, type: "steer", message: text })
    );
    return true;
  }

  async cancel(turnId: string): Promise<boolean> {
    if (!this.handle || this._activeTurnId !== turnId) return false;
    await this.opts.transport.send(
      this.handle,
      JSON.stringify({ id: `req-${this.reqCounter++}`, type: "abort" })
    );
    return true;
  }

  async setModel(model: string): Promise<boolean> {
    if (!this.handle) return false;
    const parts = model.includes("/") ? model.split("/") : [undefined, model];
    await this.opts.transport.send(
      this.handle,
      JSON.stringify({
        id: `req-${this.reqCounter++}`,
        type: "set_model",
        ...(parts[0] ? { provider: parts[0] } : {}),
        modelId: parts.length > 1 ? parts.slice(1).join("/") : model,
      })
    );
    return true;
  }

  async stop(): Promise<void> {
    if (this.handle) {
      const h = this.handle;
      this.handle = null;
      await this.opts.transport.kill(h, "SIGTERM");
    }
  }

  private handleLine(line: string) {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }

    const turnId = this._activeTurnId ?? "unknown";
    const type = String(msg.type ?? "");

    if (type === "message_update") {
      const ev = (msg.assistantMessageEvent ?? {}) as Record<string, unknown>;
      if (ev.type === "text_delta" && typeof ev.delta === "string") {
        this.opts.onEvent({ type: "text_delta", turnId, delta: ev.delta });
      } else if (ev.type === "thinking_delta" && typeof ev.delta === "string") {
        this.opts.onEvent({ type: "thought_delta", turnId, delta: ev.delta });
      }
      return;
    }

    if (type === "tool_execution_start" || type === "tool_execution_update" || type === "tool_execution_end") {
      const toolCallId = String(msg.toolCallId ?? `pi-tc-${Date.now()}`);
      this.opts.onEvent({
        type: "tool_call",
        turnId,
        toolCallId,
        title: String(msg.toolName ?? toolCallId),
        preserveExistingTitle: !msg.toolName,
        status:
          type === "tool_execution_end"
            ? msg.isError
              ? "failed"
              : "completed"
            : "in_progress",
        kind: typeof msg.toolName === "string" ? msg.toolName : null,
        rawInput: msg.args ?? null,
        rawOutput: msg.result ?? msg.partialResult ?? null,
      });
      return;
    }

    if (type === "error") {
      const errMsg = typeof msg.error === "string" ? msg.error : typeof msg.message === "string" ? msg.message : "Pi RPC error";
      this.lastTurnError = errMsg;
      this.opts.onEvent({ type: "error", turnId, message: errMsg });
      return;
    }

    if (type === "agent_end") {
      const hasErr = Boolean(msg.isError || msg.error || this.lastTurnError);
      const stopReason = msg.aborted ? "cancelled" : hasErr ? "error" : "end_turn";
      const errMsg =
        typeof msg.error === "string" && msg.error.trim()
          ? msg.error.trim()
          : this.lastTurnError ?? undefined;
      const turnResult: AgentTurnResult = hasErr && errMsg
        ? { stopReason, error: errMsg, retryable: isRetryableProviderError(errMsg) }
        : { stopReason };
      this.opts.onEvent({ type: "turn_end", turnId, ...turnResult });
      if (this.pendingTurn) {
        const pt = this.pendingTurn;
        this.pendingTurn = null;
        this._activeTurnId = null;
        pt.resolve(turnResult);
      }
    }
  }
}

export const piDriver: AgentDriver = {
  kind: "pi",
  defaultCapabilities: {
    supportsNativeResume: false,
    supportsModelHotSwap: true,
    supportsNativeMcp: false,
    supportsReadOnlyMode: false,
    supportsSteer: true,
  },
  async open(opts: AgentSessionOptions): Promise<AgentSession> {
    const session = new PiAgentSession(opts);
    await session.open();
    return session;
  },
  async probe(binaryPath: string, args: string[]): Promise<ProviderProbeResult> {
    const resolved = resolveExecutable(binaryPath);
    if (!resolved) return { status: "missing", error: `Executable not found: ${binaryPath}` };
    let version = "detected";
    try {
      const cmd = resolveSpawnCommand([resolved, "--version"]);
      const proc = Bun.spawnSync(cmd.argv, {
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        env: cmd.env,
        timeout: 8000,
        ...getSpawnSyncPlatformOptions(),
      });
      const out = (proc.stdout.toString() + proc.stderr.toString()).trim().split(/\r?\n/)[0] ?? "";
      version = out || "detected";
    } catch (err) {
      return { status: "error", error: err instanceof Error ? err.message : String(err) };
    }

    const rpcArgs = args.length > 0 ? args : ["--mode", "rpc"];
    const models = await runDisposableJsonRpcProbe([resolved, ...rpcArgs], {
      timeoutMs: 10_000,
      run: async ({ send, nextMessage }) => {
        send({ id: "nudge-models", type: "get_available_models" });
        while (true) {
          const msg = await nextMessage();
          if (!msg) return [];
          if (msg.id === "nudge-models" || msg.command === "get_available_models") {
            return parsePiModelList(msg);
          }
        }
      },
    });

    return {
      status: "ready",
      version,
      ...(models.length > 0 ? { models } : {}),
    };
  },
};
