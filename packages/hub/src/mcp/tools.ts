import { randomUUID } from "node:crypto";
import type { Database } from "bun:sqlite";
import {
  CancelTaskInputSchema,
  DelegateTaskInputSchema,
  GetTaskResultInputSchema,
  ListTasksInputSchema,
  ResumeTaskInputSchema,
  type TaskRow,
} from "@nudge/shared";
import { withImmediateTransaction } from "../db/index.ts";
import type { McpScope } from "./auth.ts";
import { checkWriteGateInTx } from "./gate.ts";

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface McpToolResult {
  isError?: boolean;
  content: Array<{ type: "text"; text: string }>;
}

export interface McpToolContext {
  db: Database;
  allowedWorkerClis?: string[];
  onSteerAbsorbed?: (absorbedIds: number[]) => void;
}

export const PHASE1_TOOL_DEFINITIONS: McpToolDefinition[] = [
  {
    name: "delegate_task",
    description: "派发一个隔离 Worktree 子任务（Subagent）去编写代码与运行测试。",
    inputSchema: {
      type: "object",
      properties: {
        slug: { type: "string", description: "短英文标识，如 fix-pay-retry" },
        brief: { type: "string", description: "清晰的任务目标、边界与验收标准" },
        cli: { type: "string", description: "可选，须在白名单内的 Worker CLI" },
        skills: { type: "array", items: { type: "string" }, description: "可选，已绑定且 approved 的 Skill 子集" },
      },
      required: ["slug", "brief"],
    },
  },
  {
    name: "resume_task",
    description: "带反馈续接一个处于 waiting_review / merge_conflict / paused_guardrail / failed 的子任务。",
    inputSchema: {
      type: "object",
      properties: {
        task_id: { type: "string" },
        feedback: { type: "string" },
      },
      required: ["task_id", "feedback"],
    },
  },
  {
    name: "get_task_result",
    description: "查询本实例下某个子任务的状态、diff 摘要与检查结果。",
    inputSchema: {
      type: "object",
      properties: {
        task_id: { type: "string" },
      },
      required: ["task_id"],
    },
  },
  {
    name: "list_tasks",
    description: "列出本实例名下的子任务。",
    inputSchema: {
      type: "object",
      properties: {
        status: { type: "string" },
        limit: { type: "number" },
      },
    },
  },
  {
    name: "cancel_task",
    description: "取消一个非 merging 状态的卡死或过时子任务。",
    inputSchema: {
      type: "object",
      properties: {
        task_id: { type: "string" },
        reason: { type: "string" },
      },
      required: ["task_id", "reason"],
    },
  },
];

function okJson(data: unknown): McpToolResult {
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
}

function errText(message: string): McpToolResult {
  return { isError: true, content: [{ type: "text", text: message }] };
}

function enqueueOutboxInTx(
  db: Database,
  idempotencyKey: string,
  eventType: "spawn_task" | "cancel_turn" | "teardown_task",
  payload: Record<string, unknown>,
  targetMachineId?: string | null
) {
  db.query(
    `INSERT OR IGNORE INTO outbox_events (
      idempotency_key, target_machine_id, event_type, payload, status, created_at
    ) VALUES (?, ?, ?, ?, 'pending', ?)`
  ).run(idempotencyKey, targetMachineId ?? null, eventType, JSON.stringify(payload), Date.now());
}

function writeAuditInTx(
  db: Database,
  scope: McpScope,
  action: string,
  refType: string,
  refId: string,
  detail: Record<string, unknown>
) {
  db.query(
    "INSERT INTO audit_log (actor, action, ref_type, ref_id, detail, created_at) VALUES (?, ?, ?, ?, ?, ?)"
  ).run(`brain:${scope.instanceId}`, action, refType, refId, JSON.stringify(detail), Date.now());
}

