export type MachineTransport = "local" | "hc" | "ssh";
export type MachineStatus = "online" | "offline";
export type ChannelType = "brain_chat" | "task_chat" | "ticket" | "group";
export type BotInstanceStatus = "idle" | "busy" | "blocked_on_ticket";
export type TurnStatus = "running" | "ended" | "cancelled";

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
  channel_id: string;
  machine_id: string;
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
  | { type: "inbox_changed" }
  | { type: "task_status"; taskId: string; status: TaskStatus; updatedAt: number };
