import React, { useCallback, useEffect, useMemo, useState } from "react";
import { AlertTriangle, Check, CheckCircle2, GitMerge, MessageSquarePlus, RefreshCw, RotateCcw } from "lucide-react";
import { toast } from "sonner";
import { ApiError, api, type TreeProject, type TreeTask } from "../../lib/api.ts";
import { cn, statusColor, statusLabel } from "../../lib/utils.ts";

interface LineComment {
  lineIndex: number;
  lineText: string;
  note: string;
}

interface DiffPayload {
  baseSha: string;
  headSha: string;
  stat: string;
  diff: string;
  status?: string;
  mergedSha?: string | null;
  errorMessage?: string | null;
  branchName?: string;
}

export function DiffTab({
  project,
  task,
  onRefresh,
  onResolved,
}: {
  project: TreeProject | null;
  task: TreeTask | null;
  onRefresh: () => void;
  onResolved?: () => void;
}) {
  const [data, setData] = useState<DiffPayload | null>(null);
  const [loading, setLoading] = useState(false);
  const [comments, setComments] = useState<LineComment[]>([]);
  const [activeLine, setActiveLine] = useState<number | null>(null);
  const [draft, setDraft] = useState("");
  const [summaryFeedback, setSummaryFeedback] = useState("");
  const [rebasedNotice, setRebasedNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const taskId = task?.task_id ?? null;

  const reloadDiff = useCallback(async () => {
    if (!taskId) return;
    setLoading(true);
    try {
      const next = await api.taskDiff(taskId);
      setData(next);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "加载 Diff 失败");
    } finally {
      setLoading(false);
    }
  }, [taskId]);

  useEffect(() => {
    setRebasedNotice(null);
    setComments([]);
    setActiveLine(null);
    setDraft("");
    setSummaryFeedback("");
    if (taskId) void reloadDiff();
    else setData(null);
  }, [taskId, reloadDiff]);

  useEffect(() => {
    if (task?.status && data?.status && task.status !== data.status) {
      void reloadDiff();
    }
  }, [task?.status, data?.status, reloadDiff]);

  const effectiveStatus = task?.status ?? data?.status;
  const lines = useMemo(() => (data?.diff ? data.diff.split("\n") : []), [data]);

  const addComment = (lineIndex: number, lineText: string) => {
    if (!draft.trim()) return;
    setComments((prev) => [...prev, { lineIndex, lineText, note: draft.trim() }]);
    setDraft("");
    setActiveLine(null);
  };

  const approve = async () => {
    if (!taskId) return;
    setBusy(true);
    try {
      const res = await api.approveTask(taskId);
      if (res.outcome === "merged") {
        toast.success(
          res.autoRebased
            ? `已自动 rebase 并合并清理 Worktree (${res.mergedSha?.slice(0, 7)})`
            : `已合并并清理 Worktree (${res.mergedSha?.slice(0, 7)})`
        );
        onRefresh();
        onResolved?.();
      } else if (res.outcome === "rebased_needs_rereview") {
        setRebasedNotice(
          res.overlappingFiles?.length
            ? `涉及重叠文件（${res.overlappingFiles.join(", ")}），已自动 rebase，请复审后再合并`
            : res.reason === "checks_failed"
              ? "自动 rebase 后检查未通过，请复审 Diff 或带批注退回"
              : "集成分支基线已推进，已自动 rebase，请复审后再合并"
        );
        await reloadDiff();
        onRefresh();
      } else {
        toast.error("出现合并冲突，已退回 Subagent");
        onRefresh();
      }
    } catch (err) {
      if (err instanceof ApiError && err.code === "ALREADY_MERGED") {
        toast.info("该任务已合并");
        onRefresh();
        return;
      }
      toast.error(err instanceof Error ? err.message : "批准失败");
    } finally {
      setBusy(false);
    }
  };

  const reject = async () => {
    if (!taskId) return;
    const parts: string[] = [];
    if (summaryFeedback.trim()) parts.push(summaryFeedback.trim());
    for (const c of comments) {
      parts.push(`L${c.lineIndex + 1} (\`${c.lineText.slice(0, 80)}\`): ${c.note}`);
    }
    const feedback = parts.join("\n\n");
    if (!feedback) {
      toast.warning("请先填写退回说明或添加行级批注");
      return;
    }
    setBusy(true);
    try {
      await api.rejectTask(taskId, feedback);
      toast.success("已带批注退回 Subagent");
      onRefresh();
      onResolved?.();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "退回失败");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex h-full min-h-0 flex-col">
      {/* Persistent Merge Bar */}
      <div className="shrink-0 space-y-2 border-b border-zinc-200 bg-zinc-50/70 px-3 py-2.5 dark:border-zinc-800 dark:bg-zinc-900/60">
        {project && (
          <div className="flex items-center justify-between gap-2 text-[11px]">
            <span className="truncate font-mono text-zinc-500">
              {project.integration_branch}
            </span>
            <div className="flex shrink-0 gap-1">
              <button
                onClick={() =>
                  api
                    .syncUpstream(project.project_id)
                    .then((r) => {
                      toast.success(`同步结果: ${r.outcome}`);
                      onRefresh();
                    })
                    .catch((e) => toast.error(e.message))
                }
                className="inline-flex items-center gap-1 rounded border border-zinc-300 bg-white px-2 py-0.5 text-[10px] hover:bg-zinc-100 dark:border-zinc-700 dark:bg-zinc-900"
              >
                <RefreshCw className="h-2.5 w-2.5" /> Sync
              </button>
              <button
                onClick={() =>
                  api
                    .promoteProject(project.project_id, "pr")
                    .then(() => {
                      toast.success("已发起 Promote PR");
                      onRefresh();
                    })
                    .catch((e) => toast.error(e.message))
                }
                className="inline-flex items-center gap-1 rounded bg-emerald-600 px-2 py-0.5 text-[10px] text-white"
              >
                <GitMerge className="h-2.5 w-2.5" /> Promote PR
              </button>
            </div>
          </div>
        )}

        {task && (
          <div className="flex items-center justify-between gap-2">
            <div className="min-w-0">
              <div className="flex items-center gap-1.5">
                <span className="truncate text-xs font-semibold">{task.slug}</span>
                {effectiveStatus && (
                  <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-zinc-200/70 px-1.5 py-0.5 text-[10px] dark:bg-zinc-800">
                    <span className={cn("h-1.5 w-1.5 rounded-full", statusColor(effectiveStatus))} />
                    {statusLabel(effectiveStatus)}
                  </span>
                )}
              </div>
              {data && (data.baseSha || data.headSha) && (
                <div className="font-mono text-[10px] text-zinc-500">
                  {data.baseSha.slice(0, 7)}..{data.headSha.slice(0, 7)}
                </div>
              )}
            </div>
            <button
              onClick={() => void reloadDiff()}
              className="rounded border border-zinc-200 bg-white px-2 py-0.5 text-[10px] hover:bg-zinc-100 dark:border-zinc-700 dark:bg-zinc-900"
            >
              刷新
            </button>
          </div>
        )}
      </div>

      {rebasedNotice && (
        <div className="mx-3 mt-2 flex items-start gap-2 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-900 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-200">
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span>{rebasedNotice}</span>
        </div>
      )}

      {/* Diff viewer */}
      <div className="flex-1 overflow-auto p-3">
        {!task ? (
          <p className="py-8 text-center text-xs text-zinc-500">
            在 Workers 列表或 Needs you 中选择一个任务以审阅 Diff。
          </p>
        ) : loading ? (
          <p className="text-xs text-zinc-500">加载真实 git diff...</p>
        ) : !data?.diff ? (
          <p className="text-xs text-zinc-500">当前无代码改动（空 Diff）。</p>
        ) : (
          <div className="overflow-x-auto rounded-lg border border-zinc-200 font-mono text-[11px] dark:border-zinc-800">
            {lines.map((line, i) => {
              const isAdd = line.startsWith("+") && !line.startsWith("+++");
              const isDel = line.startsWith("-") && !line.startsWith("---");
              const isHdr = line.startsWith("diff --git") || line.startsWith("@@");
              const lineNotes = comments.filter((c) => c.lineIndex === i);
              return (
                <div key={i}>
                  <div
                    onClick={() => setActiveLine(activeLine === i ? null : i)}
                    className={cn(
                      "group flex cursor-pointer px-2 py-0.5 hover:bg-zinc-100 dark:hover:bg-zinc-800/60",
                      isAdd && "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300",
                      isDel && "bg-red-500/10 text-red-700 dark:text-red-300",
                      isHdr && "bg-zinc-100 font-semibold text-zinc-600 dark:bg-zinc-800 dark:text-zinc-300"
                    )}
                  >
                    <span className="w-7 shrink-0 select-none pr-2 text-right text-zinc-400 tabular-nums">
                      {i + 1}
                    </span>
                    <span className="whitespace-pre flex-1">{line}</span>
                    <MessageSquarePlus className="h-3 w-3 shrink-0 opacity-0 group-hover:opacity-60" />
                  </div>
                  {lineNotes.map((n, ni) => (
                    <div
                      key={ni}
                      className="border-y border-amber-200 bg-amber-50 px-9 py-1 font-sans text-[11px] text-amber-900 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-200"
                    >
                      批注：{n.note}
                    </div>
                  ))}
                  {activeLine === i && (
                    <div className="flex gap-1.5 border-y border-zinc-200 bg-zinc-50 px-9 py-1.5 font-sans dark:border-zinc-700 dark:bg-zinc-800/50">
                      <input
                        value={draft}
                        onChange={(e) => setDraft(e.target.value)}
                        onKeyDown={(e) => e.key === "Enter" && addComment(i, line)}
                        placeholder="添加行级批注..."
                        className="flex-1 rounded border border-zinc-300 bg-white px-2 py-1 text-xs dark:border-zinc-600 dark:bg-zinc-900"
                        autoFocus
                      />
                      <button
                        onClick={() => addComment(i, line)}
                        className="rounded bg-zinc-900 px-2 py-1 text-xs text-white dark:bg-zinc-100 dark:text-zinc-900"
                      >
                        添加
                      </button>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Footer actions */}
      {task && (
        <div className="shrink-0 border-t border-zinc-200 p-3 dark:border-zinc-800">
          {effectiveStatus === "merged" ? (
            <div className="flex items-center gap-1.5 rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs font-medium text-emerald-800 dark:border-emerald-900 dark:bg-emerald-950/40 dark:text-emerald-200">
              <CheckCircle2 className="h-4 w-4 shrink-0" />
              已合并并清理 Worktree{data?.mergedSha ? ` (${data.mergedSha.slice(0, 7)})` : ""}
            </div>
          ) : effectiveStatus === "waiting_review" || effectiveStatus === "merge_conflict" ? (
            <div className="space-y-2">
              <textarea
                value={summaryFeedback}
                onChange={(e) => setSummaryFeedback(e.target.value)}
                placeholder={`整体批注（已挂 ${comments.length} 条行级批注）`}
                rows={2}
                className="w-full rounded-lg border border-zinc-300 bg-transparent px-2.5 py-1.5 text-xs outline-none dark:border-zinc-700"
              />
              <div className="flex gap-2">
                {effectiveStatus === "waiting_review" && (
                  <button
                    disabled={busy}
                    onClick={() => void approve()}
                    className="flex flex-1 items-center justify-center gap-1 rounded-lg bg-emerald-600 py-2 text-xs font-medium text-white hover:bg-emerald-700 disabled:opacity-50"
                  >
                    <Check className="h-3.5 w-3.5" /> {rebasedNotice ? "复审并合并" : "合并并清理"}
                  </button>
                )}
                <button
                  disabled={busy}
                  onClick={() => void reject()}
                  className="flex flex-1 items-center justify-center gap-1 rounded-lg border border-zinc-300 py-2 text-xs font-medium hover:bg-zinc-100 disabled:opacity-50 dark:border-zinc-700 dark:hover:bg-zinc-800"
                >
                  <RotateCcw className="h-3.5 w-3.5" /> 带批注退回
                </button>
              </div>
            </div>
          ) : (
            <div className="rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-2 text-xs text-zinc-600 dark:border-zinc-800 dark:bg-zinc-800/50 dark:text-zinc-300">
              当前状态：{effectiveStatus ? statusLabel(effectiveStatus) : "未知"}，暂不可合并
            </div>
          )}
        </div>
      )}
    </div>
  );
}
