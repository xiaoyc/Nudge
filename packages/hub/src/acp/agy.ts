import type { Database } from "bun:sqlite";
import type { SenderRole, WsEvent } from "@nudge/shared";
import type { ExecutorTransport } from "../transport/index.ts";
import { AcpClient } from "./client.ts";
import { buildMcpServerConfigs } from "./opencode.ts";
import type { AcpCapabilities, AcpPermissionRequest } from "./protocol.ts";

export interface AgySessionOptions {
  db: Database;
  transport: ExecutorTransport;
  machine: string;
  cwd: string;
  channelId: string;
  role: Extract<SenderRole, "brain" | "worker">;
  senderId: string;
  taskId?: string | null;
  command?: string;
  model?: string;
  sessionId?: string | null;
  disableTelemetry?: boolean;
  includeDefaultCustomizations?: boolean;
  mcp?: { url: string; token: string; name?: string } | null;
  onWsEvent?: (ev: WsEvent) => void;
  onPermission?: (req: AcpPermissionRequest) => Promise<"allow" | "deny">;
  requestTimeoutMs?: number;
}

/**
 * Antigravity (agy) ACP Adapter (Phase 1b P1B-01).
 * Verified against real `agy acp --help` (1.6.1):
 * - supports --disable-telemetry, --include-default-customizations, --process-per-session
 * - supports loadSession + mcpCapabilities.http + antigravity.systemPrompt.append
 */
export async function openAgySession(opts: AgySessionOptions): Promise<{
  client: AcpClient;
  capabilities: AcpCapabilities;
  sessionId: string;
  mode: "plan" | "accept-edits";
}> {
  const command = opts.command ?? process.env.NUDGE_AGY_BIN ?? "agy";
  const mode: "plan" | "accept-edits" = opts.role === "brain" ? "plan" : "accept-edits";
  const argv = [command, "acp", "--stdio"];
  if (opts.disableTelemetry !== false) argv.push("--disable-telemetry");
  if (opts.includeDefaultCustomizations === false) argv.push("--include-default-customizations=false");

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

  return { client, capabilities, sessionId, mode };
}
