import React, { useEffect, useState } from "react";
import { Check, GitCompare, RotateCcw, Send, Trash2 } from "lucide-react";
import { toast } from "sonner";
import type { MessageRow } from "@nudge/shared";
import { api, type StderrEntry, type TreeTask } from "../../lib/api.ts";
import { cn, statusColor, statusLabel } from "../../lib/utils.ts";
import { MessageStream } from "../chat/MessageStream.tsx";

export function WorkersTab({
  tasks,
  activeTaskId,
  messagesByChannel,
  streamingByChannel,
  stderrByTask,
  onSelectTask,
  onOpenDiff,
  onLoadMessages,
  onRefresh,
}: {
  tasks: TreeTask[];
  activeTaskId: string | null;
  messagesByChannel: Record<string, MessageRow[]>;
  streamingByChannel: Record<string, { text: string; thought: string }>;
  stderrByTask: Record<string, StderrEntry[]>;
  onSelectTask: (taskId: string) => void;
  onOpenDiff: (taskId: string) => void;
  onLoadMessages: (channelId: string, incremental?: boolean) => Promise<void>;
  onRefresh: () => void;
}) {
  const [subView, setSubView] = useState<"messages" | "stderr">("messages");
  const [interveneText, setInterveneText] = useState("");
  const [logs, setLogs] = useState<StderrEntry[]>([]);

  const selected = tasks.find((t) => t.task_id === activeTaskId) ?? tasks[0] ?? null;

  useEffect(() => {
    if (!selected) return;
    if (selected.task_id !== activeTaskId) onSelectTask(selected.task_id);
    void onLoadMessages(selected.channel_id, false);
    api.taskLogs(selected.task_id).then((r) => setLogs(r.logs)).catch(() => {});
  }, [selected?.task_id, selected?.channel_id, activeTaskId, onSelectTask, onLoadMessages]);

  const effectiveLogs = selected ? (stderrByTask[selected.task_id] ?? logs) : [];

  if (tasks.length === 0) {
    return (
      <div className="flex flex-1 items-center justify-center p-6 text-center text-xs text-zinc-500">
        当前实例暂无 Subagent 任务。在对话中派发任务后，此处会实时展示执行进度与日志。
      </div>
    );
  }

  const sendIntervene = async () => {
    if (!selected || !interveneText.trim()) return;
    const text = interveneText.trim();
    setInterveneText("");
    try {
      await api.sendMessage(selected.channel_id, text, "steer");
      await onLoadMessages(selected.channel_id, true);
      onRefresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "发送失败");
    }
  };

  return (
    <div className="flex h-full min-h-0 flex-col">
      {/* Compact worker selector list */}
      <div className="max-h-40 shrink-0 space-y-1 overflow-auto border-b border-zinc-200 p-2 dark:border-zinc-800">
        {tasks.map((t) => (
          <button
            key={t.task_id}
            onClick={() => onSelectTask(t.task_id)}
            className={cn(
              "flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs transition",
              selected?.task_id === t.task_id
                ? "bg-zinc-100 font-medium dark:bg-zinc-800"
                : "hover:bg-zinc-50 dark:hover:bg-zinc-800/50"
            )}
          >
            <span className={cn("h-2 w-2 shrink-0 rounded-full", statusColor(t.status))} />
            <span className="truncate flex-1">{t.slug}</span>
            <span className="shrink-0 text-[10px] text-zinc-400">{statusLabel(t.status)}</span>
          </button>
        ))}
      </div>

      {selected && (
        <>
          {/* Selected worker meta & actions */}
          <div className="shrink-0 space-y-2 border-b border-zinc-200 px-3 py-2.5 dark:border-zinc-800">
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0">
                <div className="truncate text-xs font-semibold">{selected.slug}</div>
                <div className="truncate font-mono text-[10px] text-zinc-500">
                  {selected.branch_name} · {selected.tool_call_count} calls
                  {selected.provider_id ? ` · ${selected.provider_id}` : ""}
                </div>
              </div>
              <button
                onClick={() => onOpenDiff(selected.task_id)}
                className="inline-flex shrink-0 items-center gap-1 rounded-md border border-zinc-200 px-2 py-1 text-[11px] hover:bg-zinc-100 dark:border-zinc-700 dark:hover:bg-zinc-800"
              >
                <GitCompare className="h-3 w-3" /> Diff
              </button>
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              {selected.status === "human_active" && (
                <button
                  onClick={() =>
                    api
                      .confirmHuman(selected.task_id)
                      .then(() => {
                        toast.success("已转入待审阅");
                        onRefresh();
                      })
                      .catch((e) => toast.error(e.message))
                  }
                  className="inline-flex items-center gap-1 rounded-md bg-emerald-600 px-2 py-1 text-[11px] text-white"
                >
                  <Check className="h-3 w-3" /> 确认完成
                </button>
              )}
              {(selected.status === "failed" || selected.status === "paused_guardrail") && (
                <button
                  onClick={() =>
                    api
                      .retryTask(selected.task_id)
                      .then(() => {
                        toast.success("已重新入队续接");
                        onRefresh();
                      })
                      .catch((e) => toast.error(e.message))
                  }
                  className="inline-flex items-center gap-1 rounded-md bg-zinc-900 px-2 py-1 text-[11px] text-white dark:bg-zinc-100 dark:text-zinc-900"
                >
                  <RotateCcw className="h-3 w-3" /> 重试
                </button>
              )}
              {!["merged", "cancelled", "merging"].includes(selected.status) && (
                <button
                  onClick={() =>
                    api
                      .cancelTask(selected.task_id)
                      .then(() => {
                        toast.success("已取消并清理 Worktree");
                        onRefresh();
                      })
                      .catch((e) => toast.error(e.message))
                  }
                  className="inline-flex items-center gap-1 rounded-md border border-red-300 px-2 py-1 text-[11px] text-red-600 hover:bg-red-50 dark:border-red-900 dark:text-red-400"
                >
                  <Trash2 className="h-3 w-3" /> 取消
                </button>
              )}

              <div className="ml-auto flex rounded-md border border-zinc-200 p-0.5 text-[10px] dark:border-zinc-700">
                <button
                  onClick={() => setSubView("messages")}
                  className={cn(
                    "rounded px-1.5 py-0.5",
                    subView === "messages" && "bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-900"
                  )}
                >
                  消息流
                </button>
                <button
                  onClick={() => setSubView("stderr")}
                  className={cn(
                    "rounded px-1.5 py-0.5",
                    subView === "stderr" && "bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-900"
                  )}
                >
                  stderr ({effectiveLogs.length})
                </button>
              </div>
            </div>
          </div>

          {/* Content area */}
          {subView === "messages" ? (
            <MessageStream
              messages={messagesByChannel[selected.channel_id] ?? []}
              streamingText={streamingByChannel[selected.channel_id]?.text}
              streamingThought={streamingByChannel[selected.channel_id]?.thought}
              emptyHint="暂无 Worker 输出记录"
            />
          ) : (
            <div className="flex-1 overflow-auto bg-zinc-950 p-3 font-mono text-[11px] text-zinc-200">
              {effectiveLogs.length === 0 ? (
                <div className="text-zinc-500">暂无 stderr 日志输出。</div>
              ) : (
                effectiveLogs.map((entry, idx) => (
                  <div key={idx} className="whitespace-pre-wrap break-all leading-relaxed">
                    <span className="mr-2 text-zinc-600">
                      {new Date(entry.ts).toLocaleTimeString()}
                    </span>
                    {entry.line}
                  </div>
                ))
              )}
            </div>
          )}

          {/* Direct human intervention input */}
          {!["merged", "cancelled"].includes(selected.status) && (
            <div className="flex shrink-0 gap-1.5 border-t border-zinc-200 p-2 dark:border-zinc-800">
              <input
                value={interveneText}
                onChange={(e) => setInterveneText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") void sendIntervene();
                }}
                placeholder="直接向此 Worker 发指令（进入人工接管）..."
                className="flex-1 rounded-lg border border-zinc-300 bg-transparent px-2.5 py-1.5 text-xs outline-none dark:border-zinc-700"
              />
              <button
                onClick={() => void sendIntervene()}
                disabled={!interveneText.trim()}
                className="inline-flex items-center gap-1 rounded-lg bg-zinc-900 px-2.5 py-1.5 text-xs text-white disabled:opacity-40 dark:bg-zinc-100 dark:text-zinc-900"
              >
                <Send className="h-3 w-3" />
              </button>
            </div>
          )}
        </>
      )}
    </div>
  );
}
