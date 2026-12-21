import type {
  ProviderCapabilities,
  ProviderKind,
  ProviderModelOption,
  ProviderProbeStatus,
} from "@nudge/shared";
import type { ExecutorTransport } from "../transport/index.ts";

export interface AgentPermissionRequest {
  requestId: string;
  toolName: string;
  kind?: string;
  rawInput?: unknown;
  options?: Array<{ id: string; label?: string; kind?: string }>;
}

export interface AgentTurnResult {
  stopReason: string;
  error?: string;
  errorCode?: string;
  retryable?: boolean;
}

export type AgentEvent =
  | { type: "text_delta"; turnId: string; delta: string }
  | { type: "thought_delta"; turnId: string; delta: string }
  | {
      type: "tool_call";
      turnId: string;
      toolCallId: string;
      title: string;
      preserveExistingTitle?: boolean;
      status: string;
      kind?: string | null;
      rawInput?: unknown;
      rawOutput?: unknown;
    }
  | {
      type: "error";
      turnId: string;
      message: string;
      code?: string;
      willRetry?: boolean;
    }
  | { type: "stderr_line"; line: string }
  | {
      type: "turn_end";
      turnId: string;
      stopReason: string;
      error?: string;
      errorCode?: string;
      retryable?: boolean;
    }
  | { type: "exit"; code: number | null; signal: string | null };

export interface AgentSessionOptions {
  provider: {
    providerId: string;
    kind: ProviderKind;
    binaryPath: string;
    args: string[];
  };
  transport: ExecutorTransport;
  machine: string;
  cwd: string;
  role: "brain" | "worker";
  executionMode?: "workspace_write" | "read_only";
  model?: string | null;
  threadRef?: string | null;
  mcp?: { url: string; token: string; name?: string } | null;
  env?: Record<string, string | undefined>;
  requestTimeoutMs?: number;
  promptTimeoutMs?: number;
  onEvent: (ev: AgentEvent) => void;
  onPermission?: (req: AgentPermissionRequest) => Promise<"allow" | "deny">;
  onModelsDiscovered?: (models: ProviderModelOption[]) => void;
}

export interface AgentSession {
  readonly runtimeId: string | null;
  readonly threadRef: string | null;
  readonly activeTurnId: string | null;
  readonly capabilities: ProviderCapabilities;
  prompt(turnId: string, text: string): Promise<AgentTurnResult>;
  steer?(text: string): Promise<boolean>;
  cancel(turnId: string): Promise<boolean>;
  setModel?(model: string): Promise<boolean>;
  stop(): Promise<void>;
}

export interface ProviderProbeResult {
  status: Exclude<ProviderProbeStatus, "unknown">;
  version?: string;
  models?: ProviderModelOption[];
  error?: string;
}

export interface AgentDriver {
  readonly kind: ProviderKind;
  readonly defaultCapabilities: ProviderCapabilities;
  open(opts: AgentSessionOptions): Promise<AgentSession>;
  probe(binaryPath: string, args: string[]): Promise<ProviderProbeResult>;
}

export function isWriteOrDestructiveTool(req: Pick<AgentPermissionRequest, "toolName" | "kind">): boolean {
  const kind = String(req.kind ?? "").toLowerCase();
  const title = String(req.toolName ?? "").toLowerCase();
  if (["edit", "write", "delete", "move", "execute", "bash"].includes(kind)) return true;
  if (/(write|edit|delete|remove|patch|bash|shell|exec|git\s+push|rm\s+-rf)/.test(title)) {
    return true;
  }
  return false;
}

export function isHighRiskTool(req: Pick<AgentPermissionRequest, "toolName">): boolean {
  return /git\s+push|rm\s+-rf/.test(String(req.toolName ?? "").toLowerCase());
}

/**
 * Classifies whether a provider/runtime error is worth retrying automatically.
 * Deterministic errors (auth, quota, bad request, sandbox, model missing) fail fast.
 */
export function isRetryableProviderError(message: string, code?: string): boolean {
  const c = (code ?? "").toLowerCase();
  const nonRetryableCodes = [
    "contextwindowexceeded",
    "usagelimitexceeded",
    "gatewayspendlimitexceeded",
    "badrequest",
    "unauthorized",
    "sandboxerror",
    "invalidrequest",
  ];
  if (c && nonRetryableCodes.some((k) => c.includes(k))) return false;
  if (c.includes("httpconnectionfailed") || c.includes("internalservererror")) return true;

  const m = message.toLowerCase();
  if (
    /(enoent|not found|unauthorized|forbidden|invalid api key|auth|login|quota|spend limit|usage limit|context window|sandbox|bad request|invalid_request)/.test(
      m
    )
  ) {
    return false;
  }
  return /(timeout|econnreset|etimedout|eai_again|502|503|504|overloaded|temporar)/.test(m);
}
