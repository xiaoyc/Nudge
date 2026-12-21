import type { Database } from "bun:sqlite";
import type { ProviderRow } from "@nudge/shared";
import {
  getProvider,
  listProviders,
  normalizeProviderModels,
  parseProviderArgs,
} from "../db/index.ts";
import { getDriver } from "./registry.ts";

const inFlightProbes = new Map<string, Promise<ProviderRow>>();
export const DEFAULT_PROVIDER_PROBE_STALE_MS = 6 * 60 * 60 * 1000;

export function probeProviderById(db: Database, providerId: string): Promise<ProviderRow> {
  const existing = inFlightProbes.get(providerId);
  if (existing) return existing;

  const task = (async () => {
    const provider = getProvider(db, providerId);
    if (!provider) throw new Error(`Provider not found: ${providerId}`);

    const driver = getDriver(provider.kind);
    const res = await driver.probe(provider.binary_path, parseProviderArgs(provider));
    const now = Date.now();
    const models = normalizeProviderModels(res.models ?? []);
    const defaultModel = models.find((m) => m.isDefault)?.id ?? null;

    const updated = db
      .query(
        `UPDATE providers SET
          probe_status = ?,
          probe_version = ?,
          probe_error = ?,
          models_json = CASE WHEN ? THEN ? ELSE models_json END,
          default_model = COALESCE(default_model, ?),
          probed_at = ?,
          updated_at = ?
         WHERE provider_id = ?
         RETURNING *`
      )
      .get(
        res.status,
        res.version ?? null,
        res.error ?? null,
        models.length > 0 ? 1 : 0,
        JSON.stringify(models),
        defaultModel,
        now,
        now,
        providerId
      ) as ProviderRow;
    return updated;
  })().finally(() => {
    inFlightProbes.delete(providerId);
  });

  inFlightProbes.set(providerId, task);
  return task;
}

export async function probeStaleEnabledProviders(
  db: Database,
  opts?: { staleMs?: number; onProbed?: (provider: ProviderRow) => void }
): Promise<void> {
  const staleMs = opts?.staleMs ?? DEFAULT_PROVIDER_PROBE_STALE_MS;
  const now = Date.now();
  const stale = listProviders(db).filter(
    (p) => p.enabled === 1 && (!p.probed_at || now - p.probed_at > staleMs)
  );
  if (stale.length === 0) return;

  const queue = [...stale];
  const workerCount = Math.min(2, queue.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (queue.length > 0) {
        const next = queue.shift();
        if (!next) break;
        try {
          const updated = await probeProviderById(db, next.provider_id);
          opts?.onProbed?.(updated);
        } catch {
          // ignore background probe failures
        }
      }
    })
  );
}
