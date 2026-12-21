import { resolve } from "node:path";
import type { ProviderCapabilities, ProviderModelOption } from "@nudge/shared";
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
import {
  isAgyBinary,
  parseAcpModelsFromResult,
  parseAgyModelListing,
  runDisposableJsonRpcProbe,
} from "./model-parsers.ts";

interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: number;
  result?: Record<string, unknown>;
  error?: { code: number; message: string; data?: unknown };
}

type AcpMcpServerConfig =
  | {
      type: "http";
      name: string;
      url: string;
      headers: Array<{ name: string; value: string }>;
    }
  | {
      name: string;
      command: string;
      args: string[];
      env: Array<{ name: string; value: string }>;
    };

interface AcpCapsParsed {
  loadSession: boolean;
  mcpHttp: boolean;
  steeringSupported: boolean;
}

function parseAcpCaps(result: Record<string, unknown>): AcpCapsParsed {
  const agentCaps = (result.agentCapabilities ?? {}) as Record<string, unknown>;
  const mcpCaps = (agentCaps.mcpCapabilities ?? agentCaps.mcp_capabilities ?? {}) as Record<string, unknown>;
  const topMeta = (result._meta ?? {}) as Record<string, unknown>;
  const steering = (topMeta.steering ?? {}) as Record<string, unknown>;
  return {
    loadSession: Boolean(agentCaps.loadSession ?? agentCaps.load_session),
    mcpHttp: Boolean(mcpCaps.http),
    steeringSupported: Boolean(steering.supported),
  };
}

function buildMcpConfigs(
  mcpHttp: boolean,
  mcp?: { url: string; token: string; name?: string } | null
): AcpMcpServerConfig[] {
  if (!mcp) return [];
  const name = mcp.name ?? "nudge";
  if (mcpHttp) {
    return [
      {
        type: "http",
        name,
        url: mcp.url,
        headers: [{ name: "Authorization", value: `Bearer ${mcp.token}` }],
      },
    ];
  }
  const bridgePath = resolve(import.meta.dir, "..", "nudge-mcp-bridge.ts");
  return [
    {
      name,
      command: "bun",
      args: [bridgePath],
      env: [
        { name: "NUDGE_MCP_URL", value: mcp.url },
        { name: "NUDGE_MCP_TOKEN", value: mcp.token },
      ],
    },
  ];
}

interface PendingRpc {
  resolve: (res: JsonRpcResponse) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * Protocol-only ACP AgentSession (supports opencode acp, agy acp, and any ACP-compliant CLI).
 * Emits normalized AgentEvent; holds zero Database dependency.
 */
class AcpAgentSession implements AgentSession {
  private handle: RuntimeHandle | null = null;
  private nextId = 1;
  private pending = new Map<number, PendingRpc>();
  private _threadRef: string | null = null;
  private _activeTurnId: string | null = null;
  private _caps: ProviderCapabilities = {
    supportsNativeResume: false,
    supportsModelHotSwap: true,
    supportsNativeMcp: true,
    supportsReadOnlyMode: true,
    supportsSteer: false,
  };

  constructor(private readonly opts: AgentSessionOptions) {}

  get runtimeId(): string | null {
    return this.handle?.runtimeId ?? null;
  }

  get threadRef(): string | null {
    return this._threadRef;
  }

  get activeTurnId(): string | null {
    return this._activeTurnId;
  }

  get capabilities(): ProviderCapabilities {
    return this._caps;
  }

  async open(): Promise<void> {
    const argv = [this.opts.provider.binaryPath, ...this.opts.provider.args];
    const env: Record<string, string | undefined> | undefined = isAgyBinary(
      this.opts.provider.binaryPath
    )
      ? { ...this.opts.env, AGY_CLI_DISABLE_AUTO_UPDATE: "true" }
      : this.opts.env;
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
        this.handleStdoutLine(line);
      });

      this.opts.transport.onExit(handle, ({ code, signal }) => {
        const err = new Error(`ACP process exited (code=${code}, signal=${signal})`);
        for (const [, p] of this.pending) {
          clearTimeout(p.timer);
          p.reject(err);
        }
        this.pending.clear();
        this.handle = null;
        this.opts.onEvent({ type: "exit", code, signal });
      });

