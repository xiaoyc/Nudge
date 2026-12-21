import React, { useEffect, useState } from "react";
import { Command } from "cmdk";
import {
  Bot,
  Cpu,
  FolderGit2,
  Globe,
  Inbox,
  LogOut,
  Menu,
  MessageSquare,
  PanelRight,
  Search,
  Settings2,
  Trash2,
} from "lucide-react";
import { toast } from "sonner";
import type { MessageDelivery } from "@nudge/shared";
import { api } from "../lib/api.ts";
import { cn, statusLabel } from "../lib/utils.ts";
import { useWorkspaceStore, type InspectorTab } from "../stores/workspace.ts";
import { ComposerBar } from "../components/chat/ComposerBar.tsx";
import { LiveSubagentStrip } from "../components/chat/LiveSubagentStrip.tsx";
import { MessageStream } from "../components/chat/MessageStream.tsx";
import { BotTab } from "../components/inspector/BotTab.tsx";
import { DiffTab } from "../components/inspector/DiffTab.tsx";
import { WorkersTab } from "../components/inspector/WorkersTab.tsx";
import { MobileBottomSheet } from "../components/mobile/MobileDrawers.tsx";
import { ProviderPoolModal } from "../components/modals/ProviderPoolModal.tsx";
import { ChatSidebar } from "../components/sidebar/ChatSidebar.tsx";
import { AdminHubView } from "../components/views/AdminHubView.tsx";
import { BotsView } from "../components/views/BotsView.tsx";
import { NeedsYouView } from "../components/views/NeedsYouView.tsx";
import { ProjectsView } from "../components/views/ProjectsView.tsx";

