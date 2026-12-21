import type { Database } from "bun:sqlite";
import type { MessageRow, SenderRole, WsEvent } from "@nudge/shared";
import { insertMessage, upsertToolCallMessage } from "../db/index.ts";
import type { ExecutorTransport, RuntimeHandle } from "../transport/index.ts";
import {
  buildInitializeRequest,
  isWriteOrDestructiveTool,
  parseCapabilities,
  type AcpCapabilities,
  type AcpMcpServerConfig,
  type AcpPermissionRequest,
  type JsonRpcResponse,
} from "./protocol.ts";

export interface AcpClientOptions {
  db: Database;
  transport: ExecutorTransport;
  machine: string;
  cwd: string;
  argv: string[];
  env?: Record<string, string | undefined>;
  channelId: string;
  senderRole: Extract<SenderRole, "brain" | "worker">;
  senderId: string;
  taskId?: string | null;
  onWsEvent?: (ev: WsEvent) => void;
  onPermission?: (req: AcpPermissionRequest) => Promise<"allow" | "deny">;
  requestTimeoutMs?: number;
  promptTimeoutMs?: number;
  flushIntervalMs?: number;
}

interface PendingRpc {
  resolve: (res: JsonRpcResponse) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface StreamBuffer {
  kind: "text" | "thought";
  turnId: string;
  content: string;
}

export class AcpClient {
  private handle: RuntimeHandle | null = null;
  private nextId = 1;
  private pending = new Map<number, PendingRpc>();
  private capabilities: AcpCapabilities | null = null;
  private sessionId: string | null = null;
  private activeTurnId: string | null = null;
  private streamBuf: StreamBuffer | null = null;
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private stderrLines: string[] = [];

  constructor(private readonly opts: AcpClientOptions) {}

  get runtimeId(): string | null {
    return this.handle?.runtimeId ?? null;
  }

  get currentSessionId(): string | null {
    return this.sessionId;
  }

  get currentTurnId(): string | null {
    return this.activeTurnId;
  }

  get agentCapabilities(): AcpCapabilities | null {
    return this.capabilities;
  }

  get recentStderr(): string {
    return this.stderrLines.slice(-20).join("\n");
  }

  async start(): Promise<AcpCapabilities> {
    if (this.handle) return this.capabilities!;
    const handle = await this.opts.transport.spawn(this.opts.machine, {
      cwd: this.opts.cwd,
      argv: this.opts.argv,
      env: this.opts.env,
      mode: "stdio",
    });
    this.handle = handle;

    this.opts.transport.onEvent(handle, (ev) => {
      if (ev.stream === "stderr") {
        this.stderrLines.push(ev.line);
        if (this.stderrLines.length > 50) this.stderrLines.shift();
        return;
      }
      const line = ev.line.trim();
      if (!line) return;
      this.handleStdoutLine(line);
    });

    this.opts.transport.onExit(handle, ({ code, signal }) => {
      this.flushStreamBuffer();
      const err = new Error(`ACP process exited (code=${code}, signal=${signal})`);
      for (const [, p] of this.pending) {
        clearTimeout(p.timer);
        p.reject(err);
      }
      this.pending.clear();
      this.handle = null;
    });

    const resp = await this.request(buildInitializeRequest(this.nextId++));
    if (resp.error) {
      throw new Error(`ACP initialize failed: ${resp.error.message}`);
    }
    this.capabilities = parseCapabilities(resp.result ?? {});
    return this.capabilities;
  }

  async createSession(cwd: string, mcpServers: AcpMcpServerConfig[] = []): Promise<{
    sessionId: string;
    raw: Record<string, unknown>;
  }> {
    const resp = await this.sendRequest("session/new", { cwd, mcpServers });
    if (resp.error) throw new Error(`session/new failed: ${resp.error.message}`);
    const sessionId = String(resp.result?.sessionId ?? "");
    if (!sessionId) throw new Error("session/new returned empty sessionId");
    this.sessionId = sessionId;
    return { sessionId, raw: resp.result ?? {} };
  }

  async loadSession(
    sessionId: string,
    cwd: string,
    mcpServers: AcpMcpServerConfig[] = []
  ): Promise<Record<string, unknown>> {
    const resp = await this.sendRequest("session/load", { sessionId, cwd, mcpServers });
    if (resp.error) throw new Error(`session/load failed: ${resp.error.message}`);
    this.sessionId = sessionId;
    return resp.result ?? {};
  }

