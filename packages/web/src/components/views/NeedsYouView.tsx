import React from "react";
import { AlertTriangle, Check, Eye, FileText, RotateCcw, ShieldAlert, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { ApiError, api, type InboxItem, type MemoryProposalChangeDetail } from "../../lib/api.ts";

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
  memory_review: "记忆提案",
  skill_review: "Skill 审核",
  machine_offline: "节点离线",
  integration_alert: "集成分支异常",
};

const MEMORY_ACTION_LABELS: Record<string, string> = {
  update_memory: "更新记忆",
  upsert_topic: "新增/更新专题",
  archive_compact: "归档压缩",
};

const ACKABLE_TYPES = new Set([
  "task_stalled",
  "task_guardrail",
  "task_failed",
  "dead_letter",
  "ticket_timeout",
  "machine_offline",
]);

export function NeedsYouView({
  items,
  onOpenDiff,
  onRefresh,
}: {
  items: InboxItem[];
  onOpenDiff: (taskId: string) => void;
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

  const approveMemoryFromInbox = async (proposalId: string) => {
    try {
      const res = await api.approveProposal(proposalId);
      if (res.outcome === "approved") {
        toast.success("记忆提案已批准并写入");
      } else {
        toast.error(res.message ?? `提案未写入 (${res.outcome})`);
      }
      onRefresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "操作失败");
    }
  };

  const approveFromInbox = async (taskId: string) => {
    try {
      const res = await api.approveTask(taskId);
      if (res.outcome === "merged") {
        toast.success(
          res.autoRebased
            ? `已自动 rebase 并合并清理 (${res.mergedSha?.slice(0, 7)})`
            : `已合并并清理 Worktree (${res.mergedSha?.slice(0, 7)})`
        );
        onRefresh();
      } else if (res.outcome === "rebased_needs_rereview") {
        toast.info("基线已变化并自动 rebase，请复审 Diff 后再次合并");
        onRefresh();
        onOpenDiff(taskId);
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
      toast.error(err instanceof Error ? err.message : "操作失败");
    }
  };

  if (items.length === 0) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center p-8 text-center">
        <Check className="mb-2 h-8 w-8 text-emerald-500" />
        <p className="text-sm font-medium">Needs you 已清空</p>
        <p className="text-xs text-zinc-500">当前没有需要拍板的审阅、权限、提案或告警事项</p>
      </div>
    );
  }

  return (
    <div className="flex-1 overflow-auto p-4 md:p-6">
      <div className="mx-auto max-w-3xl space-y-3">
        <h2 className="text-base font-semibold">Needs you ({items.length})</h2>
        {items.map((it) => {
          const taskId = it.detail?.task_id ?? it.ref_id.split(/[#@]/)[0];
          const slug = it.detail?.slug;
          const canAck = ACKABLE_TYPES.has(it.item_type);
          const worktreeMissing = Boolean(it.detail?.worktree_missing);
          const showWorktreeWarning =
            worktreeMissing &&
            (it.item_type === "human_confirm" ||
              it.item_type === "review" ||
              it.item_type === "merge_conflict");
          const memoryChanges: MemoryProposalChangeDetail[] =
            it.item_type === "memory_review" && Array.isArray(it.detail?.changes)
              ? it.detail.changes
              : [];
          const skillSep = it.ref_id.lastIndexOf("@");
          const skillId = it.detail?.skill_id ?? (skillSep > 0 ? it.ref_id.slice(0, skillSep) : it.ref_id);
          const skillVersion = it.detail?.version ?? (skillSep > 0 ? it.ref_id.slice(skillSep + 1) : "");
          return (
            <div
              key={`${it.item_type}:${it.ref_id}`}
              className="rounded-xl border border-zinc-200 bg-white p-4 dark:border-zinc-800 dark:bg-zinc-900"
            >
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="rounded bg-zinc-100 px-2 py-0.5 text-[11px] font-medium dark:bg-zinc-800">
                      {LABELS[it.item_type] ?? it.item_type}
                    </span>
                    <span className="font-mono text-xs text-zinc-500">{it.ref_id}</span>
                    {it.item_type === "memory_review" && it.detail?.action_type && (
                      <span className="rounded bg-blue-50 px-1.5 py-0.5 text-[10px] font-medium text-blue-700 dark:bg-blue-950/60 dark:text-blue-300">
                        {MEMORY_ACTION_LABELS[it.detail.action_type] ?? it.detail.action_type}
                      </span>
                    )}
                    {it.item_type === "memory_review" &&
                      (it.detail?.instance_name || it.detail?.bot_name) && (
                        <span className="text-[11px] text-zinc-500">
                          {it.detail.instance_name ?? `${it.detail.bot_name} · 全局`}
                        </span>
                      )}
                  </div>
                  {slug && <p className="mt-1 text-sm font-medium">{slug}</p>}
                  {it.item_type === "task_stalled" && it.detail?.tool_call_count !== undefined && (
                    <p className="mt-1 text-xs text-amber-600 dark:text-amber-400">
                      工具调用 {it.detail.tool_call_count} 次，静默告警于{" "}
                      {it.detail.stall_alert_at
                        ? new Date(it.detail.stall_alert_at).toLocaleTimeString()
                        : "未知时间"}
                    </p>
                  )}
                  {it.detail?.tool_name && (
                    <p className="mt-1 flex items-center gap-1 text-sm font-medium text-amber-600">
                      <ShieldAlert className="h-4 w-4 shrink-0" />
                      <span className="break-all">{it.detail.tool_name}</span>
                    </p>
                  )}
                  {it.detail?.error_message && (
                    <p className="mt-1 text-xs text-red-500">{it.detail.error_message}</p>
                  )}
                  {showWorktreeWarning && (
                    <div className="mt-2 flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 px-2.5 py-2 text-xs text-amber-800 dark:border-amber-900/60 dark:bg-amber-950/40 dark:text-amber-300">
                      <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                      <div className="min-w-0">
                        <p className="font-medium">Worktree 目录缺失，无法直接提交或合并</p>
                        <p className="mt-0.5 break-all font-mono text-[10px] opacity-80">
                          {it.detail?.worktree_path || "未绑定 worktree_path"} · 可选择重建 Worktree 并重试，或取消该任务
                        </p>
                      </div>
                    </div>
                  )}

                  {it.item_type === "memory_review" && (
                    <div className="mt-2 space-y-2">
                      {memoryChanges.length > 0 && (
                        <div className="flex flex-wrap gap-1.5">
                          {memoryChanges.map((ch, idx) => (
                            <span
                              key={`${ch.target_scope}:${ch.target_path}:${idx}`}
                              className="inline-flex max-w-full items-center gap-1 rounded-md border border-zinc-200 bg-zinc-50 px-2 py-0.5 font-mono text-[11px] text-zinc-700 dark:border-zinc-700 dark:bg-zinc-800/70 dark:text-zinc-200"
                            >
                              <FileText className="h-3 w-3 shrink-0 text-zinc-400" />
                              <span className="text-zinc-400">[{ch.target_scope}]</span>
                              <span className="truncate">{ch.target_path}</span>
                              <span className="text-zinc-400">
                                {ch.base_version === null
                                  ? "新增 → v1"
                                  : `v${ch.base_version} → v${ch.base_version + 1}`}
                              </span>
                            </span>
                          ))}
                        </div>
                      )}
                      {it.detail?.diff_preview && (
                        <pre className="max-h-48 overflow-auto whitespace-pre-wrap rounded-lg border border-zinc-200 bg-zinc-50 p-2.5 font-mono text-[11px] leading-relaxed text-zinc-700 dark:border-zinc-800 dark:bg-zinc-950 dark:text-zinc-300">
                          {it.detail.diff_preview}
                        </pre>
                      )}
                      {memoryChanges.length > 0 && (
                        <details className="rounded-lg border border-zinc-200/80 px-2.5 py-1.5 text-[11px] dark:border-zinc-800">
                          <summary className="cursor-pointer select-none text-zinc-500 hover:text-zinc-700 dark:hover:text-zinc-300">
                            查看拟写入全文（{memoryChanges.length} 个文档）
                          </summary>
                          <div className="mt-2 space-y-2">
                            {memoryChanges.map((ch, idx) => (
                              <div key={`full:${ch.target_scope}:${ch.target_path}:${idx}`}>
                                <div className="mb-1 flex flex-wrap items-center gap-1.5 font-mono text-[10px] text-zinc-500">
                                  <span>
                                    [{ch.target_scope}] {ch.target_path}
                                  </span>
                                  {ch.title && ch.title !== ch.target_path && (
                                    <span className="font-sans">· {ch.title}</span>
                                  )}
                                </div>
                                <pre className="max-h-56 overflow-auto whitespace-pre-wrap rounded bg-zinc-50 p-2 font-mono text-[11px] text-zinc-700 dark:bg-zinc-950 dark:text-zinc-300">
                                  {ch.proposed_body}
                                </pre>
                              </div>
                            ))}
                          </div>
                        </details>
                      )}
                    </div>
                  )}

                  {it.item_type === "skill_review" && it.detail && (
                    <div className="mt-2 space-y-1.5">
                      <p className="text-sm font-medium">{it.detail.name}</p>
                      {it.detail.description && (
                        <p className="text-xs text-zinc-600 dark:text-zinc-400">
                          {it.detail.description}
                        </p>
                      )}
                      <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 font-mono text-[10px] text-zinc-500">
                        <span>来源：{it.detail.source_type}</span>
                        {it.detail.content_hash && (
                          <span>sha256: {String(it.detail.content_hash).slice(0, 16)}…</span>
                        )}
                      </div>
                      {it.detail.source_url && (
                        <p className="break-all font-mono text-[10px] text-zinc-400">
                          {it.detail.source_url}
                        </p>
                      )}
                      {it.detail.skill_md_preview && (
                        <details className="rounded-lg border border-zinc-200/80 px-2.5 py-1.5 text-[11px] dark:border-zinc-800">
                          <summary className="cursor-pointer select-none text-zinc-500 hover:text-zinc-700 dark:hover:text-zinc-300">
                            预览 SKILL.md
                          </summary>
                          <pre className="mt-2 max-h-56 overflow-auto whitespace-pre-wrap rounded bg-zinc-50 p-2 font-mono text-[11px] text-zinc-700 dark:bg-zinc-950 dark:text-zinc-300">
                            {it.detail.skill_md_preview}
                          </pre>
                        </details>
                      )}
                    </div>
                  )}

                  {it.item_type === "dead_letter" && it.detail && (
                    <div className="mt-1 space-y-0.5 text-xs">
                      <p className="font-mono text-zinc-700 dark:text-zinc-300">
                        {it.detail.event_type}
                        {it.detail.target_machine_id ? ` → ${it.detail.target_machine_id}` : ""}
                        {` · 重试 ${it.detail.retry_count} 次`}
                      </p>
                      {it.detail.last_error && (
                        <p className="text-red-500">{it.detail.last_error}</p>
                      )}
                    </div>
                  )}

                  {it.item_type === "ticket_timeout" && it.detail && (
                    <div className="mt-1 space-y-0.5 text-xs">
                      <p className="font-medium">{it.detail.title}</p>
                      <p className="font-mono text-[11px] text-zinc-500">
                        {it.detail.from_instance_id} → {it.detail.to_instance_id}
                        {it.detail.blocking ? " · 阻塞" : ""}
                      </p>
                      {it.detail.details && (
                        <p className="line-clamp-3 text-zinc-600 dark:text-zinc-400">
                          {it.detail.details}
                        </p>
                      )}
                    </div>
                  )}

                  {it.item_type === "machine_offline" && it.detail && (
                    <p className="mt-1 font-mono text-xs text-zinc-500">
                      {it.detail.machine_id} · {it.detail.transport} · 最后心跳{" "}
                      {new Date(it.detail.last_seen_at).toLocaleString()}
                    </p>
                  )}

                  {it.item_type === "integration_alert" && it.detail && (
                    <div className="mt-1 space-y-0.5 text-xs">
                      <p className="font-medium">
                        {it.detail.display_name} ({it.detail.integration_branch})
                      </p>
                      <p className="text-amber-600 dark:text-amber-400">
                        {it.detail.integration_alert}
                      </p>
                    </div>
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
                      onClick={() => onOpenDiff(taskId)}
                      className="flex items-center gap-1 rounded-lg bg-zinc-900 px-3 py-1.5 text-xs text-white dark:bg-zinc-100 dark:text-zinc-900"
                    >
                      <Eye className="h-3.5 w-3.5" /> 审阅 Diff
                    </button>
                    {it.item_type === "review" && (
                      <button
                        disabled={worktreeMissing}
                        onClick={() => void approveFromInbox(taskId)}
                        className="rounded-lg bg-emerald-600 px-3 py-1.5 text-xs text-white disabled:cursor-not-allowed disabled:opacity-40"
                      >
                        合并并清理
                      </button>
                    )}
                    {worktreeMissing && (
                      <button
                        onClick={() =>
                          act(() => api.retryTask(taskId), "已重新入队准备 Worktree")
                        }
                        className="flex items-center gap-1 rounded-lg border border-amber-300 px-3 py-1.5 text-xs text-amber-700 hover:bg-amber-50 dark:border-amber-800 dark:text-amber-300 dark:hover:bg-amber-950/40"
                      >
                        <RotateCcw className="h-3.5 w-3.5" /> 重建 Worktree 并重试
                      </button>
                    )}
                    <button
                      onClick={() => act(() => api.cancelTask(taskId), "已取消任务")}
                      className="flex items-center gap-1 rounded-lg border border-red-300 px-3 py-1.5 text-xs text-red-600 hover:bg-red-50 dark:border-red-900 dark:text-red-400 dark:hover:bg-red-950/40"
                    >
                      <Trash2 className="h-3.5 w-3.5" /> 取消任务
                    </button>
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
                  <>
                    <button
                      disabled={worktreeMissing}
                      onClick={() => act(() => api.confirmHuman(taskId), "已转入待审阅")}
                      className="rounded-lg bg-zinc-900 px-3 py-1.5 text-xs text-white disabled:cursor-not-allowed disabled:opacity-40 dark:bg-zinc-100 dark:text-zinc-900"
                    >
                      确认完成
                    </button>
                    {worktreeMissing && (
                      <button
                        onClick={() =>
                          act(() => api.retryTask(taskId), "已重新入队准备 Worktree")
                        }
                        className="flex items-center gap-1 rounded-lg border border-amber-300 px-3 py-1.5 text-xs text-amber-700 hover:bg-amber-50 dark:border-amber-800 dark:text-amber-300 dark:hover:bg-amber-950/40"
                      >
                        <RotateCcw className="h-3.5 w-3.5" /> 重建 Worktree 并重试
                      </button>
                    )}
                    <button
                      onClick={() => act(() => api.cancelTask(taskId), "已取消任务")}
                      className="flex items-center gap-1 rounded-lg border border-red-300 px-3 py-1.5 text-xs text-red-600 hover:bg-red-50 dark:border-red-900 dark:text-red-400 dark:hover:bg-red-950/40"
                    >
                      <Trash2 className="h-3.5 w-3.5" /> 取消任务
                    </button>
                  </>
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
                      onClick={() => void approveMemoryFromInbox(it.ref_id)}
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
                {it.item_type === "skill_review" && (
                  <>
                    <button
                      onClick={() =>
                        act(
                          () => api.setSkillStatus(skillId, skillVersion, "approved"),
                          `Skill ${skillId}@${skillVersion} 已批准`
                        )
                      }
                      className="rounded-lg bg-emerald-600 px-3 py-1.5 text-xs text-white"
                    >
                      批准
                    </button>
                    <button
                      onClick={() =>
                        act(
                          () => api.setSkillStatus(skillId, skillVersion, "disabled"),
                          `Skill ${skillId}@${skillVersion} 已禁用`
                        )
                      }
                      className="rounded-lg border border-zinc-300 px-3 py-1.5 text-xs dark:border-zinc-700"
                    >
                      禁用
                    </button>
                  </>
                )}
                {it.item_type === "integration_alert" && (
                  <>
                    <button
                      onClick={() =>
                        act(() => api.resolveAlert(it.ref_id.split("@")[0]!, "accept"), "已接受为新 tip")
                      }
                      className="rounded-lg bg-amber-600 px-3 py-1.5 text-xs text-white"
                    >
                      接受为新 tip
                    </button>
                    <button
                      onClick={() =>
                        act(() => api.resolveAlert(it.ref_id.split("@")[0]!, "reset"), "已回滚到账本 tip")
                      }
                      className="rounded-lg border border-zinc-300 px-3 py-1.5 text-xs dark:border-zinc-700"
                    >
                      回滚
                    </button>
                  </>
                )}
                {canAck && (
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
