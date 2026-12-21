import { randomUUID } from "node:crypto";
import type { Database } from "bun:sqlite";
import { z } from "zod";
import {
  CancelTaskInputSchema,
  DelegateTaskInputSchema,
  GetTaskResultInputSchema,
  ListTasksInputSchema,
  ResumeTaskInputSchema,
  type TaskRow,
} from "@nudge/shared";
import { listProviders, parseProviderModels, withImmediateTransaction } from "../db/index.ts";
import { getDriverCapabilities } from "../agents/registry.ts";
import { readProjectTopic, searchMemory } from "../memory/index.ts";
import { readBoundSkill } from "../skills/index.ts";
import { createTicketInTx, resolveTicketInTx } from "../tickets/index.ts";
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
  allowedWorkerProviders?: string[];
  registryRoot?: string;
  onSteerAbsorbed?: (absorbedIds: number[]) => void;
}

const MemoryReadTopicSchema = z.object({
  topic_name: z.string().min(1).max(200),
  project_id: z.string().min(1).max(128).optional(),
});
const MemorySearchSchema = z.object({
  query: z.string().min(1).max(500),
  project_id: z.string().min(1).max(128).optional(),
  limit: z.number().int().min(1).max(50).optional(),
});
const SkillReadSchema = z.object({ skill_id: z.string().min(1).max(120), file_path: z.string().min(1).max(240).optional() });
const RequestHelpSchema = z.object({
  target_instance: z.string().min(1).max(128),
  title: z.string().min(1).max(200),
  details: z.string().min(1).max(16_000),
  blocking: z.boolean().optional(),
});
const ResolveHelpSchema = z.object({
  ticket_id: z.string().min(1).max(128),
  result: z.string().min(1).max(16_000),
});

export const ALL_TOOL_DEFINITIONS: McpToolDefinition[] = [
  {
    name: "memory_read_topic",
    description: "读取 L2 专题全文（项目会话硬隔离于当前项目；全局会话默认读全局，可显式传 project_id）。",
    inputSchema: {
      type: "object",
      properties: { topic_name: { type: "string" }, project_id: { type: "string" } },
      required: ["topic_name"],
    },
  },
  {
    name: "memory_search",
    description: "在隔离范围内搜索记忆（FTS5 trigram + <3 字符 LIKE 兜底；全局会话可显式传 project_id 查阅指定项目）。",
    inputSchema: {
      type: "object",
      properties: { query: { type: "string" }, project_id: { type: "string" }, limit: { type: "number" } },
      required: ["query"],
    },
  },
  {
    name: "skill_read",
    description: "读取本实例已绑定且 approved 的 Skill 文件。",
    inputSchema: { type: "object", properties: { skill_id: { type: "string" }, file_path: { type: "string" } }, required: ["skill_id"] },
  },
  {
    name: "list_providers",
    description: "列出当前 Hub 已启用的 CLI 引擎与可用模型列表，用于在派发 Subagent 前确认准确的 provider_id 和 model。",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "delegate_task",
    description: "派发一个隔离 Worktree 子任务（Subagent）。默认情况下请直接在本会话的 worktree 中完成任务；仅在用户要求拆分/并行/隔离子任务或明确指定其他引擎时调用本工具。未传 provider_id 时默认沿用当前会话引擎。",
    inputSchema: {
      type: "object",
      properties: {
        slug: { type: "string" },
        brief: { type: "string" },
        provider_id: { type: "string" },
        model: { type: "string" },
        skills: { type: "array", items: { type: "string" } },
      },
      required: ["slug", "brief"],
    },
  },
  {
    name: "resume_task",
    description: "带反馈续接一个处于 waiting_review / merge_conflict / paused_guardrail / failed 的子任务。",
    inputSchema: {
      type: "object",
      properties: { task_id: { type: "string" }, feedback: { type: "string" } },
      required: ["task_id", "feedback"],
    },
  },
  {
    name: "get_task_result",
    description: "查询本实例下某个子任务的状态、diff 摘要与检查结果。",
    inputSchema: { type: "object", properties: { task_id: { type: "string" } }, required: ["task_id"] },
  },
  {
    name: "list_tasks",
    description: "列出本实例名下的子任务。",
    inputSchema: { type: "object", properties: { status: { type: "string" }, limit: { type: "number" } } },
  },
  {
    name: "cancel_task",
    description: "取消一个非 merging 状态的卡死或过时子任务。",
    inputSchema: {
      type: "object",
      properties: { task_id: { type: "string" }, reason: { type: "string" } },
      required: ["task_id", "reason"],
    },
  },
  {
    name: "request_help",
    description: "向另一个 BotInstance 发起异步协作工单（内置多跳 DFS 环检测）。",
    inputSchema: {
      type: "object",
      properties: {
        target_instance: { type: "string" },
        title: { type: "string" },
        details: { type: "string" },
        blocking: { type: "boolean" },
      },
      required: ["target_instance", "title", "details"],
    },
  },
  {
    name: "resolve_help",
    description: "目标方结单并解挂发起方。",
    inputSchema: {
      type: "object",
      properties: { ticket_id: { type: "string" }, result: { type: "string" } },
      required: ["ticket_id", "result"],
    },
  },
];

