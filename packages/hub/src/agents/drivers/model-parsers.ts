import { basename } from "node:path";
import type { ProviderModelOption } from "@nudge/shared";
import {
  getSpawnPlatformOptions,
  killProcessTree,
  resolveSpawnCommand,
} from "../../platform/index.ts";

export function isAgyBinary(binaryPath: string): boolean {
  const name = basename(binaryPath.trim()).toLowerCase();
  return name === "agy" || name === "agy.exe" || name === "agy.cmd" || name === "agy.bat";
}

function dedupeModels(models: ProviderModelOption[]): ProviderModelOption[] {
  const seen = new Set<string>();
  const out: ProviderModelOption[] = [];
  for (const m of models) {
    const id = m.id.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const label = m.label.trim() || id;
    out.push({
      id,
      label,
      ...(m.isDefault ? { isDefault: true } : {}),
      ...(m.description?.trim() ? { description: m.description.trim() } : {}),
    });
  }
  return out;
}

/**
 * Parses `agy models` stdout (`<id>\t<name>` per line).
 */
export function parseAgyModelListing(stdout: string): ProviderModelOption[] {
  const out: ProviderModelOption[] = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const parts = line.split("\t").map((p) => p.trim());
    if (parts.length < 2) continue;
    const id = parts[0]!;
    const label = parts[1] || id;
    if (!id || parts.length > 2) continue;
    out.push({ id, label });
  }
  return dedupeModels(out);
}

/**
 * Parses ACP `session/new` / `session/load` responses.
 * Supports both `configOptions` (id/category = "model") and legacy `models.availableModels`.
 */
export function parseAcpModelsFromResult(
  result: Record<string, unknown> | undefined
): ProviderModelOption[] {
  if (!result) return [];

  const configOptions = Array.isArray(result.configOptions)
    ? (result.configOptions as Array<Record<string, unknown>>)
    : [];
  const modelOpt = configOptions.find(
    (opt) => opt.id === "model" || opt.category === "model"
  );
  if (modelOpt && Array.isArray(modelOpt.options)) {
    const currentValue =
      typeof modelOpt.currentValue === "string" ? modelOpt.currentValue.trim() : "";
    const parsed: ProviderModelOption[] = [];
    for (const raw of modelOpt.options) {
      if (!raw || typeof raw !== "object") continue;
      const item = raw as Record<string, unknown>;
      const id = typeof item.value === "string" ? item.value.trim() : "";
      if (!id) continue;
      const label =
        typeof item.name === "string" && item.name.trim() ? item.name.trim() : id;
      const description =
        typeof item.description === "string" && item.description.trim()
          ? item.description.trim()
          : undefined;
      parsed.push({
        id,
        label,
        ...(currentValue && id === currentValue ? { isDefault: true } : {}),
        ...(description ? { description } : {}),
      });
    }
    if (parsed.length > 0) return dedupeModels(parsed);
  }

  const modelsObj = result.models as Record<string, unknown> | undefined;
  if (modelsObj && Array.isArray(modelsObj.availableModels)) {
    const currentModelId =
      typeof modelsObj.currentModelId === "string" ? modelsObj.currentModelId.trim() : "";
    const parsed: ProviderModelOption[] = [];
    for (const raw of modelsObj.availableModels) {
      if (!raw || typeof raw !== "object") continue;
      const item = raw as Record<string, unknown>;
      const id = typeof item.modelId === "string" ? item.modelId.trim() : "";
      if (!id) continue;
      const label =
        typeof item.name === "string" && item.name.trim() ? item.name.trim() : id;
      const description =
        typeof item.description === "string" && item.description.trim()
          ? item.description.trim()
          : undefined;
      parsed.push({
        id,
        label,
        ...(currentModelId && id === currentModelId ? { isDefault: true } : {}),
        ...(description ? { description } : {}),
      });
    }
    return dedupeModels(parsed);
  }

  return [];
}

/**
 * Parses Codex `app-server` `model/list` data items, skipping `hidden === true`.
 */
export function parseCodexModelList(items: unknown[]): ProviderModelOption[] {
  const out: ProviderModelOption[] = [];
  for (const raw of items) {
    if (!raw || typeof raw !== "object") continue;
    const item = raw as Record<string, unknown>;
    if (item.hidden === true) continue;
    const id =
      typeof item.id === "string" && item.id.trim()
        ? item.id.trim()
        : typeof item.model === "string" && item.model.trim()
          ? item.model.trim()
          : "";
    if (!id) continue;
    const label =
      typeof item.displayName === "string" && item.displayName.trim()
        ? item.displayName.trim()
        : typeof item.name === "string" && item.name.trim()
          ? item.name.trim()
          : id;
    const description =
      typeof item.description === "string" && item.description.trim()
        ? item.description.trim()
        : undefined;
    out.push({
      id,
      label,
      ...(item.isDefault === true ? { isDefault: true } : {}),
      ...(description ? { description } : {}),
    });
  }
  return dedupeModels(out);
}

/**
 * Parses Claude Code `stream-json` `control_response` for `list_models`.
 * Skips disabled rows and maps the `default` row's `resolvedModel` to `isDefault: true`.
 */
