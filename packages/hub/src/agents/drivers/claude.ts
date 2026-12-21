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
import { parseClaudeModelList, runDisposableJsonRpcProbe } from "./model-parsers.ts";

interface PendingTurn {
  turnId: string;
  resolve: (res: AgentTurnResult) => void;
  reject: (err: Error) => void;
}

/**
 * Native Claude Code stream-json bidirectional stdio driver (Orca / T3 Code style).
 * Uses: -p --output-format stream-json --input-format stream-json --verbose --include-partial-messages
 */
class ClaudeAgentSession implements AgentSession {
  private handle: RuntimeHandle | null = null;
  private _threadRef: string | null = null;
  private _activeTurnId: string | null = null;
  private pendingTurn: PendingTurn | null = null;

  readonly capabilities: ProviderCapabilities = {
    supportsNativeResume: true,
    supportsModelHotSwap: false,
    supportsNativeMcp: true,
    supportsReadOnlyMode: true,
    supportsSteer: false,
  };

  constructor(private readonly opts: AgentSessionOptions) {
    this._threadRef = opts.threadRef ?? null;
  }

  get runtimeId(): string | null {
    return this.handle?.runtimeId ?? null;
  }

  get threadRef(): string | null {
    return this._threadRef;
  }

  get activeTurnId(): string | null {
    return this._activeTurnId;
  }

