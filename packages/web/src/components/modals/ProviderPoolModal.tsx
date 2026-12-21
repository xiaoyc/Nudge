import React, { useState } from "react";
import { Plus, RefreshCw, X } from "lucide-react";
import { toast } from "sonner";
import type { ProviderKind } from "@nudge/shared";
import { api, type ProviderInfo } from "../../lib/api.ts";
import { cn, statusColor, statusLabel } from "../../lib/utils.ts";

export function ProviderPoolModal({
  providers,
  onClose,
  onRefresh,
}: {
  providers: ProviderInfo[];
  onClose: () => void;
  onRefresh: () => void;
}) {
  const [probingId, setProbingId] = useState<string | null>(null);
  const [displayName, setDisplayName] = useState("");
  const [kind, setKind] = useState<ProviderKind>("acp");
  const [binaryPath, setBinaryPath] = useState("");
  const [argsText, setArgsText] = useState("");
  const [defaultModel, setDefaultModel] = useState("");

  const probe = async (id: string) => {
    setProbingId(id);
    try {
      const res = await api.probeProvider(id);
      const modelNote =
        res.provider.models.length > 0 ? ` · ${res.provider.models.length} 个可用模型` : "";
      toast.success(
        res.provider.probe_status === "ready"
          ? `${id} 就绪 (${res.provider.probe_version ?? "ok"})${modelNote}`
          : `${id}: ${res.provider.probe_status}`
      );
      onRefresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "探测失败");
    } finally {
      setProbingId(null);
    }
  };

  const create = async () => {
    if (!displayName.trim() || !binaryPath.trim()) return;
    try {
      await api.createProvider({
        kind,
        display_name: displayName.trim(),
        binary_path: binaryPath.trim(),
        args: argsText.trim() ? argsText.trim().split(/\s+/) : [],
        default_model: defaultModel.trim() || null,
      });
      setDisplayName("");
      setBinaryPath("");
      setArgsText("");
      setDefaultModel("");
      toast.success("已添加 Provider");
      onRefresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "添加失败");
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4"
      onClick={onClose}
    >
      <div
        className="flex max-h-[85vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border border-zinc-200 bg-white shadow-2xl dark:border-zinc-700 dark:bg-zinc-900"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between border-b border-zinc-200 px-4 py-3 dark:border-zinc-800">
          <div>
            <h2 className="text-sm font-semibold">Providers 引擎池</h2>
            <p className="text-[11px] text-zinc-500">
              基于真实 CLI 探测（无虚构额度指标）；支持 ACP / Codex / Claude Code / Pi。
            </p>
          </div>
          <button onClick={onClose} className="rounded p-1 hover:bg-zinc-100 dark:hover:bg-zinc-800">
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="flex-1 space-y-4 overflow-auto p-4">
          <div className="space-y-2">
            {providers.map((p) => (
              <div
                key={p.provider_id}
                className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-zinc-200 px-3 py-2.5 text-xs dark:border-zinc-800"
              >
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <span className={cn("h-2 w-2 rounded-full", statusColor(p.probe_status))} />
                    <span className="font-semibold">{p.display_name}</span>
                    <span className="rounded bg-zinc-100 px-1.5 py-0.5 font-mono text-[10px] dark:bg-zinc-800">
                      {p.kind}
                    </span>
                    {!p.brainCapable && (
                      <span className="rounded bg-amber-100 px-1.5 py-0.5 text-[10px] text-amber-800 dark:bg-amber-950/60 dark:text-amber-200">
                        仅限 Worker
                      </span>
                    )}
                  </div>
                  <div className="mt-0.5 font-mono text-[10px] text-zinc-500">
                    {p.binary_path} · 状态: {statusLabel(p.probe_status)}
                    {p.probe_version ? ` (${p.probe_version})` : ""}
                    {p.models.length > 0 ? ` · ${p.models.length} 个可用模型` : ""}
                    {p.default_model ? ` · 默认模型: ${p.default_model}` : ""}
                  </div>
                </div>
                <div className="flex items-center gap-1.5">
                  <button
                    disabled={probingId === p.provider_id}
                    onClick={() => void probe(p.provider_id)}
                    className="inline-flex items-center gap-1 rounded-md border border-zinc-300 px-2 py-1 text-[11px] hover:bg-zinc-100 disabled:opacity-50 dark:border-zinc-700 dark:hover:bg-zinc-800"
                  >
                    <RefreshCw
                      className={cn("h-3 w-3", probingId === p.provider_id && "animate-spin")}
                    />
                    探测
                  </button>
                  <button
                    onClick={() =>
                      api
                        .updateProvider(p.provider_id, { enabled: !p.enabled })
                        .then(() => onRefresh())
                        .catch((e) => toast.error(e.message))
                    }
                    className={cn(
                      "rounded-md px-2 py-1 text-[11px]",
                      p.enabled
                        ? "bg-emerald-600 text-white"
                        : "border border-zinc-300 text-zinc-500 dark:border-zinc-700"
                    )}
                  >
                    {p.enabled ? "已启用" : "已禁用"}
                  </button>
                </div>
              </div>
            ))}
          </div>

          <section className="space-y-2 rounded-xl border border-zinc-200 bg-zinc-50/70 p-3 dark:border-zinc-800 dark:bg-zinc-800/30">
            <div className="text-xs font-semibold">添加自定义 Provider</div>
            <div className="grid gap-2 sm:grid-cols-2">
              <input
                value={displayName}
                onChange={(e) => setDisplayName(e.target.value)}
                placeholder="显示名称"
                className="rounded-lg border border-zinc-300 bg-white px-2.5 py-1.5 text-xs dark:border-zinc-700 dark:bg-zinc-900"
              />
              <select
                value={kind}
                onChange={(e) => setKind(e.target.value as ProviderKind)}
                className="rounded-lg border border-zinc-300 bg-white px-2.5 py-1.5 text-xs dark:border-zinc-700 dark:bg-zinc-900"
              >
                <option value="acp">acp</option>
                <option value="codex">codex</option>
                <option value="claude">claude</option>
                <option value="pi">pi</option>
              </select>
              <input
                value={binaryPath}
                onChange={(e) => setBinaryPath(e.target.value)}
                placeholder="二进制路径（如 opencode / /usr/local/bin/codex）"
                className="rounded-lg border border-zinc-300 bg-white px-2.5 py-1.5 font-mono text-xs dark:border-zinc-700 dark:bg-zinc-900"
              />
              <input
                value={argsText}
                onChange={(e) => setArgsText(e.target.value)}
                placeholder="启动参数（空格分隔，如 acp）"
                className="rounded-lg border border-zinc-300 bg-white px-2.5 py-1.5 font-mono text-xs dark:border-zinc-700 dark:bg-zinc-900"
              />
              <input
                value={defaultModel}
                onChange={(e) => setDefaultModel(e.target.value)}
                placeholder="默认模型（可选）"
                className="rounded-lg border border-zinc-300 bg-white px-2.5 py-1.5 font-mono text-xs sm:col-span-2 dark:border-zinc-700 dark:bg-zinc-900"
              />
            </div>
            <button
              onClick={() => void create()}
              className="inline-flex items-center gap-1 rounded-lg bg-zinc-900 px-3 py-1.5 text-xs text-white dark:bg-zinc-100 dark:text-zinc-900"
            >
              <Plus className="h-3.5 w-3.5" /> 添加 Provider
            </button>
          </section>
        </div>
      </div>
    </div>
  );
}
