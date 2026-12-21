import React, { useEffect, useMemo, useState } from "react";
import { Check, MessageSquarePlus, RotateCcw, X } from "lucide-react";
import { toast } from "sonner";
import { api } from "../lib/api.ts";
import { cn } from "../lib/utils.ts";

export interface DiffReviewDrawerProps {
  taskId: string;
  taskSlug?: string;
  onClose: () => void;
  onResolved: () => void;
}

interface LineComment {
  lineIndex: number;
  lineText: string;
  note: string;
}

/**
 * Plannotator-compatible Diff Review Drawer (v5.4 §8.2):
 * Fetches real `git diff base_sha..head_sha` from Hub and supports line-level annotations
 * packed back into structured reject feedback.
 */
export function DiffReviewDrawer({ taskId, taskSlug, onClose, onResolved }: DiffReviewDrawerProps) {
  const [data, setData] = useState<{ baseSha: string; headSha: string; stat: string; diff: string } | null>(null);
  const [loading, setLoading] = useState(true);
  const [comments, setComments] = useState<LineComment[]>([]);
  const [activeLine, setActiveLine] = useState<number | null>(null);
  const [draft, setDraft] = useState("");
  const [summaryFeedback, setSummaryFeedback] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setLoading(true);
    api
      .taskDiff(taskId)
      .then(setData)
      .catch((err) => toast.error(err.message))
      .finally(() => setLoading(false));
  }, [taskId]);

  const lines = useMemo(() => (data?.diff ? data.diff.split("\n") : []), [data]);

  const addComment = (lineIndex: number, lineText: string) => {
    if (!draft.trim()) return;
    setComments((prev) => [...prev, { lineIndex, lineText, note: draft.trim() }]);
    setDraft("");
    setActiveLine(null);
  };

  const approve = async () => {
    setBusy(true);
    try {
      const res = await api.approveTask(taskId);
      if (res.outcome === "merged") {
        toast.success(`已合并到集成分支 (${res.mergedSha?.slice(0, 7)})`);
      } else if (res.outcome === "rebased_needs_rereview") {
        toast.info("基线已变化并完成 rebase，请复审后再合并");
      } else {
        toast.error("出现合并冲突，已退回 Subagent");
      }
      onResolved();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "批准失败");
    } finally {
      setBusy(false);
    }
  };

  const reject = async () => {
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
      onResolved();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "退回失败");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex h-full flex-col border-l border-zinc-200 bg-white dark:border-zinc-800 dark:bg-zinc-900">
      <div className="flex items-center justify-between border-b border-zinc-200 px-4 py-3 dark:border-zinc-800">
        <div>
          <h3 className="text-sm font-semibold">Diff 审阅 · {taskSlug ?? taskId}</h3>
          {data && (
            <p className="font-mono text-[11px] text-zinc-500">
              {data.baseSha.slice(0, 7)}..{data.headSha.slice(0, 7)}
            </p>
          )}
        </div>
        <button onClick={onClose} className="rounded p-1 hover:bg-zinc-100 dark:hover:bg-zinc-800">
          <X className="h-4 w-4" />
        </button>
      </div>

      <div className="flex-1 overflow-auto p-3">
        {loading ? (
          <p className="text-xs text-zinc-500">加载真实 git diff...</p>
        ) : !data?.diff ? (
          <p className="text-xs text-zinc-500">当前无代码改动（空 Diff）。</p>
        ) : (
          <div className="overflow-x-auto rounded-lg border border-zinc-200 font-mono text-xs dark:border-zinc-800">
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
                    <span className="w-8 shrink-0 select-none text-right pr-2 text-zinc-400 tabular-nums">{i + 1}</span>
                    <span className="whitespace-pre flex-1">{line}</span>
                    <MessageSquarePlus className="h-3.5 w-3.5 shrink-0 opacity-0 group-hover:opacity-60" />
                  </div>
                  {lineNotes.map((n, ni) => (
                    <div key={ni} className="border-y border-amber-200 bg-amber-50 px-10 py-1 font-sans text-xs text-amber-900 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-200">
                      批注：{n.note}
                    </div>
                  ))}
                  {activeLine === i && (
                    <div className="flex gap-2 border-y border-zinc-200 bg-zinc-50 px-10 py-2 font-sans dark:border-zinc-700 dark:bg-zinc-800/50">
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
                        className="rounded bg-zinc-900 px-2.5 py-1 text-xs text-white dark:bg-zinc-100 dark:text-zinc-900"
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

      <div className="border-t border-zinc-200 p-3 space-y-2 dark:border-zinc-800">
        <textarea
          value={summaryFeedback}
          onChange={(e) => setSummaryFeedback(e.target.value)}
          placeholder={`整体批注（已挂 ${comments.length} 条行级批注）`}
          rows={2}
          className="w-full rounded-lg border border-zinc-300 bg-transparent px-2.5 py-1.5 text-xs outline-none dark:border-zinc-700"
        />
        <div className="flex gap-2">
          <button
            disabled={busy}
            onClick={approve}
            className="flex flex-1 items-center justify-center gap-1.5 rounded-lg bg-emerald-600 py-2 text-xs font-medium text-white hover:bg-emerald-700 disabled:opacity-50"
          >
            <Check className="h-3.5 w-3.5" /> 批准合并
          </button>
          <button
            disabled={busy}
            onClick={reject}
            className="flex flex-1 items-center justify-center gap-1.5 rounded-lg border border-zinc-300 py-2 text-xs font-medium hover:bg-zinc-100 disabled:opacity-50 dark:border-zinc-700 dark:hover:bg-zinc-800"
          >
            <RotateCcw className="h-3.5 w-3.5" /> 带批注退回
          </button>
        </div>
      </div>
    </div>
  );
}
