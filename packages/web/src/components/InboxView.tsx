import React from "react";
import { Check, Eye, RotateCcw, ShieldAlert } from "lucide-react";
import { toast } from "sonner";
import { ApiError, api, type InboxItem } from "../lib/api.ts";

const LABELS: Record<string, string> = {
  review: "代码审阅",
  merge_conflict: "合并冲突",
  permission: "权限请求",
  human_confirm: "待确认完成",
  task_stalled: "静默卡死",
  task_guardrail: "死循环护栏",
  task_failed: "任务失败",
  dead_letter: "队列死信",
  ticket_timeout: "工单超时",
  memory_review: "记忆 /review",
  skill_review: "Skill 审核",
  machine_offline: "节点离线",
  integration_alert: "集成分支异常",
};

export function InboxView({
  items,
  onOpenDiff,
  onTaskMerged,
  onRefresh,
}: {
  items: InboxItem[];
  onOpenDiff: (taskId: string, slug?: string) => void;
  onTaskMerged?: (taskId: string) => void;
  onRefresh: () => void;
}) {
  const act = async (fn: () => Promise<unknown>, okMsg: string) => {
    try {
      await fn();
      toast.success(okMsg);
      onRefresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "操作失败");
    }
  };

  const approveFromInbox = async (taskId: string, slug?: string) => {
    try {
      const res = await api.approveTask(taskId);
      if (res.outcome === "merged") {
        toast.success(
          res.autoRebased
            ? `已自动 rebase 到最新基线并合并 (${res.mergedSha?.slice(0, 7)})`
            : `已合并到集成分支 (${res.mergedSha?.slice(0, 7)})`
        );
        onTaskMerged?.(taskId);
        onRefresh();
      } else if (res.outcome === "rebased_needs_rereview") {
        if (res.overlappingFiles?.length) {
          toast.info(
            `基线涉及重叠文件（${res.overlappingFiles.slice(0, 2).join(", ")}），已自动 rebase，请复审 Diff 后再合并`
          );
        } else if (res.reason === "checks_failed") {
          toast.warning("自动 rebase 后检查未通过，请查看 Diff 复审或退回");
        } else {
          toast.info("基线已变化并自动 rebase，请复审 Diff 后再次合并");
        }
        onRefresh();
        onOpenDiff(taskId, slug);
      } else {
        toast.error("出现合并冲突，已退回 Subagent");
        onRefresh();
      }
    } catch (err) {
      if (err instanceof ApiError && err.code === "ALREADY_MERGED") {
        toast.info("该任务已合并");
        onTaskMerged?.(taskId);
        onRefresh();
        return;
      }
      toast.error(err instanceof Error ? err.message : "操作失败");
    }
  };

  if (items.length === 0) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center p-8 text-center">
        <Check className="mb-2 h-8 w-8 text-emerald-500" />
        <p className="text-sm font-medium">Decision Inbox 已清空</p>
        <p className="text-xs text-zinc-500">当前没有需要拍板的代码审阅、权限或告警事项</p>
      </div>
    );
  }

  return (
    <div className="flex-1 overflow-auto p-4 md:p-6">
      <div className="mx-auto max-w-3xl space-y-3">
        <h2 className="text-base font-semibold">Decision Inbox ({items.length})</h2>
        {items.map((it) => {
          const taskId = it.detail?.task_id ?? it.ref_id.split(/[#@]/)[0];
          const slug = it.detail?.slug;
          return (
            <div
              key={`${it.item_type}:${it.ref_id}`}
              className="rounded-xl border border-zinc-200 bg-white p-4 dark:border-zinc-800 dark:bg-zinc-900"
            >
              <div className="flex items-start justify-between gap-3">
                <div>
                  <div className="flex items-center gap-2">
                    <span className="rounded bg-zinc-100 px-2 py-0.5 text-[11px] font-medium dark:bg-zinc-800">
                      {LABELS[it.item_type] ?? it.item_type}
                    </span>
                    <span className="font-mono text-xs text-zinc-500">{it.ref_id}</span>
                  </div>
                  {slug && <p className="mt-1 text-sm font-medium">{slug}</p>}
                  {it.detail?.tool_name && (
                    <p className="mt-1 flex items-center gap-1 text-sm font-medium text-amber-600">
                      <ShieldAlert className="h-4 w-4" /> {it.detail.tool_name}
                    </p>
                  )}
                  {it.detail?.error_message && (
                    <p className="mt-1 text-xs text-red-500">{it.detail.error_message}</p>
                  )}
                </div>
                <span className="shrink-0 text-[11px] text-zinc-400 tabular-nums">
                  {new Date(it.waiting_since).toLocaleTimeString()}
                </span>
              </div>

              <div className="mt-3 flex flex-wrap gap-2">
                {(it.item_type === "review" || it.item_type === "merge_conflict") && (
                  <>
                    <button
                      onClick={() => onOpenDiff(taskId, slug)}
                      className="flex items-center gap-1 rounded-lg bg-zinc-900 px-3 py-1.5 text-xs text-white dark:bg-zinc-100 dark:text-zinc-900"
                    >
                      <Eye className="h-3.5 w-3.5" /> 审阅 Diff
                    </button>
                    {it.item_type === "review" && (
                      <button
                        onClick={() => void approveFromInbox(taskId, slug)}
                        className="rounded-lg bg-emerald-600 px-3 py-1.5 text-xs text-white"
                      >
                        批准合并
                      </button>
                    )}
                  </>
                )}
                {it.item_type === "permission" && (
                  <>
                    <button
                      onClick={() => act(() => api.decidePermission(it.ref_id, "allow"), "已放行")}
                      className="rounded-lg bg-emerald-600 px-3 py-1.5 text-xs text-white"
                    >
                      放行
                    </button>
                    <button
                      onClick={() => act(() => api.decidePermission(it.ref_id, "deny"), "已拒绝")}
                      className="rounded-lg bg-red-600 px-3 py-1.5 text-xs text-white"
                    >
                      拒绝
                    </button>
                  </>
                )}
                {it.item_type === "human_confirm" && (
                  <button
                    onClick={() => act(() => api.confirmHuman(taskId), "已转入待审阅")}
                    className="rounded-lg bg-zinc-900 px-3 py-1.5 text-xs text-white dark:bg-zinc-100 dark:text-zinc-900"
                  >
                    确认完成
                  </button>
                )}
                {(it.item_type === "task_failed" || it.item_type === "task_guardrail") && (
                  <button
                    onClick={() => act(() => api.retryTask(taskId), "已重新入队续接")}
                    className="flex items-center gap-1 rounded-lg bg-zinc-900 px-3 py-1.5 text-xs text-white dark:bg-zinc-100 dark:text-zinc-900"
                  >
                    <RotateCcw className="h-3.5 w-3.5" /> 重试/续接
                  </button>
                )}
                {it.item_type === "memory_review" && (
                  <>
                    <button
                      onClick={() => act(() => api.approveProposal(it.ref_id), "记忆提案已批准")}
                      className="rounded-lg bg-emerald-600 px-3 py-1.5 text-xs text-white"
                    >
                      批准写入
                    </button>
                    <button
                      onClick={() => act(() => api.rejectProposal(it.ref_id), "记忆提案已驳回")}
                      className="rounded-lg border border-zinc-300 px-3 py-1.5 text-xs dark:border-zinc-700"
                    >
                      驳回
                    </button>
                  </>
                )}
                {it.item_type === "integration_alert" ? (
                  <>
                    <button
                      onClick={() => act(() => api.resolveAlert(it.ref_id.split("@")[0]!, "accept"), "已接受为新 tip")}
                      className="rounded-lg bg-amber-600 px-3 py-1.5 text-xs text-white"
                    >
                      接受为新 tip
                    </button>
                    <button
                      onClick={() => act(() => api.resolveAlert(it.ref_id.split("@")[0]!, "reset"), "已回滚到账本 tip")}
                      className="rounded-lg border border-zinc-300 px-3 py-1.5 text-xs dark:border-zinc-700"
                    >
                      回滚
                    </button>
                  </>
                ) : (
                  <button
                    onClick={() => act(() => api.ackInbox(it.item_type, it.ref_id), "已归档")}
                    className="rounded-lg border border-zinc-300 px-3 py-1.5 text-xs text-zinc-600 dark:border-zinc-700 dark:text-zinc-300"
                  >
                    知悉
                  </button>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
