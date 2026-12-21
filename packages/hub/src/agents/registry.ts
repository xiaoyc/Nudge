import type { ProviderCapabilities, ProviderKind } from "@nudge/shared";
import { acpDriver } from "./drivers/acp.ts";
import { claudeDriver } from "./drivers/claude.ts";
import { codexDriver } from "./drivers/codex.ts";
import { piDriver } from "./drivers/pi.ts";
import type { AgentDriver, AgentSession, AgentSessionOptions } from "./types.ts";

const DRIVERS: Record<ProviderKind, AgentDriver> = {
  acp: acpDriver,
  codex: codexDriver,
  claude: claudeDriver,
  pi: piDriver,
};

export function getDriver(kind: ProviderKind): AgentDriver {
  return DRIVERS[kind];
}

export function getDriverCapabilities(kind: ProviderKind): ProviderCapabilities {
  return DRIVERS[kind].defaultCapabilities;
}

export function isBrainCapableKind(kind: ProviderKind): boolean {
  const caps = getDriverCapabilities(kind);
  return caps.supportsNativeMcp;
}

export async function openAgentSession(opts: AgentSessionOptions): Promise<AgentSession> {
  if (opts.role === "brain" && !isBrainCapableKind(opts.provider.kind)) {
    throw new Error(
      `Provider '${opts.provider.providerId}' (${opts.provider.kind}) does not satisfy main session requirements (native MCP injection).`
    );
  }
  const driver = getDriver(opts.provider.kind);
  return driver.open(opts);
}