export const GLOBAL_TOOL_NAMES = new Set(["memory_read_topic", "memory_search", "skill_read"]);

export function getToolDefinitionsForScope(scope: McpScope): McpToolDefinition[] {
  if (scope.projectId === null || scope.instanceId === null) {
    return ALL_TOOL_DEFINITIONS.filter((t) => GLOBAL_TOOL_NAMES.has(t.name));
  }
  return ALL_TOOL_DEFINITIONS;
}

// Backward-compatible alias for Phase 1 imports
export const PHASE1_TOOL_DEFINITIONS = ALL_TOOL_DEFINITIONS;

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
  ).run(`brain:${scope.instanceId ?? scope.botId}`, action, refType, refId, JSON.stringify(detail), Date.now());
}

export function callPhase1Tool(
  ctx: McpToolContext,
  scope: McpScope,
  name: string,
  rawArgs: unknown
): McpToolResult {
  const { db } = ctx;

  // Read-only memory, skill & provider discovery tools
  if (name === "list_providers") {
    const allowedSet = ctx.allowedWorkerProviders?.length ? new Set(ctx.allowedWorkerProviders) : null;
    const rows = listProviders(db)
      .filter((p) => p.enabled === 1)
      .filter((p) => !allowedSet || allowedSet.has(p.provider_id))
      .map((p) => ({
        provider_id: p.provider_id,
        kind: p.kind,
        display_name: p.display_name,
        default_model: p.default_model,
        probe_status: p.probe_status,
        models: parseProviderModels(p).map((m) => ({ id: m.id, label: m.label, isDefault: m.isDefault })),
        capabilities: getDriverCapabilities(p.kind),
      }));
    return okJson({ providers: rows, current_session_provider_id: scope.sessionProviderId });
  }

  if (name === "memory_read_topic") {
    const parsed = MemoryReadTopicSchema.safeParse(rawArgs);
    if (!parsed.success) return errText(parsed.error.message);
    const targetProjectId = scope.projectId !== null ? scope.projectId : (parsed.data.project_id ?? null);
    const doc = readProjectTopic(db, scope.botId, targetProjectId, parsed.data.topic_name);
    if (!doc) return errText(`Topic not found: ${parsed.data.topic_name}`);
    return okJson({
      doc_id: doc.doc_id,
      scope: doc.scope,
      project_id: doc.project_id,
      rel_path: doc.rel_path,
      title: doc.title,
      version: doc.version,
      content: doc.content,
    });
  }

  if (name === "memory_search") {
    const parsed = MemorySearchSchema.safeParse(rawArgs);
    if (!parsed.success) return errText(parsed.error.message);
    const targetProjectId = scope.projectId !== null ? scope.projectId : (parsed.data.project_id ?? null);
    const hits = searchMemory(db, scope.botId, targetProjectId, parsed.data.query, parsed.data.limit);
    return okJson({ results: hits });
  }

  if (name === "skill_read") {
    const parsed = SkillReadSchema.safeParse(rawArgs);
    if (!parsed.success) return errText(parsed.error.message);
    try {
      const content = readBoundSkill(db, scope.botId, scope.instanceId, parsed.data.skill_id, parsed.data.file_path, ctx.registryRoot);
      return okJson({ skill_id: parsed.data.skill_id, content });
    } catch (err) {
      return errText(err instanceof Error ? err.message : String(err));
    }
  }

  const requireProjectScope = (): { instanceId: string; projectId: string } | McpToolResult => {
    if (!scope.instanceId || !scope.projectId) {
      return errText("当前为全局会话（未绑定代码仓库），不支持任务派发或跨 Bot 工单；请在该 Bot 下新建绑定项目的会话。");
    }
    return { instanceId: scope.instanceId, projectId: scope.projectId };
  };

  if (name === "list_tasks") {
    const projScope = requireProjectScope();
    if ("content" in projScope) return projScope;
    const parsed = ListTasksInputSchema.safeParse(rawArgs ?? {});
    if (!parsed.success) return errText(parsed.error.message);
    const limit = parsed.data.limit ?? 50;
    const rows = parsed.data.status
      ? (db
          .query(
            "SELECT task_id, slug, branch_name, status, attempt, tool_call_count, updated_at FROM tasks WHERE instance_id = ? AND status = ? ORDER BY updated_at DESC LIMIT ?"
          )
          .all(projScope.instanceId, parsed.data.status, limit) as Partial<TaskRow>[])
      : (db
          .query(
            "SELECT task_id, slug, branch_name, status, attempt, tool_call_count, updated_at FROM tasks WHERE instance_id = ? ORDER BY updated_at DESC LIMIT ?"
          )
          .all(projScope.instanceId, limit) as Partial<TaskRow>[]);
    return okJson({ tasks: rows });
  }

  if (name === "get_task_result") {
    const projScope = requireProjectScope();
    if ("content" in projScope) return projScope;
    const parsed = GetTaskResultInputSchema.safeParse(rawArgs);
    if (!parsed.success) return errText(parsed.error.message);
    const row = db
      .query(
        "SELECT task_id, slug, branch_name, base_sha, head_sha, merged_sha, status, diff_summary, checks_result, error_message, tool_call_count, updated_at FROM tasks WHERE task_id = ? AND instance_id = ?"
      )
      .get(parsed.data.task_id, projScope.instanceId) as Partial<TaskRow> | null;
    if (!row) return errText(`Task not found in this instance: ${parsed.data.task_id}`);
    return okJson(row);
  }

  // Write tools (ALL gated in BEGIN IMMEDIATE)
  if (name === "delegate_task") {
    const projScope = requireProjectScope();
    if ("content" in projScope) return projScope;
    const parsed = DelegateTaskInputSchema.safeParse(rawArgs);
    if (!parsed.success) return errText(parsed.error.message);
    const input = parsed.data;
    const providerId = input.provider_id ?? scope.sessionProviderId ?? null;
    if (providerId && ctx.allowedWorkerProviders?.length && !ctx.allowedWorkerProviders.includes(providerId)) {
      return errText(`Provider not allowed by whitelist: ${providerId}`);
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
             WHERE isx.instance_id = ? AND isx.enabled = 1 AND isx.scope IN ('worker', 'both') AND s.status = 'approved'
             UNION
             SELECT s.skill_id
             FROM bot_profile_skills bs
             JOIN skills s ON s.skill_id = bs.skill_id AND s.version = bs.skill_version
             WHERE bs.bot_id = ? AND bs.scope IN ('worker', 'both') AND s.status = 'approved'
               AND NOT EXISTS (
                 SELECT 1 FROM instance_skills dis
                 WHERE dis.instance_id = ? AND dis.skill_id = bs.skill_id AND dis.enabled = 0
               )`
          )
          .all(projScope.instanceId, scope.botId, projScope.instanceId) as Array<{ skill_id: string }>;
        const allowedSet = new Set(bound.map((b) => b.skill_id));
        for (const sk of input.skills) {
          if (!allowedSet.has(sk)) return errText(`Skill not bound/approved for worker scope: ${sk}`);
        }
      }

      const proj = db.query("SELECT machine_id FROM projects WHERE project_id = ?").get(projScope.projectId) as { machine_id: string } | null;
      if (!proj) return errText(`Project not found: ${projScope.projectId}`);

      const now = Date.now();
      const shortId = randomUUID().slice(0, 8);
      const taskId = `t_${shortId}`;
      const channelId = `ch_task_${shortId}`;
      const branchName = `task/${taskId}-${input.slug}`;
      const model =
        input.model ??
        (providerId === scope.sessionProviderId ? scope.sessionModel : null);

      db.query("INSERT INTO channels (channel_id, type, title, status, created_at) VALUES (?, 'task_chat', ?, 'open', ?)").run(channelId, input.slug, now);
      db.query(
        `INSERT INTO tasks (task_id, instance_id, origin_session_id, channel_id, machine_id, provider_id, model, slug, branch_name, resume_mode, status, brief, status_changed_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'prepare', 'queued', ?, ?, ?, ?)`
      ).run(
        taskId,
        projScope.instanceId,
        scope.sessionId,
        channelId,
        proj.machine_id,
        providerId,
        model,
        input.slug,
        branchName,
        input.brief,
        now,
        now,
        now
      );

      enqueueOutboxInTx(db, `spawn:${taskId}:1`, "spawn_task", { task_id: taskId, provider_id: providerId, model, skills: input.skills ?? [] }, proj.machine_id);
      writeAuditInTx(db, scope, "delegate_task", "task", taskId, { slug: input.slug, branchName, origin_session_id: scope.sessionId, provider_id: providerId });
      return okJson({ task_id: taskId, channel_id: channelId, branch_name: branchName, status: "queued" });
    });
  }

  if (name === "resume_task") {
    const projScope = requireProjectScope();
    if ("content" in projScope) return projScope;
    const parsed = ResumeTaskInputSchema.safeParse(rawArgs);
    if (!parsed.success) return errText(parsed.error.message);
    const input = parsed.data;
    return withImmediateTransaction(db, () => {
      const gate = checkWriteGateInTx(db, scope, ctx.onSteerAbsorbed);
      if (!gate.allowed) return errText(gate.errorText);

      const task = db.query("SELECT * FROM tasks WHERE task_id = ? AND instance_id = ?").get(input.task_id, projScope.instanceId) as TaskRow | null;
      if (!task) return errText(`Task not found in this instance: ${input.task_id}`);
      const allowedStatuses = new Set(["waiting_review", "merge_conflict", "paused_guardrail", "failed"]);
      if (!allowedStatuses.has(task.status)) return errText(`Cannot resume task in status '${task.status}'`);

      const now = Date.now();
      const hasWorktree = Boolean(task.worktree_path) && task.resources_released_at === null;
      const resumeMode = hasWorktree ? "resume" : "prepare";
      const nextAttempt = task.status === "failed" ? task.attempt + 1 : task.attempt;
      db.query(
        `UPDATE tasks SET status = 'queued', resume_mode = ?, pending_prompt = ?, attempt = ?, tool_call_count = 0, stall_alert_at = NULL, status_changed_at = ?, updated_at = ? WHERE task_id = ?`
      ).run(resumeMode, input.feedback, nextAttempt, now, now, task.task_id);
      enqueueOutboxInTx(db, `spawn:${task.task_id}:${nextAttempt}:${now}`, "spawn_task", { task_id: task.task_id, resume_mode: resumeMode }, task.machine_id);
      writeAuditInTx(db, scope, "resume_task", "task", task.task_id, { resumeMode, from: task.status });
      return okJson({ task_id: task.task_id, status: "queued", resume_mode: resumeMode, attempt: nextAttempt });
    });
  }

  if (name === "cancel_task") {
    const projScope = requireProjectScope();
    if ("content" in projScope) return projScope;
    const parsed = CancelTaskInputSchema.safeParse(rawArgs);
    if (!parsed.success) return errText(parsed.error.message);
    const input = parsed.data;
    return withImmediateTransaction(db, () => {
      const gate = checkWriteGateInTx(db, scope, ctx.onSteerAbsorbed);
      if (!gate.allowed) return errText(gate.errorText);

      const task = db.query("SELECT * FROM tasks WHERE task_id = ? AND instance_id = ?").get(input.task_id, projScope.instanceId) as TaskRow | null;
      if (!task) return errText(`Task not found in this instance: ${input.task_id}`);
      if (task.status === "merging") return errText("Cannot cancel a task while status is 'merging'.");
      if (task.status === "merged" || task.status === "cancelled") return errText(`Task is already terminal: ${task.status}`);

      const now = Date.now();
      const runningTurn = db.query("SELECT turn_id FROM turns WHERE channel_id = ? AND status = 'running' ORDER BY started_at DESC LIMIT 1").get(task.channel_id) as { turn_id: string } | null;
      db.query("UPDATE tasks SET status = 'cancelling', error_message = ?, stall_alert_at = NULL, status_changed_at = ?, updated_at = ? WHERE task_id = ?").run(input.reason, now, now, task.task_id);
      if (runningTurn) enqueueOutboxInTx(db, `cancel:${task.task_id}:${runningTurn.turn_id}`, "cancel_turn", { channel_id: task.channel_id, turn_id: runningTurn.turn_id, task_id: task.task_id }, task.machine_id);
      enqueueOutboxInTx(db, `teardown:${task.task_id}:${now}`, "teardown_task", { task_id: task.task_id, reason: input.reason }, task.machine_id);
      writeAuditInTx(db, scope, "cancel_task", "task", task.task_id, { reason: input.reason });
      return okJson({ task_id: task.task_id, status: "cancelling" });
    });
  }

  if (name === "request_help") {
    const projScope = requireProjectScope();
    if ("content" in projScope) return projScope;
    const parsed = RequestHelpSchema.safeParse(rawArgs);
    if (!parsed.success) return errText(parsed.error.message);
    try {
      return withImmediateTransaction(db, () => {
        const gate = checkWriteGateInTx(db, scope, ctx.onSteerAbsorbed);
        if (!gate.allowed) return errText(gate.errorText);
        const ticket = createTicketInTx(db, {
          fromInstanceId: projScope.instanceId,
          toInstanceId: parsed.data.target_instance,
          title: parsed.data.title,
          details: parsed.data.details,
          blocking: parsed.data.blocking,
        });
        writeAuditInTx(db, scope, "request_help", "ticket", ticket.ticket_id, { to: parsed.data.target_instance, blocking: ticket.blocking });
        return okJson({
          ticket_id: ticket.ticket_id,
          status: ticket.status,
          blocking: Boolean(ticket.blocking),
          note: ticket.blocking ? "工单已建并挂起，请结束本轮等待对方结单唤醒。" : "非阻塞工单已派发。",
        });
      });
    } catch (err) {
      return errText(err instanceof Error ? err.message : String(err));
    }
  }

  if (name === "resolve_help") {
    const projScope = requireProjectScope();
    if ("content" in projScope) return projScope;
    const parsed = ResolveHelpSchema.safeParse(rawArgs);
    if (!parsed.success) return errText(parsed.error.message);
    try {
      return withImmediateTransaction(db, () => {
        const gate = checkWriteGateInTx(db, scope, ctx.onSteerAbsorbed);
        if (!gate.allowed) return errText(gate.errorText);
        const ticket = resolveTicketInTx(db, parsed.data.ticket_id, projScope.instanceId, parsed.data.result);
        writeAuditInTx(db, scope, "resolve_help", "ticket", ticket.ticket_id, { status: ticket.status });
        return okJson({ ticket_id: ticket.ticket_id, status: ticket.status });
      });
    } catch (err) {
      return errText(err instanceof Error ? err.message : String(err));
    }
  }

  return errText(`Unknown MCP tool: ${name}`);
}

export const callMcpTool = callPhase1Tool;
