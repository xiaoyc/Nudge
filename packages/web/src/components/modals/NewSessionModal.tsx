import React, { useEffect, useMemo, useRef, useState } from "react";
import { Check, FolderGit2, Globe, RefreshCw, Search, X } from "lucide-react";
import { toast } from "sonner";
import type { BotProfileRow } from "@nudge/shared";
import { api, type ProviderInfo, type TreeProject } from "../../lib/api.ts";
import { cn, statusColor, statusLabel } from "../../lib/utils.ts";

function pickDefaultModel(prov: ProviderInfo | undefined): string {
  if (!prov) return "";
  if (prov.default_model && prov.models.some((m) => m.id === prov.default_model)) {
    return prov.default_model;
  }
  const flagged = prov.models.find((m) => m.isDefault);
  if (flagged) return flagged.id;
  return prov.models[0]?.id ?? prov.default_model ?? "";
}

export function NewSessionModal({
  bots,
  projects,
  providers,
  initialBotId,
  initialProjectId,
  onClose,
  onCreated,
  onProvidersRefresh,
}: {
  bots: BotProfileRow[];
  projects: TreeProject[];
  providers: ProviderInfo[];
  initialBotId?: string;
  initialProjectId?: string | null;
  onClose: () => void;
  onCreated: (sessionId: string) => void;
  onProvidersRefresh: () => void;
}) {
  const brainProviders = useMemo(
    () => providers.filter((p) => p.enabled && p.brainCapable),
    [providers]
  );

  const [selectedBotId, setSelectedBotId] = useState<string>(
    () => initialBotId ?? bots[0]?.bot_id ?? ""
  );
  // "" represents global session (project_id = null)
  const [selectedProjectId, setSelectedProjectId] = useState<string>(() => {
    if (initialProjectId === null) return "";
    if (initialProjectId) return initialProjectId;
    return "";
  });

  const resolveBotProvider = (botId: string) => {
    const bot = bots.find((b) => b.bot_id === botId);
    const preferred = bot?.default_provider_id
      ? brainProviders.find((p) => p.provider_id === bot.default_provider_id)
      : undefined;
    const prov = preferred ?? brainProviders[0];
    const model =
      preferred && bot?.default_model ? bot.default_model : pickDefaultModel(prov);
    return { prov, model };
  };

  const [selectedProviderId, setSelectedProviderId] = useState<string>(() => {
    const { prov } = resolveBotProvider(initialBotId ?? bots[0]?.bot_id ?? "");
    return prov?.provider_id ?? "";
  });
  const [selectedModel, setSelectedModel] = useState<string>(() => {
    const { model } = resolveBotProvider(initialBotId ?? bots[0]?.bot_id ?? "");
    return model;
  });
  const [customModel, setCustomModel] = useState("");
  const [query, setQuery] = useState("");
  const [title, setTitle] = useState("");
  const [creating, setCreating] = useState(false);
  const [probingId, setProbingId] = useState<string | null>(null);
  const autoProbedRef = useRef<Set<string>>(new Set());

  const activeProvider = useMemo(
    () =>
      brainProviders.find((p) => p.provider_id === selectedProviderId) ?? brainProviders[0] ?? null,
    [brainProviders, selectedProviderId]
  );

  useEffect(() => {
    if (!selectedProviderId && brainProviders[0]) {
      setSelectedProviderId(brainProviders[0].provider_id);
      setSelectedModel(pickDefaultModel(brainProviders[0]));
    }
  }, [brainProviders, selectedProviderId]);

  const probeProvider = async (providerId: string, silent = false) => {
    setProbingId(providerId);
    try {
      const res = await api.probeProvider(providerId);
      onProvidersRefresh();
      if (providerId === selectedProviderId) {
        setSelectedModel((cur) => cur || pickDefaultModel(res.provider));
      }
      if (!silent) {
        const count = res.provider.models.length;
        toast.success(
          count > 0
            ? `已刷新 ${providerId}：发现 ${count} 个模型`
            : `${providerId} 探测完成（状态: ${statusLabel(res.provider.probe_status)}）`
        );
      }
    } catch (err) {
      if (!silent) toast.error(err instanceof Error ? err.message : "刷新模型失败");
    } finally {
      setProbingId((cur) => (cur === providerId ? null : cur));
    }
  };

  // Auto-probe once when selecting a provider with no discovered models and unknown status
  useEffect(() => {
    if (!activeProvider) return;
    if (
      activeProvider.models.length === 0 &&
      activeProvider.probe_status === "unknown" &&
      !autoProbedRef.current.has(activeProvider.provider_id)
    ) {
      autoProbedRef.current.add(activeProvider.provider_id);
      void probeProvider(activeProvider.provider_id, true);
    }
  }, [activeProvider?.provider_id, activeProvider?.models.length, activeProvider?.probe_status]);

  const filteredModels = useMemo(() => {
    if (!activeProvider) return [];
    const q = query.trim().toLowerCase();
    if (!q) return activeProvider.models;
    return activeProvider.models.filter(
      (m) =>
        m.id.toLowerCase().includes(q) ||
        m.label.toLowerCase().includes(q) ||
        (m.description?.toLowerCase().includes(q) ?? false)
    );
  }, [activeProvider, query]);

  const selectProvider = (prov: ProviderInfo) => {
    setSelectedProviderId(prov.provider_id);
    setSelectedModel(pickDefaultModel(prov));
    setCustomModel("");
    setQuery("");
  };

  const handleBotChange = (nextBotId: string) => {
    setSelectedBotId(nextBotId);
    const { prov, model } = resolveBotProvider(nextBotId);
    if (prov) {
      setSelectedProviderId(prov.provider_id);
      setSelectedModel(model);
      setCustomModel("");
    }
  };

  const handleCreate = async () => {
    if (!selectedBotId) {
      toast.error("请先选择一个 Bot");
      return;
    }
    if (!activeProvider) {
      toast.error("没有可用的主会话 Provider，请先在 Providers 中启用");
      return;
    }
    const chosenModel = customModel.trim() || selectedModel.trim() || null;
    const projectId = selectedProjectId.trim() ? selectedProjectId.trim() : null;
    setCreating(true);
    try {
      const res = await api.createSession({
        bot_id: selectedBotId,
        project_id: projectId,
        provider_id: activeProvider.provider_id,
        model: chosenModel,
        title: title.trim() || undefined,
      });
      toast.success(
        `已新建${projectId ? "项目" : "全局"}会话 (${activeProvider.provider_id}${chosenModel ? ` · ${chosenModel}` : ""})`
      );
      onCreated(res.session.session_id);
      onClose();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "新建会话失败");
    } finally {
      setCreating(false);
    }
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const isProbingActive = Boolean(activeProvider && probingId === activeProvider.provider_id);

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-3 sm:p-4"
      onClick={onClose}
    >
      <div
        className="flex max-h-[85vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border border-zinc-200 bg-white shadow-2xl dark:border-zinc-700 dark:bg-zinc-900"
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.nativeEvent.isComposing && e.target instanceof HTMLInputElement) {
            e.preventDefault();
            void handleCreate();
          }
        }}
      >
        {/* Header */}
        <div className="flex items-center justify-between border-b border-zinc-200 px-4 py-3 dark:border-zinc-800">
          <div className="min-w-0">
            <h2 className="text-sm font-semibold">新建会话</h2>
            <p className="truncate text-[11px] text-zinc-500">
              选择智能体、对话范围（全局或项目）与引擎模型
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1 text-zinc-500 hover:bg-zinc-100 dark:hover:bg-zinc-800"
            aria-label="关闭"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Bot & Scope selector strip */}
        <div className="grid gap-2 border-b border-zinc-200 bg-zinc-50/60 px-4 py-2.5 sm:grid-cols-2 dark:border-zinc-800 dark:bg-zinc-950/30">
          <label className="space-y-1">
            <span className="text-[10px] font-semibold uppercase tracking-wide text-zinc-400">
              智能体 (Bot)
            </span>
            <select
              value={selectedBotId}
              onChange={(e) => handleBotChange(e.target.value)}
              className="w-full rounded-lg border border-zinc-200 bg-white px-2.5 py-1.5 text-xs outline-none focus:border-zinc-400 dark:border-zinc-700 dark:bg-zinc-900"
            >
              {bots.map((b) => (
                <option key={b.bot_id} value={b.bot_id}>
                  {b.display_name}
                  {b.role_title ? ` (${b.role_title})` : ""}
                </option>
              ))}
            </select>
          </label>
          <label className="space-y-1">
            <span className="text-[10px] font-semibold uppercase tracking-wide text-zinc-400">
              对话范围
            </span>
            <div className="relative flex items-center">
              {selectedProjectId ? (
                <FolderGit2 className="pointer-events-none absolute left-2.5 h-3.5 w-3.5 text-zinc-400" />
              ) : (
                <Globe className="pointer-events-none absolute left-2.5 h-3.5 w-3.5 text-zinc-400" />
              )}
              <select
                value={selectedProjectId}
                onChange={(e) => setSelectedProjectId(e.target.value)}
                className="w-full rounded-lg border border-zinc-200 bg-white py-1.5 pl-8 pr-2.5 text-xs outline-none focus:border-zinc-400 dark:border-zinc-700 dark:bg-zinc-900"
              >
                <option value="">全局会话（不绑仓库 · 仅全局记忆）</option>
                {projects.map((p) => (
                  <option key={p.project_id} value={p.project_id}>
                    {p.display_name}
                  </option>
                ))}
              </select>
            </div>
          </label>
        </div>

        {/* Two-pane Orca-style selector */}
        <div className="flex min-h-0 flex-1 flex-col sm:flex-row">
          {/* Left Provider Rail */}
          <div className="flex shrink-0 gap-1 overflow-x-auto border-b border-zinc-200 bg-zinc-50/70 p-2 sm:w-48 sm:flex-col sm:overflow-y-auto sm:border-b-0 sm:border-r dark:border-zinc-800 dark:bg-zinc-950/40">
            <div className="hidden px-2 pb-1 text-[10px] font-semibold uppercase tracking-wide text-zinc-400 sm:block">
              引擎
            </div>
            {brainProviders.length === 0 ? (
              <div className="px-2 py-3 text-xs text-zinc-500">无可用引擎</div>
            ) : (
              brainProviders.map((p) => {
                const active = activeProvider?.provider_id === p.provider_id;
                return (
                  <button
                    key={p.provider_id}
                    type="button"
                    onClick={() => selectProvider(p)}
                    className={cn(
                      "flex shrink-0 items-center justify-between gap-2 rounded-xl px-2.5 py-2 text-left text-xs transition sm:w-full",
                      active
                        ? "bg-white font-semibold text-zinc-900 shadow-sm ring-1 ring-zinc-200 dark:bg-zinc-800 dark:text-zinc-100 dark:ring-zinc-700"
                        : "text-zinc-600 hover:bg-white/70 dark:text-zinc-300 dark:hover:bg-zinc-800/50"
                    )}
                  >
                    <span className="flex min-w-0 items-center gap-2">
                      <span
                        className={cn("h-1.5 w-1.5 shrink-0 rounded-full", statusColor(p.probe_status))}
                      />
                      <span className="truncate">{p.display_name}</span>
                    </span>
                    <span className="shrink-0 font-mono text-[10px] text-zinc-400">
                      {p.models.length > 0 ? p.models.length : ""}
                    </span>
                  </button>
                );
              })
            )}
          </div>

          {/* Right Model Panel */}
          <div className="flex min-h-0 min-w-0 flex-1 flex-col">
            {/* Search & Refresh */}
            <div className="flex items-center gap-2 border-b border-zinc-200 px-3 py-2 dark:border-zinc-800">
              <div className="relative flex-1">
                <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-zinc-400" />
                <input
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder="搜索模型..."
                  className="w-full rounded-lg border border-zinc-200 bg-zinc-50 py-1.5 pl-8 pr-2.5 text-xs outline-none focus:border-zinc-400 dark:border-zinc-700 dark:bg-zinc-800/60"
                />
              </div>
              <button
                type="button"
                disabled={!activeProvider || isProbingActive}
                onClick={() => activeProvider && void probeProvider(activeProvider.provider_id)}
                title="重新探测可用模型"
                className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-zinc-200 px-2.5 py-1.5 text-xs text-zinc-600 hover:bg-zinc-100 disabled:opacity-50 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800"
              >
                <RefreshCw className={cn("h-3 w-3", isProbingActive && "animate-spin")} />
                刷新
              </button>
            </div>

            {/* Scrollable model list */}
            <div className="min-h-[180px] flex-1 space-y-1 overflow-y-auto p-2">
              {isProbingActive && (activeProvider?.models.length ?? 0) === 0 ? (
                <div className="flex h-36 flex-col items-center justify-center gap-2 text-xs text-zinc-500">
                  <RefreshCw className="h-4 w-4 animate-spin opacity-60" />
                  <span>正在探测 {activeProvider?.provider_id} 可用模型...</span>
                </div>
              ) : (
                <>
                  {/* Explicit CLI default option when no models discovered or user wants CLI default */}
                  {activeProvider && !query.trim() && activeProvider.models.length === 0 && (
                    <button
                      type="button"
                      onClick={() => {
                        setSelectedModel("");
                        setCustomModel("");
                      }}
                      className={cn(
                        "flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-xs transition",
                        !customModel.trim() && !selectedModel
                          ? "bg-zinc-100 font-medium text-zinc-900 dark:bg-zinc-800 dark:text-zinc-100"
                          : "text-zinc-600 hover:bg-zinc-50 dark:text-zinc-300 dark:hover:bg-zinc-800/50"
                      )}
                    >
                      <span className="flex h-4 w-4 shrink-0 items-center justify-center">
                        {!customModel.trim() && !selectedModel && <Check className="h-3.5 w-3.5" />}
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block">使用引擎默认模型</span>
                        <span className="block text-[10px] text-zinc-400">
                          暂未发现模型列表（可点击右上角刷新，或在下方输入自定义模型 ID）
                        </span>
                      </span>
                    </button>
                  )}

                  {filteredModels.map((m) => {
                    const selected = !customModel.trim() && selectedModel === m.id;
                    return (
                      <button
                        key={m.id}
                        type="button"
                        onClick={() => {
                          setSelectedModel(m.id);
                          setCustomModel("");
                        }}
                        className={cn(
                          "flex w-full items-start gap-2.5 rounded-xl px-2.5 py-2 text-left text-xs transition",
                          selected
                            ? "bg-zinc-100 font-medium text-zinc-900 dark:bg-zinc-800 dark:text-zinc-100"
                            : "text-zinc-700 hover:bg-zinc-50 dark:text-zinc-300 dark:hover:bg-zinc-800/50"
                        )}
                      >
                        <span className="mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center">
                          {selected && <Check className="h-3.5 w-3.5" />}
                        </span>
                        <span className="min-w-0 flex-1">
                          <span className="flex items-center gap-1.5">
                            <span className="truncate">{m.label}</span>
                            {m.isDefault && (
                              <span className="shrink-0 rounded bg-zinc-200 px-1.5 py-0.5 text-[9px] font-semibold text-zinc-600 dark:bg-zinc-700 dark:text-zinc-300">
                                默认
                              </span>
                            )}
                          </span>
                          {m.label !== m.id && (
                            <span className="block truncate font-mono text-[10px] text-zinc-400">
                              {m.id}
                            </span>
                          )}
                          {m.description && (
                            <span className="mt-0.5 block truncate text-[10px] text-zinc-400">
                              {m.description}
                            </span>
                          )}
                        </span>
                      </button>
                    );
                  })}

                  {activeProvider && activeProvider.models.length > 0 && filteredModels.length === 0 && (
                    <div className="py-8 text-center text-xs text-zinc-400">没有匹配的模型</div>
                  )}

                  {/* Custom model ID fallback */}
                  <div className="mt-2 border-t border-zinc-100 px-1 pt-2 dark:border-zinc-800">
                    <input
                      value={customModel}
                      onChange={(e) => setCustomModel(e.target.value)}
                      placeholder="或输入自定义模型 ID（可选）"
                      className="w-full rounded-lg border border-zinc-200 bg-transparent px-2.5 py-1.5 font-mono text-[11px] outline-none focus:border-zinc-400 dark:border-zinc-700"
                    />
                  </div>
                </>
              )}
            </div>
          </div>
        </div>

        {/* Footer */}
        <div className="flex flex-col gap-2 border-t border-zinc-200 bg-zinc-50/70 px-4 py-3 sm:flex-row sm:items-center dark:border-zinc-800 dark:bg-zinc-950/40">
          <input
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder="会话标题（可选）"
            className="flex-1 rounded-lg border border-zinc-300 bg-white px-2.5 py-1.5 text-xs outline-none focus:border-zinc-500 dark:border-zinc-700 dark:bg-zinc-900"
          />
          <div className="flex items-center justify-end gap-2">
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg border border-zinc-300 px-3 py-1.5 text-xs hover:bg-zinc-100 dark:border-zinc-700 dark:hover:bg-zinc-800"
            >
              取消
            </button>
            <button
              type="button"
              disabled={!activeProvider || creating}
              onClick={() => void handleCreate()}
              className="rounded-lg bg-zinc-900 px-3.5 py-1.5 text-xs font-medium text-white hover:bg-zinc-800 disabled:opacity-50 dark:bg-zinc-100 dark:text-zinc-900"
            >
              {creating ? "创建中..." : "创建会话"}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
