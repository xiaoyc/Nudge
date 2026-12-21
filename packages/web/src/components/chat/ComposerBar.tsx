import React, { useMemo, useState } from "react";
import { Check, ChevronDown, RefreshCw, Search, Send, Square, Zap } from "lucide-react";
import { toast } from "sonner";
import type { MessageDelivery, SessionRow } from "@nudge/shared";
import { api, type ProviderInfo } from "../../lib/api.ts";
import { cn } from "../../lib/utils.ts";

function defaultModelForProvider(prov: ProviderInfo): string | null {
  if (prov.default_model && prov.models.some((m) => m.id === prov.default_model)) {
    return prov.default_model;
  }
  return prov.models.find((m) => m.isDefault)?.id ?? prov.models[0]?.id ?? prov.default_model ?? null;
}

export function ComposerBar({
  session,
  providers,
  onSend,
  onSwitched,
}: {
  session: SessionRow | null;
  providers: ProviderInfo[];
  onSend: (text: string, delivery: MessageDelivery) => Promise<void>;
  onSwitched: () => void;
}) {
  const [input, setInput] = useState("");
  const [menuOpen, setMenuOpen] = useState(false);
  const [modelDraft, setModelDraft] = useState("");
  const [modelQuery, setModelQuery] = useState("");
  const [probingId, setProbingId] = useState<string | null>(null);

  const hasStaged = Boolean(session?.staged_provider_id || session?.staged_model);
  const activeProv = providers.find((p) => p.provider_id === session?.provider_id);

  const filteredActiveModels = useMemo(() => {
    const models = activeProv?.models ?? [];
    const q = modelQuery.trim().toLowerCase();
    if (!q) return models;
    return models.filter(
      (m) =>
        m.id.toLowerCase().includes(q) ||
        m.label.toLowerCase().includes(q) ||
        (m.description?.toLowerCase().includes(q) ?? false)
    );
  }, [activeProv?.models, modelQuery]);

  const handleSend = async (delivery: MessageDelivery) => {
    if (!session || !input.trim()) return;
    const text = input.trim();
    setInput("");
    await onSend(text, delivery);
  };

  const switchProvider = async (providerId: string, model?: string | null) => {
    if (!session) return;
    try {
      const res = await api.updateSession(session.session_id, {
        provider_id: providerId,
        ...(model !== undefined ? { model } : {}),
      });
      toast.success(
        res.staged ? "当前正在输出，已设为下一轮生效" : `已切换至 ${providerId}${model ? ` · ${model}` : ""}`
      );
      setMenuOpen(false);
      setModelQuery("");
      onSwitched();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "切换失败");
    }
  };

  const refreshActiveModels = async () => {
    if (!session) return;
    setProbingId(session.provider_id);
    try {
      const res = await api.probeProvider(session.provider_id);
      onSwitched();
      toast.success(
        res.provider.models.length > 0
          ? `已刷新模型列表（${res.provider.models.length} 个）`
          : `探测完成：${res.provider.probe_status}`
      );
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "刷新模型失败");
    } finally {
      setProbingId(null);
    }
  };

  return (
    <div className="border-t border-zinc-200 bg-white p-3 dark:border-zinc-800 dark:bg-zinc-900">
      <div className="mx-auto flex max-w-3xl flex-col gap-2">
        <textarea
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              void handleSend("steer");
            }
          }}
          placeholder={
            session ? "输入指令...（Enter 改道插话 / Shift+Enter 换行）" : "请先选择左侧会话"
          }
          rows={2}
          disabled={!session}
          className="w-full resize-none rounded-xl border border-zinc-300 bg-transparent px-3 py-2 text-sm outline-none focus:border-zinc-500 disabled:opacity-50 dark:border-zinc-700"
        />

        <div className="flex flex-wrap items-center justify-between gap-2">
          {/* Provider / Model switcher */}
          <div className="relative flex items-center gap-2">
            <button
              type="button"
              disabled={!session}
              onClick={() => {
                setModelDraft(session?.model ?? "");
                setModelQuery("");
                setMenuOpen((o) => !o);
              }}
              className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-200 bg-zinc-50 px-2.5 py-1 text-xs font-medium text-zinc-700 hover:bg-zinc-100 disabled:opacity-40 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-200"
            >
              <span>{activeProv?.provider_id ?? session?.provider_id ?? "Provider"}</span>
              {session?.model && (
                <span className="max-w-[160px] truncate font-mono text-[10px] text-zinc-500">
                  {session.model}
                </span>
              )}
              <ChevronDown className="h-3 w-3 opacity-60" />
            </button>

            {hasStaged && (
              <span className="rounded-full bg-amber-100 px-2 py-0.5 text-[10px] font-medium text-amber-800 dark:bg-amber-950/60 dark:text-amber-200">
                下一轮生效：{session?.staged_provider_id ?? session?.provider_id}
                {session?.staged_model ? ` · ${session.staged_model}` : ""}
              </span>
            )}

            {menuOpen && session && (
              <div className="absolute bottom-9 left-0 z-40 w-80 max-w-[calc(100vw-2rem)] rounded-xl border border-zinc-200 bg-white p-2 shadow-xl dark:border-zinc-700 dark:bg-zinc-900">
                <div className="mb-1.5 px-2 text-[10px] font-semibold uppercase tracking-wide text-zinc-400">
                  切换 Provider
                </div>
                <div className="space-y-0.5">
                  {providers.map((p) => {
                    const disabled = !p.enabled || !p.brainCapable;
                    const selected = p.provider_id === session.provider_id;
                    return (
                      <button
                        key={p.provider_id}
                        disabled={disabled}
                        onClick={() => void switchProvider(p.provider_id, defaultModelForProvider(p))}
                        className={cn(
                          "flex w-full items-center justify-between rounded-lg px-2 py-1.5 text-left text-xs transition",
                          selected
                            ? "bg-zinc-100 font-semibold dark:bg-zinc-800"
                            : "hover:bg-zinc-50 dark:hover:bg-zinc-800/60",
                          disabled && "cursor-not-allowed opacity-45"
                        )}
                      >
                        <span className="truncate">
                          {p.display_name}
                          {!p.brainCapable && (
                            <span className="ml-1 text-[10px] text-amber-600">(仅限 Worker)</span>
                          )}
                        </span>
                        <span className="ml-2 shrink-0 font-mono text-[10px] text-zinc-400">
                          {p.models.length > 0 ? `${p.models.length} 模型` : p.kind}
                        </span>
                      </button>
                    );
                  })}
                </div>

                {/* Discovered models for the active provider */}
                <div className="mt-2 border-t border-zinc-100 pt-2 dark:border-zinc-800">
                  <div className="mb-1.5 flex items-center justify-between px-2">
                    <span className="text-[10px] font-semibold uppercase tracking-wide text-zinc-400">
                      模型（{activeProv?.provider_id ?? session.provider_id}）
                    </span>
                    <button
                      type="button"
                      disabled={probingId === session.provider_id}
                      onClick={() => void refreshActiveModels()}
                      className="inline-flex items-center gap-1 text-[10px] text-zinc-500 hover:text-zinc-900 disabled:opacity-50 dark:hover:text-zinc-100"
                    >
                      <RefreshCw
                        className={cn("h-2.5 w-2.5", probingId === session.provider_id && "animate-spin")}
                      />
                      刷新
                    </button>
                  </div>

                  {(activeProv?.models.length ?? 0) > 6 && (
                    <div className="relative mb-1.5 px-1">
                      <Search className="pointer-events-none absolute left-3 top-1/2 h-3 w-3 -translate-y-1/2 text-zinc-400" />
                      <input
                        value={modelQuery}
                        onChange={(e) => setModelQuery(e.target.value)}
                        placeholder="搜索模型..."
                        className="w-full rounded-md border border-zinc-200 bg-zinc-50 py-1 pl-7 pr-2 text-[11px] outline-none dark:border-zinc-700 dark:bg-zinc-800/60"
                      />
                    </div>
                  )}

                  {filteredActiveModels.length > 0 ? (
                    <div className="max-h-44 space-y-0.5 overflow-y-auto px-0.5">
                      {filteredActiveModels.map((m) => {
                        const selected = session.model === m.id;
                        return (
                          <button
                            key={m.id}
                            type="button"
                            onClick={() => void switchProvider(session.provider_id, m.id)}
                            className={cn(
                              "flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs transition",
                              selected
                                ? "bg-zinc-100 font-medium dark:bg-zinc-800"
                                : "hover:bg-zinc-50 dark:hover:bg-zinc-800/60"
                            )}
                          >
                            <span className="flex h-3.5 w-3.5 shrink-0 items-center justify-center">
                              {selected && <Check className="h-3 w-3" />}
                            </span>
                            <span className="min-w-0 flex-1">
                              <span className="flex items-center gap-1">
                                <span className="truncate">{m.label}</span>
                                {m.isDefault && (
                                  <span className="shrink-0 rounded bg-zinc-200 px-1 py-0 text-[9px] text-zinc-600 dark:bg-zinc-700 dark:text-zinc-300">
                                    默认
                                  </span>
                                )}
                              </span>
                              {m.label !== m.id && (
                                <span className="block truncate font-mono text-[10px] text-zinc-400">
                                  {m.id}
                                </span>
                              )}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  ) : (
                    <div className="px-2 py-1.5 text-[11px] text-zinc-400">
                      {(activeProv?.models.length ?? 0) === 0
                        ? "暂未发现可用模型，可点刷新或手动输入"
                        : "没有匹配的模型"}
                    </div>
                  )}
                </div>

                <div className="mt-2 flex gap-1.5 border-t border-zinc-100 pt-2 dark:border-zinc-800">
                  <input
                    value={modelDraft}
                    onChange={(e) => setModelDraft(e.target.value)}
                    placeholder="自定义模型名（如 gpt-5.3）"
                    className="flex-1 rounded-md border border-zinc-300 bg-transparent px-2 py-1 font-mono text-[11px] outline-none dark:border-zinc-700"
                  />
                  <button
                    onClick={() => void switchProvider(session.provider_id, modelDraft.trim() || null)}
                    className="rounded-md bg-zinc-900 px-2 py-1 text-[11px] text-white dark:bg-zinc-100 dark:text-zinc-900"
                  >
                    应用
                  </button>
                </div>
              </div>
            )}
          </div>

          {/* 3-tier delivery actions */}
          <div className="flex items-center gap-1.5">
            <button
              disabled={!session || !input.trim()}
              onClick={() => void handleSend("queued")}
              className="flex items-center gap-1 rounded-lg border border-zinc-300 px-2.5 py-1.5 text-xs hover:bg-zinc-100 disabled:opacity-40 dark:border-zinc-700 dark:hover:bg-zinc-800"
            >
              <Send className="h-3 w-3" /> 排队
            </button>
            <button
              disabled={!session || !input.trim()}
              onClick={() => void handleSend("redirect")}
              className="flex items-center gap-1 rounded-lg border border-amber-400 px-2.5 py-1.5 text-xs text-amber-700 hover:bg-amber-50 disabled:opacity-40 dark:text-amber-300 dark:hover:bg-amber-950/30"
            >
              <Square className="h-3 w-3" /> 打断
            </button>
            <button
              disabled={!session || !input.trim()}
              onClick={() => void handleSend("steer")}
              className="flex items-center gap-1 rounded-lg bg-zinc-900 px-3 py-1.5 text-xs font-medium text-white hover:bg-zinc-800 disabled:opacity-40 dark:bg-zinc-100 dark:text-zinc-900"
            >
              <Zap className="h-3 w-3" /> 改道
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