  async open(): Promise<void> {
    const argv = [
      this.opts.provider.binaryPath,
      ...this.opts.provider.args,
      "-p",
      "--output-format",
      "stream-json",
      "--input-format",
      "stream-json",
      "--verbose",
      "--include-partial-messages",
      "--permission-mode",
      this.opts.executionMode === "read_only" ? "plan" : "acceptEdits",
    ];
    if (this.opts.model) {
      argv.push("--model", this.opts.model);
    }
    if (this.opts.threadRef) {
      argv.push("--resume", this.opts.threadRef);
    }
    if (this.opts.mcp) {
      const mcpConfig = JSON.stringify({
        mcpServers: {
          [this.opts.mcp.name ?? "nudge"]: {
            type: "http",
            url: this.opts.mcp.url,
            headers: { Authorization: `Bearer ${this.opts.mcp.token}` },
          },
        },
      });
      argv.push("--mcp-config", mcpConfig);
    }

    const handle = await this.opts.transport.spawn(this.opts.machine, {
      cwd: this.opts.cwd,
      argv,
      env: this.opts.env,
      mode: "stdio",
    });
    this.handle = handle;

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
        pt.reject(new Error(`Claude Code exited (code=${code}, signal=${signal})`));
      }
      this.handle = null;
      this.opts.onEvent({ type: "exit", code, signal });
    });
  }

  async prompt(turnId: string, text: string): Promise<AgentTurnResult> {
    if (!this.handle) throw new Error("Claude Code process not started");
    if (this._activeTurnId) throw new Error("Another turn is already active on this Claude session");
    this._activeTurnId = turnId;

    const donePromise = new Promise<AgentTurnResult>((resolve, reject) => {
      this.pendingTurn = { turnId, resolve, reject };
    });

    await this.opts.transport.send(
      this.handle,
      JSON.stringify({
        type: "user",
        message: { role: "user", content: text },
      })
    );

    const timeoutMs = this.opts.promptTimeoutMs ?? 300_000;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        donePromise,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            void this.stop().catch(() => {});
            reject(new Error(`Claude turn timeout after ${timeoutMs}ms`));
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

  async cancel(turnId: string): Promise<boolean> {
    if (!this.handle || this._activeTurnId !== turnId) return false;
    await this.stop();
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

    if (typeof msg.session_id === "string" && msg.session_id) {
      this._threadRef = msg.session_id;
    }

    const turnId = this._activeTurnId ?? "unknown";
    const type = String(msg.type ?? "");

    if (type === "stream_event") {
      const ev = (msg.event ?? {}) as Record<string, unknown>;
      const delta = (ev.delta ?? {}) as Record<string, unknown>;
      if (ev.type === "content_block_delta") {
        if (delta.type === "text_delta" && typeof delta.text === "string") {
          this.opts.onEvent({ type: "text_delta", turnId, delta: delta.text });
        } else if (delta.type === "thinking_delta" && typeof delta.thinking === "string") {
          this.opts.onEvent({ type: "thought_delta", turnId, delta: delta.thinking });
        }
      }
      return;
    }

    if (type === "assistant") {
      const message = (msg.message ?? {}) as Record<string, unknown>;
      const content = Array.isArray(message.content) ? (message.content as Array<Record<string, unknown>>) : [];
      for (const block of content) {
        if (block.type === "tool_use") {
          this.opts.onEvent({
            type: "tool_call",
            turnId,
            toolCallId: String(block.id ?? `claude-tc-${Date.now()}`),
            title: String(block.name ?? "tool"),
            status: "in_progress",
            kind: typeof block.name === "string" ? block.name : null,
            rawInput: block.input ?? null,
          });
        }
      }
      return;
    }

    if (type === "user") {
      const message = (msg.message ?? {}) as Record<string, unknown>;
      const content = Array.isArray(message.content) ? (message.content as Array<Record<string, unknown>>) : [];
      for (const block of content) {
        if (block.type === "tool_result" && block.tool_use_id) {
          this.opts.onEvent({
            type: "tool_call",
            turnId,
            toolCallId: String(block.tool_use_id),
            title: String(block.tool_use_id),
            preserveExistingTitle: true,
            status: block.is_error ? "failed" : "completed",
            rawOutput: block.content ?? null,
          });
        }
      }
      return;
    }

    if (type === "error") {
      const errObj = msg.error as Record<string, unknown> | string | undefined;
      const errMsg =
        typeof errObj === "string"
          ? errObj
          : typeof errObj?.message === "string"
            ? errObj.message
            : typeof msg.message === "string"
              ? msg.message
              : "Claude Code error";
      this.opts.onEvent({ type: "error", turnId, message: errMsg });
      return;
    }

    if (type === "result") {
      const isErr = Boolean(msg.is_error);
      const stopReason = isErr ? "error" : "end_turn";
      let turnResult: AgentTurnResult = { stopReason };
      if (isErr) {
        const errorsArr = Array.isArray(msg.errors)
          ? msg.errors.map((e) => (typeof e === "string" ? e : JSON.stringify(e))).join("; ")
          : "";
        const errMsg =
          (typeof msg.result === "string" && msg.result.trim()) ||
          errorsArr ||
          "Claude Code turn failed";
        turnResult = {
          stopReason,
          error: errMsg,
          retryable: isRetryableProviderError(errMsg),
        };
      }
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

export const claudeDriver: AgentDriver = {
  kind: "claude",
  defaultCapabilities: {
    supportsNativeResume: true,
    supportsModelHotSwap: false,
    supportsNativeMcp: true,
    supportsReadOnlyMode: true,
    supportsSteer: false,
  },
  async open(opts: AgentSessionOptions): Promise<AgentSession> {
    const session = new ClaudeAgentSession(opts);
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

    const models = await runDisposableJsonRpcProbe(
      [
        resolved,
        ...args,
        "-p",
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        "--verbose",
      ],
      {
        timeoutMs: 10_000,
        run: async ({ send, nextMessage }) => {
          send({
            type: "control_request",
            request_id: "nudge-model-discovery",
            request: { subtype: "list_models" },
          });
          while (true) {
            const msg = await nextMessage();
            if (!msg) return [];
            if (msg.type === "control_response") {
              return parseClaudeModelList(JSON.stringify(msg));
            }
          }
        },
      }
    );

    return {
      status: "ready",
      version,
      ...(models.length > 0 ? { models } : {}),
    };
  },
};