      const initResp = await this.sendRequest("initialize", {
        protocolVersion: 1,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
        },
        clientInfo: { name: "nudge-hub", version: "0.2.0" },
      });
      if (initResp.error) {
        throw new Error(`ACP initialize failed: ${initResp.error.message}`);
      }
      const parsed = parseAcpCaps(initResp.result ?? {});
      this._caps = {
        supportsNativeResume: parsed.loadSession,
        supportsModelHotSwap: true,
        supportsNativeMcp: true,
        supportsReadOnlyMode: true,
        supportsSteer: parsed.steeringSupported,
      };

      const mcpServers = buildMcpConfigs(parsed.mcpHttp, this.opts.mcp);
      if (this.opts.threadRef && parsed.loadSession) {
        try {
          const loadResp = await this.sendRequest("session/load", {
            sessionId: this.opts.threadRef,
            cwd: this.opts.cwd,
            mcpServers,
          });
          if (!loadResp.error) {
            this._threadRef = this.opts.threadRef;
            const discovered = parseAcpModelsFromResult(loadResp.result);
            if (discovered.length > 0) this.opts.onModelsDiscovered?.(discovered);
          }
        } catch {
          // fallback cleanly to a fresh session below
        }
      }

      if (!this._threadRef) {
        const created = await this.sendRequest("session/new", {
          cwd: this.opts.cwd,
          mcpServers,
        });
        if (created.error) throw new Error(`session/new failed: ${created.error.message}`);
        const sid = String(created.result?.sessionId ?? "");
        if (!sid) throw new Error("session/new returned empty sessionId");
        this._threadRef = sid;
        const discovered = parseAcpModelsFromResult(created.result);
        if (discovered.length > 0) this.opts.onModelsDiscovered?.(discovered);
      }

      if (this.opts.model) {
        await this.setModel(this.opts.model).catch(() => {});
      }
      const mode = this.opts.executionMode === "read_only" ? "plan" : "build";
      await this.sendRequest("session/set_config_option", {
        sessionId: this._threadRef,
        configId: "mode",
        value: mode,
      }).catch(() => {});
    } catch (err) {
      await this.stop().catch(() => {});
      throw err;
    }
  }

  async prompt(turnId: string, text: string): Promise<AgentTurnResult> {
    if (!this._threadRef) throw new Error("No active ACP session");
    if (this._activeTurnId) throw new Error("Another turn is already active on this ACP session");
    this._activeTurnId = turnId;
    try {
      const resp = await this.sendRequest(
        "session/prompt",
        {
          sessionId: this._threadRef,
          prompt: [{ type: "text", text }],
        },
        this.opts.promptTimeoutMs ?? 300_000
      );
      if (resp.error) {
        const errMsg = resp.error.message || "ACP session/prompt failed";
        this.opts.onEvent({
          type: "turn_end",
          turnId,
          stopReason: "error",
          error: errMsg,
          errorCode: String(resp.error.code),
          retryable: isRetryableProviderError(errMsg),
        });
        throw new Error(`session/prompt failed: ${errMsg}`);
      }
      const stopReason = String(resp.result?.stopReason ?? "end_turn");
      if (stopReason === "error") {
        const errMsg =
          typeof resp.result?.error === "string"
            ? resp.result.error
            : typeof (resp.result?.error as Record<string, unknown> | undefined)?.message === "string"
              ? String((resp.result?.error as Record<string, unknown>).message)
              : "ACP turn failed";
        const turnResult: AgentTurnResult = {
          stopReason,
          error: errMsg,
          retryable: isRetryableProviderError(errMsg),
        };
        this.opts.onEvent({ type: "turn_end", turnId, ...turnResult });
        return turnResult;
      }
      this.opts.onEvent({ type: "turn_end", turnId, stopReason });
      return { stopReason };
    } catch (err) {
      if (err instanceof Error && err.message.includes("ACP request timeout (session/prompt)")) {
        await this.cancel(turnId).catch(() => {});
      }
      throw err;
    } finally {
      if (this._activeTurnId === turnId) this._activeTurnId = null;
    }
  }

  async steer(text: string): Promise<boolean> {
    if (!this.handle || !this._threadRef || !this._caps.supportsSteer) return false;
    await this.opts.transport.send(
      this.handle,
      JSON.stringify({
        jsonrpc: "2.0",
        method: "_session/steering",
        params: { sessionId: this._threadRef, prompt: [{ type: "text", text }] },
      })
    );
    return true;
  }

  async cancel(turnId: string): Promise<boolean> {
    if (!this.handle || !this._threadRef) return false;
    if (this._activeTurnId !== turnId) return false;
    await this.opts.transport.send(
      this.handle,
      JSON.stringify({
        jsonrpc: "2.0",
        method: "session/cancel",
        params: { sessionId: this._threadRef },
      })
    );
    return true;
  }

  async setModel(model: string): Promise<boolean> {
    if (!this._threadRef) return false;
    const resp = await this.sendRequest("session/set_config_option", {
      sessionId: this._threadRef,
      configId: "model",
      value: model,
    });
    return !resp.error;
  }

  async stop(): Promise<void> {
    if (this.handle) {
      const h = this.handle;
      this.handle = null;
      await this.opts.transport.kill(h, "SIGTERM");
    }
  }

  private sendRequest(
    method: string,
    params: Record<string, unknown>,
    timeoutMsOverride?: number
  ): Promise<JsonRpcResponse> {
    if (!this.handle) return Promise.reject(new Error("ACP client not started"));
    const id = this.nextId++;
    const timeoutMs = timeoutMsOverride ?? this.opts.requestTimeoutMs ?? 60_000;
    const req = { jsonrpc: "2.0" as const, id, method, params };
    let timerRef: ReturnType<typeof setTimeout> | undefined;
    const promise = new Promise<JsonRpcResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`ACP request timeout (${method}) after ${timeoutMs}ms`));
      }, timeoutMs);
      timerRef = timer;
      this.pending.set(id, { resolve, reject, timer });
    });
    return this.opts.transport.send(this.handle, JSON.stringify(req)).then(
      () => promise,
      (err) => {
        if (timerRef) clearTimeout(timerRef);
        this.pending.delete(id);
        throw err;
      }
    );
  }

  private handleStdoutLine(line: string) {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }

    if (typeof msg.id === "number" && !msg.method) {
      const p = this.pending.get(msg.id);
      if (p) {
        clearTimeout(p.timer);
        this.pending.delete(msg.id);
        p.resolve(msg as unknown as JsonRpcResponse);
      }
      return;
    }

    if ((typeof msg.id === "number" || typeof msg.id === "string") && msg.method === "session/request_permission") {
      void this.handlePermissionRequest(msg.id, (msg.params ?? {}) as Record<string, unknown>);
      return;
    }

    if (msg.method === "session/update") {
      this.handleSessionUpdate((msg.params ?? {}) as Record<string, unknown>);
    }
  }

  private async handlePermissionRequest(id: number | string, params: Record<string, unknown>) {
    if (!this.handle) return;
    const toolCall = (params.toolCall ?? {}) as Record<string, unknown>;
    const rawOptions = Array.isArray(params.options) ? (params.options as Array<Record<string, unknown>>) : [];
    const req: AgentPermissionRequest = {
      requestId: String(id),
      toolName: String(toolCall.title ?? toolCall.kind ?? "tool"),
      kind: typeof toolCall.kind === "string" ? toolCall.kind : undefined,
      rawInput: toolCall.rawInput,
      options: rawOptions.map((o) => ({
        id: String(o.optionId ?? ""),
        label: typeof o.name === "string" ? o.name : undefined,
        kind: typeof o.kind === "string" ? o.kind : undefined,
      })),
    };

    let decision: "allow" | "deny";
    if (this.opts.onPermission) {
      decision = await this.opts.onPermission(req);
    } else if (this.opts.executionMode === "read_only") {
      decision = isWriteOrDestructiveTool(req) ? "deny" : "allow";
    } else {
      decision = "allow";
    }

    const chosen =
      decision === "allow"
        ? req.options?.find((o) => String(o.kind ?? o.id).includes("allow")) ?? req.options?.[0]
        : req.options?.find(
            (o) => String(o.kind ?? o.id).includes("reject") || String(o.kind ?? o.id).includes("deny")
          );

    const result = chosen
      ? { outcome: { outcome: "selected", optionId: chosen.id } }
      : { outcome: { outcome: "cancelled" } };

    await this.opts.transport.send(
      this.handle,
      JSON.stringify({ jsonrpc: "2.0", id, result })
    );
  }

  private handleSessionUpdate(params: Record<string, unknown>) {
    const update = (params.update ?? {}) as Record<string, unknown>;
    const kind = String(update.sessionUpdate ?? "");
    const turnId = this._activeTurnId ?? "unknown";

    if (kind === "agent_message_chunk" || kind === "agent_thought_chunk") {
      const contentObj = (update.content ?? {}) as Record<string, unknown>;
      const text = typeof contentObj.text === "string" ? contentObj.text : "";
      if (!text) return;
      this.opts.onEvent({
        type: kind === "agent_thought_chunk" ? "thought_delta" : "text_delta",
        turnId,
        delta: text,
      });
      return;
    }

    if (kind === "tool_call" || kind === "tool_call_update") {
      const toolCallId = String(update.toolCallId ?? "");
      if (!toolCallId) return;
      const rawTitle =
        typeof update.title === "string" && update.title.trim()
          ? update.title.trim()
          : typeof update.name === "string" && update.name.trim()
            ? update.name.trim()
            : "";
      this.opts.onEvent({
        type: "tool_call",
        turnId,
        toolCallId,
        title: rawTitle || toolCallId,
        preserveExistingTitle: !rawTitle,
        status: String(update.status ?? (kind === "tool_call" ? "pending" : "updated")),
        kind: typeof update.kind === "string" ? update.kind : null,
        rawInput: update.rawInput ?? null,
        rawOutput: update.rawOutput ?? null,
      });
    }
  }
}

