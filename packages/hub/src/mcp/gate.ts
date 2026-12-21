import type { Database } from "bun:sqlite";
import type { McpScope } from "./auth.ts";

export interface GateRejection {
  allowed: false;
  reason: "blocked_on_ticket" | "redirect_pending" | "steer_absorbed";
  errorText: string;
  absorbedIds: number[];
}

export interface GatePass {
  allowed: true;
}

export type GateResult = GatePass | GateRejection;

const MAX_STEER_ERROR_CHARS = 8000;

/**
 * §6.1.3 Write-tool gate — MUST be executed inside the same BEGIN IMMEDIATE transaction
 * as the write tool DB mutation to serialize parallel tool calls from the same turn.
 *
 * Critical v5.3/v5.4 invariant:
 * - 'redirect' messages ONLY reject the tool call. They MUST NOT be marked absorbed_at
 *   or dropped from the delivery queue so the interrupt prompt enters the next turn intact.
 * - 'steer' messages reject with full original human text AND atomically set absorbed_at.
 * - 'queued' messages never trigger the gate.
 */
export function checkWriteGateInTx(
  db: Database,
  scope: McpScope,
  onSteerAbsorbed?: (absorbedIds: number[]) => void
): GateResult {
  const inst = db
    .query("SELECT status FROM bot_instances WHERE instance_id = ?")
    .get(scope.instanceId) as { status: string } | null;

  if (!inst) {
    return {
      allowed: false,
      reason: "blocked_on_ticket",
      errorText: "Instance not found.",
      absorbedIds: [],
    };
  }

  if (inst.status === "blocked_on_ticket") {
    return {
      allowed: false,
      reason: "blocked_on_ticket",
      errorText: "当前实例处于 blocked_on_ticket 挂起状态，请等待工单完成后再发起新的写操作。",
      absorbedIds: [],
    };
  }

  // Priority 1: redirect — reject ONLY, never mark absorbed_at!
  const redirects = db
    .query(
      `SELECT id FROM messages
       WHERE channel_id = ? AND sender_role = 'human' AND delivery = 'redirect' AND absorbed_at IS NULL
       ORDER BY seq ASC`
    )
    .all(scope.brainChannelId) as Array<{ id: number }>;

  if (redirects.length > 0) {
    return {
      allowed: false,
      reason: "redirect_pending",
      errorText: "当前回合正在被用户立即打断（redirect），请停止本次操作并结束本轮。",
      absorbedIds: [],
    };
  }

  // Priority 2: steer — reject with verbatim text AND mark absorbed_at atomically.
  const steers = db
    .query(
      `SELECT id, content FROM messages
       WHERE channel_id = ? AND sender_role = 'human' AND delivery = 'steer' AND absorbed_at IS NULL
       ORDER BY seq ASC`
    )
    .all(scope.brainChannelId) as Array<{ id: number; content: string }>;

  if (steers.length > 0) {
    const now = Date.now();
    const ids = steers.map((s) => s.id);
    const placeholders = ids.map(() => "?").join(", ");
    db.query(`UPDATE messages SET absorbed_at = ? WHERE id IN (${placeholders})`).run(now, ...ids);
    onSteerAbsorbed?.(ids);

    let joined = steers.map((s, idx) => `[用户插话 ${idx + 1}]\n${s.content}`).join("\n\n");
    if (joined.length > MAX_STEER_ERROR_CHARS) {
      joined = `${joined.slice(0, MAX_STEER_ERROR_CHARS)}\n...(已截断，完整内容见聊天记录)`;
    }
    return {
      allowed: false,
      reason: "steer_absorbed",
      errorText: `检测到用户最新改道指示（已吸收，请据此调整方案后再重新调用工具）：\n\n${joined}`,
      absorbedIds: ids,
    };
  }

  return { allowed: true };
}
