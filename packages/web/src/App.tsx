import React, { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Command } from "cmdk";
import {
  BookOpen,
  Bot,
  FolderGit2,
  GitCompare,
  Inbox,
  LogOut,
  MessageSquare,
  Send,
  Square,
  Terminal as TerminalIcon,
  Ticket,
  Wrench,
  Zap,
} from "lucide-react";
import { Streamdown } from "streamdown";
import { Toaster, toast } from "sonner";
import type { MessageDelivery, MessageRow, WsEvent } from "@nudge/shared";
import { api, type InboxItem, type TreeInstance, type TreeTask } from "./lib/api.ts";
import { toUIMessages } from "./lib/toUIMessage.ts";
import { cn, statusColor, statusLabel } from "./lib/utils.ts";
import { connectNudgeWs } from "./lib/ws.ts";
import { DiffReviewDrawer } from "./components/DiffReviewDrawer.tsx";
import { InboxView } from "./components/InboxView.tsx";
import { LoginView } from "./components/LoginView.tsx";
import { MemoryView, ProjectsView, SkillsAndTicketsView } from "./components/ManagementViews.tsx";

const TerminalDrawer = lazy(() => import("./components/TerminalDrawer.tsx"));

type NavTab = "inbox" | "chat" | "memory" | "skills" | "tickets" | "projects";

