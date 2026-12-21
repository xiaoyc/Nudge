import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { Database } from "bun:sqlite";

export interface McpScope {
  nonce: string;
  sessionId: string;
  instanceId: string | null;
  botId: string;
  projectId: string | null;
  channelId: string;
  sessionProviderId: string;
  sessionModel: string | null;
  role: "brain";
}

export interface IssueTokenInput {
  sessionId: string;
  runtimeId?: string | null;
  role?: "brain";
}

export class McpAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "McpAuthError";
  }
}

export class ScopeResolver {
  constructor(
    private readonly db: Database,
    private readonly secret: string = randomBytes(32).toString("hex")
  ) {}

  private sign(nonce: string): string {
    return createHmac("sha256", this.secret).update(nonce).digest("hex");
  }

  issueToken(input: IssueTokenInput): { token: string; nonce: string } {
    const nonce = randomBytes(16).toString("hex");
    const now = Date.now();
    this.db
      .query(
        "INSERT INTO mcp_sessions (nonce, session_id, role, runtime_id, issued_at, revoked_at) VALUES (?, ?, ?, ?, ?, NULL)"
      )
      .run(nonce, input.sessionId, input.role ?? "brain", input.runtimeId ?? null, now);
    const sig = this.sign(nonce);
    return { token: `${nonce}.${sig}`, nonce };
  }

  revokeNonce(nonce: string): void {
    this.db
      .query("UPDATE mcp_sessions SET revoked_at = ? WHERE nonce = ? AND revoked_at IS NULL")
      .run(Date.now(), nonce);
  }

  revokeSessionTokens(sessionId: string): void {
    this.db
      .query("UPDATE mcp_sessions SET revoked_at = ? WHERE session_id = ? AND revoked_at IS NULL")
      .run(Date.now(), sessionId);
  }

  revokeAllTokens(): void {
    this.db
      .query("UPDATE mcp_sessions SET revoked_at = ? WHERE revoked_at IS NULL")
      .run(Date.now());
  }

  resolveFromHeader(authHeader: string | null): McpScope {
    if (!authHeader || !authHeader.startsWith("Bearer ")) {
      throw new McpAuthError("Missing Bearer token");
    }
    const token = authHeader.slice("Bearer ".length).trim();
    return this.resolveToken(token);
  }

  resolveToken(token: string): McpScope {
    const dot = token.indexOf(".");
    if (dot <= 0) throw new McpAuthError("Malformed MCP token");
    const nonce = token.slice(0, dot);
    const providedSig = token.slice(dot + 1);
    const expectedSig = this.sign(nonce);

    const a = Buffer.from(providedSig, "utf8");
    const b = Buffer.from(expectedSig, "utf8");
    if (a.length !== b.length || !timingSafeEqual(a, b)) {
      throw new McpAuthError("Invalid MCP token signature");
    }

    const row = this.db
      .query(
        `SELECT m.nonce, m.session_id, m.role, m.revoked_at,
                s.bot_id, s.project_id, s.instance_id, s.channel_id,
                s.provider_id AS session_provider_id,
                s.model AS session_model
         FROM mcp_sessions m
         JOIN sessions s ON s.session_id = m.session_id
         WHERE m.nonce = ?`
      )
      .get(nonce) as {
      nonce: string;
      session_id: string;
      role: "brain";
      revoked_at: number | null;
      instance_id: string | null;
      channel_id: string;
      bot_id: string;
      project_id: string | null;
      session_provider_id: string;
      session_model: string | null;
    } | null;

    if (!row || row.revoked_at !== null) {
      throw new McpAuthError("MCP token revoked or unknown");
    }

    return {
      nonce: row.nonce,
      sessionId: row.session_id,
      instanceId: row.instance_id,
      botId: row.bot_id,
      projectId: row.project_id,
      channelId: row.channel_id,
      sessionProviderId: row.session_provider_id,
      sessionModel: row.session_model,
      role: row.role,
    };
  }
}