export const acpDriver: AgentDriver = {
  kind: "acp",
  defaultCapabilities: {
    supportsNativeResume: true,
    supportsModelHotSwap: true,
    supportsNativeMcp: true,
    supportsReadOnlyMode: true,
    supportsSteer: false,
  },
  async open(opts: AgentSessionOptions): Promise<AgentSession> {
    const session = new AcpAgentSession(opts);
    await session.open();
    return session;
  },
  async probe(binaryPath: string, args: string[]): Promise<ProviderProbeResult> {
    const resolved = resolveExecutable(binaryPath);
    if (!resolved) return { status: "missing", error: `Executable not found: ${binaryPath}` };
    const isAgy = isAgyBinary(binaryPath);
    const probeEnv = isAgy ? { AGY_CLI_DISABLE_AUTO_UPDATE: "true" } : undefined;
    let version = "detected";
    try {
      const cmd = resolveSpawnCommand([resolved, "--version"], probeEnv);
      const proc = Bun.spawnSync(cmd.argv, {
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        env: cmd.env,
        timeout: 8000,
        ...getSpawnSyncPlatformOptions(),
      });
      const out = (proc.stdout.toString() + proc.stderr.toString()).trim().split(/\r?\n/)[0] ?? "";
      version = out || (proc.exitCode === 0 ? "ok" : "detected");
    } catch (err) {
      return { status: "error", error: err instanceof Error ? err.message : String(err) };
    }

    let models: ProviderModelOption[] = [];
    if (isAgy) {
      try {
        const cmd = resolveSpawnCommand([resolved, "models"], probeEnv);
        const proc = Bun.spawnSync(cmd.argv, {
          stdin: "ignore",
          stdout: "pipe",
          stderr: "pipe",
          env: cmd.env,
          timeout: 10_000,
          ...getSpawnSyncPlatformOptions(),
        });
        if (proc.exitCode === 0) {
          models = parseAgyModelListing(proc.stdout.toString());
        }
      } catch {
        models = [];
      }
    }

    if (models.length === 0) {
      const acpArgs = args.length > 0 ? args : ["acp"];
      models = await runDisposableJsonRpcProbe([resolved, ...acpArgs], {
        env: probeEnv,
        timeoutMs: 10_000,
        run: async ({ send, nextMessage }) => {
          send({
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: {
              protocolVersion: 1,
              clientCapabilities: {
                fs: { readTextFile: false, writeTextFile: false },
                terminal: false,
              },
              clientInfo: { name: "nudge-hub-probe", version: "0.2.0" },
            },
          });

          let canDelete = false;
          while (true) {
            const msg = await nextMessage();
            if (!msg) return [];
            if (msg.id === 1 && !msg.method) {
              if (msg.error) return [];
              const res = (msg.result ?? {}) as Record<string, unknown>;
              const caps = (res.agentCapabilities ?? {}) as Record<string, unknown>;
              const sessCaps = (caps.sessionCapabilities ?? caps.session_capabilities ?? {}) as Record<
                string,
                unknown
              >;
              canDelete = Boolean(sessCaps.delete);
              send({
                jsonrpc: "2.0",
                id: 2,
                method: "session/new",
                params: { cwd: process.cwd(), mcpServers: [] },
              });
              continue;
            }
            if (msg.id === 2 && !msg.method) {
              if (msg.error) return [];
              const res = (msg.result ?? {}) as Record<string, unknown>;
              const sid = typeof res.sessionId === "string" ? res.sessionId : "";
              const found = parseAcpModelsFromResult(res);
              if (canDelete && sid) {
                send({
                  jsonrpc: "2.0",
                  id: 3,
                  method: "session/delete",
                  params: { sessionId: sid },
                });
              }
              return found;
            }
          }
        },
      });
    }

    return {
      status: "ready",
      version,
      ...(models.length > 0 ? { models } : {}),
    };
  },
};
