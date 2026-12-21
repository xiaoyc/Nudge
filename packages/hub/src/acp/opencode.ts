import { resolve } from "node:path";
import type { Database } from "bun:sqlite";
import type { SenderRole, WsEvent } from "@nudge/shared";
import type { ExecutorTransport } from "../transport/index.ts";
import { AcpClient } from "./client.ts";
import type { AcpCapabilities, AcpMcpServerConfig, AcpPermissionRequest } from "./protocol.ts";

export const DEFAULT_OPENCODE_MODEL = "opencode-go/deepseek-v4.1-flash";

export interface OpenCodeSessionOptions {
  db: Database;
  transport: ExecutorTransport;
  machine: string;
  cwd: string;
  channelId: string;
  role: Extract<SenderRole, "brain" | "worker">;
  senderId: string;
  taskId?: string | null;
  model?: string;
  command?: string;
  args?: string[];
  sessionId?: string | null;
  mcp?: { url: string; token: string; name?: string } | null;
  onWsEvent?: (ev: WsEvent) => void;
  onPermission?: (req: AcpPermissionRequest) => Promise<"allow" | "deny">;
  requestTimeoutMs?: number;
}

export function buildMcpServerConfigs(
  caps: AcpCapabilities,
  mcp?: { url: string; token: string; name?: string } | null
): AcpMcpServerConfig[] {
  if (!mcp) return [];
  const name = mcp.name ?? "nudge";
  if (caps.mcpHttp) {
    return [
      {
        type: "http",
        name,
        url: mcp.url,
        headers: [{ name: "Authorization", value: `Bearer ${mcp.token}` }],
      },
    ];
  }
  const bridgePath = resolve(import.meta.dir, "nudge-mcp-bridge.ts");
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

export async function openOpenCodeSession(opts: OpenCodeSessionOptions): Promise<{
  client: AcpClient;
  capabilities: AcpCapabilities;
  sessionId: string;
  model: string;
  mode: "plan" | "build";
}> {
  const command = opts.command ?? process.env.NUDGE_OPENCODE_BIN ?? "opencode";
  const args = opts.args ?? ["acp"];
  const model = opts.model ?? DEFAULT_OPENCODE_MODEL;
  const mode: "plan" | "build" = opts.role === "brain" ? "plan" : "build";

  const client = new AcpClient({
    db: opts.db,
    transport: opts.transport,
    machine: opts.machine,
    cwd: opts.cwd,
    argv: [command, ...args],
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

  await client.setConfigOption("model", model);
  await client.setConfigOption("mode", mode);

  return { client, capabilities, sessionId, model, mode };
}
