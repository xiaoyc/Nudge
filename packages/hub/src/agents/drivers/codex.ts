import type { ProviderCapabilities } from "@nudge/shared";
import {
  getSpawnSyncPlatformOptions,
  resolveExecutable,
  resolveSpawnCommand,
} from "../../platform/index.ts";
import type { RuntimeHandle } from "../../transport/index.ts";
import {
  isRetryableProviderError,
  isWriteOrDestructiveTool,
  type AgentDriver,
  type AgentPermissionRequest,
  type AgentSession,
  type AgentSessionOptions,
  type AgentTurnResult,
  type ProviderProbeResult,
} from "../types.ts";
import { parseCodexModelList, runDisposableJsonRpcProbe } from "./model-parsers.ts";

interface JsonRpcResponse {
  id?: number;
  result?: Record<string, unknown>;
  error?: { code?: number; message?: string };
}

interface PendingRpc {
  resolve: (res: JsonRpcResponse) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface PendingTurn {
  turnId: string;
  resolve: (res: AgentTurnResult) => void;
  reject: (err: Error) => void;
}

/**
 * Native Codex app-server JSON-RPC stdio driver (Orca / T3 Code style).
 * Speaks native thread/start, thread/resume, turn/start, turn/interrupt, and item/* notifications.
 */
class CodexAgentSession implements AgentSession {
  private handle: RuntimeHandle | null = null;
  private nextId = 1;
  private pending = new Map<number, PendingRpc>();
  private _threadRef: string | null = null;
  private _codexTurnId: string | null = null;
  private _activeTurnId: string | null = null;
  private _model: string | null = null;
  private pendingTurn: PendingTurn | null = null;
  private streamedAgentItemIds = new Set<string>();
  private lastTurnError: { message: string; code?: string; retryable?: boolean } | null = null;

  readonly capabilities: ProviderCapabilities = {
    supportsNativeResume: true,
    supportsModelHotSwap: true,
    supportsNativeMcp: true,
    supportsReadOnlyMode: true,
    supportsSteer: false,
  };

  constructor(private readonly opts: AgentSessionOptions) {
    this._model = opts.model ?? null;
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
      ...(this.opts.provider.args.length ? this.opts.provider.args : ["app-server"]),
    ];
    const env: Record<string, string | undefined> = { ...this.opts.env };
    if (this.opts.mcp) {
      env.NUDGE_MCP_URL = this.opts.mcp.url;
      env.NUDGE_MCP_TOKEN = this.opts.mcp.token;
    }

    const handle = await this.opts.transport.spawn(this.opts.machine, {
      cwd: this.opts.cwd,
      argv,
      env,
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
        const err = new Error(`Codex app-server exited (code=${code}, signal=${signal})`);
        for (const [, p] of this.pending) {
          clearTimeout(p.timer);
          p.reject(err);
        }
        this.pending.clear();
        if (this.pendingTurn) {
          const pt = this.pendingTurn;
          this.pendingTurn = null;
          this._activeTurnId = null;
          pt.reject(err);
        }
        this.handle = null;
        this.opts.onEvent({ type: "exit", code, signal });
      });

      const initResp = await this.sendRequest("initialize", {
        clientInfo: { name: "nudge-hub", title: "Nudge Hub", version: "0.2.0" },
      });
      if (initResp.error) {
        throw new Error(`Codex initialize failed: ${initResp.error.message ?? "unknown"}`);
      }
      await this.sendNotification("initialized", {});

      const isReadOnly = this.opts.executionMode === "read_only";
      const sandbox = isReadOnly ? "read-only" : "workspace-write";
      const approvalPolicy = isReadOnly ? "untrusted" : "on-request";
      const mcpServers = this.opts.mcp
        ? {
            [this.opts.mcp.name ?? "nudge"]: {
              url: this.opts.mcp.url,
              headers: { Authorization: `Bearer ${this.opts.mcp.token}` },
            },
          }
        : undefined;

      if (this.opts.threadRef) {
        try {
          const resumeResp = await this.sendRequest("thread/resume", {
            threadId: this.opts.threadRef,
            cwd: this.opts.cwd,
            sandbox,
            approvalPolicy,
            ...(this._model ? { model: this._model } : {}),
          });
          const tid = extractThreadId(resumeResp.result);
          if (!resumeResp.error && tid) {
            this._threadRef = tid;
          }
        } catch {
          // fallback to thread/start
        }
      }