export function parseClaudeModelList(stdout: string): ProviderModelOption[] {
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith("{") || !line.includes("control_response")) continue;
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (parsed.type !== "control_response") continue;
    const response = parsed.response as Record<string, unknown> | undefined;
    if (response?.subtype !== "success") continue;
    const inner = response.response as Record<string, unknown> | undefined;
    const models = inner?.models;
    if (!Array.isArray(models)) continue;

    let defaultResolved: string | null = null;
    for (const entry of models) {
      if (!entry || typeof entry !== "object") continue;
      const item = entry as Record<string, unknown>;
      if (item.value === "default" && typeof item.resolvedModel === "string" && item.resolvedModel.trim()) {
        defaultResolved = item.resolvedModel.trim();
      }
    }

    const out: ProviderModelOption[] = [];
    for (const entry of models) {
      if (!entry || typeof entry !== "object") continue;
      const item = entry as Record<string, unknown>;
      if (item.disabled === true || item.value === "default") continue;
      const resolvedId =
        typeof item.resolvedModel === "string" && item.resolvedModel.trim()
          ? item.resolvedModel.trim()
          : "";
      const rawId = typeof item.value === "string" ? item.value.trim() : "";
      const id = resolvedId || rawId;
      if (!id) continue;
      const label =
        typeof item.displayName === "string" && item.displayName.trim()
          ? item.displayName.trim()
          : id;
      const description =
        typeof item.description === "string" && item.description.trim()
          ? item.description.trim()
          : undefined;
      out.push({
        id,
        label,
        ...(defaultResolved && (id === defaultResolved || rawId === defaultResolved)
          ? { isDefault: true }
          : {}),
        ...(description ? { description } : {}),
      });
    }
    return dedupeModels(out);
  }
  return [];
}

/**
 * Parses Pi RPC `get_available_models` response envelope.
 */
export function parsePiModelList(msg: Record<string, unknown>): ProviderModelOption[] {
  const data = msg.data as Record<string, unknown> | undefined;
  const rawModels = Array.isArray(data?.models)
    ? data.models
    : Array.isArray(msg.models)
      ? msg.models
      : [];
  const out: ProviderModelOption[] = [];
  for (const raw of rawModels) {
    if (!raw || typeof raw !== "object") continue;
    const item = raw as Record<string, unknown>;
    const rawId =
      typeof item.id === "string" && item.id.trim()
        ? item.id.trim()
        : typeof item.modelId === "string" && item.modelId.trim()
          ? item.modelId.trim()
          : "";
    if (!rawId) continue;
    const provider = typeof item.provider === "string" ? item.provider.trim() : "";
    const id = provider && !rawId.includes("/") ? `${provider}/${rawId}` : rawId;
    const label =
      typeof item.name === "string" && item.name.trim() ? item.name.trim() : id;
    out.push({
      id,
      label,
      ...(item.isDefault === true ? { isDefault: true } : {}),
    });
  }
  return dedupeModels(out);
}

/**
 * Spawns a short-lived CLI probe with resolved shim, windowsHide, timeout, and guaranteed cleanup.
 */
export async function runDisposableJsonRpcProbe(
  argv: string[],
  opts: {
    env?: Record<string, string | undefined>;
    cwd?: string;
    timeoutMs?: number;
    run: (ctx: {
      send: (obj: Record<string, unknown>) => void;
      nextMessage: () => Promise<Record<string, unknown> | null>;
    }) => Promise<ProviderModelOption[]>;
  }
): Promise<ProviderModelOption[]> {
  const resolved = resolveSpawnCommand(argv, opts.env);
  const proc = Bun.spawn(resolved.argv, {
    cwd: opts.cwd ?? process.cwd(),
    stdin: "pipe",
    stdout: "pipe",
    stderr: "ignore",
    env: resolved.env,
    ...getSpawnPlatformOptions(),
  });

  const timeoutMs = opts.timeoutMs ?? 10_000;
  let closed = false;
  const queue: Array<Record<string, unknown>> = [];
  const waiters: Array<(msg: Record<string, unknown> | null) => void> = [];

  const pushMsg = (msg: Record<string, unknown> | null) => {
    const waiter = waiters.shift();
    if (waiter) waiter(msg);
    else if (msg !== null) queue.push(msg);
  };

  const pump = (async () => {
    const reader = proc.stdout.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    try {
      while (!closed) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let idx: number;
        while ((idx = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, idx).replace(/\r$/, "").trim();
          buf = buf.slice(idx + 1);
          if (!line.startsWith("{")) continue;
          try {
            pushMsg(JSON.parse(line) as Record<string, unknown>);
          } catch {
            // ignore non-JSON stdout lines
          }
        }
      }
    } catch {
      // stream closed
    } finally {
      closed = true;
      while (waiters.length > 0) pushMsg(null);
    }
  })();

  const send = (obj: Record<string, unknown>) => {
    if (closed) return;
    try {
      proc.stdin.write(JSON.stringify(obj) + "\n");
      proc.stdin.flush();
    } catch {
      // process already exiting
    }
  };

  const nextMessage = () => {
    if (queue.length > 0) return Promise.resolve(queue.shift()!);
    if (closed) return Promise.resolve(null);
    return new Promise<Record<string, unknown> | null>((resolve) => {
      waiters.push(resolve);
    });
  };

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      opts.run({ send, nextMessage }),
      new Promise<ProviderModelOption[]>((resolve) => {
        timer = setTimeout(() => resolve([]), timeoutMs);
      }),
    ]);
  } catch {
    return [];
  } finally {
    if (timer) clearTimeout(timer);
    closed = true;
    await killProcessTree(proc.pid, proc, "SIGTERM").catch(() => {});
    await Promise.race([pump.catch(() => {}), Bun.sleep(300)]);
  }
}
