import type { Database } from "bun:sqlite";
import type { TaskRow } from "@nudge/shared";

export interface GuardrailConfig {
  stallTimeoutMs?: number;
  humanIdleSleepMs?: number;
  maxToolCalls?: number;
  maxTaskDurationMs?: number;
}

export interface GuardrailScanResult {
  stalledTaskIds: string[];
  guardrailTriggeredTaskIds: string[];
  sleepHumanActiveTaskIds: string[];
}

/**
 * Dual-dimension stall & active infinite-loop guardrails (v5.4 §3.2, V54-5, V54-10):
 * 1) Watchdog marks tasks.stall_alert_at (excludes pending permission requests and human_active without running turn).
 * 2) Active guardrail triggers on tool_call_count > maxToolCalls or duration > maxTaskDurationMs -> paused_guardrail.
 * 3) Idle human_active (no running turn > humanIdleSleepMs) sleeps worker process to free concurrency slot.
 */
export function scanGuardrails(
  db: Database,
  cfg?: GuardrailConfig,
  now = Date.now()
): GuardrailScanResult {
  const stallTimeoutMs = cfg?.stallTimeoutMs ?? 10 * 60_000;
  const humanIdleSleepMs = cfg?.humanIdleSleepMs ?? 10 * 60_000;
  const defaultMaxToolCalls = cfg?.maxToolCalls ?? 80;
  const defaultMaxDurationMs = cfg?.maxTaskDurationMs ?? 30 * 60_000;

  const stalledTaskIds: string[] = [];
  const guardrailTriggeredTaskIds: string[] = [];
  const sleepHumanActiveTaskIds: string[] = [];

  const tasks = db
    .query(
      `SELECT t.*, p.config_json
       FROM tasks t
       JOIN bot_instances i ON i.instance_id = t.instance_id
       JOIN projects p ON p.project_id = i.project_id
       WHERE t.status IN ('running', 'human_active')`
    )
    .all() as Array<TaskRow & { config_json: string }>;

  for (const t of tasks) {
    let pCfg: { maxToolCalls?: number; maxTaskDurationMs?: number } = {};
    try {
      pCfg = JSON.parse(t.config_json || "{}");
    } catch {
      pCfg = {};
    }
    const maxTools = pCfg.maxToolCalls ?? defaultMaxToolCalls;
    const maxDur = pCfg.maxTaskDurationMs ?? defaultMaxDurationMs;

    const hasRunningTurn = Boolean(
      db.query("SELECT 1 FROM turns WHERE channel_id = ? AND status = 'running' LIMIT 1").get(t.channel_id)
    );
    const hasPendingPerm = Boolean(
      db.query("SELECT 1 FROM permission_requests WHERE task_id = ? AND status = 'pending' LIMIT 1").get(t.task_id)
    );

    // 1) Active loop guardrail: check tool_call_count or elapsed run duration
    const elapsed = now - t.status_changed_at;
    if (t.status === "running" && (t.tool_call_count > maxTools || (hasRunningTurn && elapsed > maxDur))) {
      db.query(
        "UPDATE tasks SET status = 'paused_guardrail', error_message = ?, stall_alert_at = NULL, status_changed_at = ?, updated_at = ? WHERE task_id = ?"
      ).run(
        t.tool_call_count > maxTools
          ? `触发活跃死循环护栏：工具调用次数 ${t.tool_call_count} 超过上限 ${maxTools}`
          : `触发活跃死循环护栏：单轮运行时长超过 ${Math.round(maxDur / 60000)} 分钟`,
        now,
        now,
        t.task_id
      );
      guardrailTriggeredTaskIds.push(t.task_id);
      continue;
    }

    // 2) Idle human_active slot sleep
    const lastAct = t.last_activity_at ?? t.updated_at;
    if (t.status === "human_active" && !hasRunningTurn && t.runtime_id !== null && now - lastAct > humanIdleSleepMs) {
      sleepHumanActiveTaskIds.push(t.task_id);
      continue;
    }

    // 3) Watchdog silent stall (skip waiting for permission or human_active without running turn)
    if (hasPendingPerm) continue;
    if (t.status === "human_active" && !hasRunningTurn) continue;
    if (hasRunningTurn && now - lastAct > stallTimeoutMs && t.stall_alert_at === null) {
      db.query("UPDATE tasks SET stall_alert_at = ?, updated_at = ? WHERE task_id = ?").run(
        now,
        now,
        t.task_id
      );
      stalledTaskIds.push(t.task_id);
    }
  }

  return { stalledTaskIds, guardrailTriggeredTaskIds, sleepHumanActiveTaskIds };
}
