import { randomUUID } from "node:crypto";
import type { Database } from "bun:sqlite";
import type { ProviderKind, ProviderModelOption, ProviderRow } from "@nudge/shared";

export interface DefaultProviderSeed {
  provider_id: string;
  kind: ProviderKind;
  display_name: string;
  binary_path: string;
  args: string[];
  default_model: string | null;
}

export const DEFAULT_PROVIDERS: DefaultProviderSeed[] = [
  {
    provider_id: "opencode",
    kind: "acp",
    display_name: "OpenCode (ACP)",
    binary_path: "opencode",
    args: ["acp"],
    default_model: "opencode-go/deepseek-v4.1-flash",
  },
  {
    provider_id: "agy",
    kind: "acp",
    display_name: "Antigravity (ACP)",
    binary_path: "agy",
    args: ["acp", "--stdio", "--disable-telemetry"],
    default_model: null,
  },
  {
    provider_id: "codex",
    kind: "codex",
    display_name: "Codex (app-server)",
    binary_path: "codex",
    args: ["app-server"],
    default_model: null,
  },
  {
    provider_id: "claude",
    kind: "claude",
    display_name: "Claude Code (stream-json)",
    binary_path: "claude",
    args: [],
    default_model: null,
  },
  {
    provider_id: "pi",
    kind: "pi",
    display_name: "Pi (RPC)",
    binary_path: "pi",
    args: ["--mode", "rpc"],
    default_model: null,
  },
];

export function seedDefaultProviders(db: Database, now = Date.now()): void {
  const stmt = db.query(
    `INSERT OR IGNORE INTO providers (
      provider_id, kind, display_name, binary_path, args_json, default_model,
      enabled, probe_status, models_json, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, 1, 'unknown', '[]', ?, ?)`
  );
  for (const p of DEFAULT_PROVIDERS) {
    stmt.run(
      p.provider_id,
      p.kind,
      p.display_name,
      p.binary_path,
      JSON.stringify(p.args),
      p.default_model,
      now,
      now
    );
  }
}

export function listProviders(db: Database): ProviderRow[] {
  return db
    .query("SELECT * FROM providers ORDER BY created_at ASC, provider_id ASC")
    .all() as ProviderRow[];
}

export function getProvider(db: Database, providerId: string): ProviderRow | null {
  return db
    .query("SELECT * FROM providers WHERE provider_id = ?")
    .get(providerId) as ProviderRow | null;
}

export interface CreateProviderInput {
  provider_id?: string;
  kind: ProviderKind;
  display_name: string;
  binary_path: string;
  args?: string[];
  default_model?: string | null;
  enabled?: boolean;
}

export function createProvider(db: Database, input: CreateProviderInput): ProviderRow {
  const now = Date.now();
  const providerId = input.provider_id?.trim() || `prov_${randomUUID().slice(0, 8)}`;
  const argsJson = JSON.stringify(input.args ?? []);
  return db
    .query(
      `INSERT INTO providers (
        provider_id, kind, display_name, binary_path, args_json, default_model,
        enabled, probe_status, models_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'unknown', '[]', ?, ?)
      RETURNING *`
    )
    .get(
      providerId,
      input.kind,
      input.display_name,
      input.binary_path,
      argsJson,
      input.default_model ?? null,
      input.enabled === false ? 0 : 1,
      now,
      now
    ) as ProviderRow;
}

export interface UpdateProviderInput {
  kind?: ProviderKind;
  display_name?: string;
  binary_path?: string;
  args?: string[];
  default_model?: string | null;
  enabled?: boolean;
  models?: ProviderModelOption[] | string[];
}

export function normalizeProviderModels(raw: unknown): ProviderModelOption[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: ProviderModelOption[] = [];
  for (const item of raw) {
    let opt: ProviderModelOption | null = null;
    if (typeof item === "string") {
      const id = item.trim();
      if (id) opt = { id, label: id };
    } else if (item && typeof item === "object") {
      const obj = item as Record<string, unknown>;
      const id = typeof obj.id === "string" ? obj.id.trim() : "";
      if (id) {
        const label =
          typeof obj.label === "string" && obj.label.trim() ? obj.label.trim() : id;
        opt = {
          id,
          label,
          ...(obj.isDefault === true ? { isDefault: true } : {}),
          ...(typeof obj.description === "string" && obj.description.trim()
            ? { description: obj.description.trim() }
            : {}),
        };
      }
    }
    if (opt && !seen.has(opt.id)) {
      seen.add(opt.id);
      out.push(opt);
    }
  }
  return out;
}

export function parseProviderModels(
  provider: Pick<ProviderRow, "models_json">
): ProviderModelOption[] {
  try {
    return normalizeProviderModels(JSON.parse(provider.models_json || "[]"));
  } catch {
    return [];
  }
}

export function saveProviderModels(
  db: Database,
  providerId: string,
  models: ProviderModelOption[],
  now = Date.now()
): ProviderRow | null {
  const normalized = normalizeProviderModels(models);
  if (normalized.length === 0) return getProvider(db, providerId);
  const defaultEntry = normalized.find((m) => m.isDefault);
  return db
    .query(
      `UPDATE providers SET
        models_json = ?,
        default_model = COALESCE(default_model, ?),
        updated_at = ?
       WHERE provider_id = ?
       RETURNING *`
    )
    .get(
      JSON.stringify(normalized),
      defaultEntry?.id ?? null,
      now,
      providerId
    ) as ProviderRow | null;
}

export function updateProvider(
  db: Database,
  providerId: string,
  input: UpdateProviderInput
): ProviderRow | null {
  const existing = getProvider(db, providerId);
  if (!existing) return null;
  const now = Date.now();
  return db
    .query(
      `UPDATE providers SET
        kind = ?,
        display_name = ?,
        binary_path = ?,
        args_json = ?,
        default_model = ?,
        enabled = ?,
        models_json = ?,
        updated_at = ?
       WHERE provider_id = ?
       RETURNING *`
    )
    .get(
      input.kind ?? existing.kind,
      input.display_name ?? existing.display_name,
      input.binary_path ?? existing.binary_path,
      input.args !== undefined ? JSON.stringify(input.args) : existing.args_json,
      input.default_model !== undefined ? input.default_model : existing.default_model,
      input.enabled !== undefined ? (input.enabled ? 1 : 0) : existing.enabled,
      input.models !== undefined
        ? JSON.stringify(normalizeProviderModels(input.models))
        : existing.models_json,
      now,
      providerId
    ) as ProviderRow;
}

export function deleteProvider(db: Database, providerId: string): boolean {
  const res = db.query("DELETE FROM providers WHERE provider_id = ?").run(providerId);
  return res.changes > 0;
}

export function getDefaultBrainProvider(db: Database): ProviderRow | null {
  const row = db
    .query(
      `SELECT * FROM providers
       WHERE enabled = 1 AND kind IN ('acp', 'codex', 'claude')
       ORDER BY CASE WHEN probe_status = 'ready' THEN 0 ELSE 1 END,
                CASE WHEN provider_id = 'opencode' THEN 0 ELSE 1 END,
                created_at ASC
       LIMIT 1`
    )
    .get() as ProviderRow | null;
  return row;
}

export function parseProviderArgs(provider: Pick<ProviderRow, "args_json">): string[] {
  try {
    const parsed = JSON.parse(provider.args_json || "[]");
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
}
