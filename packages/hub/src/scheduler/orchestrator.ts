import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Database } from "bun:sqlite";
import type {
  MessageDelivery,
  ProviderRow,
  SenderRole,
  SessionRow,
  TaskRow,
  WsEvent,
} from "@nudge/shared";
import {
  buildDeltaPrelude,
  buildHandoffPrelude,
  getChannelMaxSeq,
  getProviderThread,
  insertProviderSwitchDivider,
  isBrainCapableKind,
  isHighRiskTool,
  isRetryableProviderError,
  openAgentSession,
  upsertProviderThread,
  type AgentEvent,
  type AgentSession,
} from "../agents/index.ts";
import {
  getDefaultBrainProvider,
  getProvider,
  insertMessage,
  parseProviderArgs,
  saveProviderModels,
  upsertToolCallMessage,
} from "../db/index.ts";
import type { ScopeResolver } from "../mcp/index.ts";
import { withLocalhostNoProxy } from "../platform/index.ts";
import { scanExpiredTickets } from "../tickets/index.ts";
import type { ExecutorTransport } from "../transport/index.ts";
import {
  ensureSessionWorktree,
  handleWorkerEndTurn,
  nudgePrepare,
  teardownTaskWorktree,
  type ProjectRow,
} from "../worktree/index.ts";
import {
  claimBrainInboxBatch,
  finishBrainTurn,
  listSessionsWithPendingBrainInbox,
} from "./brain-inbox.ts";
import { claimNextQueuedTask } from "./claim.ts";
import { scanGuardrails } from "./guardrail.ts";
import { drainOutboxOnce, type OutboxRow } from "./outbox.ts";

const MAX_STDERR_LINES = 200;

export interface OrchestratorOptions {
  db: Database;
  transport: ExecutorTransport;
  scopeResolver: ScopeResolver;
  getMcpUrl: () => string;
  wtConfigPath?: string;
  onWsEvent?: (ev: WsEvent) => void;
  onInboxAlert?: (alert: { type: string; title: string; refId: string }) => void;
  debounceMs?: number;
  flushIntervalMs?: number;
}

interface StreamBuffer {
  kind: "text" | "thought";
  turnId: string;
  content: string;
}

class SessionEventSink {
  private streamBuf: StreamBuffer | null = null;
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private lastError: { turnId: string; message: string; code?: string; willRetry?: boolean } | null = null;

  clearLastError(): void {
    this.lastError = null;
  }

  getLastError(): { turnId: string; message: string; code?: string; willRetry?: boolean } | null {
    return this.lastError;
  }

  constructor(
    private readonly db: Database,
    private readonly channelId: string,
    private readonly senderRole: Extract<SenderRole, "brain" | "worker">,
    private readonly senderId: string,
    private readonly taskId: string | null,
    private readonly onWsEvent?: (ev: WsEvent) => void,
    private readonly onStderrLine?: (line: string) => void,
    private readonly flushIntervalMs = 2000
  ) {}