      if (!this._threadRef) {
        const startResp = await this.sendRequest("thread/start", {
          cwd: this.opts.cwd,
          sandbox,
          approvalPolicy,
          ...(this._model ? { model: this._model } : {}),
          ...(mcpServers ? { config: { mcp_servers: mcpServers } } : {}),
        });
        if (startResp.error) {
          throw new Error(`Codex thread/start failed: ${startResp.error.message ?? "unknown"}`);
        }
        const tid = extractThreadId(startResp.result);
        if (!tid) throw new Error("Codex thread/start returned empty threadId");
        this._threadRef = tid;
      }
    } catch (err) {
      await this.stop().catch(() => {});
      throw err;
    }
  }

  async prompt(turnId: string, text: string): Promise<AgentTurnResult> {
    if (!this._threadRef) throw new Error("No active Codex thread");
    if (this._activeTurnId) throw new Error("Another turn is already active on this Codex session");
    this._activeTurnId = turnId;
    this.streamedAgentItemIds.clear();
    this.lastTurnError = null;

    const donePromise = new Promise<AgentTurnResult>((resolve, reject) => {
      this.pendingTurn = { turnId, resolve, reject };
    });

    const resp = await this.sendRequest(
      "turn/start",
      {
        threadId: this._threadRef,
        input: [{ type: "text", text }],
        ...(this._model ? { model: this._model } : {}),
      },
      this.opts.requestTimeoutMs ?? 60_000
    );
    if (resp.error) {
      this.pendingTurn = null;
      this._activeTurnId = null;
      throw new Error(`Codex turn/start failed: ${resp.error.message ?? "unknown"}`);
    }
    const turnObj = (resp.result?.turn ?? {}) as Record<string, unknown>;
    this._codexTurnId = typeof turnObj.id === "string" ? turnObj.id : null;

    const timeoutMs = this.opts.promptTimeoutMs ?? 300_000;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        donePromise,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            void this.cancel(turnId).catch(() => {});
            reject(new Error(`Codex turn timeout after ${timeoutMs}ms`));
          }, timeoutMs);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
      if (this._activeTurnId === turnId) {
        this._activeTurnId = null;
        this._codexTurnId = null;
        this.pendingTurn = null;
      }
    }
  }

  async cancel(turnId: string): Promise<boolean> {
    if (!this.handle || !this._threadRef || this._activeTurnId !== turnId) return false;
    await this.sendRequest("turn/interrupt", {
      threadId: this._threadRef,
      ...(this._codexTurnId ? { turnId: this._codexTurnId } : {}),
    }).catch(() => {});
    return true;
  }

  async setModel(model: string): Promise<boolean> {
    this._model = model;
    return true;
  }

  async stop(): Promise<void> {
    if (this.handle) {
      const h = this.handle;
      this.handle = null;
      await this.opts.transport.kill(h, "SIGTERM");
    }
  }

  private async sendNotification(method: string, params: Record<string, unknown>) {
    if (!this.handle) return;
    await this.opts.transport.send(this.handle, JSON.stringify({ method, params }));
  }

  private sendRequest(
    method: string,
    params: Record<string, unknown>,
    timeoutMsOverride?: number
  ): Promise<JsonRpcResponse> {
    if (!this.handle) return Promise.reject(new Error("Codex process not started"));
    const id = this.nextId++;
    const timeoutMs = timeoutMsOverride ?? this.opts.requestTimeoutMs ?? 60_000;
    let timerRef: ReturnType<typeof setTimeout> | undefined;
    const promise = new Promise<JsonRpcResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Codex request timeout (${method}) after ${timeoutMs}ms`));
      }, timeoutMs);
      timerRef = timer;
      this.pending.set(id, { resolve, reject, timer });
    });
    return this.opts.transport
      .send(this.handle, JSON.stringify({ id, method, params }))
      .then(
        () => promise,
        (err) => {
          if (timerRef) clearTimeout(timerRef);
          this.pending.delete(id);
          throw err;
        }
      );
  }

  private handleLine(line: string) {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }

    // Response to client RPC
    if (typeof msg.id === "number" && !msg.method) {
      const p = this.pending.get(msg.id);
      if (p) {
        clearTimeout(p.timer);
        this.pending.delete(msg.id);
        p.resolve(msg as unknown as JsonRpcResponse);
      }
      return;
    }

    const method = String(msg.method ?? "");
    const params = (msg.params ?? {}) as Record<string, unknown>;

    // Server -> Client approval callback
    if (
      (typeof msg.id === "number" || typeof msg.id === "string") &&
      (method.includes("requestApproval") || method.includes("approval"))
    ) {
      void this.handleApproval(msg.id, method, params);
      return;
    }

    const turnId = this._activeTurnId ?? "unknown";
    if (method === "error") {
      const parsed = extractCodexError(params.error ?? params);
      const willRetry = params.willRetry === true || (params.error as Record<string, unknown> | undefined)?.willRetry === true;
      const retryable = willRetry || isRetryableProviderError(parsed.message, parsed.code);
      this.lastTurnError = { message: parsed.message, code: parsed.code, retryable };
      this.opts.onEvent({
        type: "error",
        turnId,
        message: parsed.message,
        code: parsed.code,
        willRetry,
      });
      return;
    }

    if (method === "item/agentMessage/delta") {
      const delta = typeof params.delta === "string" ? params.delta : "";
      if (typeof params.itemId === "string" && params.itemId) {
        this.streamedAgentItemIds.add(params.itemId);
      }
      if (delta) this.opts.onEvent({ type: "text_delta", turnId, delta });
      return;
    }

    if (
      method === "item/reasoning/summaryTextDelta" ||
      method === "item/reasoning/textDelta"
    ) {
      const delta = typeof params.delta === "string" ? params.delta : "";
      if (delta) this.opts.onEvent({ type: "thought_delta", turnId, delta });
      return;
    }

    if (method === "item/started" || method === "item/completed") {
      const item = (params.item ?? {}) as Record<string, unknown>;
      const itemType = String(item.type ?? "");
      if (method === "item/completed" && itemType === "agentMessage") {
        const itemId = typeof item.id === "string" ? item.id : "";
        const text = typeof item.text === "string" ? item.text : "";
        if (text && (!itemId || !this.streamedAgentItemIds.has(itemId))) {
          if (itemId) this.streamedAgentItemIds.add(itemId);
          this.opts.onEvent({ type: "text_delta", turnId, delta: text });
        }
        return;
      }
      if (itemType === "commandExecution" || itemType === "fileChange" || itemType === "mcpToolCall") {
        const toolCallId = String(item.id ?? `${itemType}-${Date.now()}`);
        const title =
          typeof item.command === "string"
            ? item.command
            : typeof item.tool === "string"
              ? item.tool
              : itemType;
        this.opts.onEvent({
          type: "tool_call",
          turnId,
          toolCallId,
          title,
          preserveExistingTitle: method === "item/completed" && !item.command && !item.tool,
          status: method === "item/completed" ? String(item.status ?? "completed") : "in_progress",
          kind: itemType,
          rawInput: item.command ?? item.arguments ?? item.changes ?? null,
          rawOutput: item.aggregatedOutput ?? item.result ?? null,
        });
      }
      return;
    }

    if (method === "turn/completed") {
      const turn = (params.turn ?? {}) as Record<string, unknown>;
      const status = String(turn.status ?? "completed");
      const stopReason =
        status === "interrupted" ? "cancelled" : status === "failed" ? "error" : "end_turn";
      let turnResult: AgentTurnResult = { stopReason };
      if (status === "failed") {
        const parsed =
          turn.error !== undefined
            ? extractCodexError(turn.error)
            : params.error !== undefined
              ? extractCodexError(params.error)
              : this.lastTurnError ?? { message: "Codex turn failed", code: undefined };
        const retryable =
          parsed.code !== undefined || turn.error !== undefined
            ? isRetryableProviderError(parsed.message, parsed.code)
            : (this.lastTurnError?.retryable ?? false);
        turnResult = {
          stopReason,
          error: parsed.message,
          errorCode: parsed.code,
          retryable,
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

  private async handleApproval(id: number | string, method: string, params: Record<string, unknown>) {
    if (!this.handle) return;
    const req: AgentPermissionRequest = {
      requestId: String(id),
      toolName: String(params.command ?? params.reason ?? method),
      kind: method.includes("file") ? "edit" : "execute",
      rawInput: params,
    };
    let decision: "allow" | "deny";
    if (this.opts.onPermission) {
      decision = await this.opts.onPermission(req);
    } else if (this.opts.executionMode === "read_only") {
      decision = isWriteOrDestructiveTool(req) ? "deny" : "allow";
    } else {
      decision = "allow";
    }
    const result = { decision: decision === "allow" ? "accept" : "decline" };
    await this.opts.transport.send(this.handle, JSON.stringify({ id, result }));
  }
}

function extractCodexError(raw: unknown): { message: string; code?: string } {
  if (typeof raw === "string") {
    return { message: raw.trim() || "Codex turn failed" };
  }
  if (!raw || typeof raw !== "object") {
    return { message: "Codex turn failed" };
  }
  const obj = raw as Record<string, unknown>;
  const baseMessage = typeof obj.message === "string" && obj.message.trim() ? obj.message.trim() : "";
  const additional =
    typeof obj.additionalDetails === "string" && obj.additionalDetails.trim()
      ? obj.additionalDetails.trim()
      : "";
  let code: string | undefined;
  const info = obj.codexErrorInfo;
  if (typeof info === "string" && info.trim()) {
    code = info.trim();
  } else if (info && typeof info === "object") {
    const keys = Object.keys(info as Record<string, unknown>);
    if (keys.length > 0) code = keys[0];
  }
  const parts: string[] = [];
  if (baseMessage) parts.push(baseMessage);
  if (additional && additional !== baseMessage) parts.push(additional);
  const message = parts.join(" — ") || (code ? `Codex error: ${code}` : "Codex turn failed");
  return { message, code };
}

function extractThreadId(result: Record<string, unknown> | undefined): string | null {
  if (!result) return null;
  if (typeof result.threadId === "string" && result.threadId) return result.threadId;
  const thread = result.thread as Record<string, unknown> | undefined;
  if (thread && typeof thread.id === "string" && thread.id) return thread.id;
  return null;
}

export const codexDriver: AgentDriver = {
  kind: "codex",
  defaultCapabilities: {
    supportsNativeResume: true,
    supportsModelHotSwap: true,
    supportsNativeMcp: true,
    supportsReadOnlyMode: true,
    supportsSteer: false,
  },
  async open(opts: AgentSessionOptions): Promise<AgentSession> {
    const session = new CodexAgentSession(opts);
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

    const appServerArgs = args.length > 0 ? args : ["app-server"];
    const models = await runDisposableJsonRpcProbe([resolved, ...appServerArgs], {
      timeoutMs: 10_000,
      run: async ({ send, nextMessage }) => {
        send({
          id: 1,
          method: "initialize",
          params: { clientInfo: { name: "nudge-hub-probe", title: "Nudge Probe", version: "0.2.0" } },
        });
        const items: unknown[] = [];
        let reqId = 2;
        let pages = 0;
        let waitingReqId = 1;

        while (true) {
          const msg = await nextMessage();
          if (!msg) break;
          if (msg.id !== waitingReqId || msg.method) continue;
          if (msg.error) break;

          if (waitingReqId === 1) {
            send({ method: "initialized", params: {} });
            waitingReqId = reqId++;
            send({ id: waitingReqId, method: "model/list", params: { limit: 100 } });
            continue;
          }

          const res = (msg.result ?? {}) as Record<string, unknown>;
          if (Array.isArray(res.data)) items.push(...res.data);
          const nextCursor =
            typeof res.nextCursor === "string" && res.nextCursor ? res.nextCursor : null;
          pages++;
          if (!nextCursor || pages >= 10) break;
          waitingReqId = reqId++;
          send({
            id: waitingReqId,
            method: "model/list",
            params: { limit: 100, cursor: nextCursor },
          });
        }
        return parseCodexModelList(items);
      },
    });

    return {
      status: "ready",
      version,
      ...(models.length > 0 ? { models } : {}),
    };
  },
};
