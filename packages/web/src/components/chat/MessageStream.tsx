import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowDown, ChevronDown, ChevronRight, Sparkles } from "lucide-react";
import { Streamdown } from "streamdown";
import type { MessageRow } from "@nudge/shared";
import { toUIMessages, type NudgeUiMessage } from "../../lib/toUIMessage.ts";
import { cn, statusColor } from "../../lib/utils.ts";

type StreamItem =
  | { kind: "message"; id: string; msg: NudgeUiMessage }
  | {
      kind: "activity";
      id: string;
      items: NudgeUiMessage[];
      isLive: boolean;
    };

function extractLatestThoughtLine(raw: string | undefined): string {
  if (!raw) return "";
  const lines = raw
    .split(/\r?\n/)
    .map((l) => l.replace(/^#+\s*/, "").replace(/^[-*]\s*/, "").replace(/\*\*/g, "").trim())
    .filter((l) => l.length > 0);
  const last = lines[lines.length - 1] ?? "";
  if (last.length <= 72) return last;
  return `${last.slice(0, 72)}…`;
}

function summarizeToolCall(msg: NudgeUiMessage): string {
  const p = msg.parts[0]!;
  const title = (p.title ?? "").trim();
  const meta = p.meta ?? {};
  const kind = String(meta.kind ?? "").toLowerCase();
  const rawInput = meta.rawInput;
  const status = String(p.status ?? "").toLowerCase();
  const active = status === "in_progress" || status === "pending" || status === "running";

  const cmd =
    typeof rawInput === "string"
      ? rawInput
      : rawInput && typeof rawInput === "object" && typeof (rawInput as Record<string, unknown>).command === "string"
        ? String((rawInput as Record<string, unknown>).command)
        : "";
  const shortText = (s: string, max = 56) => {
    const clean = s.replace(/\s+/g, " ").trim();
    return clean.length > max ? `${clean.slice(0, max)}…` : clean;
  };

  if (title === "read" || kind === "read") {
    const filePath =
      rawInput && typeof rawInput === "object"
        ? String(
            (rawInput as Record<string, unknown>).file_path ??
              (rawInput as Record<string, unknown>).path ??
              ""
          )
        : "";
    const base = filePath ? filePath.split(/[\\/]/).pop() ?? filePath : "";
    return base ? `${active ? "正在读取" : "已读取"} ${shortText(base, 40)}` : active ? "正在读取文件" : "已读取文件";
  }

  if (title === "execute" || kind === "execute" || kind === "commandexecution" || kind === "bash") {
    return cmd
      ? `${active ? "正在执行" : "已执行"} ${shortText(cmd)}`
      : active
        ? "正在执行命令"
        : "已执行命令";
  }

  if (kind === "filechange" || title === "edit" || title === "write") {
    return active ? "正在修改代码文件" : "已修改代码文件";
  }

  if (title.includes("delegate_task")) {
    return active ? "正在派发 Subagent 任务" : "已派发 Subagent 任务";
  }

  if (title) {
    return `${active ? "正在" : ""}${shortText(title)}`;
  }
  return active ? "正在执行操作…" : "已完成操作";
}

function summarizeCompletedGroup(items: NudgeUiMessage[]): string {
  let thoughts = 0;
  let reads = 0;
  let cmds = 0;
  let other = 0;

  for (const m of items) {
    const p = m.parts[0]!;
    if (p.type === "reasoning") {
      thoughts++;
      continue;
    }
    const title = (p.title ?? "").toLowerCase();
    const kind = String(p.meta?.kind ?? "").toLowerCase();
    if (title === "read" || kind === "read") reads++;
    else if (title === "execute" || kind === "execute" || kind === "commandexecution" || kind === "bash" || title.startsWith("git ") || title.startsWith("get-")) cmds++;
    else other++;
  }

  const parts: string[] = [];
  if (reads > 0) parts.push(`读取 ${reads} 次`);
  if (cmds > 0) parts.push(`执行 ${cmds} 条命令`);
  if (other > 0) parts.push(`${other} 项操作`);
  if (thoughts > 0) parts.push(`思考 ${thoughts} 次`);
  return `已执行 ${items.length} 个步骤${parts.length ? `（${parts.join(" · ")}）` : ""}`;
}

function ActivityStrip({
  items,
  isLive,
  streamingThought,
}: {
  items: NudgeUiMessage[];
  isLive: boolean;
  streamingThought?: string;
}) {
  const [expanded, setExpanded] = useState(false);

  const label = useMemo(() => {
    if (isLive) {
      if (streamingThought?.trim()) {
        const line = extractLatestThoughtLine(streamingThought);
        if (line) return line;
      }
      const latest = items[items.length - 1];
      if (latest) {
        const p = latest.parts[0]!;
        if (p.type === "reasoning") {
          const line = extractLatestThoughtLine(p.text);
          if (line) return line;
          return "正在思考，分析下一步方案…";
        }
        return summarizeToolCall(latest);
      }
      return "正在思考，等待引擎响应…";
    }
    return summarizeCompletedGroup(items);
  }, [isLive, items, streamingThought]);

  const stepCount = items.length + (isLive && streamingThought?.trim() ? 1 : 0);

  return (
    <div className="max-w-[92%]">
      <button
        type="button"
        onClick={() => items.length > 0 && setExpanded((o) => !o)}
        className={cn(
          "group flex w-full max-w-full items-center gap-2.5 rounded-2xl px-1.5 py-1.5 text-left text-xs transition",
          items.length > 0 && "cursor-pointer hover:bg-zinc-100/80 dark:hover:bg-zinc-800/50"
        )}
      >
        {isLive ? (
          <span className="flex h-5 w-5 shrink-0 items-center justify-center gap-[2px]" aria-hidden>
            <span className="activity-dot h-1.5 w-1.5 rounded-full bg-indigo-500 dark:bg-indigo-400" style={{ animationDelay: "0ms" }} />
            <span className="activity-dot h-1.5 w-1.5 rounded-full bg-sky-500 dark:bg-sky-400" style={{ animationDelay: "150ms" }} />
            <span className="activity-dot h-1.5 w-1.5 rounded-full bg-violet-500 dark:bg-violet-400" style={{ animationDelay: "300ms" }} />
          </span>
        ) : (
          <Sparkles className="h-3.5 w-3.5 shrink-0 text-zinc-400 dark:text-zinc-500" />
        )}

        <span
          className={cn(
            "min-w-0 flex-1 truncate text-[13px]",
            isLive
              ? "activity-shimmer font-medium"
              : "text-zinc-500 dark:text-zinc-400"
          )}
        >
          {label}
        </span>

        {stepCount > 0 && (
          <span className="shrink-0 text-[10px] text-zinc-400 tabular-nums">
            {stepCount} 步
          </span>
        )}
        {items.length > 0 && (
          expanded ? (
            <ChevronDown className="h-3.5 w-3.5 shrink-0 text-zinc-400" />
          ) : (
            <ChevronRight className="h-3.5 w-3.5 shrink-0 text-zinc-400 opacity-60 group-hover:opacity-100" />
          )
        )}
      </button>

      {expanded && items.length > 0 && (
        <div className="mt-1.5 ml-2 space-y-1.5 border-l border-zinc-200 pl-3 dark:border-zinc-800">
          {items.map((m) => {
            const p = m.parts[0]!;
            if (p.type === "reasoning") {
              return (
                <details
                  key={m.id}
                  className="rounded-lg bg-zinc-100/70 px-2.5 py-1.5 text-[11px] text-zinc-500 dark:bg-zinc-900 dark:text-zinc-400"
                >
                  <summary className="cursor-pointer select-none truncate font-medium">
                    思考：{extractLatestThoughtLine(p.text) || "过程详情"}
                  </summary>
                  <pre className="mt-1 whitespace-pre-wrap break-words font-sans leading-relaxed">
                    {p.text}
                  </pre>
                </details>
              );
            }
            return (
              <details
                key={m.id}
                className="rounded-lg border border-zinc-200/80 bg-white px-2.5 py-1.5 text-[11px] dark:border-zinc-800 dark:bg-zinc-900"
              >
                <summary className="flex cursor-pointer items-center gap-2 font-mono text-zinc-600 dark:text-zinc-300">
                  <span className={cn("h-1.5 w-1.5 shrink-0 rounded-full", statusColor(p.status ?? ""))} />
                  <span className="min-w-0 flex-1 truncate">{p.title}</span>
                  <span className="shrink-0 text-[10px] text-zinc-400">{p.status}</span>
                </summary>
                {p.meta && (
                  <pre className="mt-1.5 overflow-x-auto rounded bg-zinc-50 p-2 text-[10px] dark:bg-zinc-950">
                    {JSON.stringify(p.meta, null, 2)}
                  </pre>
                )}
              </details>
            );
          })}
        </div>
      )}
    </div>
  );
}

export function MessageStream({
  channelKey,
  messages,
  streamingText,
  streamingThought,
  busy,
  emptyHint,
}: {
  channelKey?: string;
  messages: MessageRow[];
  streamingText?: string;
  streamingThought?: string;
  busy?: boolean;
  emptyHint?: string;
}) {
  const uiMessages = useMemo(() => toUIMessages(messages), [messages]);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const pinnedRef = useRef(true);
  const prevChannelRef = useRef<string | undefined>(channelKey);
  const [showJumpToBottom, setShowJumpToBottom] = useState(false);

  const grouped = useMemo<StreamItem[]>(() => {
    const out: StreamItem[] = [];
    let buf: NudgeUiMessage[] = [];
    const flushBuf = (isTrailing: boolean) => {
      if (buf.length === 0) return;
      out.push({
        kind: "activity",
        id: `act-${buf[0]!.id}`,
        items: buf,
        isLive: Boolean(isTrailing && busy && !streamingText),
      });
      buf = [];
    };

    for (const msg of uiMessages) {
      const t = msg.parts[0]!.type;
      if (t === "reasoning" || t === "tool-call") {
        buf.push(msg);
      } else {
        flushBuf(false);
        out.push({ kind: "message", id: msg.id, msg });
      }
    }
    flushBuf(true);
    return out;
  }, [uiMessages, busy, streamingText]);

  const hasTrailingLiveActivity = useMemo(() => {
    const last = grouped[grouped.length - 1];
    return Boolean(last && last.kind === "activity" && last.isLive);
  }, [grouped]);

  const handleScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    const pinned = distance < 80;
    pinnedRef.current = pinned;
    setShowJumpToBottom(!pinned);
  }, []);

  const scrollToBottom = useCallback((smooth = false) => {
    const el = scrollRef.current;
    if (!el) return;
    pinnedRef.current = true;
    setShowJumpToBottom(false);
    el.scrollTo({
      top: el.scrollHeight,
      behavior: smooth ? "smooth" : "auto",
    });
  }, []);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const switchedChannel = prevChannelRef.current !== channelKey;
    prevChannelRef.current = channelKey;
    if (switchedChannel) {
      pinnedRef.current = true;
      setShowJumpToBottom(false);
      el.scrollTop = el.scrollHeight;
      return;
    }
    if (pinnedRef.current) {
      el.scrollTop = el.scrollHeight;
    }
  }, [channelKey, messages, streamingText, streamingThought, busy]);

  return (
    <div className="relative flex-1 min-h-0">
      <div
        ref={scrollRef}
        onScroll={handleScroll}
        className="h-full overflow-auto px-4 py-4"
      >
        <div className="mx-auto max-w-3xl space-y-3">
          {uiMessages.length === 0 && !streamingText && !streamingThought && !busy && (
            <div className="flex h-48 items-center justify-center text-center text-xs text-zinc-400">
              {emptyHint ?? "发送第一条指令开始协作"}
            </div>
          )}

          {grouped.map((entry) => {
            if (entry.kind === "activity") {
              return (
                <ActivityStrip
                  key={entry.id}
                  items={entry.items}
                  isLive={entry.isLive}
                  streamingThought={entry.isLive ? streamingThought : undefined}
                />
              );
            }

            const msg = entry.msg;
            const p = msg.parts[0]!;
            if (p.type === "system") {
              if (p.meta?.error === true) {
                return (
                  <div
                    key={msg.id}
                    role="alert"
                    className="rounded-xl border border-red-200 bg-red-50 px-3.5 py-2 text-xs leading-relaxed text-red-700 whitespace-pre-wrap break-words dark:border-red-900/60 dark:bg-red-950/40 dark:text-red-300"
                  >
                    {p.text}
                  </div>
                );
              }
              return (
                <div key={msg.id} className="flex items-center gap-3 py-1">
                  <div className="h-px flex-1 bg-zinc-200 dark:bg-zinc-800" />
                  <span className="rounded-full border border-zinc-200 bg-zinc-50 px-3 py-0.5 text-[11px] text-zinc-500 dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-400">
                    {p.text}
                  </span>
                  <div className="h-px flex-1 bg-zinc-200 dark:bg-zinc-800" />
                </div>
              );
            }

            return (
              <div
                key={msg.id}
                className={cn(
                  "rounded-2xl px-4 py-2.5 text-sm leading-relaxed",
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

          {streamingText && (
            <div className="max-w-[92%] rounded-2xl border border-zinc-200 bg-white px-4 py-2.5 text-sm leading-relaxed dark:border-zinc-800 dark:bg-zinc-900">
              <div className="prose prose-sm max-w-none dark:prose-invert">
                <Streamdown>{streamingText}</Streamdown>
              </div>
            </div>
          )}

          {busy && !streamingText && !hasTrailingLiveActivity && (
            <ActivityStrip items={[]} isLive streamingThought={streamingThought} />
          )}
        </div>
      </div>

      {showJumpToBottom && (
        <button
          type="button"
          onClick={() => scrollToBottom(true)}
          aria-label="滚动到最新消息"
          className="absolute bottom-3 right-4 inline-flex items-center gap-1 rounded-full border border-zinc-200 bg-white/95 px-3 py-1.5 text-xs font-medium text-zinc-700 shadow-md backdrop-blur transition hover:bg-zinc-50 dark:border-zinc-700 dark:bg-zinc-900/95 dark:text-zinc-200 dark:hover:bg-zinc-800"
        >
          <ArrowDown className="h-3.5 w-3.5" />
          <span>回到最新</span>
        </button>
      )}
    </div>
  );
}
