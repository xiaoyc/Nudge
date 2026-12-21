import type { Database } from "bun:sqlite";
import type { McpScope } from "./auth.ts";

export interface GateRejection {
  allowed: false;
  reason: "ticket_blocked" | "redirect_pending" | "steer_absorbed";
  errorText: string;
  absorbedIds: number[];
}

export interface GatePass {
  allowed: true;
}

export type GateResult = GatePass | GateRejection;

const MAX_STEER_ERROR_CHARS = 8000;

/**
 * Write-tool gate bound to `scope.channelId` (per-session isolation).
 * Executes inside the same BEGIN IMMEDIATE transaction as the write tool mutation.
 *
 * - 'ticket_blocked' on bot_instances prevents new writes while blocked on a cross-bot ticket.
 * - 'redirect' messages reject ONLY (never marked absorbed_at).
 * - 'steer' messages reject with verbatim human text AND atomically set absorbed_at.
 * - 'queued' messages never trigger the gate.
 */
export function checkWriteGateInTx(
  db: Database,
  scope: McpScope,
  onSteerAbsorbed?: (absorbedIds: number[]) => void
): GateResult {
  if (scope.instanceId !== null) {
    const inst = db
      .query("SELECT ticket_blocked FROM bot_instances WHERE instance_id = ?")
      .get(scope.instanceId) as { ticket_blocked: number } | null;

    if (!inst) {
      return {
        allowed: false,
        reason: "ticket_blocked",
        errorText: "Instance not found.",
        absorbedIds: [],
      };
    }

    if (inst.ticket_blocked === 1) {
      return {
        allowed: false,
        reason: "ticket_blocked",
        errorText: "当前实例处于阻塞工单挂起状态（ticket_blocked），请等待工单完成后再发起新的写操作。",
        absorbedIds: [],
      };
    }
  }

  // Priority 1: redirect — reject ONLY, never mark absorbed_at!
  const redirects = db
    .query(
      `SELECT id FROM messages
       WHERE channel_id = ? AND sender_role = 'human' AND delivery = 'redirect' AND absorbed_at IS NULL
       ORDER BY seq ASC`
    )
    .all(scope.channelId) as Array<{ id: number }>;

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
    .all(scope.channelId) as Array<{ id: number; content: string }>;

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
