import { clsx, type ClassValue } from "clsx";
import { twMerge } from "tailwind-merge";

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

export function statusColor(status: string): string {
  switch (status) {
    case "merged":
    case "approved":
    case "resolved":
    case "online":
    case "ready":
      return "bg-emerald-500";
    case "running":
    case "preparing":
    case "merging":
    case "busy":
    case "in_progress":
      return "bg-blue-500";
    case "waiting_review":
    case "human_active":
    case "paused_guardrail":
    case "pending":
    case "queued":
      return "bg-amber-500";
    case "failed":
    case "merge_conflict":
    case "timed_out":
    case "error":
    case "missing":
      return "bg-red-500";
    default:
      return "bg-zinc-400";
  }
}

export function statusLabel(status: string): string {
  const map: Record<string, string> = {
    queued: "排队中",
    preparing: "准备中",
    running: "运行中",
    paused_offline: "离线排队",
    paused_guardrail: "护栏暂停",
    human_active: "人工接管",
    waiting_review: "待审阅",
    merging: "合并中",
    merge_conflict: "合并冲突",
    merged: "已合并",
    cancelling: "取消中",
    cancelled: "已取消",
    failed: "失败",
    idle: "空闲",
    busy: "思考中",
    ready: "就绪",
    missing: "未安装",
    error: "异常",
    unknown: "未探测",
  };
  return map[status] ?? status;
}

export function isTerminalTaskStatus(status: string): boolean {
  return status === "merged" || status === "cancelled";
}