export default function App() {
  const [authed, setAuthed] = useState<boolean | null>(null);
  const [tab, setTab] = useState<NavTab>("chat");
  const [tree, setTree] = useState<TreeInstance[]>([]);
  const [inboxItems, setInboxItems] = useState<InboxItem[]>([]);
  const [selectedChannel, setSelectedChannel] = useState<string | null>(null);
  const [messages, setMessages] = useState<MessageRow[]>([]);
  const [streamingText, setStreamingText] = useState("");
  const [streamingThought, setStreamingThought] = useState("");
  const [input, setInput] = useState("");
  const [diffTask, setDiffTask] = useState<{ taskId: string; slug?: string } | null>(null);
  const [showTerm, setShowTerm] = useState(false);
  const [cmdOpen, setCmdOpen] = useState(false);
  const lastRevRef = useRef(0);

  const refreshAll = useCallback(async () => {
    try {
      const [t, ib] = await Promise.all([api.tree(), api.inbox()]);
      setTree(t.tree);
      setInboxItems(ib.items);
      if (!selectedChannel && t.tree[0]) {
        setSelectedChannel(t.tree[0].brain_channel_id);
      }
    } catch (err) {
      if (String(err).includes("401")) setAuthed(false);
    }
  }, [selectedChannel]);

  const loadMessages = useCallback(async (channelId: string, incremental = false) => {
    const after = incremental ? lastRevRef.current : 0;
    const res = await api.messages(channelId, after);
    if (!incremental) {
      setMessages(res.messages);
      lastRevRef.current = res.messages.reduce((m, r) => Math.max(m, r.rev), 0);
    } else if (res.messages.length > 0) {
      setMessages((prev) => {
        const map = new Map(prev.map((m) => [m.id, m]));
        for (const r of res.messages) map.set(r.id, r);
        return Array.from(map.values()).sort((a, b) => a.seq - b.seq);
      });
      lastRevRef.current = res.messages.reduce((m, r) => Math.max(m, r.rev), lastRevRef.current);
    }
  }, []);

  useEffect(() => {
    api.me().then((r) => setAuthed(r.authenticated)).catch(() => setAuthed(false));
  }, []);

  useEffect(() => {
    if (!authed) return;
    void refreshAll();
    const close = connectNudgeWs(
      (ev: WsEvent) => {
        if (ev.type === "inbox_changed" || ev.type === "task_status") {
          void refreshAll();
          if (
            ev.type === "task_status" &&
            diffTask &&
            ev.taskId === diffTask.taskId &&
            (ev.status === "merged" || ev.status === "cancelled")
          ) {
            setDiffTask(null);
          }
        } else if (ev.type === "message_upsert") {
          if (ev.channelId === selectedChannel) {
            setStreamingText("");
            setStreamingThought("");
            setMessages((prev) => {
              const map = new Map(prev.map((m) => [m.id, m]));
              map.set(ev.message.id, ev.message);
              return Array.from(map.values()).sort((a, b) => a.seq - b.seq);
            });
            lastRevRef.current = Math.max(lastRevRef.current, ev.message.rev);
          }
        } else if (ev.type === "message_delta") {
          if (ev.channelId === selectedChannel) {
            if (ev.kind === "text") setStreamingText((p) => p + ev.delta);
            else setStreamingThought((p) => p + ev.delta);
          }
        }
      },
      () => {
        void refreshAll();
        if (selectedChannel) void loadMessages(selectedChannel, true);
      }
    );
    return close;
  }, [authed, refreshAll, loadMessages, selectedChannel, diffTask]);

  useEffect(() => {
    if (authed && selectedChannel) {
      setStreamingText("");
      setStreamingThought("");
      void loadMessages(selectedChannel, false);
    }
  }, [authed, selectedChannel, loadMessages]);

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

  const selectedContext = useMemo(() => {
    for (const inst of tree) {
      if (inst.brain_channel_id === selectedChannel) return { kind: "brain" as const, inst };
      const task = inst.tasks.find((t) => t.channel_id === selectedChannel);
      if (task) return { kind: "task" as const, inst, task };
    }
    return null;
  }, [tree, selectedChannel]);

  const activeDiffTask = useMemo(() => {
    if (!diffTask) return undefined;
    for (const inst of tree) {
      const found = inst.tasks.find((t) => t.task_id === diffTask.taskId);
      if (found) return found;
    }
    return undefined;
  }, [tree, diffTask]);

  const uiMessages = useMemo(() => toUIMessages(messages), [messages]);

  const send = async (delivery: MessageDelivery) => {
    if (!selectedChannel || !input.trim()) return;
    const text = input.trim();
    setInput("");
    try {
      await api.sendMessage(selectedChannel, text, delivery);
      void loadMessages(selectedChannel, true);
      void refreshAll();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "发送失败");
    }
  };

  if (authed === null) return <div className="flex min-h-screen items-center justify-center text-xs text-zinc-500">加载中...</div>;
  if (!authed) return <><Toaster richColors /><LoginView onSuccess={() => setAuthed(true)} /></>;

  const navItems: Array<{ id: NavTab; label: string; icon: any; badge?: number }> = [
    { id: "inbox", label: "Inbox", icon: Inbox, badge: inboxItems.length },
    { id: "chat", label: "会话", icon: MessageSquare },
    { id: "memory", label: "记忆", icon: BookOpen },
    { id: "skills", label: "Skill", icon: Wrench },
    { id: "tickets", label: "工单", icon: Ticket },
    { id: "projects", label: "项目", icon: FolderGit2 },
  ];

  return (
    <div className="flex h-screen flex-col overflow-hidden bg-zinc-50 md:flex-row dark:bg-zinc-950">
      <Toaster richColors position="top-right" />

      {/* Desktop narrow icon rail (Cumora style) */}
      <aside className="hidden w-14 shrink-0 flex-col items-center justify-between border-r border-zinc-200 bg-white py-3 md:flex dark:border-zinc-800 dark:bg-zinc-900">
        <div className="flex flex-col items-center gap-2">
          <div className="mb-2 flex h-9 w-9 items-center justify-center rounded-xl bg-zinc-900 text-xs font-bold text-white dark:bg-zinc-100 dark:text-zinc-900">N</div>
          {navItems.map((it) => {
            const Icon = it.icon;
            return (
              <button
                key={it.id}
                onClick={() => setTab(it.id)}
                title={it.label}
                className={cn(
                  "relative flex h-9 w-9 items-center justify-center rounded-lg text-zinc-500 hover:bg-zinc-100 dark:hover:bg-zinc-800",
                  tab === it.id && "bg-zinc-100 text-zinc-900 dark:bg-zinc-800 dark:text-zinc-100"
                )}
              >
                <Icon className="h-4 w-4" />
                {it.badge ? (
                  <span className="absolute -right-0.5 -top-0.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-red-500 px-1 text-[10px] font-semibold text-white tabular-nums">
                    {it.badge}
                  </span>
                ) : null}
              </button>
            );
          })}
        </div>
        <button
          onClick={() => api.logout().then(() => setAuthed(false))}
          title="退出登录"
          className="flex h-9 w-9 items-center justify-center rounded-lg text-zinc-500 hover:bg-zinc-100 dark:hover:bg-zinc-800"
        >
          <LogOut className="h-4 w-4" />
        </button>
      </aside>

      {/* Master-detail task tree (§8.4) */}
      {tab === "chat" && (
        <aside className="hidden w-64 shrink-0 flex-col border-r border-zinc-200 bg-white lg:flex dark:border-zinc-800 dark:bg-zinc-900/60">
          <div className="flex items-center justify-between border-b border-zinc-200 px-3 py-2.5 dark:border-zinc-800">
            <span className="text-xs font-semibold text-zinc-600 dark:text-zinc-300">主从任务树</span>
            <button onClick={() => setCmdOpen(true)} className="rounded border border-zinc-200 px-1.5 py-0.5 font-mono text-[10px] text-zinc-400 dark:border-zinc-700">⌘K</button>
          </div>
          <div className="flex-1 overflow-auto p-2 space-y-3">
            {tree.length === 0 ? (
              <div className="p-3 text-center text-xs text-zinc-500">
                暂无 Bot 实例，先去 <button onClick={() => setTab("projects")} className="underline">项目</button> 创建。
              </div>
            ) : (
              tree.map((inst) => (
                <div key={inst.instance_id} className="space-y-1">
                  <button
                    onClick={() => setSelectedChannel(inst.brain_channel_id)}
                    className={cn(
                      "flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs font-medium hover:bg-zinc-100 dark:hover:bg-zinc-800",
                      selectedChannel === inst.brain_channel_id && "bg-zinc-100 dark:bg-zinc-800"
                    )}
                  >
                    <Bot className="h-3.5 w-3.5 shrink-0 text-zinc-500" />
                    <span className="truncate flex-1">{inst.display_name}</span>
                    <span className={cn("h-2 w-2 rounded-full", statusColor(inst.status))} />
                  </button>
                  <div className="ml-4 space-y-0.5 border-l border-zinc-200 pl-2 dark:border-zinc-800">
                    {inst.tasks.map((t: TreeTask) => (
                      <button
                        key={t.task_id}
                        onClick={() => setSelectedChannel(t.channel_id)}
                        className={cn(
                          "flex w-full items-center gap-1.5 rounded-md px-2 py-1 text-left text-[11px] hover:bg-zinc-100 dark:hover:bg-zinc-800",
                          selectedChannel === t.channel_id && "bg-zinc-100 font-medium dark:bg-zinc-800"
                        )}
                      >
                        <span className={cn("h-1.5 w-1.5 shrink-0 rounded-full", statusColor(t.status))} />
                        <span className="truncate flex-1">{t.slug}</span>
                        <span className="text-[10px] text-zinc-400">{statusLabel(t.status)}</span>
                      </button>
                    ))}
                  </div>
                </div>
              ))
            )}
          </div>
        </aside>
      )}

      {/* Center stage */}
      <main className="flex min-w-0 flex-1 flex-col overflow-hidden pb-16 md:pb-0">
        {tab === "inbox" && (
          <InboxView
            items={inboxItems}
            onOpenDiff={(taskId, slug) => setDiffTask({ taskId, slug })}
            onTaskMerged={(id) => {
              setDiffTask((cur) => (cur?.taskId === id ? null : cur));
            }}
            onRefresh={() => void refreshAll()}
          />
        )}
        {tab === "memory" && <MemoryView />}
        {tab === "skills" && <SkillsAndTicketsView tab="skills" />}
        {tab === "tickets" && <SkillsAndTicketsView tab="tickets" />}
        {tab === "projects" && <ProjectsView onCreated={() => void refreshAll()} />}
        {tab === "chat" && (
          <>
            <header className="flex items-center justify-between border-b border-zinc-200 bg-white px-4 py-2.5 dark:border-zinc-800 dark:bg-zinc-900">
              <div className="min-w-0">
                <h1 className="truncate text-sm font-semibold">
                  {selectedContext?.kind === "task"
                    ? `Subagent · ${selectedContext.task.slug}`
                    : selectedContext?.inst.display_name ?? "Nudge"}
                </h1>
                {selectedContext?.kind === "task" && (
                  <p className="font-mono text-[11px] text-zinc-500">
                    {selectedContext.task.branch_name} · {statusLabel(selectedContext.task.status)} · tool_calls: {selectedContext.task.tool_call_count}
                  </p>
                )}
              </div>
              <div className="flex items-center gap-1.5">
                {selectedContext?.kind === "task" && (
                  <>
                    <button
                      onClick={() => setDiffTask({ taskId: selectedContext.task.task_id, slug: selectedContext.task.slug })}
                      className="flex items-center gap-1 rounded-lg border border-zinc-200 px-2.5 py-1 text-xs hover:bg-zinc-100 dark:border-zinc-700 dark:hover:bg-zinc-800"
                    >
                      <GitCompare className="h-3.5 w-3.5" /> Diff
                    </button>
                    {selectedContext.task.status === "human_active" && (
                      <button
                        onClick={() => api.confirmHuman(selectedContext.task.task_id).then(() => { toast.success("已转入待审阅"); void refreshAll(); })}
                        className="rounded-lg bg-emerald-600 px-2.5 py-1 text-xs text-white"
                      >
                        确认完成
                      </button>
                    )}
                  </>
                )}
                <button
                  onClick={() => setShowTerm((s) => !s)}
                  className="rounded-lg border border-zinc-200 p-1.5 hover:bg-zinc-100 dark:border-zinc-700 dark:hover:bg-zinc-800"
                  title="调试终端"
                >
                  <TerminalIcon className="h-3.5 w-3.5" />
                </button>
              </div>
            </header>

            <div className="flex-1 overflow-auto p-4">
              <div className="mx-auto max-w-3xl space-y-3">
                {uiMessages.map((msg) => {
                  const p = msg.parts[0]!;
                  if (p.type === "reasoning") {
                    return (
                      <details key={msg.id} className="rounded-lg border border-zinc-200 bg-zinc-100/70 px-3 py-1.5 text-xs text-zinc-500 dark:border-zinc-800 dark:bg-zinc-900">
                        <summary className="cursor-pointer select-none">思考过程</summary>
                        <pre className="mt-1 whitespace-pre-wrap font-sans">{p.text}</pre>
                      </details>
                    );
                  }
                  if (p.type === "tool-call") {
                    return (
                      <details key={msg.id} className="rounded-lg border border-zinc-200 bg-white px-3 py-1.5 text-xs dark:border-zinc-800 dark:bg-zinc-900">
                        <summary className="flex cursor-pointer items-center gap-2 font-mono text-zinc-600 dark:text-zinc-300">
                          <span className={cn("h-1.5 w-1.5 rounded-full", statusColor(p.status ?? ""))} />
                          <span>{p.title}</span>
                          <span className="ml-auto text-[10px] text-zinc-400">{p.status}</span>
                        </summary>
                        {p.meta && (
                          <pre className="mt-2 overflow-x-auto rounded bg-zinc-50 p-2 text-[10px] dark:bg-zinc-950">
                            {JSON.stringify(p.meta, null, 2)}
                          </pre>
                        )}
                      </details>
                    );
                  }
                  return (
                    <div
                      key={msg.id}
                      className={cn(
                        "rounded-2xl px-4 py-2.5 text-sm",
                        msg.role === "user"
                          ? "ml-auto max-w-[85%] bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-900"
                          : "max-w-[92%] border border-zinc-200 bg-white dark:border-zinc-800 dark:bg-zinc-900"
                      )}
                    >
                      {msg.role === "user" ? (
                        <div className="whitespace-pre-wrap">{p.text}</div>
                      ) : (
                        <div className="prose prose-sm max-w-none dark:prose-invert">
                          <Streamdown>{p.text ?? ""}</Streamdown>
                        </div>
                      )}
                    </div>
                  );
                })}
                {streamingThought && (
                  <div className="rounded-lg border border-zinc-200 bg-zinc-100/70 px-3 py-1.5 text-xs text-zinc-500 dark:border-zinc-800 dark:bg-zinc-900">
                    {streamingThought}
                  </div>
                )}
                {streamingText && (
                  <div className="max-w-[92%] rounded-2xl border border-zinc-200 bg-white px-4 py-2.5 text-sm dark:border-zinc-800 dark:bg-zinc-900">
                    <Streamdown>{streamingText}</Streamdown>
                  </div>
                )}
              </div>
            </div>

            {showTerm && (
              <Suspense fallback={<div className="p-2 text-xs text-zinc-500">加载终端...</div>}>
                <TerminalDrawer onClose={() => setShowTerm(false)} cwd={selectedContext?.inst.repo_path} />
              </Suspense>
            )}

            <div className="border-t border-zinc-200 bg-white p-3 dark:border-zinc-800 dark:bg-zinc-900">
              <div className="mx-auto flex max-w-3xl flex-col gap-2">
                <textarea
                  value={input}
                  onChange={(e) => setInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !e.shiftKey) {
                      e.preventDefault();
                      void send("steer");
                    }
                  }}
                  placeholder={selectedChannel ? "输入指令...（Enter 改道插话 / Shift+Enter 换行）" : "请先选择左侧会话"}
                  rows={2}
                  disabled={!selectedChannel}
                  className="w-full resize-none rounded-xl border border-zinc-300 bg-transparent px-3 py-2 text-sm outline-none focus:border-zinc-500 disabled:opacity-50 dark:border-zinc-700"
                />
                <div className="flex items-center justify-end gap-2">
                  <button
                    disabled={!selectedChannel || !input.trim()}
                    onClick={() => void send("queued")}
                    className="flex items-center gap-1 rounded-lg border border-zinc-300 px-3 py-1.5 text-xs hover:bg-zinc-100 disabled:opacity-40 dark:border-zinc-700 dark:hover:bg-zinc-800"
                  >
                    <Send className="h-3 w-3" /> 排队
                  </button>
                  <button
                    disabled={!selectedChannel || !input.trim()}
                    onClick={() => void send("redirect")}
                    className="flex items-center gap-1 rounded-lg border border-amber-400 px-3 py-1.5 text-xs text-amber-700 hover:bg-amber-50 disabled:opacity-40 dark:text-amber-300 dark:hover:bg-amber-950/30"
                  >
                    <Square className="h-3 w-3" /> 立即打断
                  </button>
                  <button
                    disabled={!selectedChannel || !input.trim()}
                    onClick={() => void send("steer")}
                    className="flex items-center gap-1 rounded-lg bg-zinc-900 px-3 py-1.5 text-xs font-medium text-white hover:bg-zinc-800 disabled:opacity-40 dark:bg-zinc-100 dark:text-zinc-900"
                  >
                    <Zap className="h-3 w-3" /> 改道发送
                  </button>
                </div>
              </div>
            </div>
          </>
        )}
      </main>

      {/* Right Diff drawer */}
      {diffTask && (
        <aside className="fixed inset-0 z-40 w-full md:static md:w-[460px] md:shrink-0">
          <DiffReviewDrawer
            taskId={diffTask.taskId}
            taskSlug={diffTask.slug}
            taskStatus={activeDiffTask?.status}
            onClose={() => setDiffTask(null)}
            onRefresh={() => void refreshAll()}
            onResolved={() => {
              setDiffTask(null);
              void refreshAll();
            }}
          />
        </aside>
      )}

      {/* Mobile floating liquid-glass tab bar (<768px, Cumora style) */}
      <nav className="glass-tabbar fixed bottom-3 left-4 right-4 z-30 flex items-center justify-around rounded-2xl border border-zinc-200/70 py-2 shadow-lg md:hidden dark:border-zinc-700/70">
        {(
          [
            { id: "inbox", label: "Inbox", icon: Inbox, badge: inboxItems.length },
            { id: "chat", label: "会话", icon: MessageSquare },
            { id: "projects", label: "工作台", icon: FolderGit2 },
          ] as const
        ).map((m) => {
          const Icon = m.icon;
          return (
            <button
              key={m.id}
              onClick={() => setTab(m.id)}
              className={cn(
                "relative flex flex-col items-center gap-0.5 px-4 text-[10px]",
                tab === m.id ? "text-zinc-900 font-semibold dark:text-zinc-100" : "text-zinc-500"
              )}
            >
              <Icon className="h-4 w-4" />
              <span>{m.label}</span>
              {"badge" in m && m.badge ? (
                <span className="absolute right-2 top-0 h-2 w-2 rounded-full bg-red-500" />
              ) : null}
            </button>
          );
        })}
      </nav>

      {/* Cmd+K Command Palette */}
      {cmdOpen && (
        <div className="fixed inset-0 z-50 flex items-start justify-center bg-black/40 pt-24" onClick={() => setCmdOpen(false)}>
          <div className="w-full max-w-md overflow-hidden rounded-xl border border-zinc-200 bg-white shadow-2xl dark:border-zinc-700 dark:bg-zinc-900" onClick={(e) => e.stopPropagation()}>
            <Command label="快速切换">
              <Command.Input placeholder="搜索会话、任务或模块..." className="w-full border-b border-zinc-200 bg-transparent px-4 py-3 text-sm outline-none dark:border-zinc-800" autoFocus />
              <Command.List className="max-h-72 overflow-auto p-2 text-xs">
                <Command.Empty className="p-4 text-center text-zinc-500">无匹配项</Command.Empty>
                {tree.flatMap((inst) => [
                  <Command.Item
                    key={inst.brain_channel_id}
                    onSelect={() => { setSelectedChannel(inst.brain_channel_id); setTab("chat"); setCmdOpen(false); }}
                    className="cursor-pointer rounded-lg px-3 py-2 aria-selected:bg-zinc-100 dark:aria-selected:bg-zinc-800"
                  >
                    主 Agent：{inst.display_name}
                  </Command.Item>,
                  ...inst.tasks.map((t) => (
                    <Command.Item
                      key={t.channel_id}
                      onSelect={() => { setSelectedChannel(t.channel_id); setTab("chat"); setCmdOpen(false); }}
                      className="cursor-pointer rounded-lg px-3 py-2 aria-selected:bg-zinc-100 dark:aria-selected:bg-zinc-800"
                    >
                      Subagent：{t.slug} ({statusLabel(t.status)})
                    </Command.Item>
                  )),
                ])}
              </Command.List>
            </Command>
          </div>
        </div>
      )}
    </div>
  );
}
