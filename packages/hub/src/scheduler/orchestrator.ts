import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import type { Database } from "bun:sqlite";
import type { MessageDelivery, TaskRow, WsEvent } from "@nudge/shared";
import { AcpClient, DEFAULT_OPENCODE_MODEL, openOpenCodeSession } from "../acp/index.ts";
import { insertMessage } from "../db/index.ts";
import type { ScopeResolver } from "../mcp/index.ts";
import type { ExecutorTransport } from "../transport/index.ts";
import {
  handleWorkerEndTurn,
  initProjectBrainWorktree,
  nudgePrepare,
  teardownTaskWorktree,
  type ProjectRow,
} from "../worktree/index.ts";
import {
  claimBrainInboxBatch,
  finishBrainTurn,
  listInstancesWithPendingBrainInbox,
} from "./brain-inbox.ts";
import { claimNextQueuedTask } from "./claim.ts";
import { scanExpiredTickets } from "../tickets/index.ts";
import { scanGuardrails } from "./guardrail.ts";
import { drainOutboxOnce, type OutboxRow } from "./outbox.ts";

export interface OrchestratorOptions {
  db: Database;
  transport: ExecutorTransport;
  scopeResolver: ScopeResolver;
  getMcpUrl: () => string;
  opencodeBin?: string;
  defaultModel?: string;
  wtConfigPath?: string;
  onWsEvent?: (ev: WsEvent) => void;
  onInboxAlert?: (alert: { type: string; title: string; refId: string }) => void;
  debounceMs?: number;
}

interface ActiveBrainSession {
  client: AcpClient;
  nonce: string;
  sessionId: string;
}

interface ActiveWorkerSession {
  client: AcpClient;
  sessionId: string;
}

export class NudgeOrchestrator {
  private brainSessions = new Map<string, ActiveBrainSession>();
  private brainBackoffUntil = new Map<string, number>();
  private workerSessions = new Map<string, ActiveWorkerSession>();
  private pendingPermissions = new Map<string, (decision: "allow" | "deny") => void>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private ticking = false;

  constructor(private readonly opts: OrchestratorOptions) {}