export function callPhase1Tool(
  ctx: McpToolContext,
  scope: McpScope,
  name: string,
  rawArgs: unknown
): McpToolResult {
  const { db } = ctx;

  if (name === "list_tasks") {
    const parsed = ListTasksInputSchema.safeParse(rawArgs ?? {});
    if (!parsed.success) return errText(parsed.error.message);
    const limit = parsed.data.limit ?? 50;
    const rows = parsed.data.status
      ? (db
          .query(
            "SELECT task_id, slug, branch_name, status, attempt, tool_call_count, updated_at FROM tasks WHERE instance_id = ? AND status = ? ORDER BY updated_at DESC LIMIT ?"
          )
          .all(scope.instanceId, parsed.data.status, limit) as Partial<TaskRow>[])
      : (db
          .query(
            "SELECT task_id, slug, branch_name, status, attempt, tool_call_count, updated_at FROM tasks WHERE instance_id = ? ORDER BY updated_at DESC LIMIT ?"
          )
          .all(scope.instanceId, limit) as Partial<TaskRow>[]);
    return okJson({ tasks: rows });
  }

  if (name === "get_task_result") {
    const parsed = GetTaskResultInputSchema.safeParse(rawArgs);
    if (!parsed.success) return errText(parsed.error.message);
    const row = db
      .query(
        "SELECT task_id, slug, branch_name, base_sha, head_sha, merged_sha, status, diff_summary, checks_result, error_message, tool_call_count, updated_at FROM tasks WHERE task_id = ? AND instance_id = ?"
      )
      .get(parsed.data.task_id, scope.instanceId) as Partial<TaskRow> | null;
    if (!row) return errText(`Task not found in this instance: ${parsed.data.task_id}`);
    return okJson(row);
  }

  if (name === "delegate_task") {
    const parsed = DelegateTaskInputSchema.safeParse(rawArgs);
    if (!parsed.success) return errText(parsed.error.message);
    const input = parsed.data;

    if (input.cli && ctx.allowedWorkerClis?.length && !ctx.allowedWorkerClis.includes(input.cli)) {
      return errText(`CLI not allowed by whitelist: ${input.cli}`);
    }

    return withImmediateTransaction(db, () => {
      const gate = checkWriteGateInTx(db, scope, ctx.onSteerAbsorbed);
      if (!gate.allowed) return errText(gate.errorText);

      if (input.skills?.length) {
        const bound = db
          .query(
            `SELECT s.skill_id
             FROM instance_skills isx
             JOIN skills s ON s.skill_id = isx.skill_id AND s.version = isx.skill_version
             WHERE isx.instance_id = ? AND isx.enabled = 1 AND isx.scope IN ('worker', 'both') AND s.status = 'approved'`
          )
          .all(scope.instanceId) as Array<{ skill_id: string }>;
        const allowedSet = new Set(bound.map((b) => b.skill_id));
        for (const sk of input.skills) {
          if (!allowedSet.has(sk)) {
            return errText(`Skill not bound/approved for worker scope: ${sk}`);
          }
        }
      }

      const proj = db
        .query("SELECT machine_id FROM projects WHERE project_id = ?")
        .get(scope.projectId) as { machine_id: string } | null;
      if (!proj) return errText(`Project not found: ${scope.projectId}`);

      const now = Date.now();
      const shortId = randomUUID().slice(0, 8);
      const taskId = `t_${shortId}`;
      const channelId = `ch_task_${shortId}`;
      const branchName = `task/${taskId}-${input.slug}`;

      db.query(
        "INSERT INTO channels (channel_id, type, title, status, created_at) VALUES (?, 'task_chat', ?, 'open', ?)"
      ).run(channelId, input.slug, now);

      db.query(
        `INSERT INTO tasks (
          task_id, instance_id, channel_id, machine_id, slug, branch_name,
          resume_mode, status, brief, status_changed_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, 'prepare', 'queued', ?, ?, ?, ?)`
      ).run(taskId, scope.instanceId, channelId, proj.machine_id, input.slug, branchName, input.brief, now, now, now);

      enqueueOutboxInTx(
        db,
        `spawn:${taskId}:1`,
        "spawn_task",
        { task_id: taskId, cli: input.cli ?? scope.workerCli, skills: input.skills ?? [] },
        proj.machine_id
      );
      writeAuditInTx(db, scope, "delegate_task", "task", taskId, { slug: input.slug, branchName });

      return okJson({ task_id: taskId, channel_id: channelId, branch_name: branchName, status: "queued" });
    });
  }

  if (name === "resume_task") {
    const parsed = ResumeTaskInputSchema.safeParse(rawArgs);
    if (!parsed.success) return errText(parsed.error.message);
    const input = parsed.data;

    return withImmediateTransaction(db, () => {
      const gate = checkWriteGateInTx(db, scope, ctx.onSteerAbsorbed);
      if (!gate.allowed) return errText(gate.errorText);

      const task = db
        .query("SELECT * FROM tasks WHERE task_id = ? AND instance_id = ?")
        .get(input.task_id, scope.instanceId) as TaskRow | null;
      if (!task) return errText(`Task not found in this instance: ${input.task_id}`);

      const allowedStatuses = new Set(["waiting_review", "merge_conflict", "paused_guardrail", "failed"]);
      if (!allowedStatuses.has(task.status)) {
        return errText(`Cannot resume task in status '${task.status}'`);
      }

      const now = Date.now();
      const hasWorktree = Boolean(task.worktree_path) && task.resources_released_at === null;
      const resumeMode = hasWorktree ? "resume" : "prepare";
      const nextAttempt = task.status === "failed" ? task.attempt + 1 : task.attempt;

      db.query(
        `UPDATE tasks SET
          status = 'queued',
          resume_mode = ?,
          pending_prompt = ?,
          attempt = ?,
          tool_call_count = 0,
          stall_alert_at = NULL,
          status_changed_at = ?,
          updated_at = ?
         WHERE task_id = ?`
      ).run(resumeMode, input.feedback, nextAttempt, now, now, task.task_id);

      enqueueOutboxInTx(
        db,
        `spawn:${task.task_id}:${nextAttempt}:${now}`,
        "spawn_task",
        { task_id: task.task_id, resume_mode: resumeMode },
        task.machine_id
      );
      writeAuditInTx(db, scope, "resume_task", "task", task.task_id, { resumeMode, from: task.status });

      return okJson({ task_id: task.task_id, status: "queued", resume_mode: resumeMode, attempt: nextAttempt });
    });
  }

  if (name === "cancel_task") {
    const parsed = CancelTaskInputSchema.safeParse(rawArgs);
    if (!parsed.success) return errText(parsed.error.message);
    const input = parsed.data;

    return withImmediateTransaction(db, () => {
      const gate = checkWriteGateInTx(db, scope, ctx.onSteerAbsorbed);
      if (!gate.allowed) return errText(gate.errorText);

      const task = db
        .query("SELECT * FROM tasks WHERE task_id = ? AND instance_id = ?")
        .get(input.task_id, scope.instanceId) as TaskRow | null;
      if (!task) return errText(`Task not found in this instance: ${input.task_id}`);
      if (task.status === "merging") {
        return errText("Cannot cancel a task while status is 'merging'. Wait for merge completion.");
      }
      if (task.status === "merged" || task.status === "cancelled") {
        return errText(`Task is already terminal: ${task.status}`);
      }

      const now = Date.now();
      const runningTurn = db
        .query("SELECT turn_id FROM turns WHERE channel_id = ? AND status = 'running' ORDER BY started_at DESC LIMIT 1")
        .get(task.channel_id) as { turn_id: string } | null;

      db.query(
        "UPDATE tasks SET status = 'cancelling', error_message = ?, stall_alert_at = NULL, status_changed_at = ?, updated_at = ? WHERE task_id = ?"
      ).run(input.reason, now, now, task.task_id);

      if (runningTurn) {
        enqueueOutboxInTx(
          db,
          `cancel:${task.task_id}:${runningTurn.turn_id}`,
          "cancel_turn",
          { channel_id: task.channel_id, turn_id: runningTurn.turn_id, task_id: task.task_id },
          task.machine_id
        );
      }
      enqueueOutboxInTx(
        db,
        `teardown:${task.task_id}:${now}`,
        "teardown_task",
        { task_id: task.task_id, reason: input.reason },
        task.machine_id
      );
      writeAuditInTx(db, scope, "cancel_task", "task", task.task_id, { reason: input.reason });

      return okJson({ task_id: task.task_id, status: "cancelling" });
    });
  }

  return errText(`Unknown MCP tool: ${name}`);
}
