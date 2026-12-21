import React, { useCallback, useEffect, useMemo, useState } from "react";
import {
  ArrowLeft,
  ChevronDown,
  ChevronRight,
  FolderGit2,
  Globe,
  MessageSquare,
  MessageSquarePlus,
  Pencil,
  Plus,
  Trash2,
  X,
} from "lucide-react";
import { toast } from "sonner";
import { isActiveWorkTaskStatus, type SessionRow } from "@nudge/shared";
import {
  api,
  type BotInfo,
  type ProviderInfo,
  type TreeProject,
  type TreeTask,
} from "../../lib/api.ts";
import { cn, isTerminalTaskStatus, statusColor, statusLabel } from "../../lib/utils.ts";
import { NewSessionModal } from "../modals/NewSessionModal.tsx";

const AVATAR_SWATCHES = [
  "#18181b",
  "#334155",
  "#1d4ed8",
  "#0f766e",
  "#6d28d9",
  "#b45309",
  "#be123c",
  "#4d7c0f",
];

function botInitials(name: string): string {
  const clean = name.trim();
  if (!clean) return "B";
  return [...clean].slice(0, 2).join("").toUpperCase();
}

function summarizeBrief(brief: string | undefined | null, fallback: string): string {
  const first = (brief ?? "")
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => line.replace(/^#+\s*/, "").replace(/^[-*]\s+/, "").trim())
    .find(Boolean);
  return first || fallback;
}

export function BotsView({
  projects,
  sessions,
  tasks,
  providers,
  selectedBotId,
  onSelectBotId,
  onOpenSession,
  onOpenTask,
  onRefresh,
}: {
  projects: TreeProject[];
  sessions: SessionRow[];
  tasks: TreeTask[];
  providers: ProviderInfo[];
  selectedBotId: string | null;
  onSelectBotId: (botId: string | null) => void;
  onOpenSession: (sessionId: string) => void;
  onOpenTask: (taskId: string) => void;
  onRefresh: () => void;
}) {
  const [bots, setBots] = useState<BotInfo[]>([]);
  const [docs, setDocs] = useState<any[]>([]);
  const [proposals, setProposals] = useState<any[]>([]);
  const [skills, setSkills] = useState<any[]>([]);
  const [filter, setFilter] = useState<"all" | "busy" | "idle">("all");
  const [mode, setMode] = useState<"profile" | "edit">("profile");
  const [createOpen, setCreateOpen] = useState(false);
  const [mobileDetailOpen, setMobileDetailOpen] = useState(false);
  const [newSessionTarget, setNewSessionTarget] = useState<{
    botId: string;
    projectId?: string | null;
  } | null>(null);

  // Edit drafts for selected bot
  const [editName, setEditName] = useState("");
  const [editRole, setEditRole] = useState("");
  const [editBio, setEditBio] = useState("");
  const [editColor, setEditColor] = useState("#18181b");
  const [editProv, setEditProv] = useState("");
  const [editModel, setEditModel] = useState("");
  const [cardDraft, setCardDraft] = useState("");
  const [globalMemDraft, setGlobalMemDraft] = useState("");
  const [expandedProjMem, setExpandedProjMem] = useState<Record<string, boolean>>({});
  const [projMemDrafts, setProjMemDrafts] = useState<Record<string, string>>({});

  // Create bot modal fields
  const [cName, setCName] = useState("");
  const [cRole, setCRole] = useState("");
  const [cBio, setCBio] = useState("");
  const [cColor, setCColor] = useState("#334155");
  const [cProv, setCProv] = useState("");
  const [cCard, setCCard] = useState("");

  const brainProviders = useMemo(
    () => providers.filter((p) => p.enabled && p.brainCapable),
    [providers]
  );

  const load = useCallback(async () => {
    const [bRes, dRes, pRes, sRes] = await Promise.all([
      api.bots(),
      api.memoryDocs(),
      api.memoryProposals(),
      api.skills(),
    ]);
    setBots(bRes.bots);
    setDocs(dRes.docs);
    setProposals(pRes.proposals);
    setSkills(sRes.skills.filter((s: any) => s.status === "approved"));
    if (!selectedBotId && bRes.bots[0]) {
      onSelectBotId(bRes.bots[0].bot_id);
    }
  }, [selectedBotId, onSelectBotId]);

  useEffect(() => {
    void load();
  }, [load]);

  const activeBot = useMemo(
    () => bots.find((b) => b.bot_id === selectedBotId) ?? bots[0] ?? null,
    [bots, selectedBotId]
  );

  useEffect(() => {
    if (!activeBot) return;
    setEditName(activeBot.display_name);
    setEditRole(activeBot.role_title);
    setEditBio(activeBot.bio);
    setEditColor(activeBot.avatar_color || "#18181b");
    setEditProv(activeBot.default_provider_id ?? "");
    setEditModel(activeBot.default_model ?? "");
    setCardDraft(activeBot.bot_card);
    setGlobalMemDraft(activeBot.global_memory);

    const nextProjDrafts: Record<string, string> = {};
    for (const d of docs) {
      if (d.scope === "project" && d.bot_id === activeBot.bot_id && d.rel_path === "MEMORY.md") {
        nextProjDrafts[d.project_id] = d.content;
      }
    }
    setProjMemDrafts(nextProjDrafts);
  }, [activeBot?.bot_id, activeBot?.display_name, activeBot?.bot_card, activeBot?.global_memory, docs]);

  const projectNameMap = useMemo(
    () => new Map(projects.map((p) => [p.project_id, p.display_name])),
    [projects]
  );

  const workingByBot = useMemo(() => {
    const map = new Map<
      string,
      { busySessions: SessionRow[]; activeTasks: TreeTask[]; total: number }
    >();
    const ensure = (botId: string) => {
      let entry = map.get(botId);
      if (!entry) {
        entry = { busySessions: [], activeTasks: [], total: 0 };
        map.set(botId, entry);
      }
      return entry;
    };
    for (const s of sessions) {
      if (s.status === "busy") {
        ensure(s.bot_id).busySessions.push(s);
      }
    }
    for (const t of tasks) {
      if (isActiveWorkTaskStatus(t.status)) {
        ensure(t.bot_id).activeTasks.push(t);
      }
    }
    for (const entry of map.values()) {
      entry.busySessions.sort((a, b) => b.updated_at - a.updated_at);
      entry.activeTasks.sort((a, b) => b.updated_at - a.updated_at);
      entry.total = entry.busySessions.length + entry.activeTasks.length;
    }
    return map;
  }, [sessions, tasks]);

  const getBotWorking = (botId: string) =>
    workingByBot.get(botId) ?? { busySessions: [], activeTasks: [], total: 0 };
  const isBotBusy = (b: BotInfo) => getBotWorking(b.bot_id).total > 0;
  const activeWorking = activeBot
    ? getBotWorking(activeBot.bot_id)
    : { busySessions: [], activeTasks: [], total: 0 };
  const filteredBots = useMemo(() => {
    if (filter === "all") return bots;
    if (filter === "busy") return bots.filter(isBotBusy);
    return bots.filter((b) => !isBotBusy(b));
  }, [bots, filter, workingByBot]);

  const globalSessions = useMemo(
    () =>
      activeBot
        ? sessions.filter((s) => s.bot_id === activeBot.bot_id && s.project_id === null)
        : [],
    [sessions, activeBot?.bot_id]
  );

  const participatingProjects = useMemo(() => {
    if (!activeBot) return [];
    const projIds = new Set<string>([
      ...activeBot.project_ids,
      ...sessions
        .filter((s) => s.bot_id === activeBot.bot_id && s.project_id !== null)
        .map((s) => s.project_id as string),
      ...docs
        .filter((d) => d.scope === "project" && d.bot_id === activeBot.bot_id && d.project_id)
        .map((d) => d.project_id as string),
    ]);
    return projects.filter((p) => projIds.has(p.project_id));
  }, [activeBot, sessions, docs, projects]);

  const globalProposals = useMemo(
    () =>
      activeBot
        ? proposals.filter((p) => p.bot_id === activeBot.bot_id && p.instance_id === null)
        : [],
    [proposals, activeBot?.bot_id]
  );

  const saveEdit = async () => {
    if (!activeBot || !editName.trim()) return;
    try {
      await api.updateBot(activeBot.bot_id, {
        display_name: editName.trim(),
        role_title: editRole.trim(),
        bio: editBio.trim(),
        avatar_color: editColor,
        default_provider_id: editProv || null,
        default_model: editModel.trim() || null,
      });
      await api.saveMemoryDoc({
        scope: "global",
        botId: activeBot.bot_id,
        kind: "bot_card",
        relPath: "BOT_CARD.md",
        title: `${editName.trim()} · 角色卡`,
        content: cardDraft,
      });
      toast.success("已保存 Bot 配置与人设");
      setMode("profile");
      await load();
      onRefresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "保存失败");
    }
  };

  const deleteBot = async () => {
    if (!activeBot) return;
    if (
      !window.confirm(
        `确定删除 Bot「${activeBot.display_name}」吗？其名下的全部会话、记忆与任务记录将级联删除。`
      )
    ) {
      return;
    }
    try {
      await api.deleteBot(activeBot.bot_id);
      toast.success("已删除 Bot");
      onSelectBotId(null);
      setMobileDetailOpen(false);
      await load();
      onRefresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "删除失败");
    }
  };

  const createBot = async () => {
    if (!cName.trim()) return;
    try {
      const res = await api.createBot({
        display_name: cName.trim(),
        role_title: cRole.trim(),
        bio: cBio.trim(),
        avatar_color: cColor,
        default_provider_id: cProv || null,
        bot_card: cCard.trim() || undefined,
      });
      toast.success(`已创建 Bot「${res.bot.display_name}」及全局主线会话`);
      setCreateOpen(false);
      setCName("");
      setCRole("");
      setCBio("");
      setCCard("");
      onSelectBotId(res.bot.bot_id);
      setMode("profile");
      setMobileDetailOpen(true);
      await load();
      onRefresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "创建失败");
    }
  };

  return (
    <div className="flex h-full min-h-0 flex-1 overflow-hidden bg-zinc-50 dark:bg-zinc-950">
      {/* Left roster column */}
      <div
        className={cn(
          "flex w-full shrink-0 flex-col border-r border-zinc-200 bg-white md:w-72 dark:border-zinc-800 dark:bg-zinc-900",
          mobileDetailOpen && "hidden md:flex"
        )}
      >
        <div className="flex items-center justify-between border-b border-zinc-200 px-3 py-2.5 dark:border-zinc-800">
          <h2 className="text-xs font-semibold tracking-tight">智能体</h2>
          <button
            onClick={() => {
              setCProv(brainProviders[0]?.provider_id ?? "");
              setCreateOpen(true);
            }}
            className="inline-flex items-center gap-1 rounded-lg bg-zinc-900 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-zinc-800 dark:bg-zinc-100 dark:text-zinc-900"
          >
            <Plus className="h-3 w-3" /> 新建
          </button>
        </div>

        <div className="grid grid-cols-3 gap-1 border-b border-zinc-100 p-2 text-[11px] dark:border-zinc-800/70">
          {(
            [
              { id: "all", label: `全部 ${bots.length}` },
              { id: "busy", label: `工作中 ${bots.filter(isBotBusy).length}` },
              { id: "idle", label: `空闲 ${bots.filter((b) => !isBotBusy(b)).length}` },
            ] as const
          ).map((it) => (
            <button
              key={it.id}
              onClick={() => setFilter(it.id)}
              className={cn(
                "rounded-lg py-1 font-medium transition tabular-nums",
                filter === it.id
                  ? "bg-zinc-100 text-zinc-900 dark:bg-zinc-800 dark:text-zinc-100"
                  : "text-zinc-500 hover:bg-zinc-50 dark:hover:bg-zinc-800/40"
              )}
            >
              {it.label}
            </button>
          ))}
        </div>

        <div className="flex-1 space-y-1.5 overflow-auto p-2">
          {filteredBots.length === 0 ? (
            <div className="p-4 text-center text-xs text-zinc-400">暂无匹配的智能体</div>
          ) : (
            filteredBots.map((b) => {
              const working = getBotWorking(b.bot_id);
              const busy = working.total > 0;
              const active = activeBot?.bot_id === b.bot_id;
              const summaryParts: string[] = [
                busy ? "工作中" : "空闲",
                b.default_provider_id || "默认引擎",
              ];
              if (working.busySessions.length > 0) {
                summaryParts.push(`${working.busySessions.length} 会话`);
              }
              if (working.activeTasks.length > 0) {
                summaryParts.push(`${working.activeTasks.length} 任务`);
              }

              return (
                <div
                  key={b.bot_id}
                  className={cn(
                    "rounded-xl transition",
                    active
                      ? "bg-zinc-100 dark:bg-zinc-800"
                      : "hover:bg-zinc-50 dark:hover:bg-zinc-800/50"
                  )}
                >
                  <button
                    onClick={() => {
                      onSelectBotId(b.bot_id);
                      setMode("profile");
                      setMobileDetailOpen(true);
                    }}
                    className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left"
                  >
                    <div className="relative shrink-0">
                      <span
                        className="flex h-9 w-9 items-center justify-center rounded-full text-xs font-semibold text-white"
                        style={{ backgroundColor: b.avatar_color || "#18181b" }}
                      >
                        {botInitials(b.display_name)}
                      </span>
                      <span
                        className={cn(
                          "absolute -bottom-0.5 -right-0.5 h-2.5 w-2.5 rounded-full border-2 border-white dark:border-zinc-900",
                          busy ? "bg-emerald-500" : "bg-zinc-300 dark:bg-zinc-600"
                        )}
                      />
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <span className="truncate text-xs font-semibold text-zinc-900 dark:text-zinc-100">
                          {b.display_name}
                        </span>
                        {b.role_title && (
                          <span className="truncate text-[10px] text-zinc-400">{b.role_title}</span>
                        )}
                      </div>
                      <div className="truncate font-mono text-[10px] text-zinc-500">
                        {summaryParts.join(" · ")}
                      </div>
                    </div>
                  </button>

                  {working.total > 0 && (
                    <div className="pb-2 pl-[26px] pr-2">
                      <div className="space-y-1 border-l border-zinc-200 pl-2.5 dark:border-zinc-700/80">
                        {working.busySessions.map((s) => {
                          const scopeLabel = s.project_id
                            ? (projectNameMap.get(s.project_id) ?? "项目")
                            : "全局";
                          return (
                            <button
                              key={`sess:${s.session_id}`}
                              type="button"
                              onClick={() => onOpenSession(s.session_id)}
                              title={`打开会话：${s.title}`}
                              className="group/item flex w-full items-start gap-1.5 rounded-lg border border-zinc-200/80 bg-white/90 px-2 py-1.5 text-left transition hover:border-zinc-300 hover:bg-white dark:border-zinc-700/70 dark:bg-zinc-900/70 dark:hover:border-zinc-600 dark:hover:bg-zinc-900"
                            >
                              <span
                                className={cn(
                                  "mt-1 h-1.5 w-1.5 shrink-0 rounded-full",
                                  statusColor("busy")
                                )}
                              />
                              <div className="min-w-0 flex-1">
                                <div className="truncate text-[11px] font-medium text-zinc-800 dark:text-zinc-100">
                                  {s.title}
                                </div>
                                <div className="truncate font-mono text-[10px] text-zinc-500">
                                  {statusLabel("busy")} · {scopeLabel} · {s.provider_id}
                                </div>
                              </div>
                              <ChevronRight className="mt-0.5 h-3.5 w-3.5 shrink-0 text-zinc-300 transition group-hover/item:text-zinc-500 dark:text-zinc-600 dark:group-hover/item:text-zinc-400" />
                            </button>
                          );
                        })}

                        {working.activeTasks.map((t) => {
                          const projLabel = projectNameMap.get(t.project_id);
                          const titleText = summarizeBrief(t.brief, t.slug);
                          const metaParts = [statusLabel(t.status)];
                          if (projLabel) metaParts.push(projLabel);
                          metaParts.push(t.provider_id || t.slug);

                          return (
                            <button
                              key={`task:${t.task_id}`}
                              type="button"
                              onClick={() => onOpenTask(t.task_id)}
                              title={t.brief ? `${t.slug}\n${t.brief}` : t.slug}
                              className="group/item flex w-full items-start gap-1.5 rounded-lg border border-zinc-200/80 bg-white/90 px-2 py-1.5 text-left transition hover:border-zinc-300 hover:bg-white dark:border-zinc-700/70 dark:bg-zinc-900/70 dark:hover:border-zinc-600 dark:hover:bg-zinc-900"
                            >
                              <span
                                className={cn(
                                  "mt-1 h-1.5 w-1.5 shrink-0 rounded-full",
                                  statusColor(t.status)
                                )}
                              />
                              <div className="min-w-0 flex-1">
                                <div className="truncate text-[11px] font-medium text-zinc-800 dark:text-zinc-100">
                                  {titleText}
                                </div>
                                <div className="truncate font-mono text-[10px] text-zinc-500">
                                  {metaParts.join(" · ")}
                                </div>
                              </div>
                              <ChevronRight className="mt-0.5 h-3.5 w-3.5 shrink-0 text-zinc-300 transition group-hover/item:text-zinc-500 dark:text-zinc-600 dark:group-hover/item:text-zinc-400" />
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>
      </div>

      {/* Right Profile / Edit detail */}
      <div
        className={cn(
          "flex min-w-0 flex-1 flex-col overflow-auto bg-white dark:bg-zinc-950",
          !mobileDetailOpen && "hidden md:flex"
        )}
      >
        {!activeBot ? (
          <div className="flex flex-1 items-center justify-center p-8 text-xs text-zinc-500">
            选择或创建一个智能体以查看详情。
          </div>
        ) : (
          <div className="mx-auto w-full max-w-2xl space-y-6 p-4 pb-20 md:p-8">
            <button
              onClick={() => setMobileDetailOpen(false)}
              className="inline-flex items-center gap-1 text-xs text-zinc-500 md:hidden"
            >
              <ArrowLeft className="h-3.5 w-3.5" /> 返回智能体列表
            </button>

            {/* Hero */}
            <header className="flex flex-col items-center text-center">
              <div
                className="flex h-16 w-16 items-center justify-center rounded-full text-xl font-semibold text-white shadow-sm"
                style={{ backgroundColor: activeBot.avatar_color || "#18181b" }}
              >
                {botInitials(activeBot.display_name)}
              </div>
              <h1 className="mt-3 text-lg font-semibold tracking-tight text-zinc-900 dark:text-zinc-100">
                {activeBot.display_name}
              </h1>
              {activeBot.role_title && (
                <p className="text-xs text-zinc-500">{activeBot.role_title}</p>
              )}
              <p className="mt-1 flex items-center gap-1.5 text-[11px] text-zinc-500">
                <span
                  className={cn(
                    "h-2 w-2 rounded-full",
                    activeWorking.total > 0 ? "bg-emerald-500" : "bg-zinc-300 dark:bg-zinc-600"
                  )}
                />
                {activeWorking.total > 0 ? "工作中" : "空闲"} · {activeBot.session_count} 个会话 ·{" "}
                {participatingProjects.length} 个项目
              </p>

              <div className="mt-4 flex items-center gap-2">
                <button
                  onClick={() =>
                    setNewSessionTarget({ botId: activeBot.bot_id, projectId: null })
                  }
                  className="inline-flex items-center gap-1.5 rounded-lg bg-zinc-900 px-3.5 py-1.5 text-xs font-medium text-white hover:bg-zinc-800 dark:bg-zinc-100 dark:text-zinc-900"
                >
                  <MessageSquarePlus className="h-3.5 w-3.5" /> 发起对话
                </button>
                <button
                  onClick={() => setMode((m) => (m === "edit" ? "profile" : "edit"))}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-200 px-3.5 py-1.5 text-xs font-medium text-zinc-700 hover:bg-zinc-50 dark:border-zinc-700 dark:text-zinc-200 dark:hover:bg-zinc-800"
                >
                  <Pencil className="h-3.5 w-3.5" /> {mode === "edit" ? "取消编辑" : "编辑"}
                </button>
              </div>
            </header>

            {mode === "edit" ? (
              <section className="space-y-4 rounded-2xl border border-zinc-200 bg-white p-5 text-xs dark:border-zinc-800 dark:bg-zinc-900">
                <div className="grid gap-3 sm:grid-cols-2">
                  <label className="space-y-1">
                    <span className="text-[11px] font-medium text-zinc-500">名称</span>
                    <input
                      value={editName}
                      onChange={(e) => setEditName(e.target.value)}
                      className="w-full rounded-lg border border-zinc-300 bg-transparent px-3 py-1.5 text-xs dark:border-zinc-700"
                    />
                  </label>
                  <label className="space-y-1">
                    <span className="text-[11px] font-medium text-zinc-500">角色标签</span>
                    <input
                      value={editRole}
                      onChange={(e) => setEditRole(e.target.value)}
                      placeholder="如 全栈工程师 / 产品经理"
                      className="w-full rounded-lg border border-zinc-300 bg-transparent px-3 py-1.5 text-xs dark:border-zinc-700"
                    />
                  </label>
                </div>

                <div className="space-y-1.5">
                  <span className="text-[11px] font-medium text-zinc-500">头像色</span>
                  <div className="flex flex-wrap gap-2">
                    {AVATAR_SWATCHES.map((hex) => (
                      <button
                        key={hex}
                        type="button"
                        onClick={() => setEditColor(hex)}
                        className={cn(
                          "h-6 w-6 rounded-full transition",
                          editColor === hex && "ring-2 ring-zinc-900 ring-offset-2 dark:ring-zinc-100"
                        )}
                        style={{ backgroundColor: hex }}
                      />
                    ))}
                  </div>
                </div>

                <label className="block space-y-1">
                  <span className="text-[11px] font-medium text-zinc-500">简介</span>
                  <input
                    value={editBio}
                    onChange={(e) => setEditBio(e.target.value)}
                    placeholder="一句话描述擅长领域..."
                    className="w-full rounded-lg border border-zinc-300 bg-transparent px-3 py-1.5 text-xs dark:border-zinc-700"
                  />
                </label>

                <label className="block space-y-1">
                  <span className="text-[11px] font-medium text-zinc-500">
                    人设卡片（BOT_CARD.md）
                  </span>
                  <textarea
                    value={cardDraft}
                    onChange={(e) => setCardDraft(e.target.value)}
                    rows={5}
                    className="w-full rounded-lg border border-zinc-300 bg-transparent p-2.5 font-mono text-[11px] dark:border-zinc-700"
                  />
                </label>

                <div className="grid gap-3 sm:grid-cols-2">
                  <label className="space-y-1">
                    <span className="text-[11px] font-medium text-zinc-500">默认引擎</span>
                    <select
                      value={editProv}
                      onChange={(e) => setEditProv(e.target.value)}
                      className="w-full rounded-lg border border-zinc-300 bg-transparent px-2.5 py-1.5 text-xs dark:border-zinc-700"
                    >
                      <option value="">跟随系统默认</option>
                      {brainProviders.map((p) => (
                        <option key={p.provider_id} value={p.provider_id}>
                          {p.display_name}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="space-y-1">
                    <span className="text-[11px] font-medium text-zinc-500">默认模型</span>
                    <input
                      value={editModel}
                      onChange={(e) => setEditModel(e.target.value)}
                      placeholder="留空跟随引擎默认"
                      className="w-full rounded-lg border border-zinc-300 bg-transparent px-2.5 py-1.5 font-mono text-xs dark:border-zinc-700"
                    />
                  </label>
                </div>
                <p className="text-[11px] text-zinc-400">
                  Bot 默认使用该引擎在独立 Worktree 中直接完成任务；在对话中说明需要拆分或点名其他引擎时，会动态派发 Subagent。
                </p>

                <div className="flex items-center justify-between border-t border-zinc-100 pt-3 dark:border-zinc-800">
                  <button
                    onClick={() => void deleteBot()}
                    className="inline-flex items-center gap-1 rounded-lg border border-red-200 px-2.5 py-1.5 text-[11px] text-red-600 hover:bg-red-50 dark:border-red-900 dark:text-red-400"
                  >
                    <Trash2 className="h-3.5 w-3.5" /> 删除 Bot
                  </button>
                  <div className="flex gap-2">
                    <button
                      onClick={() => setMode("profile")}
                      className="rounded-lg border border-zinc-300 px-3 py-1.5 text-xs dark:border-zinc-700"
                    >
                      取消
                    </button>
                    <button
                      onClick={() => void saveEdit()}
                      className="rounded-lg bg-zinc-900 px-3.5 py-1.5 text-xs font-medium text-white dark:bg-zinc-100 dark:text-zinc-900"
                    >
                      保存
                    </button>
                  </div>
                </div>
              </section>
            ) : (
              <>
                {/* Working items */}
                {activeWorking.total > 0 && (
                  <section className="space-y-2">
                    <h3 className="text-xs font-semibold text-zinc-500">
                      正在进行（{activeWorking.total}）
                    </h3>
                    <div className="divide-y divide-zinc-100 rounded-2xl border border-zinc-200 bg-white text-xs dark:divide-zinc-800 dark:border-zinc-800 dark:bg-zinc-900">
                      {activeWorking.busySessions.map((s) => {
                        const scopeLabel = s.project_id
                          ? (projectNameMap.get(s.project_id) ?? "项目")
                          : "全局";
                        return (
                          <button
                            key={`detail-sess:${s.session_id}`}
                            type="button"
                            onClick={() => onOpenSession(s.session_id)}
                            className="flex w-full items-center gap-3 px-4 py-3 text-left transition hover:bg-zinc-50 dark:hover:bg-zinc-800/50"
                          >
                            <span
                              className={cn(
                                "h-2 w-2 shrink-0 rounded-full",
                                statusColor("busy")
                              )}
                            />
                            <div className="min-w-0 flex-1 space-y-0.5">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <MessageSquare className="h-3.5 w-3.5 shrink-0 text-zinc-400" />
                                <span className="truncate font-semibold text-zinc-900 dark:text-zinc-100">
                                  {s.title}
                                </span>
                                <span className="rounded-full bg-blue-500/10 px-1.5 py-0.5 text-[10px] font-medium text-blue-600 dark:text-blue-400">
                                  {statusLabel("busy")}
                                </span>
                              </div>
                              <div className="truncate font-mono text-[10px] text-zinc-500">
                                {scopeLabel} · {s.provider_id}
                                {s.model ? ` / ${s.model}` : ""}
                              </div>
                            </div>
                            <span className="inline-flex shrink-0 items-center gap-0.5 text-[11px] text-zinc-400">
                              查看会话
                              <ChevronRight className="h-3.5 w-3.5" />
                            </span>
                          </button>
                        );
                      })}

                      {activeWorking.activeTasks.map((t) => {
                        const projLabel = projectNameMap.get(t.project_id);
                        const titleText = summarizeBrief(t.brief, t.slug);
                        const showFullBrief = Boolean(t.brief?.trim()) && t.brief.trim() !== titleText;
                        return (
                          <button
                            key={`detail-task:${t.task_id}`}
                            type="button"
                            onClick={() => onOpenTask(t.task_id)}
                            className="flex w-full items-center gap-3 px-4 py-3 text-left transition hover:bg-zinc-50 dark:hover:bg-zinc-800/50"
                          >
                            <span
                              className={cn(
                                "h-2 w-2 shrink-0 rounded-full",
                                statusColor(t.status)
                              )}
                            />
                            <div className="min-w-0 flex-1 space-y-1">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <span className="truncate font-semibold text-zinc-900 dark:text-zinc-100">
                                  {titleText}
                                </span>
                                <span className="rounded-full bg-zinc-100 px-1.5 py-0.5 text-[10px] font-medium text-zinc-600 dark:bg-zinc-800 dark:text-zinc-300">
                                  {statusLabel(t.status)}
                                </span>
                              </div>
                              {showFullBrief && (
                                <p className="line-clamp-2 text-[11px] text-zinc-600 dark:text-zinc-300">
                                  {t.brief}
                                </p>
                              )}
                              <div className="truncate font-mono text-[10px] text-zinc-500">
                                {[
                                  projLabel,
                                  t.slug,
                                  t.provider_id,
                                  t.tool_call_count > 0 ? `${t.tool_call_count} calls` : null,
                                ]
                                  .filter(Boolean)
                                  .join(" · ")}
                              </div>
                            </div>
                            <span className="inline-flex shrink-0 items-center gap-0.5 text-[11px] text-zinc-400">
                              查看进度
                              <ChevronRight className="h-3.5 w-3.5" />
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  </section>
                )}

                {/* About */}
                <section className="space-y-2">
                  <h3 className="text-xs font-semibold text-zinc-500">简介与人设</h3>
                  <div className="space-y-2 rounded-2xl border border-zinc-200 bg-zinc-50/40 p-4 text-xs dark:border-zinc-800 dark:bg-zinc-900/40">
                    {activeBot.bio && (
                      <p className="font-medium text-zinc-800 dark:text-zinc-100">{activeBot.bio}</p>
                    )}
                    {activeBot.bot_card ? (
                      <pre className="whitespace-pre-wrap font-sans leading-relaxed text-zinc-600 dark:text-zinc-300">
                        {activeBot.bot_card}
                      </pre>
                    ) : (
                      <p className="text-zinc-400">尚未配置 BOT_CARD.md 人设，点击「编辑」补充。</p>
                    )}
                  </div>
                </section>

                {/* Runtime config */}
                <section className="space-y-2">
                  <h3 className="text-xs font-semibold text-zinc-500">运行环境</h3>
                  <div className="divide-y divide-zinc-100 rounded-2xl border border-zinc-200 bg-white text-xs dark:divide-zinc-800 dark:border-zinc-800 dark:bg-zinc-900">
                    <div className="flex items-center justify-between px-4 py-2.5">
                      <span className="text-zinc-500">默认引擎</span>
                      <span className="font-mono">{activeBot.default_provider_id || "系统默认"}</span>
                    </div>
                    <div className="flex items-center justify-between px-4 py-2.5">
                      <span className="text-zinc-500">默认模型</span>
                      <span className="font-mono">{activeBot.default_model || "引擎默认"}</span>
                    </div>
                  </div>
                </section>

                {/* Global Memory */}
                <section className="space-y-2">
                  <h3 className="text-xs font-semibold text-zinc-500">全局记忆（跨项目共享 · MEMORY.md）</h3>
                  <div className="space-y-2 rounded-2xl border border-zinc-200 bg-white p-4 text-xs dark:border-zinc-800 dark:bg-zinc-900">
                    <textarea
                      value={globalMemDraft}
                      onChange={(e) => setGlobalMemDraft(e.target.value)}
                      rows={4}
                      placeholder="记录跨项目通用的技术偏好、工作风格与长期约束..."
                      className="w-full rounded-lg border border-zinc-200 bg-transparent p-2.5 font-mono text-[11px] dark:border-zinc-700"
                    />
                    <button
                      onClick={() =>
                        api
                          .saveMemoryDoc({
                            scope: "global",
                            botId: activeBot.bot_id,
                            kind: "memory",
                            relPath: "MEMORY.md",
                            title: `${activeBot.display_name} · 全局记忆`,
                            content: globalMemDraft,
                          })
                          .then(() => {
                            toast.success("已保存全局记忆");
                            void load();
                          })
                          .catch((e) => toast.error(e.message))
                      }
                      className="rounded-lg bg-zinc-900 px-3 py-1.5 text-[11px] font-medium text-white dark:bg-zinc-100 dark:text-zinc-900"
                    >
                      保存全局记忆
                    </button>

                    {globalProposals.length > 0 && (
                      <div className="space-y-1.5 border-t border-zinc-100 pt-2.5 dark:border-zinc-800">
                        <div className="text-[11px] font-medium text-zinc-500">
                          全局记忆提案（{globalProposals.filter((p) => p.status === "pending").length} 待审）
                        </div>
                        {globalProposals.slice(0, 5).map((mp) => (
                          <div key={mp.proposal_id} className="rounded-lg bg-zinc-50 p-2 dark:bg-zinc-800/50">
                            <div className="flex items-center justify-between gap-2">
                              <span className="font-mono text-[10px]">
                                {mp.action_type} · {mp.status}
                              </span>
                              {mp.status === "pending" && (
                                <div className="flex gap-1">
                                  <button
                                    onClick={() =>
                                      api.approveProposal(mp.proposal_id).then((r) => {
                                        toast.success(r.outcome);
                                        void load();
                                        onRefresh();
                                      })
                                    }
                                    className="rounded bg-emerald-600 px-2 py-0.5 text-[10px] text-white"
                                  >
                                    批准
                                  </button>
                                  <button
                                    onClick={() =>
                                      api.rejectProposal(mp.proposal_id).then(() => {
                                        void load();
                                        onRefresh();
                                      })
                                    }
                                    className="rounded border border-zinc-300 px-2 py-0.5 text-[10px] dark:border-zinc-600"
                                  >
                                    驳回
                                  </button>
                                </div>
                              )}
                            </div>
                            {mp.diff_preview && (
                              <pre className="mt-1 max-h-24 overflow-auto whitespace-pre-wrap font-mono text-[10px] text-zinc-500">
                                {mp.diff_preview}
                              </pre>
                            )}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                </section>

                {/* Global Skills */}
                <section className="space-y-2">
                  <h3 className="text-xs font-semibold text-zinc-500">全局 Skills（默认继承至所有项目）</h3>
                  <div className="space-y-2 rounded-2xl border border-zinc-200 bg-white p-4 text-xs dark:border-zinc-800 dark:bg-zinc-900">
                    {skills.length === 0 ? (
                      <p className="text-zinc-400">暂无已批准 Skill，可在管理中心导入与审核。</p>
                    ) : (
                      <div className="flex flex-wrap gap-2">
                        {skills.map((s) => {
                          const bound = activeBot.global_skills.some(
                            (bs) => bs.skill_id === s.skill_id
                          );
                          return (
                            <button
                              key={`${s.skill_id}@${s.version}`}
                              onClick={() =>
                                (bound
                                  ? api.unbindSkillFromBot(activeBot.bot_id, s.skill_id)
                                  : api.bindSkillToBot(activeBot.bot_id, s.skill_id, s.version, "both")
                                )
                                  .then(() => {
                                    toast.success(bound ? "已解除绑定" : "已绑定全局 Skill");
                                    void load();
                                  })
                                  .catch((e) => toast.error(e.message))
                              }
                              className={cn(
                                "rounded-full border px-2.5 py-1 font-mono text-[10px] transition",
                                bound
                                  ? "border-emerald-300 bg-emerald-50 text-emerald-700 dark:border-emerald-800 dark:bg-emerald-950/40 dark:text-emerald-300"
                                  : "border-zinc-200 text-zinc-500 hover:bg-zinc-50 dark:border-zinc-700 dark:hover:bg-zinc-800"
                              )}
                            >
                              {bound ? "✓ " : "+ "}
                              {s.skill_id}@{s.version}
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </div>
                </section>

                {/* Sessions & Projects */}
                <section className="space-y-2">
                  <div className="flex items-center justify-between">
                    <h3 className="text-xs font-semibold text-zinc-500">全局会话</h3>
                    <button
                      onClick={() =>
                        setNewSessionTarget({ botId: activeBot.bot_id, projectId: null })
                      }
                      className="inline-flex items-center gap-1 text-[11px] text-zinc-500 hover:text-zinc-900 dark:hover:text-zinc-100"
                    >
                      <Plus className="h-3 w-3" /> 新建全局会话
                    </button>
                  </div>
                  <div className="divide-y divide-zinc-100 rounded-2xl border border-zinc-200 bg-white text-xs dark:divide-zinc-800 dark:border-zinc-800 dark:bg-zinc-900">
                    {globalSessions.length === 0 ? (
                      <div className="px-4 py-3 text-zinc-400">暂无全局会话</div>
                    ) : (
                      globalSessions.map((s) => (
                        <button
                          key={s.session_id}
                          onClick={() => onOpenSession(s.session_id)}
                          className="flex w-full items-center gap-2 px-4 py-2.5 text-left hover:bg-zinc-50 dark:hover:bg-zinc-800/50"
                        >
                          <Globe className="h-3.5 w-3.5 shrink-0 text-zinc-400" />
                          <span className={cn("h-1.5 w-1.5 shrink-0 rounded-full", statusColor(s.status))} />
                          <span className="flex-1 truncate font-medium">{s.title}</span>
                          <span className="rounded bg-zinc-100 px-1.5 py-0.5 font-mono text-[10px] text-zinc-500 dark:bg-zinc-800">
                            {s.provider_id}
                          </span>
                        </button>
                      ))
                    )}
                  </div>
                </section>

                <section className="space-y-2">
                  <h3 className="text-xs font-semibold text-zinc-500">
                    参与的项目（{participatingProjects.length}）
                  </h3>
                  {participatingProjects.length === 0 ? (
                    <div className="rounded-2xl border border-dashed border-zinc-200 p-4 text-center text-xs text-zinc-400 dark:border-zinc-800">
                      暂未参与任何项目，点击上方「发起对话」并选择项目即可自动加入。
                    </div>
                  ) : (
                    <div className="space-y-2">
                      {participatingProjects.map((proj) => {
                        const projSessions = sessions.filter(
                          (s) => s.bot_id === activeBot.bot_id && s.project_id === proj.project_id
                        );
                        const liveWorkers = tasks.filter(
                          (t) =>
                            t.bot_id === activeBot.bot_id &&
                            t.project_id === proj.project_id &&
                            !isTerminalTaskStatus(t.status)
                        ).length;
                        const isMemOpen = Boolean(expandedProjMem[proj.project_id]);
                        return (
                          <div
                            key={proj.project_id}
                            className="rounded-2xl border border-zinc-200 bg-white p-3.5 text-xs dark:border-zinc-800 dark:bg-zinc-900"
                          >
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <div className="flex min-w-0 items-center gap-2">
                                <FolderGit2 className="h-4 w-4 shrink-0 text-zinc-500" />
                                <span className="truncate font-semibold">{proj.display_name}</span>
                                <span className="text-[10px] text-zinc-400">
                                  {projSessions.length} 会话
                                  {liveWorkers > 0 ? ` · ${liveWorkers} 活跃任务` : ""}
                                </span>
                              </div>
                              <div className="flex items-center gap-1.5">
                                <button
                                  onClick={() =>
                                    setExpandedProjMem((p) => ({
                                      ...p,
                                      [proj.project_id]: !p[proj.project_id],
                                    }))
                                  }
                                  className="inline-flex items-center gap-1 rounded-md border border-zinc-200 px-2 py-1 text-[10px] text-zinc-600 hover:bg-zinc-50 dark:border-zinc-700 dark:text-zinc-300"
                                >
                                  {isMemOpen ? (
                                    <ChevronDown className="h-3 w-3" />
                                  ) : (
                                    <ChevronRight className="h-3 w-3" />
                                  )}
                                  项目记忆
                                </button>
                                <button
                                  onClick={() =>
                                    setNewSessionTarget({
                                      botId: activeBot.bot_id,
                                      projectId: proj.project_id,
                                    })
                                  }
                                  className="inline-flex items-center gap-1 rounded-md bg-zinc-900 px-2 py-1 text-[10px] text-white dark:bg-zinc-100 dark:text-zinc-900"
                                >
                                  <Plus className="h-3 w-3" /> 开会话
                                </button>
                              </div>
                            </div>

                            {projSessions.length > 0 && (
                              <div className="mt-2 flex flex-wrap gap-1.5">
                                {projSessions.map((s) => (
                                  <button
                                    key={s.session_id}
                                    onClick={() => onOpenSession(s.session_id)}
                                    className="inline-flex items-center gap-1.5 rounded-lg bg-zinc-50 px-2 py-1 text-[11px] hover:bg-zinc-100 dark:bg-zinc-800/70 dark:hover:bg-zinc-800"
                                  >
                                    <span className={cn("h-1.5 w-1.5 rounded-full", statusColor(s.status))} />
                                    <span>{s.title}</span>
                                    <span className="font-mono text-[9px] text-zinc-400">
                                      {s.provider_id}
                                    </span>
                                  </button>
                                ))}
                              </div>
                            )}

                            {isMemOpen && (
                              <div className="mt-2.5 space-y-1.5 border-t border-zinc-100 pt-2.5 dark:border-zinc-800">
                                <textarea
                                  value={projMemDrafts[proj.project_id] ?? ""}
                                  onChange={(e) =>
                                    setProjMemDrafts((p) => ({
                                      ...p,
                                      [proj.project_id]: e.target.value,
                                    }))
                                  }
                                  rows={4}
                                  placeholder={`记录 ${activeBot.display_name} 在「${proj.display_name}」的隔离记忆...`}
                                  className="w-full rounded-lg border border-zinc-200 bg-transparent p-2 font-mono text-[11px] dark:border-zinc-700"
                                />
                                <button
                                  onClick={() =>
                                    api
                                      .saveMemoryDoc({
                                        scope: "project",
                                        botId: activeBot.bot_id,
                                        projectId: proj.project_id,
                                        kind: "memory",
                                        relPath: "MEMORY.md",
                                        title: `${proj.display_name} · MEMORY.md`,
                                        content: projMemDrafts[proj.project_id] ?? "",
                                      })
                                      .then(() => {
                                        toast.success("已保存项目记忆");
                                        void load();
                                      })
                                      .catch((e) => toast.error(e.message))
                                  }
                                  className="rounded-md bg-zinc-900 px-2.5 py-1 text-[10px] text-white dark:bg-zinc-100 dark:text-zinc-900"
                                >
                                  保存项目记忆
                                </button>
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </section>
              </>
            )}
          </div>
        )}
      </div>

      {/* Create Bot Modal */}
      {createOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-3"
          onClick={() => setCreateOpen(false)}
        >
          <div
            className="w-full max-w-md space-y-3 rounded-2xl border border-zinc-200 bg-white p-5 text-xs shadow-2xl dark:border-zinc-700 dark:bg-zinc-900"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-semibold">新建智能体</h3>
              <button
                onClick={() => setCreateOpen(false)}
                className="rounded p-1 text-zinc-400 hover:bg-zinc-100 dark:hover:bg-zinc-800"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <input
              value={cName}
              onChange={(e) => setCName(e.target.value)}
              placeholder="名称（如 Atlas / Dev）"
              className="w-full rounded-lg border border-zinc-300 bg-transparent px-3 py-1.5 text-xs dark:border-zinc-700"
              autoFocus
            />
            <input
              value={cRole}
              onChange={(e) => setCRole(e.target.value)}
              placeholder="角色标签（如 架构师 / QA / PM）"
              className="w-full rounded-lg border border-zinc-300 bg-transparent px-3 py-1.5 text-xs dark:border-zinc-700"
            />
            <input
              value={cBio}
              onChange={(e) => setCBio(e.target.value)}
              placeholder="简介（可选）"
              className="w-full rounded-lg border border-zinc-300 bg-transparent px-3 py-1.5 text-xs dark:border-zinc-700"
            />
            <div className="flex flex-wrap gap-2">
              {AVATAR_SWATCHES.map((hex) => (
                <button
                  key={hex}
                  type="button"
                  onClick={() => setCColor(hex)}
                  className={cn(
                    "h-5 w-5 rounded-full transition",
                    cColor === hex && "ring-2 ring-zinc-900 ring-offset-2 dark:ring-zinc-100"
                  )}
                  style={{ backgroundColor: hex }}
                />
              ))}
            </div>
            <select
              value={cProv}
              onChange={(e) => setCProv(e.target.value)}
              className="w-full rounded-lg border border-zinc-300 bg-transparent px-2 py-1.5 text-xs dark:border-zinc-700"
            >
              <option value="">默认引擎（跟随系统）</option>
              {brainProviders.map((p) => (
                <option key={p.provider_id} value={p.provider_id}>
                  {p.display_name}
                </option>
              ))}
            </select>
            <textarea
              value={cCard}
              onChange={(e) => setCCard(e.target.value)}
              rows={3}
              placeholder="人设卡片（BOT_CARD.md，可选）"
              className="w-full rounded-lg border border-zinc-300 bg-transparent p-2 font-mono text-[11px] dark:border-zinc-700"
            />
            <div className="flex justify-end gap-2 pt-1">
              <button
                onClick={() => setCreateOpen(false)}
                className="rounded-lg border border-zinc-300 px-3 py-1.5 dark:border-zinc-700"
              >
                取消
              </button>
              <button
                disabled={!cName.trim()}
                onClick={() => void createBot()}
                className="rounded-lg bg-zinc-900 px-3.5 py-1.5 font-medium text-white disabled:opacity-40 dark:bg-zinc-100 dark:text-zinc-900"
              >
                创建
              </button>
            </div>
          </div>
        </div>
      )}

      {newSessionTarget && (
        <NewSessionModal
          bots={bots}
          projects={projects}
          providers={providers}
          initialBotId={newSessionTarget.botId}
          initialProjectId={newSessionTarget.projectId}
          onClose={() => setNewSessionTarget(null)}
          onCreated={(sessionId) => {
            onRefresh();
            onOpenSession(sessionId);
          }}
          onProvidersRefresh={onRefresh}
        />
      )}
    </div>
  );
}