  handle(ev: AgentEvent): void {
    if (ev.type === "text_delta" || ev.type === "thought_delta") {
      const kind: "text" | "thought" = ev.type === "thought_delta" ? "thought" : "text";
      if (this.streamBuf && (this.streamBuf.kind !== kind || this.streamBuf.turnId !== ev.turnId)) {
        this.flush();
      }
      if (!this.streamBuf) {
        this.streamBuf = { kind, turnId: ev.turnId, content: ev.delta };
      } else {
        this.streamBuf.content += ev.delta;
      }
      this.onWsEvent?.({
        type: "message_delta",
        channelId: this.channelId,
        turnId: ev.turnId,
        kind,
        delta: ev.delta,
      });
      if (!this.flushTimer) {
        this.flushTimer = setTimeout(() => this.flush(), this.flushIntervalMs);
      }
      return;
    }

    if (ev.type === "tool_call") {
      this.flush();
      const { row } = upsertToolCallMessage(this.db, {
        channelId: this.channelId,
        turnId: ev.turnId === "unknown" ? null : ev.turnId,
        toolCallId: ev.toolCallId,
        senderRole: this.senderRole,
        senderId: this.senderId,
        content: ev.title,
        preserveExistingTitle: ev.preserveExistingTitle,
        meta: {
          status: ev.status,
          kind: ev.kind ?? null,
          rawInput: ev.rawInput ?? null,
          rawOutput: ev.rawOutput ?? null,
        },
        taskId: this.taskId,
      });
      this.onWsEvent?.({
        type: "message_upsert",
        channelId: this.channelId,
        message: row,
      });
      return;
    }

    if (ev.type === "error") {
      this.flush();
      this.lastError = {
        turnId: ev.turnId,
        message: ev.message,
        code: ev.code,
        willRetry: ev.willRetry,
      };
      const label = ev.code ? `[${ev.code}] ` : "";
      const row = insertMessage(this.db, {
        channelId: this.channelId,
        turnId: ev.turnId === "unknown" ? null : ev.turnId,
        kind: "system",
        senderRole: "system",
        senderId: this.senderId,
        content: ev.willRetry
          ? `引擎重试中：${label}${ev.message}`
          : `引擎错误：${label}${ev.message}`,
        meta: ev.willRetry
          ? { error: false, retrying: true, code: ev.code ?? null }
          : { error: true, code: ev.code ?? null },
      });
      this.onWsEvent?.({
        type: "message_upsert",
        channelId: this.channelId,
        message: row,
      });
      return;
    }

    if (ev.type === "stderr_line") {
      this.onStderrLine?.(ev.line);
      return;
    }

    if (ev.type === "turn_end" || ev.type === "exit") {
      this.flush();
    }
  }

  flush(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    if (!this.streamBuf || !this.streamBuf.content) {
      this.streamBuf = null;
      return;
    }
    const buf = this.streamBuf;
    this.streamBuf = null;
    const row = insertMessage(this.db, {
      channelId: this.channelId,
      turnId: buf.turnId === "unknown" ? null : buf.turnId,
      kind: buf.kind,
      senderRole: this.senderRole,
      senderId: this.senderId,
      content: buf.content,
    });
    this.onWsEvent?.({
      type: "message_upsert",
      channelId: this.channelId,
      message: row,
    });
  }
}

interface ActiveBrainSession {
  agent: AgentSession;
  sink: SessionEventSink;
  providerId: string;
  model: string | null;
  nonce: string;
}

interface ActiveWorkerSession {
  agent: AgentSession;
  sink: SessionEventSink;
}

export interface StderrEntry {
  line: string;
  ts: number;
}

