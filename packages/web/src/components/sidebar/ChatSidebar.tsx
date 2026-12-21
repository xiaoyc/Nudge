import React, { useMemo, useState } from "react";
import {
  ChevronDown,
  ChevronRight,
  Cpu,
  FolderGit2,
  Globe,
  LogOut,
  Plus,
  Search,
  Settings2,
  UserRound,
} from "lucide-react";
import type { BotProfileRow, SessionRow } from "@nudge/shared";
import type { ProviderInfo, TreeProject, TreeTask } from "../../lib/api.ts";
import { cn, isTerminalTaskStatus, statusColor } from "../../lib/utils.ts";
import type { ActiveView, ChatGroupBy } from "../../stores/workspace.ts";
import { NewSessionModal } from "../modals/NewSessionModal.tsx";

function botInitials(name: string): string {
  const clean = name.trim();
  if (!clean) return "B";
  return [...clean].slice(0, 1).join("").toUpperCase();
}

export function ChatSidebar({
  bots,
  projects,
  sessions,
  tasks,
  providers,
  groupBy,
  onChangeGroupBy,
  selectedSessionId,
  onSelectSession,
  onOpenBotProfile,
  onSelectView,
  onOpenCmd,
  onOpenProviders,
  onLogout,
  onRefresh,
}: {
  bots: BotProfileRow[];
  projects: TreeProject[];
  sessions: SessionRow[];
  tasks: TreeTask[];
  providers: ProviderInfo[];
  groupBy: ChatGroupBy;
  onChangeGroupBy: (next: ChatGroupBy) => void;
  selectedSessionId: string | null;
  onSelectSession: (sessionId: string) => void;
  onOpenBotProfile: (botId: string) => void;
  onSelectView: (v: ActiveView) => void;
  onOpenCmd: () => void;
  onOpenProviders: () => void;
  onLogout: () => void;
  onRefresh: () => void;
}) {
  const [filterMode, setFilterMode] = useState<"all" | "active">("all");
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const [newChatDefaults, setNewChatDefaults] = useState<{
    botId?: string;
    projectId?: string | null;
  } | null>(null);

  const botMap = useMemo(() => new Map(bots.map((b) => [b.bot_id, b])), [bots]);
  const projMap = useMemo(() => new Map(projects.map((p) => [p.project_id, p])), [projects]);

  const liveWorkersForSession = (s: SessionRow) => {
    if (!s.instance_id) return 0;
    return tasks.filter(
      (t) =>
        !isTerminalTaskStatus(t.status) &&
        t.instance_id === s.instance_id &&
        (t.origin_session_id === s.session_id || (!t.origin_session_id && s.kind === "home"))
    ).length;
  };

  const visibleSessions = useMemo(() => {
    if (filterMode === "all") return sessions;
    return sessions.filter((s) => s.status === "busy" || liveWorkersForSession(s) > 0);
  }, [sessions, filterMode, tasks]);

  const renderSessionRow = (s: SessionRow, mode: ChatGroupBy) => {
    const active = selectedSessionId === s.session_id;
    const liveWorkers = liveWorkersForSession(s);
    const bot = botMap.get(s.bot_id);
    const proj = s.project_id ? projMap.get(s.project_id) : null;

    return (
      <button
        key={s.session_id}
        onClick={() => onSelectSession(s.session_id)}
        className={cn(
          "flex w-full items-center gap-1.5 rounded-lg px-2 py-1.5 text-left text-xs transition",
          active
            ? "bg-zinc-100 font-medium text-zinc-900 dark:bg-zinc-800 dark:text-zinc-100"
            : "text-zinc-600 hover:bg-zinc-50 dark:text-zinc-300 dark:hover:bg-zinc-800/50"
        )}
      >
        <span className={cn("h-1.5 w-1.5 shrink-0 rounded-full", statusColor(s.status))} />

        {mode === "project" && bot && (
          <span
            className="flex h-4 w-4 shrink-0 items-center justify-center rounded-full text-[9px] font-semibold text-white"
            style={{ backgroundColor: bot.avatar_color || "#18181b" }}
            title={bot.display_name}
          >
            {botInitials(bot.display_name)}
          </span>
        )}

        <span className="min-w-0 flex-1 truncate">{s.title}</span>

        {mode === "bot" && (
          <span
            className={cn(
              "inline-flex max-w-[76px] shrink-0 items-center gap-0.5 truncate rounded px-1 py-0.5 text-[9px]",
              s.project_id === null
                ? "bg-zinc-100 text-zinc-500 dark:bg-zinc-800 dark:text-zinc-400"
                : "bg-zinc-100/90 text-zinc-600 dark:bg-zinc-800/90 dark:text-zinc-300"
            )}
            title={s.project_id === null ? "全局会话" : proj?.display_name}
          >
            {s.project_id === null ? (
              <>
                <Globe className="h-2.5 w-2.5 shrink-0" />
                全局
              </>
            ) : (
              <span className="truncate">{proj?.display_name ?? "项目"}</span>
            )}
          </span>
        )}

        <span
          className="max-w-[58px] shrink-0 truncate rounded bg-zinc-100 px-1 py-0.5 font-mono text-[9px] text-zinc-500 dark:bg-zinc-800"
          title={s.model ? `${s.provider_id} · ${s.model}` : s.provider_id}
        >
          {s.provider_id}
        </span>

        {liveWorkers > 0 && (
          <span className="shrink-0 rounded-full bg-blue-500/15 px-1.5 text-[9px] font-semibold text-blue-600 tabular-nums dark:text-blue-400">
            {liveWorkers}
          </span>
        )}
      </button>
    );
  };

  const toggleGroup = (key: string) => setCollapsed((p) => ({ ...p, [key]: !p[key] }));

  return (
    <div className="flex h-full flex-col bg-white dark:bg-zinc-900">
      {/* Header */}
      <div className="flex items-center justify-between border-b border-zinc-200 px-3 py-2.5 dark:border-zinc-800">
        <span className="text-xs font-semibold tracking-tight text-zinc-800 dark:text-zinc-100">
          会话
        </span>
        <div className="flex items-center gap-1">
          <button
            onClick={onOpenCmd}
            className="inline-flex items-center gap-1 rounded-md border border-zinc-200 px-1.5 py-0.5 text-[10px] text-zinc-400 hover:bg-zinc-50 dark:border-zinc-700 dark:hover:bg-zinc-800"
            title="快速跳转 (⌘K)"
          >
            <Search className="h-3 w-3" /> ⌘K
          </button>
          <button
            onClick={() =>
              setNewChatDefaults({
                botId: bots[0]?.bot_id,
                projectId: groupBy === "project" ? (projects[0]?.project_id ?? null) : null,
              })
            }
            className="inline-flex h-6 w-6 items-center justify-center rounded-md bg-zinc-900 text-white hover:bg-zinc-800 dark:bg-zinc-100 dark:text-zinc-900"
            title="新建会话"
          >
            <Plus className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {/* Dual-grouping toggle + quick filter */}
      <div className="space-y-2 border-b border-zinc-100 p-2 dark:border-zinc-800/70">
        <div className="grid grid-cols-2 rounded-lg bg-zinc-100 p-0.5 text-[11px] dark:bg-zinc-800">
          <button
            onClick={() => onChangeGroupBy("bot")}
            className={cn(
              "rounded-md py-1 font-medium transition",
              groupBy === "bot"
                ? "bg-white text-zinc-900 shadow-xs dark:bg-zinc-900 dark:text-zinc-100"
                : "text-zinc-500 hover:text-zinc-800 dark:hover:text-zinc-200"
            )}
          >
            按 Bot
          </button>
          <button
            onClick={() => onChangeGroupBy("project")}
            className={cn(
              "rounded-md py-1 font-medium transition",
              groupBy === "project"
                ? "bg-white text-zinc-900 shadow-xs dark:bg-zinc-900 dark:text-zinc-100"
                : "text-zinc-500 hover:text-zinc-800 dark:hover:text-zinc-200"
            )}
          >
            按项目
          </button>
        </div>

        <div className="flex items-center gap-1 px-0.5">
          {(
            [
              { id: "all", label: `全部 (${sessions.length})` },
              {
                id: "active",
                label: `活跃 (${sessions.filter((s) => s.status === "busy" || liveWorkersForSession(s) > 0).length})`,
              },
            ] as const
          ).map((it) => (
            <button
              key={it.id}
              onClick={() => setFilterMode(it.id)}
              className={cn(
                "rounded-full px-2 py-0.5 text-[10px] font-medium transition tabular-nums",
                filterMode === it.id
                  ? "bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-900"
                  : "text-zinc-500 hover:bg-zinc-100 dark:hover:bg-zinc-800"
              )}
            >
              {it.label}
            </button>
          ))}
        </div>
      </div>

      {/* 2-level list */}
      <div className="flex-1 space-y-2 overflow-auto px-2 py-2">
        {groupBy === "bot" ? (
          bots.length === 0 ? (
            <div className="rounded-xl border border-dashed border-zinc-200 p-3 text-center text-xs text-zinc-500 dark:border-zinc-800">
              暂无 Bot，前往{" "}
              <button onClick={() => onSelectView("bots")} className="font-medium underline">
                Bots
              </button>{" "}
              创建一个智能体。
            </div>
          ) : (
            bots.map((bot) => {
              const key = `bot:${bot.bot_id}`;
              const isCollapsed = collapsed[key];
              const botSessions = visibleSessions.filter((s) => s.bot_id === bot.bot_id);
              if (filterMode === "active" && botSessions.length === 0) return null;
              return (
                <div key={bot.bot_id} className="space-y-0.5">
                  <div className="group flex items-center gap-1 rounded-lg px-1.5 py-1 hover:bg-zinc-50 dark:hover:bg-zinc-800/50">
                    <button
                      onClick={() => toggleGroup(key)}
                      className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
                    >
                      {isCollapsed ? (
                        <ChevronRight className="h-3 w-3 shrink-0 text-zinc-400" />
                      ) : (
                        <ChevronDown className="h-3 w-3 shrink-0 text-zinc-400" />
                      )}
                      <span
                        className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-[10px] font-semibold text-white"
                        style={{ backgroundColor: bot.avatar_color || "#18181b" }}
                      >
                        {botInitials(bot.display_name)}
                      </span>
                      <span className="truncate text-xs font-semibold text-zinc-800 dark:text-zinc-100">
                        {bot.display_name}
                      </span>
                      {bot.role_title && (
                        <span className="truncate text-[10px] text-zinc-400">{bot.role_title}</span>
                      )}
                    </button>
                    <button
                      onClick={() => onOpenBotProfile(bot.bot_id)}
                      title="查看 Bot 档案"
                      className="rounded p-0.5 text-zinc-400 opacity-0 transition hover:bg-zinc-200 hover:text-zinc-800 group-hover:opacity-100 dark:hover:bg-zinc-700 dark:hover:text-zinc-100"
                    >
                      <UserRound className="h-3 w-3" />
                    </button>
                    <button
                      onClick={() => setNewChatDefaults({ botId: bot.bot_id, projectId: null })}
                      title={`与 ${bot.display_name} 新建会话`}
                      className="rounded p-0.5 text-zinc-400 hover:bg-zinc-200 hover:text-zinc-800 dark:hover:bg-zinc-700 dark:hover:text-zinc-100"
                    >
                      <Plus className="h-3.5 w-3.5" />
                    </button>
                  </div>

                  {!isCollapsed && (
                    <div className="ml-3 space-y-0.5 border-l border-zinc-200 pl-2 dark:border-zinc-800">
                      {botSessions.length === 0 ? (
                        <div className="px-2 py-1 text-[10px] text-zinc-400">暂无会话</div>
                      ) : (
                        botSessions.map((s) => renderSessionRow(s, "bot"))
                      )}
                    </div>
                  )}
                </div>
              );
            })
          )
        ) : (
          <>
            {/* Global sessions section */}
            {(() => {
              const globalSessions = visibleSessions.filter((s) => s.project_id === null);
              if (filterMode === "active" && globalSessions.length === 0) return null;
              const isCollapsed = collapsed["proj:__global__"];
              return (
                <div className="space-y-0.5">
                  <div className="flex items-center gap-1 rounded-lg px-1.5 py-1 hover:bg-zinc-50 dark:hover:bg-zinc-800/50">
                    <button
                      onClick={() => toggleGroup("proj:__global__")}
                      className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
                    >
                      {isCollapsed ? (
                        <ChevronRight className="h-3 w-3 shrink-0 text-zinc-400" />
                      ) : (
                        <ChevronDown className="h-3 w-3 shrink-0 text-zinc-400" />
                      )}
                      <Globe className="h-3.5 w-3.5 shrink-0 text-zinc-500" />
                      <span className="truncate text-xs font-semibold text-zinc-800 dark:text-zinc-100">
                        全局会话
                      </span>
                    </button>
                    <button
                      onClick={() => setNewChatDefaults({ botId: bots[0]?.bot_id, projectId: null })}
                      title="新建全局会话"
                      className="rounded p-0.5 text-zinc-400 hover:bg-zinc-200 hover:text-zinc-800 dark:hover:bg-zinc-700 dark:hover:text-zinc-100"
                    >
                      <Plus className="h-3.5 w-3.5" />
                    </button>
                  </div>
                  {!isCollapsed && (
                    <div className="ml-3 space-y-0.5 border-l border-zinc-200 pl-2 dark:border-zinc-800">
                      {globalSessions.length === 0 ? (
                        <div className="px-2 py-1 text-[10px] text-zinc-400">暂无全局会话</div>
                      ) : (
                        globalSessions.map((s) => renderSessionRow(s, "project"))
                      )}
                    </div>
                  )}
                </div>
              );
            })()}

            {/* Project sections */}
            {projects.length === 0 ? (
              <div className="rounded-xl border border-dashed border-zinc-200 p-3 text-center text-xs text-zinc-500 dark:border-zinc-800">
                暂无项目，前往{" "}
                <button onClick={() => onSelectView("projects")} className="font-medium underline">
                  Projects
                </button>{" "}
                添加仓库。
              </div>
            ) : (
              projects.map((proj) => {
                const key = `proj:${proj.project_id}`;
                const isCollapsed = collapsed[key];
                const projSessions = visibleSessions.filter((s) => s.project_id === proj.project_id);
                if (filterMode === "active" && projSessions.length === 0) return null;
                return (
                  <div key={proj.project_id} className="space-y-0.5">
                    <div className="flex items-center gap-1 rounded-lg px-1.5 py-1 hover:bg-zinc-50 dark:hover:bg-zinc-800/50">
                      <button
                        onClick={() => toggleGroup(key)}
                        className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
                      >
                        {isCollapsed ? (
                          <ChevronRight className="h-3 w-3 shrink-0 text-zinc-400" />
                        ) : (
                          <ChevronDown className="h-3 w-3 shrink-0 text-zinc-400" />
                        )}
                        <FolderGit2 className="h-3.5 w-3.5 shrink-0 text-zinc-500" />
                        <span className="truncate text-xs font-semibold text-zinc-800 dark:text-zinc-100">
                          {proj.display_name}
                        </span>
                        {proj.integration_alert && (
                          <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-red-500" title="集成分支告警" />
                        )}
                      </button>
                      <button
                        onClick={() =>
                          setNewChatDefaults({
                            botId: bots[0]?.bot_id,
                            projectId: proj.project_id,
                          })
                        }
                        title={`在 ${proj.display_name} 新建会话`}
                        className="rounded p-0.5 text-zinc-400 hover:bg-zinc-200 hover:text-zinc-800 dark:hover:bg-zinc-700 dark:hover:text-zinc-100"
                      >
                        <Plus className="h-3.5 w-3.5" />
                      </button>
                    </div>

                    {!isCollapsed && (
                      <div className="ml-3 space-y-0.5 border-l border-zinc-200 pl-2 dark:border-zinc-800">
                        {projSessions.length === 0 ? (
                          <div className="px-2 py-1 text-[10px] text-zinc-400">暂无会话</div>
                        ) : (
                          projSessions.map((s) => renderSessionRow(s, "project"))
                        )}
                      </div>
                    )}
                  </div>
                );
              })
            )}
          </>
        )}
      </div>

      {/* Compact mobile/drawer footer so Providers & Admin remain reachable on <768px */}
      <div className="space-y-1 border-t border-zinc-200 p-2 lg:hidden dark:border-zinc-800">
        <button
          onClick={onOpenProviders}
          className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-xs text-zinc-600 hover:bg-zinc-100 dark:text-zinc-300 dark:hover:bg-zinc-800"
        >
          <Cpu className="h-3.5 w-3.5" /> Providers 引擎池
        </button>
        <div className="flex items-center gap-1">
          <button
            onClick={() => onSelectView("admin")}
            className="flex flex-1 items-center gap-2 rounded-lg px-2 py-1.5 text-xs text-zinc-600 hover:bg-zinc-100 dark:text-zinc-300 dark:hover:bg-zinc-800"
          >
            <Settings2 className="h-3.5 w-3.5" /> 管理中心
          </button>
          <button
            onClick={onLogout}
            title="退出登录"
            className="rounded-lg p-1.5 text-zinc-400 hover:bg-zinc-100 hover:text-zinc-700 dark:hover:bg-zinc-800"
          >
            <LogOut className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {newChatDefaults && (
        <NewSessionModal
          bots={bots}
          projects={projects}
          providers={providers}
          initialBotId={newChatDefaults.botId}
          initialProjectId={newChatDefaults.projectId}
          onClose={() => setNewChatDefaults(null)}
          onCreated={(sessionId) => {
            onRefresh();
            onSelectSession(sessionId);
          }}
          onProvidersRefresh={onRefresh}
        />
      )}
    </div>
  );
}
