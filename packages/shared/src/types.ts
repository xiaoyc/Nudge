export type MachineTransport = "local" | "hc" | "ssh";
export type MachineStatus = "online" | "offline";
export type ChannelType = "brain_chat" | "task_chat" | "ticket" | "group";
export type TurnStatus = "running" | "ended" | "cancelled";

export type ProviderKind = "acp" | "codex" | "claude" | "pi";
export type ProviderProbeStatus = "unknown" | "ready" | "missing" | "error";

export interface ProviderModelOption {
  id: string;
  label: string;
  isDefault?: boolean;
  description?: string;
}

export interface ProviderCapabilities {
  supportsNativeResume: boolean;
  supportsModelHotSwap: boolean;
  supportsNativeMcp: boolean;
  supportsReadOnlyMode: boolean;
  supportsSteer: boolean;
}

export interface ProviderRow {
  provider_id: string;
  kind: ProviderKind;
  display_name: string;
  binary_path: string;
  args_json: string;
  default_model: string | null;
  enabled: number;
  probe_status: ProviderProbeStatus;
  probe_version: string | null;
  probe_error: string | null;
  models_json: string;
  probed_at: number | null;
  created_at: number;
  updated_at: number;
}

export type SessionKind = "home" | "chat";
export type SessionStatus = "idle" | "busy";

export interface BotProfileRow {
  bot_id: string;
  display_name: string;
  role_title: string;
  bio: string;
  avatar_color: string;
  default_provider_id: string | null;
  default_model: string | null;
  created_at: number;
}

export interface BotInstanceRow {
  instance_id: string;
  bot_id: string;
  project_id: string;
  display_name: string;
  ticket_blocked: number;
  created_at: number;
}

export interface SessionRow {
  session_id: string;
  bot_id: string;
  project_id: string | null;
  instance_id: string | null;
  channel_id: string;
  kind: SessionKind;
  title: string;
  provider_id: string;
  model: string | null;
  staged_provider_id: string | null;
  staged_model: string | null;
  runtime_id: string | null;
  branch_name: string | null;
  worktree_path: string | null;
  base_sha: string | null;
  head_sha: string | null;
  status: SessionStatus;
  prefix_hash: string | null;
  applied_state: string | null;
  session_started_at: number | null;
  created_at: number;
  updated_at: number;
}

export interface SessionProviderThreadRow {
  session_id: string;
  provider_id: string;
  thread_ref: string;
  last_synced_seq: number;
  updated_at: number;
}

export type MessageKind =
  | "text"
  | "thought"
  | "tool_call"
  | "plan"
  | "diff"
  | "permission"
  | "system";

export type SenderRole = "human" | "brain" | "worker" | "system";
export type MessageDelivery = "steer" | "queued" | "redirect" | "n/a";
export type ResumeMode = "prepare" | "resume";

export type TaskStatus =
  | "queued"
  | "preparing"
  | "running"
  | "paused_offline"
  | "paused_guardrail"
  | "human_active"
  | "waiting_review"
  | "merging"
  | "merge_conflict"
  | "merged"
  | "cancelling"
  | "cancelled"
  | "failed";

export function isActiveWorkTaskStatus(status: TaskStatus): boolean {
  return status !== "merged" && status !== "cancelled" && status !== "failed";
}

export type TicketStatus = "open" | "in_progress" | "resolved" | "cancelled" | "timed_out";
export type PermissionStatus = "pending" | "approved" | "denied" | "expired";
export type OutboxEventType =
  | "spawn_task"
  | "resolve_ticket"
  | "cancel_turn"
  | "deliver_message"
  | "teardown_task";
export type OutboxStatus = "pending" | "in_flight" | "paused_offline" | "delivered" | "failed";

export type BrainInboxEventType =
  | "task_merged"
  | "task_failed"
  | "task_cancelled"
  | "ticket_assigned"
  | "ticket_resolved"
  | "ticket_cancelled"
  | "ticket_timed_out";

export type InboxItemType =
  | "review"
  | "merge_conflict"
  | "permission"
  | "human_confirm"
  | "task_stalled"
  | "task_guardrail"
  | "task_failed"
  | "dead_letter"
  | "ticket_timeout"
  | "memory_review"
  | "skill_review"
  | "machine_offline"
  | "integration_alert";

export interface MessageRow {
  id: number;
  channel_id: string;
  seq: number;
  rev: number;
  turn_id: string | null;
  kind: MessageKind;
  tool_call_id: string | null;
  sender_role: SenderRole;
  sender_id: string;
  content: string;
  meta: string | null;
  delivery: MessageDelivery;
  absorbed_at: number | null;
  created_at: number;
}

export interface TaskRow {
  task_id: string;
  instance_id: string;
  origin_session_id: string | null;
  channel_id: string;
  machine_id: string;
  provider_id: string | null;
  model: string | null;
  slug: string;
  branch_name: string;
  worktree_path: string | null;
  base_sha: string | null;
  head_sha: string | null;
  merged_sha: string | null;
  attempt: number;
  port_offset: number | null;
  resources_released_at: number | null;
  runtime_id: string | null;
  cli_session_id: string | null;
  human_intervened: number;
  resume_mode: ResumeMode;
  pending_prompt: string | null;
  status: TaskStatus;
  prep_step: number;
  brief: string;
  diff_summary: string | null;
  checks_result: string | null;
  error_message: string | null;
  tool_call_count: number;
  stall_alert_at: number | null;
  last_activity_at: number | null;
  status_changed_at: number;
  created_at: number;
  updated_at: number;
}

export type WsEvent =
  | { type: "message_upsert"; channelId: string; message: MessageRow }
  | {
      type: "message_delta";
      channelId: string;
      turnId: string;
      kind: "text" | "thought";
      delta: string;
    }
  | {
      type: "session_status";
      sessionId: string;
      status: SessionStatus;
      providerId: string;
      model: string | null;
      stagedProviderId: string | null;
      stagedModel: string | null;
      updatedAt: number;
    }
  | { type: "task_status"; taskId: string; status: TaskStatus; updatedAt: number }
  | { type: "worker_stderr"; taskId: string; line: string; ts: number }
  | { type: "inbox_changed" }
  | { type: "providers_changed" }
  | { type: "bots_changed" };
