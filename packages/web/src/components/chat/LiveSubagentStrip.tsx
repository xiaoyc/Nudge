import React from "react";
import type { TreeTask } from "../../lib/api.ts";
import { cn, isTerminalTaskStatus, statusColor, statusLabel } from "../../lib/utils.ts";

export function LiveSubagentStrip({
  tasks,
  activeTaskId,
  onSelectTask,
}: {
  tasks: TreeTask[];
  activeTaskId: string | null;
  onSelectTask: (taskId: string) => void;
}) {
  const live = tasks.filter((t) => !isTerminalTaskStatus(t.status));
  if (live.length === 0) return null;

  return (
    <div className="border-t border-zinc-200 bg-zinc-50/90 px-3 py-1.5 dark:border-zinc-800 dark:bg-zinc-900/70">
      <div className="mx-auto flex max-w-3xl items-center gap-1.5 overflow-x-auto">
        <span className="shrink-0 text-[10px] font-medium text-zinc-500">
          Workers ({live.length})
        </span>
        {live.map((t) => (
          <button
            key={t.task_id}
            onClick={() => onSelectTask(t.task_id)}
            className={cn(
              "inline-flex shrink-0 items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[11px] transition",
              activeTaskId === t.task_id
                ? "border-zinc-900 bg-zinc-900 text-white dark:border-zinc-100 dark:bg-zinc-100 dark:text-zinc-900"
                : "border-zinc-200 bg-white text-zinc-700 hover:bg-zinc-100 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-300 dark:hover:bg-zinc-800"
            )}
          >
            <span className={cn("h-1.5 w-1.5 rounded-full", statusColor(t.status))} />
            <span className="max-w-[120px] truncate font-medium">{t.slug}</span>
            {t.provider_id && <span className="opacity-65">{t.provider_id}</span>}
            <span className="opacity-70">{statusLabel(t.status)}</span>
          </button>
        ))}
      </div>
    </div>
  );
}
