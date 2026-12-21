import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { BotProfileRow, MessageRow, SessionRow, WsEvent } from "@nudge/shared";
import {
  api,
  type InboxItem,
  type ProviderInfo,
  type StderrEntry,
  type TreeInstance,
  type TreeProject,
  type TreeTask,
} from "../lib/api.ts";
import { connectNudgeWs } from "../lib/ws.ts";

export type ActiveView = "chat" | "needs_you" | "bots" | "projects" | "admin";
export type InspectorTab = "workers" | "diff" | "bot";
export type ChatGroupBy = "bot" | "project";

export interface SelectedContext {
  bot: BotProfileRow;
  project: TreeProject | null;
  instance: TreeInstance | null;
  session: SessionRow;
  tasks: TreeTask[];
}

const GROUP_BY_KEY = "nudge.chatGroupBy";

function readInitialGroupBy(): ChatGroupBy {
  try {
    const v = localStorage.getItem(GROUP_BY_KEY);
    return v === "project" ? "project" : "bot";
  } catch {
    return "bot";
  }
}

export function useWorkspaceStore(authed: boolean) {
  const [bots, setBots] = useState<BotProfileRow[]>([]);
  const [projects, setProjects] = useState<TreeProject[]>([]);
  const [instances, setInstances] = useState<Omit<TreeInstance, "sessions" | "tasks">[]>([]);
  const [sessions, setSessions] = useState<SessionRow[]>([]);
  const [tasks, setTasks] = useState<TreeTask[]>([]);
  const [providers, setProviders] = useState<ProviderInfo[]>([]);
  const [inboxItems, setInboxItems] = useState<InboxItem[]>([]);
  const [view, setView] = useState<ActiveView>("chat");
  const [chatGroupBy, setChatGroupByState] = useState<ChatGroupBy>(readInitialGroupBy);
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(null);
  const [selectedBotId, setSelectedBotId] = useState<string | null>(null);
  const [messagesByChannel, setMessagesByChannel] = useState<Record<string, MessageRow[]>>({});
  const [streamingByChannel, setStreamingByChannel] = useState<
    Record<string, { text: string; thought: string }>
  >({});
  const [workerStderrByTask, setWorkerStderrByTask] = useState<Record<string, StderrEntry[]>>({});
  const [inspectorOpen, setInspectorOpen] = useState(true);
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>("workers");
  const [activeWorkerTaskId, setActiveWorkerTaskId] = useState<string | null>(null);
  const [diffTaskId, setDiffTaskId] = useState<string | null>(null);
  const [providerModalOpen, setProviderModalOpen] = useState(false);

  const lastRevByChannel = useRef<Record<string, number>>({});
  const selectedSessionIdRef = useRef<string | null>(null);
  selectedSessionIdRef.current = selectedSessionId;
  const sessionsRef = useRef<SessionRow[]>([]);
  sessionsRef.current = sessions;

  const setChatGroupBy = useCallback((next: ChatGroupBy) => {
    setChatGroupByState(next);
    try {
      localStorage.setItem(GROUP_BY_KEY, next);
    } catch {
      // ignore storage errors
    }
  }, []);

  const refreshAll = useCallback(async () => {
    try {
      const [treeRes, inboxRes] = await Promise.all([api.tree(), api.inbox()]);
      setBots(treeRes.bots);
      setProjects(treeRes.projects);
      setInstances(treeRes.instances);
      setSessions(treeRes.sessions);
      setTasks(treeRes.tasks);
      setProviders(treeRes.providers);
      setInboxItems(inboxRes.items);

      setSelectedBotId((cur) => {
        if (cur && treeRes.bots.some((b) => b.bot_id === cur)) return cur;
        return treeRes.bots[0]?.bot_id ?? null;
      });

      setSelectedSessionId((cur) => {
        if (cur && treeRes.sessions.some((s) => s.session_id === cur)) return cur;
        return treeRes.sessions[0]?.session_id ?? null;
      });
    } catch {
      // ignore transient errors; auth gate handles 401
    }
  }, []);

  const loadMessages = useCallback(async (channelId: string, incremental = false) => {
    const afterRev = incremental ? (lastRevByChannel.current[channelId] ?? 0) : 0;
    const res = await api.messages(channelId, afterRev);
    if (!incremental) {
      setMessagesByChannel((prev) => ({ ...prev, [channelId]: res.messages }));
      lastRevByChannel.current[channelId] = res.messages.reduce((m, r) => Math.max(m, r.rev), 0);
      return;
    }
    if (res.messages.length === 0) return;
    setMessagesByChannel((prev) => {
      const existing = prev[channelId] ?? [];
      const map = new Map(existing.map((m) => [m.id, m]));
      for (const r of res.messages) map.set(r.id, r);
      const next = Array.from(map.values()).sort((a, b) => a.seq - b.seq);
      lastRevByChannel.current[channelId] = next.reduce((m, r) => Math.max(m, r.rev), 0);
      return { ...prev, [channelId]: next };
    });
  }, []);

  const loadSessionSnapshot = useCallback(async (sessionId: string) => {
    try {
      const snap = await api.sessionSnapshot(sessionId);
      setWorkerStderrByTask((prev) => ({ ...prev, ...snap.logs }));
    } catch {
      // ignore
    }
  }, []);

  useEffect(() => {
    if (!authed) return;
    void refreshAll();
    const close = connectNudgeWs(
      (ev: WsEvent) => {
        if (
          ev.type === "inbox_changed" ||
          ev.type === "task_status" ||
          ev.type === "providers_changed" ||
          ev.type === "bots_changed"
        ) {
          void refreshAll();
          return;
        }
        if (ev.type === "session_status") {
          setSessions((prev) =>
            prev.map((s) =>
              s.session_id === ev.sessionId
                ? {
                    ...s,
                    status: ev.status,
                    provider_id: ev.providerId,
                    model: ev.model,
                    staged_provider_id: ev.stagedProviderId,
                    staged_model: ev.stagedModel,
                    updated_at: ev.updatedAt,
                  }
                : s
            )
          );
          return;
        }
        if (ev.type === "message_delta") {
          setStreamingByChannel((prev) => {
            const cur = prev[ev.channelId] ?? { text: "", thought: "" };
            return {
              ...prev,
              [ev.channelId]:
                ev.kind === "text"
                  ? { ...cur, text: cur.text + ev.delta }
                  : { ...cur, thought: cur.thought + ev.delta },
            };
          });
          return;
        }
        if (ev.type === "message_upsert") {
          if (ev.message.kind === "text" || ev.message.kind === "thought") {
            setStreamingByChannel((prev) => {
              const cur = prev[ev.channelId];
              if (!cur) return prev;
              return {
                ...prev,
                [ev.channelId]:
                  ev.message.kind === "text" ? { ...cur, text: "" } : { ...cur, thought: "" },
              };
            });
          }
          setMessagesByChannel((prev) => {
            const existing = prev[ev.channelId] ?? [];
            const map = new Map(existing.map((m) => [m.id, m]));
            map.set(ev.message.id, ev.message);
            const next = Array.from(map.values()).sort((a, b) => a.seq - b.seq);
            lastRevByChannel.current[ev.channelId] = Math.max(
              lastRevByChannel.current[ev.channelId] ?? 0,
              ev.message.rev
            );
            return { ...prev, [ev.channelId]: next };
          });
          return;
        }
        if (ev.type === "worker_stderr") {
          setWorkerStderrByTask((prev) => {
            const list = prev[ev.taskId] ?? [];
            const next = [...list, { line: ev.line, ts: ev.ts }];
            if (next.length > 200) next.splice(0, next.length - 200);
            return { ...prev, [ev.taskId]: next };
          });
        }
      },
      () => {
        void refreshAll();
        const sid = selectedSessionIdRef.current;
        if (sid) {
          void loadSessionSnapshot(sid);
          const sess = sessionsRef.current.find((s) => s.session_id === sid);
          if (sess) void loadMessages(sess.channel_id, true);
        }
      }
    );
    return close;
  }, [authed, refreshAll, loadMessages, loadSessionSnapshot]);

  const selectedContext = useMemo<SelectedContext | null>(() => {
    if (!selectedSessionId) return null;
    const session = sessions.find((s) => s.session_id === selectedSessionId);
    if (!session) return null;
    const bot = bots.find((b) => b.bot_id === session.bot_id);
    if (!bot) return null;
    if (session.project_id === null || session.instance_id === null) {
      return { bot, project: null, instance: null, session, tasks: [] };
    }
    const project = projects.find((p) => p.project_id === session.project_id) ?? null;
    const instance =
      project?.instances.find((i) => i.instance_id === session.instance_id) ?? null;
    const instTasks = tasks.filter((t) => t.instance_id === session.instance_id);
    return { bot, project, instance, session, tasks: instTasks };
  }, [bots, projects, sessions, tasks, selectedSessionId]);

  useEffect(() => {
    if (!authed || !selectedContext) return;
    void loadMessages(selectedContext.session.channel_id, false);
    void loadSessionSnapshot(selectedContext.session.session_id);
  }, [
    authed,
    selectedContext?.session.session_id,
    selectedContext?.session.channel_id,
    loadMessages,
    loadSessionSnapshot,
  ]);

  const selectSession = useCallback(
    (sessionId: string) => {
      const target = sessionsRef.current.find((s) => s.session_id === sessionId);
      setSelectedSessionId(sessionId);
      setView("chat");
      if (target && target.project_id === null) {
        setInspectorTab("bot");
      }
    },
    []
  );

  const openBotProfile = useCallback((botId: string) => {
    setSelectedBotId(botId);
    setView("bots");
  }, []);

  const openWorkerInInspector = useCallback(
    (taskId: string) => {
      const task = tasks.find((t) => t.task_id === taskId);
      if (task) {
        const targetSess =
          sessionsRef.current.find((s) => s.session_id === task.origin_session_id) ??
          sessionsRef.current.find((s) => s.instance_id === task.instance_id);
        if (targetSess) setSelectedSessionId(targetSess.session_id);
      }
      setActiveWorkerTaskId(taskId);
      setInspectorTab("workers");
      setInspectorOpen(true);
      setView("chat");
    },
    [tasks]
  );

  const openDiffInInspector = useCallback(
    (taskId: string) => {
      const task = tasks.find((t) => t.task_id === taskId);
      if (task) {
        const targetSess =
          sessionsRef.current.find((s) => s.session_id === task.origin_session_id) ??
          sessionsRef.current.find((s) => s.instance_id === task.instance_id);
        if (targetSess) setSelectedSessionId(targetSess.session_id);
      }
      setDiffTaskId(taskId);
      setActiveWorkerTaskId(taskId);
      setInspectorTab("diff");
      setInspectorOpen(true);
      setView("chat");
    },
    [tasks]
  );

  return {
    bots,
    projects,
    instances,
    sessions,
    tasks,
    allTasks: tasks,
    providers,
    inboxItems,
    view,
    setView,
    chatGroupBy,
    setChatGroupBy,
    selectedSessionId,
    selectedBotId,
    setSelectedBotId,
    selectedContext,
    selectSession,
    openBotProfile,
    messagesByChannel,
    streamingByChannel,
    workerStderrByTask,
    inspectorOpen,
    setInspectorOpen,
    inspectorTab,
    setInspectorTab,
    activeWorkerTaskId,
    setActiveWorkerTaskId,
    diffTaskId,
    setDiffTaskId,
    providerModalOpen,
    setProviderModalOpen,
    refreshAll,
    loadMessages,
    openWorkerInInspector,
    openDiffInInspector,
  };
}