export class NudgeOrchestrator {
  private brainSessions = new Map<string, ActiveBrainSession>();
  private sessionStderr = new Map<string, StderrEntry[]>();
  private sessionBackoffUntil = new Map<string, number>();
  private pendingPreludes = new Map<string, string>();
  private workerSessions = new Map<string, ActiveWorkerSession>();
  private workerStderr = new Map<string, StderrEntry[]>();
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
    for (const s of this.brainSessions.values()) {
      s.sink.flush();
      stops.push(s.agent.stop());
    }
    for (const s of this.workerSessions.values()) {
      s.sink.flush();
      stops.push(s.agent.stop());
    }
    this.brainSessions.clear();
    this.workerSessions.clear();
    await Promise.allSettled(stops);
  }

  getWorkerStderr(taskId: string): StderrEntry[] {
    return [...(this.workerStderr.get(taskId) ?? [])];
  }

  getSessionSnapshot(sessionId: string) {
    const session = this.opts.db
      .query("SELECT * FROM sessions WHERE session_id = ?")
      .get(sessionId) as SessionRow | null;
    if (!session) return null;

    if (session.instance_id === null) {
      return {
        session,
        tasks: [],
        logs: {},
        activeWorkerIds: Array.from(this.workerSessions.keys()),
      };
    }

    const tasks = this.opts.db
      .query(
        `SELECT task_id, instance_id, origin_session_id, channel_id, provider_id, model, slug, branch_name, brief, status, attempt, tool_call_count, stall_alert_at, human_intervened, error_message, diff_summary, updated_at
         FROM tasks
         WHERE instance_id = ?
         ORDER BY CASE WHEN origin_session_id = ? THEN 0 ELSE 1 END, updated_at DESC`
      )
      .all(session.instance_id, sessionId) as Array<Record<string, unknown>>;

    const logs: Record<string, StderrEntry[]> = {};
    for (const t of tasks) {
      const tid = String(t.task_id);
      const entries = this.workerStderr.get(tid);
      if (entries?.length) logs[tid] = [...entries];
    }

    return {
      session,
      tasks,
      logs,
      activeWorkerIds: Array.from(this.workerSessions.keys()),
    };
  }

  async stopSession(sessionId: string): Promise<void> {
    const active = this.brainSessions.get(sessionId);
    if (active) {
      this.brainSessions.delete(sessionId);
      active.sink.flush();
      await active.agent.stop().catch(() => {});
    }
    this.opts.scopeResolver.revokeSessionTokens(sessionId);
    this.opts.db
      .query("UPDATE sessions SET runtime_id = NULL, status = 'idle', updated_at = ? WHERE session_id = ?")
      .run(Date.now(), sessionId);
  }

  private emitSessionStatus(sessionId: string): void {
    const sess = this.opts.db
      .query("SELECT * FROM sessions WHERE session_id = ?")
      .get(sessionId) as SessionRow | null;
    if (!sess) return;
    this.opts.onWsEvent?.({
      type: "session_status",
      sessionId: sess.session_id,
      status: sess.status,
      providerId: sess.provider_id,
      model: sess.model,
      stagedProviderId: sess.staged_provider_id,
      stagedModel: sess.staged_model,
      updatedAt: sess.updated_at,
    });
  }

  private appendSessionStderr(sessionId: string, line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;
    let arr = this.sessionStderr.get(sessionId);
    if (!arr) {
      arr = [];
      this.sessionStderr.set(sessionId, arr);
    }
    arr.push({ line: trimmed, ts: Date.now() });
    if (arr.length > MAX_STDERR_LINES) arr.splice(0, arr.length - MAX_STDERR_LINES);
  }

  private getSessionStderrTail(sessionId: string, lines = 3): string | null {
    const arr = this.sessionStderr.get(sessionId);
    if (!arr?.length) return null;
    return arr.slice(-lines).map((e) => e.line).join(" | ");
  }

  private appendWorkerStderr(taskId: string, line: string): void {
    const ts = Date.now();
    let arr = this.workerStderr.get(taskId);
    if (!arr) {
      arr = [];
      this.workerStderr.set(taskId, arr);
    }
    arr.push({ line, ts });
    if (arr.length > MAX_STDERR_LINES) arr.splice(0, arr.length - MAX_STDERR_LINES);
    this.opts.onWsEvent?.({ type: "worker_stderr", taskId, line, ts });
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

  /**
   * Switches a session's provider and/or model.
   * - If the session is currently busy, stages the switch (`staged_provider_id` / `staged_model`).
   * - If idle, applies immediately (same-provider hot-swap when supported, or cross-provider handoff).
   */
  async requestSessionSwitch(
    sessionId: string,
    target: { providerId?: string; model?: string | null }
  ): Promise<{ staged: boolean; session: SessionRow }> {
    const sess = this.opts.db
      .query("SELECT * FROM sessions WHERE session_id = ?")
      .get(sessionId) as SessionRow | null;
    if (!sess) throw new Error(`Session not found: ${sessionId}`);

    const nextProviderId = target.providerId ?? sess.provider_id;
    const provider = getProvider(this.opts.db, nextProviderId);
    if (!provider) throw new Error(`Provider not found: ${nextProviderId}`);
    if (!provider.enabled) throw new Error(`Provider '${nextProviderId}' is disabled`);
    if (!isBrainCapableKind(provider.kind)) {
      const err = new Error(
        `Provider '${nextProviderId}' (${provider.kind}) 不支持 MCP 注入，不能用于主会话`
      );
      (err as any).code = "PROVIDER_NOT_BRAIN_CAPABLE";
      throw err;
    }

    const nextModel =
      target.model !== undefined
        ? target.model
        : nextProviderId === sess.provider_id
          ? sess.model
          : provider.default_model;

    if (sess.status === "busy") {
      const now = Date.now();
      this.opts.db
        .query(
          "UPDATE sessions SET staged_provider_id = ?, staged_model = ?, updated_at = ? WHERE session_id = ?"
        )
        .run(nextProviderId, nextModel, now, sessionId);
      this.emitSessionStatus(sessionId);
      const updated = this.opts.db
        .query("SELECT * FROM sessions WHERE session_id = ?")
        .get(sessionId) as SessionRow;
      return { staged: true, session: updated };
    }

    const updated = await this.applySessionSwitch(sess, provider, nextModel);
    return { staged: false, session: updated };
  }

  private async applySessionSwitch(
    sess: SessionRow,
    targetProvider: ProviderRow,
    targetModel: string | null
  ): Promise<SessionRow> {
    const now = Date.now();
    const isProviderChange = targetProvider.provider_id !== sess.provider_id;

    if (!isProviderChange) {
      const active = this.brainSessions.get(sess.session_id);
      if (active && targetModel) {
        if (active.agent.capabilities.supportsModelHotSwap && active.agent.setModel) {
          const ok = await active.agent.setModel(targetModel).catch(() => false);
          if (ok) active.model = targetModel;
          else await this.stopSession(sess.session_id);
        } else {
          await this.stopSession(sess.session_id);
        }
      }
      this.opts.db
        .query(
          "UPDATE sessions SET model = ?, staged_provider_id = NULL, staged_model = NULL, updated_at = ? WHERE session_id = ?"
        )
        .run(targetModel, now, sess.session_id);
      this.emitSessionStatus(sess.session_id);
      return this.opts.db
        .query("SELECT * FROM sessions WHERE session_id = ?")
        .get(sess.session_id) as SessionRow;
    }

    // Cross-provider switch: record old provider cursor, stop old runtime, prepare prelude
    const maxSeq = getChannelMaxSeq(this.opts.db, sess.channel_id);
    const active = this.brainSessions.get(sess.session_id);
    if (active?.agent.threadRef) {
      upsertProviderThread(
        this.opts.db,
        sess.session_id,
        sess.provider_id,
        active.agent.threadRef,
        maxSeq,
        now
      );
    }
    await this.stopSession(sess.session_id);

    const existingTargetThread = getProviderThread(
      this.opts.db,
      sess.session_id,
      targetProvider.provider_id
    );
    const prelude = existingTargetThread
      ? buildDeltaPrelude(
          this.opts.db,
          sess.channel_id,
          existingTargetThread.last_synced_seq,
          sess.provider_id,
          targetProvider.provider_id
        )
      : buildHandoffPrelude(
          this.opts.db,
          sess.instance_id,
          sess.channel_id,
          sess.provider_id,
          targetProvider.provider_id
        );
    if (prelude) {
      this.pendingPreludes.set(sess.session_id, prelude);
    }

    const divider = insertProviderSwitchDivider(
      this.opts.db,
      sess.channel_id,
      sess.provider_id,
      targetProvider.provider_id,
      targetModel
    );
    this.opts.onWsEvent?.({
      type: "message_upsert",
      channelId: sess.channel_id,
      message: divider,
    });

    this.opts.db
      .query(
        "UPDATE sessions SET provider_id = ?, model = ?, staged_provider_id = NULL, staged_model = NULL, runtime_id = NULL, updated_at = ? WHERE session_id = ?"
      )
      .run(targetProvider.provider_id, targetModel, now, sess.session_id);
    this.emitSessionStatus(sess.session_id);

    return this.opts.db
      .query("SELECT * FROM sessions WHERE session_id = ?")
      .get(sess.session_id) as SessionRow;
  }

  private async flushStagedSwitchIfAny(sessionId: string): Promise<void> {
    const sess = this.opts.db
      .query("SELECT * FROM sessions WHERE session_id = ?")
      .get(sessionId) as SessionRow | null;
    if (!sess || sess.status !== "idle") return;
    if (!sess.staged_provider_id && sess.staged_model === null) return;
    const providerId = sess.staged_provider_id ?? sess.provider_id;
    const provider = getProvider(this.opts.db, providerId);
    if (!provider || !provider.enabled || !isBrainCapableKind(provider.kind)) {
      this.opts.db
        .query("UPDATE sessions SET staged_provider_id = NULL, staged_model = NULL WHERE session_id = ?")
        .run(sessionId);
      return;
    }
    await this.applySessionSwitch(sess, provider, sess.staged_model ?? sess.model);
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

    // Check if this is a Session channel
    const sess = this.opts.db
      .query("SELECT * FROM sessions WHERE channel_id = ?")
      .get(channelId) as SessionRow | null;
    if (sess) {
      const active = this.brainSessions.get(sess.session_id);
      if (delivery === "redirect" && active?.agent.activeTurnId) {
        await active.agent.cancel(active.agent.activeTurnId);
      }
      if (delivery === "steer" && active?.agent.activeTurnId && active.agent.capabilities.supportsSteer && active.agent.steer) {
        const steered = await active.agent.steer(text).catch(() => false);
        if (steered) {
          this.opts.db
            .query("UPDATE messages SET absorbed_at = ? WHERE id = ? AND absorbed_at IS NULL")
            .run(Date.now(), msg.id);
        }
      }
      if (sess.status === "idle") {
        void this.runSessionPrompt(sess.session_id, text, [msg.id], []);
        return { messageId: msg.id, turnStarted: true };
      }
      return { messageId: msg.id, turnStarted: false };
    }

    // Check if this is a Task (Subagent) channel -> human_active protection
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
      if (delivery === "redirect" && activeWorker?.agent.activeTurnId) {
        await activeWorker.agent.cancel(activeWorker.agent.activeTurnId);
      }
      if (!activeWorker?.agent.activeTurnId) {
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
        if (active?.agent.activeTurnId) await active.agent.cancel(active.agent.activeTurnId);
        this.opts.onWsEvent?.({ type: "inbox_changed" });
      }
      for (const tid of gr.sleepHumanActiveTaskIds) {
        const active = this.workerSessions.get(tid);
        if (active) {
          active.sink.flush();
          await active.agent.stop();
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

      // Check pending brain_inbox_events routed per session
      const sessionIds = listSessionsWithPendingBrainInbox(this.opts.db);
      for (const sessionId of sessionIds) {
        if ((this.sessionBackoffUntil.get(sessionId) ?? 0) > Date.now()) continue;
        const turnId = `turn_${randomUUID().slice(0, 8)}`;
        const batch = claimBrainInboxBatch(this.opts.db, sessionId, turnId, {
          debounceMs: this.opts.debounceMs ?? 5000,
        });
        if (batch) {
          void this.runSessionPrompt(sessionId, batch.promptText, [], batch.eventIds, turnId);
        }
      }
    } finally {
      this.ticking = false;
    }
  }

  private async handleOutboxEvent(ev: OutboxRow): Promise<void> {
    const payload = JSON.parse(ev.payload || "{}") as Record<string, unknown>;
    if (ev.event_type === "spawn_task") {
      return;
    }
    if (ev.event_type === "cancel_turn") {
      const taskId = typeof payload.task_id === "string" ? payload.task_id : null;
      const turnId = String(payload.turn_id ?? "");
      if (taskId) {
        await this.workerSessions.get(taskId)?.agent.cancel(turnId);
      }
      return;
    }
    if (ev.event_type === "teardown_task") {
      const taskId = String(payload.task_id ?? "");
      const active = this.workerSessions.get(taskId);
      if (active) {
        active.sink.flush();
        await active.agent.stop();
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

  private async ensureBrainSession(sessionId: string): Promise<ActiveBrainSession> {
    const existing = this.brainSessions.get(sessionId);
    if (existing?.agent.runtimeId) return existing;

    const sess = this.opts.db
      .query("SELECT * FROM sessions WHERE session_id = ?")
      .get(sessionId) as SessionRow | null;
    if (!sess) throw new Error(`Session not found: ${sessionId}`);

    const provider = getProvider(this.opts.db, sess.provider_id) ?? getDefaultBrainProvider(this.opts.db);
    if (!provider) throw new Error(`No enabled Brain provider configured for session ${sessionId}`);

    let machine = "local";
    let cwd: string;
    if (sess.project_id && sess.instance_id) {
      const project = this.opts.db
        .query("SELECT * FROM projects WHERE project_id = ?")
        .get(sess.project_id) as ProjectRow | null;
      if (!project) throw new Error(`Project not found: ${sess.project_id}`);
      const { worktreePath } = await ensureSessionWorktree(
        this.opts.db,
        this.opts.transport,
        sessionId,
        { wtConfigPath: this.opts.wtConfigPath }
      );
      machine = project.machine_id;
      cwd = worktreePath;
    } else {
      cwd = join(homedir(), ".nudge", "bots", sess.bot_id, "workspace");
      mkdirSync(cwd, { recursive: true });
    }

    this.opts.scopeResolver.revokeSessionTokens(sessionId);
    const { token, nonce } = this.opts.scopeResolver.issueToken({ sessionId });

    const prevThread = getProviderThread(this.opts.db, sessionId, provider.provider_id);
    const sink = new SessionEventSink(
      this.opts.db,
      sess.channel_id,
      "brain",
      sessionId,
      null,
      this.opts.onWsEvent,
      (line) => this.appendSessionStderr(sessionId, line),
      this.opts.flushIntervalMs
    );

    const model = sess.model ?? provider.default_model ?? null;
    const agent = await openAgentSession({
      provider: {
        providerId: provider.provider_id,
        kind: provider.kind,
        binaryPath: provider.binary_path,
        args: parseProviderArgs(provider),
      },
      transport: this.opts.transport,
      machine,
      cwd,
      role: "brain",
      executionMode: "workspace_write",
      model,
      env: withLocalhostNoProxy(),
      threadRef: prevThread?.thread_ref ?? null,
      mcp: { url: this.opts.getMcpUrl(), token, name: "nudge" },
      onEvent: (ev) => sink.handle(ev),
      onModelsDiscovered: (models) => {
        if (models.length === 0) return;
        saveProviderModels(this.opts.db, provider.provider_id, models);
        this.opts.onWsEvent?.({ type: "providers_changed" });
      },
    });

    const now = Date.now();
    this.opts.db
      .query(
        "UPDATE sessions SET runtime_id = ?, session_started_at = COALESCE(session_started_at, ?), updated_at = ? WHERE session_id = ?"
      )
      .run(agent.runtimeId, now, now, sessionId);

    if (agent.threadRef) {
      upsertProviderThread(
        this.opts.db,
        sessionId,
        provider.provider_id,
        agent.threadRef,
        getChannelMaxSeq(this.opts.db, sess.channel_id),
        now
      );
    }

    const active: ActiveBrainSession = {
      agent,
      sink,
      providerId: provider.provider_id,
      model,
      nonce,
    };
    this.brainSessions.set(sessionId, active);
    return active;
  }

  private async runSessionPrompt(
    sessionId: string,
    text: string,
    humanMessageIds: number[],
    brainInboxEventIds: number[],
    forcedTurnId?: string
  ): Promise<void> {
    const turnId = forcedTurnId ?? `turn_${randomUUID().slice(0, 8)}`;
    await this.flushStagedSwitchIfAny(sessionId);

    const sessRow = this.opts.db
      .query("SELECT channel_id FROM sessions WHERE session_id = ?")
      .get(sessionId) as { channel_id: string } | null;
    if (!sessRow) return;

    const now = Date.now();
    this.opts.db
      .query("INSERT OR IGNORE INTO turns (turn_id, channel_id, status, started_at, ended_at) VALUES (?, ?, 'running', ?, NULL)")
      .run(turnId, sessRow.channel_id, now);

    if (humanMessageIds.length > 0) {
      for (const id of humanMessageIds) {
        this.opts.db
          .query("UPDATE messages SET absorbed_at = ? WHERE id = ? AND absorbed_at IS NULL")
          .run(now, id);
      }
    }

    this.opts.db
      .query("UPDATE sessions SET status = 'busy', updated_at = ? WHERE session_id = ? AND status = 'idle'")
      .run(now, sessionId);
    this.emitSessionStatus(sessionId);

    let clean = false;
    let failureMsg: string | null = null;
    let retryable = false;
    try {
      const session = await this.ensureBrainSession(sessionId);
      session.sink.clearLastError();
      const prelude = this.pendingPreludes.get(sessionId);
      const promptText = prelude ? `${prelude}\n\n${text}` : text;
      if (prelude) this.pendingPreludes.delete(sessionId);

      const res = await session.agent.prompt(turnId, promptText);
      clean = res.stopReason === "end_turn";
      if (clean) {
        this.sessionBackoffUntil.delete(sessionId);
        if (session.agent.threadRef) {
          upsertProviderThread(
            this.opts.db,
            sessionId,
            session.providerId,
            session.agent.threadRef,
            getChannelMaxSeq(this.opts.db, sessRow.channel_id)
          );
        }
      } else {
        const lastLiveErr = session.sink.getLastError();
        const stderrTail = this.getSessionStderrTail(sessionId);
        const resolvedErr = res.error ?? lastLiveErr?.message ?? stderrTail ?? `引擎返回非正常结束状态：${res.stopReason}`;
        failureMsg = resolvedErr;
        retryable = res.retryable ?? isRetryableProviderError(resolvedErr, res.errorCode);
        if (retryable) {
          this.sessionBackoffUntil.set(sessionId, Date.now() + 15_000);
        }
        const alreadyShownLive =
          lastLiveErr?.turnId === turnId &&
          lastLiveErr.willRetry !== true &&
          Boolean(res.error && lastLiveErr.message === res.error);
        if (res.stopReason === "error" && !alreadyShownLive) {
          const codePrefix = res.errorCode ? `[${res.errorCode}] ` : "";
          const errMsg = insertMessage(this.opts.db, {
            channelId: sessRow.channel_id,
            turnId,
            kind: "system",
            senderRole: "system",
            senderId: "system:orchestrator",
            content: `执行失败：${codePrefix}${failureMsg}`,
            meta: { error: true, code: res.errorCode ?? null, retryable },
          });
          this.opts.onWsEvent?.({
            type: "message_upsert",
            channelId: sessRow.channel_id,
            message: errMsg,
          });
        }
      }
    } catch (err) {
      const baseMsg = err instanceof Error ? err.message : String(err);
      const stderrTail = this.getSessionStderrTail(sessionId);
      const msg =
        stderrTail && /exited \(code=|spawn failed/i.test(baseMsg)
          ? `${baseMsg} — ${stderrTail}`
          : baseMsg;
      failureMsg = msg;
      retryable = isRetryableProviderError(msg);
      console.error(`[session:${sessionId}] turn failed:`, err);
      if (retryable) {
        this.sessionBackoffUntil.set(sessionId, Date.now() + 15_000);
      }
      const errMsg = insertMessage(this.opts.db, {
        channelId: sessRow.channel_id,
        turnId,
        kind: "system",
        senderRole: "system",
        senderId: "system:orchestrator",
        content: `执行失败：${msg}`,
        meta: { error: true, retryable },
      });
      this.opts.onWsEvent?.({
        type: "message_upsert",
        channelId: sessRow.channel_id,
        message: errMsg,
      });
      if (
        msg.includes("timeout") ||
        msg.includes("already active") ||
        msg.includes("exited") ||
        !this.brainSessions.get(sessionId)?.agent.runtimeId
      ) {
        await this.stopSession(sessionId);
      }
    } finally {
      const { hasMorePending, deadLettered } = finishBrainTurn(
        this.opts.db,
        sessionId,
        brainInboxEventIds,
        clean,
        Date.now(),
        turnId,
        { errorMessage: failureMsg, retryable }
      );
      if (deadLettered && retryable) {
        const noticeMsg = insertMessage(this.opts.db, {
          channelId: sessRow.channel_id,
          turnId,
          kind: "system",
          senderRole: "system",
          senderId: "system:orchestrator",
          content: "后台事件连续失败 3 次，已停止自动重试，请检查引擎状态或日志。",
          meta: { error: true },
        });
        this.opts.onWsEvent?.({
          type: "message_upsert",
          channelId: sessRow.channel_id,
          message: noticeMsg,
        });
      }
      await this.flushStagedSwitchIfAny(sessionId);
      this.emitSessionStatus(sessionId);

      const nextSess = this.opts.db
        .query("SELECT channel_id, status FROM sessions WHERE session_id = ?")
        .get(sessionId) as { channel_id: string; status: string } | null;
      if (nextSess && nextSess.status === "idle") {
        const nextHuman = this.opts.db
          .query(
            "SELECT id, content FROM messages WHERE channel_id = ? AND sender_role = 'human' AND absorbed_at IS NULL ORDER BY seq ASC LIMIT 1"
          )
          .get(nextSess.channel_id) as { id: number; content: string } | null;
        if (nextHuman) {
          void this.runSessionPrompt(sessionId, nextHuman.content, [nextHuman.id], []);
        } else if (clean && hasMorePending) {
          void this.tick();
        }
      }
    }
  }

  private resolveWorkerProvider(task: TaskRow): ProviderRow {
    if (task.provider_id) {
      const p = getProvider(this.opts.db, task.provider_id);
      if (p && p.enabled) return p;
    }
    if (task.origin_session_id) {
      const sess = this.opts.db
        .query("SELECT provider_id FROM sessions WHERE session_id = ?")
        .get(task.origin_session_id) as { provider_id: string } | null;
      if (sess?.provider_id) {
        const p = getProvider(this.opts.db, sess.provider_id);
        if (p && p.enabled) return p;
      }
    }
    const fallback = getDefaultBrainProvider(this.opts.db);
    if (fallback) return fallback;
    throw new Error(`No enabled provider available for worker task ${task.task_id}`);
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

    let active = this.workerSessions.get(taskId);
    if (!active?.agent.runtimeId) {
      const provider = this.resolveWorkerProvider(freshTask);
      const sink = new SessionEventSink(
        this.opts.db,
        freshTask.channel_id,
        "worker",
        taskId,
        taskId,
        this.opts.onWsEvent,
        (line) => this.appendWorkerStderr(taskId, line),
        this.opts.flushIntervalMs
      );
      const model = freshTask.model ?? provider.default_model ?? null;
      const agent = await openAgentSession({
        provider: {
          providerId: provider.provider_id,
          kind: provider.kind,
          binaryPath: provider.binary_path,
          args: parseProviderArgs(provider),
        },
        transport: this.opts.transport,
        machine: project.machine_id,
        cwd: freshTask.worktree_path!,
        role: "worker",
        model,
        threadRef: freshTask.cli_session_id,
        onEvent: (ev) => sink.handle(ev),
        onPermission: async (req) => {
          if (!isHighRiskTool(req)) return "allow";
          const requestId = `perm_${randomUUID().slice(0, 8)}`;
          this.opts.db
            .query(
              "INSERT INTO permission_requests (request_id, channel_id, task_id, instance_id, tool_name, detail, status, created_at) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)"
            )
            .run(
              requestId,
              freshTask.channel_id,
              taskId,
              freshTask.instance_id,
              req.toolName,
              JSON.stringify(req),
              Date.now()
            );
          this.opts.onWsEvent?.({ type: "inbox_changed" });
          this.opts.onInboxAlert?.({
            type: "permission",
            title: `${freshTask.slug}: ${req.toolName}`,
            refId: requestId,
          });
          return new Promise<"allow" | "deny">((resolve) => {
            this.pendingPermissions.set(requestId, resolve);
          });
        },
      });
      active = { agent, sink };
      this.workerSessions.set(taskId, active);
      this.opts.db
        .query("UPDATE tasks SET runtime_id = ?, cli_session_id = ?, provider_id = ?, model = ?, updated_at = ? WHERE task_id = ?")
        .run(agent.runtimeId, agent.threadRef, provider.provider_id, model, Date.now(), taskId);
    }

    const turnId = `turn_${randomUUID().slice(0, 8)}`;
    this.opts.db
      .query("INSERT OR IGNORE INTO turns (turn_id, channel_id, status, started_at, ended_at) VALUES (?, ?, 'running', ?, NULL)")
      .run(turnId, freshTask.channel_id, Date.now());

    let res: { stopReason: string };
    try {
      res = await active.agent.prompt(turnId, text);
      this.opts.db
        .query("UPDATE turns SET status = ?, ended_at = ? WHERE turn_id = ? AND status = 'running'")
        .run(res.stopReason === "cancelled" ? "cancelled" : "ended", Date.now(), turnId);
    } catch (err) {
      this.opts.db
        .query("UPDATE turns SET status = 'cancelled', ended_at = ? WHERE turn_id = ? AND status = 'running'")
        .run(Date.now(), turnId);
      throw err;
    }

    if (res.stopReason !== "end_turn") return;

    const latest = this.opts.db.query("SELECT * FROM tasks WHERE task_id = ?").get(taskId) as TaskRow;
    if (keepHumanActive || latest.human_intervened === 1) {
      return;
    }

    active.sink.flush();
    await active.agent.stop();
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
