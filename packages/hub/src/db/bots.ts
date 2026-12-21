import { randomUUID } from "node:crypto";
import type { Database } from "bun:sqlite";
import type { BotInstanceRow, BotProfileRow, ProviderKind, SessionKind, SessionRow } from "@nudge/shared";
import { getDefaultBrainProvider, getProvider } from "./providers.ts";

export class ProviderNotBrainCapableError extends Error {
  readonly code = "PROVIDER_NOT_BRAIN_CAPABLE";
  constructor(message: string) {
    super(message);
    this.name = "ProviderNotBrainCapableError";
  }
}

export function getBotProfile(db: Database, botId: string): BotProfileRow | null {
  return db
    .query("SELECT * FROM bot_profiles WHERE bot_id = ?")
    .get(botId) as BotProfileRow | null;
}

export function ensureBotInstance(
  db: Database,
  botId: string,
  projectId: string,
  now = Date.now()
): BotInstanceRow {
  const existing = db
    .query("SELECT * FROM bot_instances WHERE bot_id = ? AND project_id = ?")
    .get(botId, projectId) as BotInstanceRow | null;
  if (existing) return existing;

  const bot = getBotProfile(db, botId);
  if (!bot) throw new Error(`Bot not found: ${botId}`);
  const project = db
    .query("SELECT project_id, display_name FROM projects WHERE project_id = ?")
    .get(projectId) as { project_id: string; display_name: string } | null;
  if (!project) throw new Error(`Project not found: ${projectId}`);

  const instanceId = `inst_${randomUUID().slice(0, 8)}`;
  const displayName = `${bot.display_name} · ${project.display_name}`;
  return db
    .query(
      `INSERT INTO bot_instances (
        instance_id, bot_id, project_id, display_name, ticket_blocked, created_at
      ) VALUES (?, ?, ?, ?, 0, ?)
      RETURNING *`
    )
    .get(instanceId, botId, projectId, displayName, now) as BotInstanceRow;
}

export interface CreateSessionInput {
  botId: string;
  projectId: string | null;
  kind: SessionKind;
  title: string;
  providerId?: string | null;
  model?: string | null;
  isBrainCapable?: (kind: ProviderKind) => boolean;
  now?: number;
}

export function createSessionInTx(db: Database, input: CreateSessionInput): SessionRow {
  const now = input.now ?? Date.now();
  const bot = getBotProfile(db, input.botId);
  if (!bot) throw new Error(`Bot not found: ${input.botId}`);

  const requestedProviderId = input.providerId ?? bot.default_provider_id ?? null;
  const provider =
    (requestedProviderId ? getProvider(db, requestedProviderId) : null) ??
    getDefaultBrainProvider(db);
  if (!provider) {
    throw new Error("No enabled MCP-capable provider found");
  }
  if (input.providerId && !getProvider(db, input.providerId)) {
    throw new Error(`Provider not found: ${input.providerId}`);
  }
  if (input.isBrainCapable && !input.isBrainCapable(provider.kind)) {
    throw new ProviderNotBrainCapableError(
      `Provider '${provider.provider_id}' (${provider.kind}) 不支持 MCP 注入，仅限作为 Subagent 调用`
    );
  }

  let instanceId: string | null = null;
  if (input.projectId !== null) {
    const inst = ensureBotInstance(db, input.botId, input.projectId, now);
    instanceId = inst.instance_id;
  }

  const model =
    input.model !== undefined
      ? input.model
      : provider.provider_id === bot.default_provider_id && bot.default_model
        ? bot.default_model
        : provider.default_model;

  const sessionId = `sess_${randomUUID().slice(0, 8)}`;
  const channelId = `ch_${sessionId}`;
  db.query(
    "INSERT INTO channels (channel_id, type, title, status, created_at) VALUES (?, 'brain_chat', ?, 'open', ?)"
  ).run(channelId, input.title, now);

  return db
    .query(
      `INSERT INTO sessions (
        session_id, bot_id, project_id, instance_id, channel_id, kind, title,
        provider_id, model, status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'idle', ?, ?)
      RETURNING *`
    )
    .get(
      sessionId,
      input.botId,
      input.projectId,
      instanceId,
      channelId,
      input.kind,
      input.title,
      provider.provider_id,
      model ?? null,
      now,
      now
    ) as SessionRow;
}

export function ensureGlobalHomeSession(
  db: Database,
  botId: string,
  providerId?: string | null,
  model?: string | null,
  isBrainCapable?: (kind: ProviderKind) => boolean
): SessionRow {
  const existing = db
    .query(
      "SELECT * FROM sessions WHERE bot_id = ? AND project_id IS NULL AND instance_id IS NULL AND kind = 'home' LIMIT 1"
    )
    .get(botId) as SessionRow | null;
  if (existing) return existing;

  return createSessionInTx(db, {
    botId,
    projectId: null,
    kind: "home",
    title: "全局主线",
    providerId,
    model,
    isBrainCapable,
  });
}

export function ensureInstanceHomeSession(
  db: Database,
  botId: string,
  projectId: string,
  providerId?: string | null,
  model?: string | null,
  isBrainCapable?: (kind: ProviderKind) => boolean
): { instance: BotInstanceRow; session: SessionRow } {
  const instance = ensureBotInstance(db, botId, projectId);
  const existing = db
    .query("SELECT * FROM sessions WHERE instance_id = ? AND kind = 'home' LIMIT 1")
    .get(instance.instance_id) as SessionRow | null;
  if (existing) return { instance, session: existing };

  const session = createSessionInTx(db, {
    botId,
    projectId,
    kind: "home",
    title: "主线",
    providerId,
    model,
    isBrainCapable,
  });
  return { instance, session };
}