  async setConfigOption(configId: string, value: string): Promise<void> {
    if (!this.sessionId) throw new Error("No active session");
    const resp = await this.sendRequest("session/set_config_option", {
      sessionId: this.sessionId,
      configId,
      value,
    });
    if (resp.error) {
      throw new Error(`session/set_config_option(${configId}=${value}) failed: ${resp.error.message}`);
    }
  }

  async prompt(turnId: string, text: string): Promise<{ stopReason: string; raw: Record<string, unknown> }> {
    if (!this.sessionId) throw new Error("No active session");
    this.activeTurnId = turnId;
    const now = Date.now();
    this.opts.db
      .query(
        "INSERT OR REPLACE INTO turns (turn_id, channel_id, status, started_at, ended_at) VALUES (?, ?, 'running', ?, NULL)"
      )
      .run(turnId, this.opts.channelId, now);

    try {
      const resp = await this.sendRequest(
        "session/prompt",
        {
          sessionId: this.sessionId,
          prompt: [{ type: "text", text }],
        },
        this.opts.promptTimeoutMs ?? 300_000
      );
      this.flushStreamBuffer();
      if (resp.error) {
        this.finishTurn(turnId, "cancelled");
        throw new Error(`session/prompt failed: ${resp.error.message}`);
      }
      const stopReason = String(resp.result?.stopReason ?? "end_turn");
      this.finishTurn(turnId, stopReason === "cancelled" ? "cancelled" : "ended");
      return { stopReason, raw: resp.result ?? {} };
    } catch (err) {
      if (err instanceof Error && err.message.includes("ACP request timeout (session/prompt)")) {
        await this.cancel(turnId).catch(() => {});
      }
      this.flushStreamBuffer();
      this.finishTurn(turnId, "cancelled");
      throw err;
    } finally {
      if (this.activeTurnId === turnId) this.activeTurnId = null;
    }
  }

  /**
   * §6.1.1: Late cancel guard — if current turn != turnId, this is a strict no-op.
   */
  async steer(text: string): Promise<boolean> {
    if (!this.handle || !this.sessionId || !this.capabilities?.steeringSupported) return false;
    await this.opts.transport.send(
      this.handle,
      JSON.stringify({
        jsonrpc: "2.0",
        method: "_session/steering",
        params: { sessionId: this.sessionId, prompt: [{ type: "text", text }] },
      })
    );
    return true;
  }

  async cancel(turnId: string): Promise<boolean> {
    if (!this.handle || !this.sessionId) return false;
    if (this.activeTurnId !== turnId) return false;
    const payload = JSON.stringify({
      jsonrpc: "2.0",
      method: "session/cancel",
      params: { sessionId: this.sessionId },
    });
    await this.opts.transport.send(this.handle, payload);
    return true;
  }

  async stop(): Promise<void> {
    this.flushStreamBuffer();
    if (this.handle) {
      const h = this.handle;
      this.handle = null;
      await this.opts.transport.kill(h, "SIGTERM");
    }
  }

  private finishTurn(turnId: string, status: "ended" | "cancelled") {
    this.opts.db
      .query("UPDATE turns SET status = ?, ended_at = ? WHERE turn_id = ? AND status = 'running'")
      .run(status, Date.now(), turnId);
  }

  private sendRequest(
    method: string,
    params: Record<string, unknown>,
    timeoutMsOverride?: number
  ): Promise<JsonRpcResponse> {
    return this.request(
      {
        jsonrpc: "2.0",
        id: this.nextId++,
        method,
        params,
      },
      timeoutMsOverride
    );
  }

