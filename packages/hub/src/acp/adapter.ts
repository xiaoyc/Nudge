import type { Database } from "bun:sqlite";
import type { SenderRole, WsEvent } from "@nudge/shared";
import type { ExecutorTransport } from "../transport/index.ts";
import { openAgySession } from "./agy.ts";
import { AcpClient } from "./client.ts";
import { buildMcpServerConfigs, openOpenCodeSession } from "./opencode.ts";
import type { AcpCapabilities, AcpPermissionRequest } from "./protocol.ts";

export interface UnifiedCliSessionOptions {
  cli: string;
  db: Database;
  transport: ExecutorTransport;
  machine: string;
  cwd: string;
  channelId: string;
  role: Extract<SenderRole, "brain" | "worker">;
  senderId: string;
  taskId?: string | null;
  model?: string;
  sessionId?: string | null;
  mcp?: { url: string; token: string; name?: string } | null;
  onWsEvent?: (ev: WsEvent) => void;
  onPermission?: (req: AcpPermissionRequest) => Promise<"allow" | "deny">;
  requestTimeoutMs?: number;
}

/**
 * Unified ACP session factory (Phase 1b P1B-01 & Phase 3 P3-02).
 * Supports opencode, agy, codex-acp, claude-code-acp, pi, and generic ACP CLIs.
 */
export async function openCliSession(opts: UnifiedCliSessionOptions): Promise<{
  client: AcpClient;
  capabilities: AcpCapabilities;
  sessionId: string;
  adapter: "opencode" | "agy" | "generic";
}> {
  const parts = opts.cli.trim().split(/\s+/).filter(Boolean);
  const bin = (parts[0] ?? "opencode").toLowerCase();

  if (bin.includes("opencode")) {
    const res = await openOpenCodeSession({
      ...opts,
      command: parts[0],
      args: parts.slice(1).length ? parts.slice(1) : ["acp"],
    });
    return { client: res.client, capabilities: res.capabilities, sessionId: res.sessionId, adapter: "opencode" };
  }

  if (bin.includes("agy")) {
    const res = await openAgySession({ ...opts, command: parts[0] });
    return { client: res.client, capabilities: res.capabilities, sessionId: res.sessionId, adapter: "agy" };
  }

  // Generic ACP CLI (codex-acp / claude-code-acp / pi --mode rpc etc.)
  const argv = [...parts];
  if (opts.sessionId && (bin.includes("claude") || bin.includes("codex"))) {
    argv.push("--resume", opts.sessionId);
  }
  const client = new AcpClient({
    db: opts.db,
    transport: opts.transport,
    machine: opts.machine,
    cwd: opts.cwd,
    argv,
    channelId: opts.channelId,
    senderRole: opts.role,
    senderId: opts.senderId,
    taskId: opts.taskId,
    onWsEvent: opts.onWsEvent,
    onPermission: opts.onPermission,
    requestTimeoutMs: opts.requestTimeoutMs,
  });
  const capabilities = await client.start();
  const mcpServers = buildMcpServerConfigs(capabilities, opts.mcp);
  let sessionId: string;
  if (opts.sessionId && capabilities.loadSession) {
    await client.loadSession(opts.sessionId, opts.cwd, mcpServers);
    sessionId = opts.sessionId;
  } else {
    const created = await client.createSession(opts.cwd, mcpServers);
    sessionId = created.sessionId;
  }
  return { client, capabilities, sessionId, adapter: "generic" };
}