  startLoop(intervalMs = 1500): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.tick();
    }, intervalMs);
  }

  stopLoop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async shutdown(): Promise<void> {
    this.stopLoop();
    const stops: Promise<void>[] = [];
    for (const s of this.brainSessions.values()) stops.push(s.client.stop());
    for (const s of this.workerSessions.values()) stops.push(s.client.stop());
    this.brainSessions.clear();
    this.workerSessions.clear();
    await Promise.allSettled(stops);
  }

  decidePermission(requestId: string, decision: "allow" | "deny"): boolean {
    const row = this.opts.db
      .query("SELECT status FROM permission_requests WHERE request_id = ?")
      .get(requestId) as { status: string } | null;
    if (!row || row.status !== "pending") return false;
    this.opts.db
      .query("UPDATE permission_requests SET status = ?, decided_at = ? WHERE request_id = ?")
      .run(decision === "allow" ? "approved" : "denied", Date.now(), requestId);
    const resolver = this.pendingPermissions.get(requestId);
    if (resolver) {
      this.pendingPermissions.delete(requestId);
      resolver(decision);
    }
    this.opts.onWsEvent?.({ type: "inbox_changed" });
    return true;
  }

  async sendHumanMessage(
    channelId: string,
    text: string,
    delivery: MessageDelivery = "queued"
  ): Promise<{ messageId: number; turnStarted: boolean }> {
    const msg = insertMessage(this.opts.db, {
      channelId,
      senderRole: "human",
      senderId: "human:console",
      content: text,
      delivery,
    });
    this.opts.onWsEvent?.({ type: "message_upsert", channelId, message: msg });

    // Check if this is a brain channel
    const inst = this.opts.db
      .query("SELECT * FROM bot_instances WHERE brain_channel_id = ?")
      .get(channelId) as { instance_id: string; status: string } | null;
    if (inst) {
      const active = this.brainSessions.get(inst.instance_id);
      if (delivery === "redirect" && active?.client.currentTurnId) {
        await active.client.cancel(active.client.currentTurnId);
      }
      if (inst.status === "idle") {
        void this.runBrainPrompt(inst.instance_id, text, [msg.id], []);
        return { messageId: msg.id, turnStarted: true };
      }
      return { messageId: msg.id, turnStarted: false };
    }

    // Check if this is a task (Subagent) channel -> human_active protection (v5.4 §5.2 & §10.1)
    const task = this.opts.db
      .query("SELECT * FROM tasks WHERE channel_id = ?")
      .get(channelId) as TaskRow | null;
    if (task) {
      const now = Date.now();
      this.opts.db
        .query(
          "UPDATE tasks SET human_intervened = 1, status = CASE WHEN status IN ('running','waiting_review','merge_conflict','failed','paused_guardrail') THEN 'human_active' ELSE status END, pending_prompt = ?, status_changed_at = ?, updated_at = ? WHERE task_id = ?"
        )
        .run(text, now, now, task.task_id);
      this.opts.onWsEvent?.({
        type: "task_status",
        taskId: task.task_id,
        status: "human_active",
        updatedAt: now,
      });

      const activeWorker = this.workerSessions.get(task.task_id);
      if (delivery === "redirect" && activeWorker?.client.currentTurnId) {
        await activeWorker.client.cancel(activeWorker.client.currentTurnId);
      }
      if (!activeWorker?.client.currentTurnId) {
        void this.runWorkerPrompt(task.task_id, text, true);
        return { messageId: msg.id, turnStarted: true };
      }
    }

    return { messageId: msg.id, turnStarted: false };
  }

  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      await drainOutboxOnce(this.opts.db, (ev) => this.handleOutboxEvent(ev));
      scanExpiredTickets(this.opts.db);
      const gr = scanGuardrails(this.opts.db);
      for (const tid of gr.guardrailTriggeredTaskIds) {
        const active = this.workerSessions.get(tid);
        if (active?.client.currentTurnId) await active.client.cancel(active.client.currentTurnId);
        this.opts.onWsEvent?.({ type: "inbox_changed" });
      }
      for (const tid of gr.sleepHumanActiveTaskIds) {
        const active = this.workerSessions.get(tid);
        if (active) {
          await active.client.stop();
          this.workerSessions.delete(tid);
        }
        this.opts.db.query("UPDATE tasks SET runtime_id = NULL WHERE task_id = ?").run(tid);
      }

      // Claim queued tasks on online machines
      const machines = this.opts.db
        .query("SELECT machine_id FROM machines WHERE status = 'online'")
        .all() as Array<{ machine_id: string }>;
      for (const m of machines) {
        const claimed = claimNextQueuedTask(this.opts.db, m.machine_id);
        if (claimed) {
          void this.executeClaimedTask(claimed);
        }
      }

      // Check pending brain_inbox_events
      const instIds = listInstancesWithPendingBrainInbox(this.opts.db);
      for (const instanceId of instIds) {
        if ((this.brainBackoffUntil.get(instanceId) ?? 0) > Date.now()) continue;
        const turnId = `turn_${randomUUID().slice(0, 8)}`;
        const batch = claimBrainInboxBatch(this.opts.db, instanceId, turnId, {
          debounceMs: this.opts.debounceMs ?? 5000,
        });
        if (batch) {
          void this.runBrainPrompt(instanceId, batch.promptText, [], batch.eventIds, turnId);
        }
      }
    } finally {
      this.ticking = false;
    }
  }

  private async handleOutboxEvent(ev: OutboxRow): Promise<void> {
    const payload = JSON.parse(ev.payload || "{}") as Record<string, unknown>;
    if (ev.event_type === "spawn_task") {
      const taskId = String(payload.task_id ?? "");
      const task = this.opts.db.query("SELECT * FROM tasks WHERE task_id = ?").get(taskId) as TaskRow | null;
      if (task && task.status === "queued") {
        // Claim loop will launch it respecting max_slots
        return;
      }
      return;
    }
    if (ev.event_type === "cancel_turn") {
      const taskId = typeof payload.task_id === "string" ? payload.task_id : null;
      const turnId = String(payload.turn_id ?? "");
      if (taskId) {
        await this.workerSessions.get(taskId)?.client.cancel(turnId);
      }
      return;
    }
    if (ev.event_type === "teardown_task") {
      const taskId = String(payload.task_id ?? "");
      const active = this.workerSessions.get(taskId);
      if (active) {
        await active.client.stop();
        this.workerSessions.delete(taskId);
      }
      await teardownTaskWorktree(this.opts.db, this.opts.transport, taskId, {
        wtConfigPath: this.opts.wtConfigPath,
        targetStatus: "cancelled",
      });
      this.opts.onWsEvent?.({ type: "inbox_changed" });
    }
  }

  private async executeClaimedTask(task: TaskRow): Promise<void> {
    try {
      let prompt = task.pending_prompt ?? task.brief;
      if (task.status === "preparing") {
        await nudgePrepare(this.opts.db, this.opts.transport, task.task_id, {
          wtConfigPath: this.opts.wtConfigPath,
        });
        const now = Date.now();
        this.opts.db
          .query(
            "UPDATE tasks SET status = 'running', pending_prompt = NULL, status_changed_at = ?, updated_at = ? WHERE task_id = ?"
          )
          .run(now, now, task.task_id);
        prompt = task.brief;
      }
      await this.runWorkerPrompt(task.task_id, prompt, task.human_intervened === 1);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.opts.db
        .query(
          "UPDATE tasks SET status = 'failed', error_message = ?, runtime_id = NULL, status_changed_at = ?, updated_at = ? WHERE task_id = ?"
        )
        .run(msg, Date.now(), Date.now(), task.task_id);
      this.opts.onWsEvent?.({ type: "inbox_changed" });
      this.opts.onInboxAlert?.({ type: "task_failed", title: task.slug, refId: task.task_id });
    }
  }

  private async ensureBrainSession(instanceId: string): Promise<ActiveBrainSession> {
    const existing = this.brainSessions.get(instanceId);
    if (existing?.client.runtimeId) return existing;

    const inst = this.opts.db
      .query("SELECT * FROM bot_instances WHERE instance_id = ?")
      .get(instanceId) as {
      instance_id: string;
      project_id: string;
      brain_channel_id: string;
      brain_cli_session_id: string | null;
    } | null;
    if (!inst) throw new Error(`Instance not found: ${instanceId}`);

    const project = this.opts.db
      .query("SELECT * FROM projects WHERE project_id = ?")
      .get(inst.project_id) as ProjectRow | null;
    if (!project) throw new Error(`Project not found: ${inst.project_id}`);

    const { brainWorktreePath } = await initProjectBrainWorktree(
      this.opts.db,
      this.opts.transport,
      project.project_id,
      this.opts.wtConfigPath
    );

    this.opts.scopeResolver.revokeInstanceTokens(instanceId);
    const { token, nonce } = this.opts.scopeResolver.issueToken({ instanceId });

    const opened = await openOpenCodeSession({
      db: this.opts.db,
      transport: this.opts.transport,
      machine: project.machine_id,
      cwd: brainWorktreePath,
      channelId: inst.brain_channel_id,
      role: "brain",
      senderId: instanceId,
      model: this.opts.defaultModel ?? DEFAULT_OPENCODE_MODEL,
      command: this.opts.opencodeBin,
      sessionId: inst.brain_cli_session_id,
      mcp: { url: this.opts.getMcpUrl(), token, name: "nudge" },
      onWsEvent: this.opts.onWsEvent,
    });

    this.opts.db
      .query(
        "UPDATE bot_instances SET brain_runtime_id = ?, brain_cli_session_id = ?, brain_session_started_at = COALESCE(brain_session_started_at, ?) WHERE instance_id = ?"
      )
      .run(opened.client.runtimeId, opened.sessionId, Date.now(), instanceId);

    const session: ActiveBrainSession = {
      client: opened.client,
      nonce,
      sessionId: opened.sessionId,
    };
    this.brainSessions.set(instanceId, session);
    return session;
  }

  private async runBrainPrompt(
    instanceId: string,
    text: string,
    humanMessageIds: number[],
    brainInboxEventIds: number[],
    forcedTurnId?: string
  ): Promise<void> {
    const turnId = forcedTurnId ?? `turn_${randomUUID().slice(0, 8)}`;
    if (humanMessageIds.length > 0) {
      const now = Date.now();
      for (const id of humanMessageIds) {
        this.opts.db.query("UPDATE messages SET absorbed_at = ? WHERE id = ? AND absorbed_at IS NULL").run(now, id);
      }
    }
    this.opts.db
      .query("UPDATE bot_instances SET status = 'busy' WHERE instance_id = ? AND status = 'idle'")
      .run(instanceId);

    let clean = false;
    try {
      const session = await this.ensureBrainSession(instanceId);
      const res = await session.client.prompt(turnId, text);
      clean = res.stopReason === "end_turn";
      if (clean) {
        this.brainBackoffUntil.delete(instanceId);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[brain:${instanceId}] turn failed:`, err);
      this.brainBackoffUntil.set(instanceId, Date.now() + 15_000);
      if (msg.includes("timeout") || msg.includes("active ACP prompt")) {
        const s = this.brainSessions.get(instanceId);
        this.brainSessions.delete(instanceId);
        await s?.client.stop().catch(() => {});
      }
    } finally {
      const { hasMorePending } = finishBrainTurn(this.opts.db, instanceId, brainInboxEventIds, clean, Date.now(), turnId);
      // Drain any queued/redirect human messages or new brain inbox events immediately
      const inst = this.opts.db
        .query("SELECT brain_channel_id, status FROM bot_instances WHERE instance_id = ?")
        .get(instanceId) as { brain_channel_id: string; status: string } | null;
      if (inst && inst.status === "idle") {
        const nextHuman = this.opts.db
          .query(
            "SELECT id, content FROM messages WHERE channel_id = ? AND sender_role = 'human' AND absorbed_at IS NULL ORDER BY seq ASC LIMIT 1"
          )
          .get(inst.brain_channel_id) as { id: number; content: string } | null;
        if (nextHuman) {
          void this.runBrainPrompt(instanceId, nextHuman.content, [nextHuman.id], []);
        } else if (clean && hasMorePending) {
          void this.tick();
        }
      }
    }
  }

  private async runWorkerPrompt(taskId: string, text: string, keepHumanActive: boolean): Promise<void> {
    const task = this.opts.db.query("SELECT * FROM tasks WHERE task_id = ?").get(taskId) as TaskRow | null;
    if (!task) return;
    if (!task.worktree_path || !existsSync(task.worktree_path)) {
      await nudgePrepare(this.opts.db, this.opts.transport, taskId, {
        wtConfigPath: this.opts.wtConfigPath,
      });
    }
    const freshTask = this.opts.db.query("SELECT * FROM tasks WHERE task_id = ?").get(taskId) as TaskRow;
    const inst = this.opts.db
      .query("SELECT project_id FROM bot_instances WHERE instance_id = ?")
      .get(freshTask.instance_id) as { project_id: string };
    const project = this.opts.db
      .query("SELECT * FROM projects WHERE project_id = ?")
      .get(inst.project_id) as ProjectRow;

    let session = this.workerSessions.get(taskId);
    if (!session?.client.runtimeId) {
      const opened = await openOpenCodeSession({
        db: this.opts.db,
        transport: this.opts.transport,
        machine: project.machine_id,
        cwd: freshTask.worktree_path!,
        channelId: freshTask.channel_id,
        role: "worker",
        senderId: taskId,
        taskId,
        model: this.opts.defaultModel ?? DEFAULT_OPENCODE_MODEL,
        command: this.opts.opencodeBin,
        sessionId: freshTask.cli_session_id,
        onWsEvent: this.opts.onWsEvent,
        onPermission: async (req) => {
          const title = String(req.toolCall?.title ?? "");
          const highRisk = /git\s+push|rm\s+-rf/.test(title.toLowerCase());
          if (!highRisk) return "allow";
          const requestId = `perm_${randomUUID().slice(0, 8)}`;
          this.opts.db
            .query(
              "INSERT INTO permission_requests (request_id, channel_id, task_id, instance_id, tool_name, detail, status, created_at) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)"
            )
            .run(requestId, freshTask.channel_id, taskId, freshTask.instance_id, title, JSON.stringify(req), Date.now());
          this.opts.onWsEvent?.({ type: "inbox_changed" });
          this.opts.onInboxAlert?.({ type: "permission", title: `${freshTask.slug}: ${title}`, refId: requestId });
          return new Promise<"allow" | "deny">((resolve) => {
            this.pendingPermissions.set(requestId, resolve);
          });
        },
      });
      session = { client: opened.client, sessionId: opened.sessionId };
      this.workerSessions.set(taskId, session);
      this.opts.db
        .query("UPDATE tasks SET runtime_id = ?, cli_session_id = ?, updated_at = ? WHERE task_id = ?")
        .run(opened.client.runtimeId, opened.sessionId, Date.now(), taskId);
    }

    const turnId = `turn_${randomUUID().slice(0, 8)}`;
    const res = await session.client.prompt(turnId, text);
    if (res.stopReason !== "end_turn") return;

    const latest = this.opts.db.query("SELECT * FROM tasks WHERE task_id = ?").get(taskId) as TaskRow;
    if (keepHumanActive || latest.human_intervened === 1) {
      return;
    }

    await session.client.stop();
    this.workerSessions.delete(taskId);
    await handleWorkerEndTurn(this.opts.db, this.opts.transport, taskId, {
      wtConfigPath: this.opts.wtConfigPath,
    });
    this.opts.onWsEvent?.({
      type: "task_status",
      taskId,
      status: "waiting_review",
      updatedAt: Date.now(),
    });
    this.opts.onWsEvent?.({ type: "inbox_changed" });
    this.opts.onInboxAlert?.({ type: "review", title: latest.slug, refId: taskId });
  }
}
