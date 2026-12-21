import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { Database } from "bun:sqlite";

export interface McpScope {
  nonce: string;
  instanceId: string;
  botId: string;
  projectId: string;
  brainChannelId: string;
  workerCli: string;
  role: "brain";
}

export interface IssueTokenInput {
  instanceId: string;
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
        "INSERT INTO mcp_sessions (nonce, instance_id, role, runtime_id, issued_at, revoked_at) VALUES (?, ?, ?, ?, ?, NULL)"
      )
      .run(nonce, input.instanceId, input.role ?? "brain", input.runtimeId ?? null, now);
    const sig = this.sign(nonce);
    return { token: `${nonce}.${sig}`, nonce };
  }

  revokeNonce(nonce: string): void {
    this.db
      .query("UPDATE mcp_sessions SET revoked_at = ? WHERE nonce = ? AND revoked_at IS NULL")
      .run(Date.now(), nonce);
  }

  revokeInstanceTokens(instanceId: string): void {
    this.db
      .query("UPDATE mcp_sessions SET revoked_at = ? WHERE instance_id = ? AND revoked_at IS NULL")
      .run(Date.now(), instanceId);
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
        `SELECT s.nonce, s.instance_id, s.role, s.revoked_at,
                i.bot_id, i.project_id, i.brain_channel_id, i.worker_cli
         FROM mcp_sessions s
         JOIN bot_instances i ON i.instance_id = s.instance_id
         WHERE s.nonce = ?`
      )
      .get(nonce) as {
      nonce: string;
      instance_id: string;
      role: "brain";
      revoked_at: number | null;
      bot_id: string;
      project_id: string;
      brain_channel_id: string;
      worker_cli: string;
    } | null;

    if (!row || row.revoked_at !== null) {
      throw new McpAuthError("MCP token revoked or unknown");
    }

    return {
      nonce: row.nonce,
      instanceId: row.instance_id,
      botId: row.bot_id,
      projectId: row.project_id,
      brainChannelId: row.brain_channel_id,
      workerCli: row.worker_cli,
      role: row.role,
    };
  }
}