export function WorkspaceShell({ onLogout }: { onLogout: () => void }) {
  const ws = useWorkspaceStore(true);
  const [cmdOpen, setCmdOpen] = useState(false);
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [mobileInspectorOpen, setMobileInspectorOpen] = useState(false);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setCmdOpen((o) => !o);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const ctx = ws.selectedContext;
  const activeDiffTask =
    ws.allTasks.find((t) => t.task_id === ws.diffTaskId) ??
    ws.allTasks.find((t) => t.task_id === ws.activeWorkerTaskId) ??
    ctx?.tasks[0] ??
    null;

  const currentMessages = ctx ? (ws.messagesByChannel[ctx.session.channel_id] ?? []) : [];
  const currentStream = ctx ? ws.streamingByChannel[ctx.session.channel_id] : undefined;

  const sendToSession = async (text: string, delivery: MessageDelivery) => {
    if (!ctx) return;
    try {
      await api.sendMessage(ctx.session.channel_id, text, delivery);
      await ws.loadMessages(ctx.session.channel_id, true);
      void ws.refreshAll();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "发送失败");
    }
  };

  const deleteCurrentSession = async () => {
    if (!ctx || ctx.session.kind === "home") return;
    try {
      await api.deleteSession(ctx.session.session_id);
      toast.success("已关闭会话");
      void ws.refreshAll();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "删除失败");
    }
  };

  const sidebarNode = (
    <ChatSidebar
      bots={ws.bots}
      projects={ws.projects}
      sessions={ws.sessions}
      tasks={ws.tasks}
      providers={ws.providers}
      groupBy={ws.chatGroupBy}
      onChangeGroupBy={ws.setChatGroupBy}
      selectedSessionId={ws.selectedSessionId}
      onSelectSession={(sid) => {
        ws.selectSession(sid);
        setMobileNavOpen(false);
      }}
      onOpenBotProfile={(botId) => {
        ws.openBotProfile(botId);
        setMobileNavOpen(false);
      }}
      onSelectView={(v) => {
        ws.setView(v);
        setMobileNavOpen(false);
      }}
      onOpenCmd={() => {
        setMobileNavOpen(false);
        setCmdOpen(true);
      }}
      onOpenProviders={() => {
        setMobileNavOpen(false);
        ws.setProviderModalOpen(true);
      }}
      onLogout={onLogout}
      onRefresh={() => void ws.refreshAll()}
    />
  );

  const isGlobalSession = ctx !== null && ctx.project === null;

  const inspectorNode = (
    <div className="flex h-full min-h-0 flex-col bg-white dark:bg-zinc-900">
      <div className="flex shrink-0 items-center justify-between border-b border-zinc-200 px-2 py-2 dark:border-zinc-800">
        <div className="flex flex-1 gap-1">
          {(
            [
              { id: "workers", label: "Workers" },
              { id: "diff", label: "Diff" },
              { id: "bot", label: "Bot" },
            ] as Array<{ id: InspectorTab; label: string }>
          ).map((t) => (
            <button
              key={t.id}
              onClick={() => ws.setInspectorTab(t.id)}
              className={cn(
                "flex-1 rounded-lg py-1 text-xs font-medium transition",
                ws.inspectorTab === t.id
                  ? "bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-900"
                  : "text-zinc-500 hover:bg-zinc-100 dark:hover:bg-zinc-800"
              )}
            >
              {t.label}
            </button>
          ))}
        </div>
      </div>

      {ws.inspectorTab === "workers" &&
        (isGlobalSession ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center text-xs text-zinc-500">
            <Globe className="h-6 w-6 opacity-40" />
            <p className="font-medium text-zinc-700 dark:text-zinc-200">全局会话不绑定代码仓库</p>
            <p>如需派发 Subagent 编写代码，请为该 Bot 新建一个绑定项目的会话。</p>
            {ctx && (
              <button
                onClick={() => ws.openBotProfile(ctx.bot.bot_id)}
                className="mt-1 rounded-lg bg-zinc-900 px-3 py-1.5 text-[11px] text-white dark:bg-zinc-100 dark:text-zinc-900"
              >
                前往 {ctx.bot.display_name} 档案
              </button>
            )}
          </div>
        ) : (
          <WorkersTab
            tasks={ctx?.tasks ?? []}
            activeTaskId={ws.activeWorkerTaskId}
            messagesByChannel={ws.messagesByChannel}
            streamingByChannel={ws.streamingByChannel}
            stderrByTask={ws.workerStderrByTask}
            onSelectTask={ws.setActiveWorkerTaskId}
            onOpenDiff={(tid) => ws.openDiffInInspector(tid)}
            onLoadMessages={ws.loadMessages}
            onRefresh={() => void ws.refreshAll()}
          />
        ))}
      {ws.inspectorTab === "diff" &&
        (isGlobalSession ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center text-xs text-zinc-500">
            <Globe className="h-6 w-6 opacity-40" />
            <p>全局会话无关联 Git Worktree Diff。</p>
          </div>
        ) : (
          <DiffTab
            project={ctx?.project ?? null}
            task={activeDiffTask}
            onRefresh={() => void ws.refreshAll()}
          />
        ))}
      {ws.inspectorTab === "bot" && (
        <BotTab
          bot={ctx?.bot ?? null}
          project={ctx?.project ?? null}
          instance={ctx?.instance ?? null}
          onOpenBotProfile={(botId) => {
            setMobileInspectorOpen(false);
            ws.openBotProfile(botId);
          }}
        />
      )}
    </div>
  );

  const railItems = [
    { id: "needs_you", label: "Needs you", icon: Inbox, badge: ws.inboxItems.length },
    { id: "chat", label: "会话", icon: MessageSquare },
    { id: "bots", label: "Bots", icon: Bot },
    { id: "projects", label: "项目", icon: FolderGit2 },
    { id: "admin", label: "管理", icon: Settings2 },
  ] as const;

  return (
    <div className="flex h-screen overflow-hidden bg-zinc-50 dark:bg-zinc-950">
      {/* Desktop Slim Icon Rail */}
      <aside className="hidden w-14 shrink-0 flex-col items-center border-r border-zinc-200 bg-zinc-50/80 py-2.5 lg:flex dark:border-zinc-800 dark:bg-zinc-950">
        <button
          onClick={() => ws.setView("chat")}
          className="mb-3 flex h-8 w-8 items-center justify-center rounded-xl bg-zinc-900 text-xs font-bold text-white dark:bg-zinc-100 dark:text-zinc-900"
          title="Nudge"
        >
          N
        </button>

        <nav className="flex flex-1 flex-col items-center gap-1.5">
          {railItems.map((it) => {
            const Icon = it.icon;
            const active = ws.view === it.id;
            return (
              <button
                key={it.id}
                onClick={() => ws.setView(it.id)}
                title={it.label}
                className={cn(
                  "relative flex h-10 w-10 flex-col items-center justify-center rounded-xl transition",
                  active
                    ? "bg-zinc-900 text-white shadow-xs dark:bg-zinc-100 dark:text-zinc-900"
                    : "text-zinc-500 hover:bg-zinc-200/70 hover:text-zinc-900 dark:hover:bg-zinc-800 dark:hover:text-zinc-100"
                )}
              >
                <Icon className="h-4 w-4" />
                {"badge" in it && it.badge > 0 ? (
                  <span className="absolute -right-0.5 -top-0.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-red-500 px-1 text-[9px] font-semibold text-white tabular-nums">
                    {it.badge}
                  </span>
                ) : null}
              </button>
            );
          })}
        </nav>

        <div className="flex flex-col items-center gap-1.5 pt-2">
          <button
            onClick={() => ws.setProviderModalOpen(true)}
            title="Providers 引擎池"
            className="flex h-9 w-9 items-center justify-center rounded-xl text-zinc-500 hover:bg-zinc-200/70 hover:text-zinc-900 dark:hover:bg-zinc-800 dark:hover:text-zinc-100"
          >
            <Cpu className="h-4 w-4" />
          </button>
          <button
            onClick={() => setCmdOpen(true)}
            title="快速跳转 (⌘K)"
            className="flex h-9 w-9 items-center justify-center rounded-xl text-zinc-500 hover:bg-zinc-200/70 hover:text-zinc-900 dark:hover:bg-zinc-800 dark:hover:text-zinc-100"
          >
            <Search className="h-4 w-4" />
          </button>
          <button
            onClick={onLogout}
            title="退出登录"
            className="flex h-9 w-9 items-center justify-center rounded-xl text-zinc-400 hover:bg-zinc-200/70 hover:text-zinc-900 dark:hover:bg-zinc-800 dark:hover:text-zinc-100"
          >
            <LogOut className="h-4 w-4" />
          </button>
        </div>
      </aside>

      {/* Secondary 2-level chat sidebar (desktop, visible in chat view) */}
      {ws.view === "chat" && (
        <aside className="hidden w-64 shrink-0 border-r border-zinc-200 lg:block dark:border-zinc-800">
          {sidebarNode}
        </aside>
      )}

      {/* Center workspace */}
      <main className="flex min-w-0 flex-1 flex-col overflow-hidden pb-16 md:pb-0">
        {ws.view === "needs_you" && (
          <NeedsYouView
            items={ws.inboxItems}
            onOpenDiff={(tid) => {
              ws.openDiffInInspector(tid);
              if (window.innerWidth < 1024) setMobileInspectorOpen(true);
            }}
            onRefresh={() => void ws.refreshAll()}
          />
        )}
        {ws.view === "bots" && (
          <BotsView
            projects={ws.projects}
            sessions={ws.sessions}
            tasks={ws.tasks}
            providers={ws.providers}
            selectedBotId={ws.selectedBotId}
            onSelectBotId={ws.setSelectedBotId}
            onOpenSession={(sid) => ws.selectSession(sid)}
            onOpenTask={(tid) => {
              ws.openWorkerInInspector(tid);
              if (window.innerWidth < 1024) setMobileInspectorOpen(true);
            }}
            onRefresh={() => void ws.refreshAll()}
          />
        )}
        {ws.view === "projects" && (
          <ProjectsView
            bots={ws.bots}
            providers={ws.providers}
            onCreated={() => void ws.refreshAll()}
            onOpenSession={(sid) => ws.selectSession(sid)}
          />
        )}
        {ws.view === "admin" && <AdminHubView />}
        {ws.view === "chat" && (
          <>
            <header className="flex shrink-0 items-center justify-between gap-2 border-b border-zinc-200 bg-white px-3 py-2.5 dark:border-zinc-800 dark:bg-zinc-900">
              <div className="flex min-w-0 items-center gap-2">
                <button
                  onClick={() => setMobileNavOpen(true)}
                  className="rounded-lg border border-zinc-200 p-1.5 lg:hidden dark:border-zinc-700"
                  aria-label="打开会话列表"
                >
                  <Menu className="h-4 w-4" />
                </button>
                {ctx && (
                  <button
                    onClick={() => ws.openBotProfile(ctx.bot.bot_id)}
                    title={`查看 ${ctx.bot.display_name} 档案`}
                    className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-[11px] font-semibold text-white transition hover:opacity-90"
                    style={{ backgroundColor: ctx.bot.avatar_color || "#18181b" }}
                  >
                    {[...ctx.bot.display_name].slice(0, 1).join("").toUpperCase() || "B"}
                  </button>
                )}
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <h1 className="truncate text-sm font-semibold">
                      {ctx ? ctx.session.title : "Nudge"}
                    </h1>
                    {ctx && (
                      <span className="hidden rounded bg-zinc-100 px-1.5 py-0.5 font-mono text-[10px] text-zinc-500 sm:inline dark:bg-zinc-800">
                        {ctx.session.provider_id}
                      </span>
                    )}
                  </div>
                  {ctx && (
                    <p className="truncate font-mono text-[10px] text-zinc-500">
                      {ctx.project
                        ? `${ctx.bot.display_name} · ${ctx.project.display_name} · ${ctx.session.branch_name ?? ctx.project.integration_branch}`
                        : `${ctx.bot.display_name} · 全局会话（无绑定仓库）`}
                    </p>
                  )}
                </div>
              </div>

              <div className="flex shrink-0 items-center gap-1.5">
                {ctx && ctx.session.kind !== "home" && (
                  <button
                    onClick={() => void deleteCurrentSession()}
                    title="关闭此会话"
                    className="rounded-lg border border-zinc-200 p-1.5 text-zinc-500 hover:text-red-500 dark:border-zinc-700"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                )}
                <button
                  onClick={() => {
                    if (window.innerWidth < 1024) setMobileInspectorOpen(true);
                    else ws.setInspectorOpen((o) => !o);
                  }}
                  title="切换右侧 Inspector"
                  className="rounded-lg border border-zinc-200 p-1.5 hover:bg-zinc-100 dark:border-zinc-700 dark:hover:bg-zinc-800"
                >
                  <PanelRight className="h-3.5 w-3.5" />
                </button>
              </div>
            </header>

            <MessageStream
              channelKey={ctx?.session.channel_id}
              messages={currentMessages}
              streamingText={currentStream?.text}
              streamingThought={currentStream?.thought}
              busy={ctx?.session.status === "busy"}
              emptyHint={
                ctx
                  ? isGlobalSession
                    ? `全局会话（${ctx.bot.display_name} · ${ctx.session.provider_id}），仅加载共享与全局记忆`
                    : `当前使用 ${ctx.session.provider_id}，直接输入指令开始协作`
                  : "先在左侧新建或选择一个会话"
              }
            />

            {ctx && ctx.project !== null && (
              <LiveSubagentStrip
                tasks={ctx.tasks}
                activeTaskId={ws.activeWorkerTaskId}
                onSelectTask={(tid) => {
                  ws.openWorkerInInspector(tid);
                  if (window.innerWidth < 1024) setMobileInspectorOpen(true);
                }}
              />
            )}

            <ComposerBar
              session={ctx?.session ?? null}
              providers={ws.providers}
              onSend={sendToSession}
              onSwitched={() => void ws.refreshAll()}
            />
          </>
        )}
      </main>

      {/* Right Inspector (desktop) */}
      {ws.view === "chat" && ws.inspectorOpen && (
        <aside className="hidden w-[420px] shrink-0 border-l border-zinc-200 xl:w-[460px] lg:block dark:border-zinc-800">
          {inspectorNode}
        </aside>
      )}

      {/* Mobile floating liquid-glass tab bar (<768px) */}
      <nav className="glass-tabbar fixed bottom-3 left-4 right-4 z-30 flex items-center justify-around rounded-2xl border border-zinc-200/70 py-2 shadow-lg md:hidden dark:border-zinc-700/70">
        {(
          [
            { id: "needs_you", label: "Needs you", icon: Inbox, badge: ws.inboxItems.length },
            { id: "chat", label: "会话", icon: MessageSquare },
            { id: "bots", label: "Bots", icon: Bot },
            { id: "projects", label: "项目", icon: FolderGit2 },
          ] as const
        ).map((m) => {
          const Icon = m.icon;
          return (
            <button
              key={m.id}
              onClick={() => ws.setView(m.id)}
              className={cn(
                "relative flex flex-col items-center gap-0.5 px-3 text-[10px]",
                ws.view === m.id
                  ? "font-semibold text-zinc-900 dark:text-zinc-100"
                  : "text-zinc-500"
              )}
            >
              <Icon className="h-4 w-4" />
              <span>{m.label}</span>
              {"badge" in m && m.badge ? (
                <span className="absolute right-1.5 top-0 h-2 w-2 rounded-full bg-red-500" />
              ) : null}
            </button>
          );
        })}
      </nav>

      {/* Mobile vaul drawers */}
      <MobileBottomSheet open={mobileNavOpen} onOpenChange={setMobileNavOpen} title="会话">
        {sidebarNode}
      </MobileBottomSheet>
      <MobileBottomSheet
        open={mobileInspectorOpen}
        onOpenChange={setMobileInspectorOpen}
        title="Inspector · Workers / Diff / Bot"
      >
        {inspectorNode}
      </MobileBottomSheet>

      {/* Provider Pool Modal */}
      {ws.providerModalOpen && (
        <ProviderPoolModal
          providers={ws.providers}
          onClose={() => ws.setProviderModalOpen(false)}
          onRefresh={() => void ws.refreshAll()}
        />
      )}

      {/* Cmd+K Command Palette */}
      {cmdOpen && (
        <div
          className="fixed inset-0 z-50 flex items-start justify-center bg-black/40 pt-24"
          onClick={() => setCmdOpen(false)}
        >
          <div
            className="w-full max-w-md overflow-hidden rounded-xl border border-zinc-200 bg-white shadow-2xl dark:border-zinc-700 dark:bg-zinc-900"
            onClick={(e) => e.stopPropagation()}
          >
            <Command label="快速切换">
              <Command.Input
                placeholder="搜索智能体、会话或 Subagent..."
                className="w-full border-b border-zinc-200 bg-transparent px-4 py-3 text-sm outline-none dark:border-zinc-800"
                autoFocus
              />
              <Command.List className="max-h-72 overflow-auto p-2 text-xs">
                <Command.Empty className="p-4 text-center text-zinc-500">无匹配项</Command.Empty>
                {ws.bots.map((b) => (
                  <Command.Item
                    key={`bot:${b.bot_id}`}
                    onSelect={() => {
                      ws.openBotProfile(b.bot_id);
                      setCmdOpen(false);
                    }}
                    className="cursor-pointer rounded-lg px-3 py-2 aria-selected:bg-zinc-100 dark:aria-selected:bg-zinc-800"
                  >
                    Bot：{b.display_name}
                    {b.role_title ? ` (${b.role_title})` : ""}
                  </Command.Item>
                ))}
                {ws.sessions.map((s) => {
                  const bot = ws.bots.find((b) => b.bot_id === s.bot_id);
                  const proj = s.project_id
                    ? ws.projects.find((p) => p.project_id === s.project_id)
                    : null;
                  return (
                    <Command.Item
                      key={`sess:${s.session_id}`}
                      onSelect={() => {
                        ws.selectSession(s.session_id);
                        setCmdOpen(false);
                      }}
                      className="cursor-pointer rounded-lg px-3 py-2 aria-selected:bg-zinc-100 dark:aria-selected:bg-zinc-800"
                    >
                      会话：{bot?.display_name ?? "Bot"} / {s.title} [
                      {proj ? proj.display_name : "全局"}] ({s.provider_id})
                    </Command.Item>
                  );
                })}
                {ws.tasks.map((t) => (
                  <Command.Item
                    key={`task:${t.task_id}`}
                    onSelect={() => {
                      ws.openWorkerInInspector(t.task_id);
                      if (window.innerWidth < 1024) setMobileInspectorOpen(true);
                      setCmdOpen(false);
                    }}
                    className="cursor-pointer rounded-lg px-3 py-2 aria-selected:bg-zinc-100 dark:aria-selected:bg-zinc-800"
                  >
                    Subagent：{t.slug} ({statusLabel(t.status)})
                  </Command.Item>
                ))}
              </Command.List>
            </Command>
          </div>
        </div>
      )}
    </div>
  );
}
