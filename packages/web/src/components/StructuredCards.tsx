import React, { useState } from "react";
import type { StructuredCard } from "@nudge/shared";
import { cn } from "../lib/utils.ts";

/**
 * 3 fixed shadcn-styled structured interaction cards (v5.4 §8.5.2, P1B-06).
 * Replaces heavy dynamic Google A2UI with ~90 lines of strict Zod-typed components.
 */
export function StructuredCardView({
  card,
  onSubmit,
}: {
  card: StructuredCard;
  onSubmit?: (text: string) => void;
}) {
  const [answers, setAnswers] = useState<Record<string, string>>({});

  if (card.cardType === "report_summary") {
    return (
      <div className="rounded-xl border border-zinc-200 bg-white p-3 dark:border-zinc-800 dark:bg-zinc-900">
        <div className="mb-2 flex items-center justify-between">
          <span className="text-xs font-semibold">{card.title}</span>
          <span
            className={cn(
              "rounded px-1.5 py-0.5 text-[10px] font-medium uppercase",
              card.status === "pass" && "bg-emerald-500/15 text-emerald-600",
              card.status === "warn" && "bg-amber-500/15 text-amber-600",
              card.status === "fail" && "bg-red-500/15 text-red-600"
            )}
          >
            {card.status}
          </span>
        </div>
        <div className="grid grid-cols-2 gap-2">
          {card.metrics.map((m, i) => (
            <div key={i} className="rounded-lg bg-zinc-50 px-2.5 py-1.5 dark:bg-zinc-800/60">
              <div className="text-[10px] text-zinc-500">{m.label}</div>
              <div className="text-sm font-semibold tabular-nums">{m.value}</div>
            </div>
          ))}
        </div>
        {card.notes && <p className="mt-2 text-xs text-zinc-500">{card.notes}</p>}
      </div>
    );
  }

  if (card.cardType === "param_approval") {
    return (
      <div className="rounded-xl border border-amber-200 bg-amber-50/40 p-3 dark:border-amber-900 dark:bg-amber-950/20">
        <div className="mb-2 flex items-center justify-between">
          <span className="text-xs font-semibold">{card.title}</span>
          <span className="rounded bg-amber-500/20 px-1.5 py-0.5 text-[10px] text-amber-700 dark:text-amber-300">
            {card.risk} risk
          </span>
        </div>
        <div className="space-y-1 font-mono text-[11px] text-zinc-600 dark:text-zinc-300">
          {Object.entries(card.params).map(([k, v]) => (
            <div key={k}>
              <span className="text-zinc-400">{k}:</span> {v}
            </div>
          ))}
        </div>
        {onSubmit && (
          <div className="mt-2 flex gap-2">
            <button onClick={() => onSubmit(`批准执行 ${card.action}`)} className="rounded-md bg-emerald-600 px-3 py-1 text-xs text-white">批准</button>
            <button onClick={() => onSubmit(`拒绝执行 ${card.action}`)} className="rounded-md border border-zinc-300 px-3 py-1 text-xs dark:border-zinc-700">拒绝</button>
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="rounded-xl border border-zinc-200 bg-white p-3 dark:border-zinc-800 dark:bg-zinc-900">
      <div className="mb-2 text-xs font-semibold">{card.title}</div>
      {card.description && <p className="mb-2 text-xs text-zinc-500">{card.description}</p>}
      <div className="space-y-2">
        {card.questions.map((q) => (
          <div key={q.id}>
            <div className="mb-1 text-xs text-zinc-600 dark:text-zinc-300">{q.label}</div>
            {q.options?.length ? (
              <div className="flex flex-wrap gap-1.5">
                {q.options.map((opt) => (
                  <button
                    key={opt}
                    onClick={() => setAnswers((p) => ({ ...p, [q.id]: opt }))}
                    className={cn(
                      "rounded-md border px-2 py-1 text-xs",
                      answers[q.id] === opt
                        ? "border-zinc-900 bg-zinc-900 text-white dark:border-zinc-100 dark:bg-zinc-100 dark:text-zinc-900"
                        : "border-zinc-300 dark:border-zinc-700"
                    )}
                  >
                    {opt}
                  </button>
                ))}
              </div>
            ) : (
              <input
                value={answers[q.id] ?? ""}
                onChange={(e) => setAnswers((p) => ({ ...p, [q.id]: e.target.value }))}
                className="w-full rounded border border-zinc-300 bg-transparent px-2 py-1 text-xs dark:border-zinc-700"
              />
            )}
          </div>
        ))}
      </div>
      {onSubmit && (
        <button
          onClick={() => onSubmit(JSON.stringify(answers))}
          className="mt-3 rounded-md bg-zinc-900 px-3 py-1 text-xs text-white dark:bg-zinc-100 dark:text-zinc-900"
        >
          提交选择
        </button>
      )}
    </div>
  );
}
