import type { MessageRow } from "@nudge/shared";

export interface UiPart {
  type: "text" | "reasoning" | "tool-call" | "system";
  text?: string;
  toolCallId?: string;
  title?: string;
  status?: string;
  meta?: Record<string, unknown> | null;
}

export interface NudgeUiMessage {
  id: string;
  role: "user" | "assistant" | "system";
  senderRole: MessageRow["sender_role"];
  delivery: MessageRow["delivery"];
  rev: number;
  parts: UiPart[];
}

export function toUIMessages(rows: MessageRow[]): NudgeUiMessage[] {
  return rows.map((row) => {
    const role: NudgeUiMessage["role"] =
      row.sender_role === "human" ? "user" : row.sender_role === "system" ? "system" : "assistant";
    let meta: Record<string, unknown> | null = null;
    if (row.meta) {
      try {
        meta = JSON.parse(row.meta);
      } catch {
        meta = null;
      }
    }
    const part: UiPart =
      row.kind === "thought"
        ? { type: "reasoning", text: row.content }
        : row.kind === "tool_call"
          ? {
              type: "tool-call",
              toolCallId: row.tool_call_id ?? String(row.id),
              title: row.content,
              status: String(meta?.status ?? "updated"),
              meta,
            }
          : row.kind === "system"
            ? { type: "system", text: row.content, meta }
            : { type: "text", text: row.content };
    return {
      id: String(row.id),
      role,
      senderRole: row.sender_role,
      delivery: row.delivery,
      rev: row.rev,
      parts: [part],
    };
  });
}
