export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id: number;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: number;
  result?: Record<string, unknown>;
  error?: { code: number; message: string; data?: unknown };
}

export interface JsonRpcNotification {
  jsonrpc: "2.0";
  method: string;
  params?: Record<string, unknown>;
}

export type AcpMcpServerConfig =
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

export interface AcpCapabilities {
  protocolVersion: number;
  loadSession: boolean;
  mcpHttp: boolean;
  steeringSupported: boolean;
  raw: Record<string, unknown>;
}

export interface AcpPermissionOption {
  optionId: string;
  name?: string;
  kind?: string;
}

export interface AcpPermissionRequest {
  sessionId?: string;
  toolCall?: {
    toolCallId?: string;
    title?: string;
    kind?: string;
    rawInput?: unknown;
  };
  options?: AcpPermissionOption[];
}

export function buildInitializeRequest(id: number): JsonRpcRequest {
  return {
    jsonrpc: "2.0",
    id,
    method: "initialize",
    params: {
      protocolVersion: 1,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
      },
      clientInfo: { name: "nudge-hub", version: "0.1.0" },
    },
  };
}

export function parseCapabilities(result: Record<string, unknown>): AcpCapabilities {
  const agentCaps = (result.agentCapabilities ?? {}) as Record<string, unknown>;
  const mcpCaps = (agentCaps.mcpCapabilities ?? agentCaps.mcp_capabilities ?? {}) as Record<
    string,
    unknown
  >;
  const topMeta = (result._meta ?? {}) as Record<string, unknown>;
  const steering = (topMeta.steering ?? {}) as Record<string, unknown>;

  return {
    protocolVersion: typeof result.protocolVersion === "number" ? result.protocolVersion : 1,
    loadSession: Boolean(agentCaps.loadSession ?? agentCaps.load_session),
    mcpHttp: Boolean(mcpCaps.http),
    steeringSupported: Boolean(steering.supported),
    raw: result,
  };
}

export function isWriteOrDestructiveTool(req: AcpPermissionRequest): boolean {
  const kind = String(req.toolCall?.kind ?? "").toLowerCase();
  const title = String(req.toolCall?.title ?? "").toLowerCase();
  if (["edit", "write", "delete", "move", "execute", "bash"].includes(kind)) return true;
  if (/(write|edit|delete|remove|patch|bash|shell|exec|git\s+push|rm\s+-rf)/.test(title)) {
    return true;
  }
  return false;
}