  private async request(
    req: {
      jsonrpc: "2.0";
      id: number;
      method: string;
      params?: Record<string, unknown>;
    },
    timeoutMsOverride?: number
  ): Promise<JsonRpcResponse> {
    if (!this.handle) throw new Error("ACP client not started");
    const timeoutMs = timeoutMsOverride ?? this.opts.requestTimeoutMs ?? 60_000;
    const promise = new Promise<JsonRpcResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(req.id);
        reject(new Error(`ACP request timeout (${req.method}) after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(req.id, { resolve, reject, timer });
    });
    await this.opts.transport.send(this.handle, JSON.stringify(req));
    return promise;
  }

  private handleStdoutLine(line: string) {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }

    // Response to our RPC request
    if (typeof msg.id === "number" && !msg.method) {
      const p = this.pending.get(msg.id);
      if (p) {
        clearTimeout(p.timer);
        this.pending.delete(msg.id);
        p.resolve(msg as unknown as JsonRpcResponse);
      }
      return;
    }

    // Server -> Client RPC request (e.g. permission callback)
    if ((typeof msg.id === "number" || typeof msg.id === "string") && msg.method === "session/request_permission") {
      this.handlePermissionRequest(msg.id, (msg.params ?? {}) as AcpPermissionRequest);
      return;
    }

    // Notifications
    if (msg.method === "session/update") {
      this.handleSessionUpdate((msg.params ?? {}) as Record<string, unknown>);
    }
  }

  private async handlePermissionRequest(id: number | string, req: AcpPermissionRequest) {
    if (!this.handle) return;
    let decision: "allow" | "deny" = "deny";
    if (this.opts.onPermission) {
      decision = await this.opts.onPermission(req);
    } else if (this.opts.senderRole === "brain") {
      // §2.3 S4: Brain is read-only by default — reject write/destructive callbacks.
      decision = isWriteOrDestructiveTool(req) ? "deny" : "allow";
    } else {
      decision = "allow";
    }

    const options = req.options ?? [];
    const chosen =
      decision === "allow"
        ? options.find((o) => String(o.kind ?? o.optionId).includes("allow")) ?? options[0]
        : options.find((o) => String(o.kind ?? o.optionId).includes("reject") || String(o.kind ?? o.optionId).includes("deny"));

    const result = chosen
      ? { outcome: { outcome: "selected", optionId: chosen.optionId } }
      : { outcome: { outcome: "cancelled" } };

    await this.opts.transport.send(
      this.handle,
      JSON.stringify({ jsonrpc: "2.0", id, result })
    );
  }

  private handleSessionUpdate(params: Record<string, unknown>) {
    const update = (params.update ?? {}) as Record<string, unknown>;
    const kind = String(update.sessionUpdate ?? "");
    const turnId = this.activeTurnId ?? "unknown";

    if (kind === "agent_message_chunk" || kind === "agent_thought_chunk") {
      const contentObj = (update.content ?? {}) as Record<string, unknown>;
      const text = typeof contentObj.text === "string" ? contentObj.text : "";
      if (!text) return;
      const msgKind: "text" | "thought" = kind === "agent_thought_chunk" ? "thought" : "text";
      this.appendDelta(turnId, msgKind, text);
      return;
    }

    if (kind === "tool_call" || kind === "tool_call_update") {
      this.flushStreamBuffer();
      const toolCallId = String(update.toolCallId ?? "");
      if (!toolCallId) return;
      const rawTitle =
        typeof update.title === "string" && update.title.trim()
          ? update.title.trim()
          : typeof update.name === "string" && update.name.trim()
            ? update.name.trim()
            : "";
      const title = rawTitle || toolCallId;
      const status = String(update.status ?? (kind === "tool_call" ? "pending" : "updated"));
      const { row } = upsertToolCallMessage(this.opts.db, {
        channelId: this.opts.channelId,
        turnId: this.activeTurnId,
        toolCallId,
        senderRole: this.opts.senderRole,
        senderId: this.opts.senderId,
        content: title,
        preserveExistingTitle: !rawTitle,
        meta: {
          status,
          kind: update.kind ?? null,
          rawInput: update.rawInput ?? null,
          rawOutput: update.rawOutput ?? null,
        },
        taskId: this.opts.taskId,
      });
      this.emitUpsert(row);
    }
  }

  private appendDelta(turnId: string, kind: "text" | "thought", delta: string) {
    if (this.streamBuf && (this.streamBuf.kind !== kind || this.streamBuf.turnId !== turnId)) {
      this.flushStreamBuffer();
    }
    if (!this.streamBuf) {
      this.streamBuf = { kind, turnId, content: delta };
    } else {
      this.streamBuf.content += delta;
    }

    this.opts.onWsEvent?.({
      type: "message_delta",
      channelId: this.opts.channelId,
      turnId,
      kind,
      delta,
    });

    if (!this.flushTimer) {
      const interval = this.opts.flushIntervalMs ?? 2000;
      this.flushTimer = setTimeout(() => this.flushStreamBuffer(), interval);
    }
  }

  private flushStreamBuffer() {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    if (!this.streamBuf || !this.streamBuf.content) {
      this.streamBuf = null;
      return;
    }
    const buf = this.streamBuf;
    this.streamBuf = null;
    const row = insertMessage(this.opts.db, {
      channelId: this.opts.channelId,
      turnId: buf.turnId === "unknown" ? null : buf.turnId,
      kind: buf.kind,
      senderRole: this.opts.senderRole,
      senderId: this.opts.senderId,
      content: buf.content,
    });
    this.emitUpsert(row);
  }

  private emitUpsert(row: MessageRow) {
    this.opts.onWsEvent?.({
      type: "message_upsert",
      channelId: this.opts.channelId,
      message: row,
    });
  }
}
