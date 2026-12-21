import type {
  BotProfileRow,
  MessageDelivery,
  MessageRow,
  ProviderCapabilities,
  ProviderKind,
  ProviderModelOption,
  ProviderRow,
  SessionRow,
  TaskStatus,
} from "@nudge/shared";

export class ApiError extends Error {
  status: number;
  code?: string;
  taskStatus?: string;
  mergedSha?: string | null;

  constructor(
    message: string,
    opts: { status: number; code?: string; taskStatus?: string; mergedSha?: string | null }
  ) {
    super(message);
    this.name = "ApiError";
    this.status = opts.status;
    this.code = opts.code;
    this.taskStatus = opts.taskStatus;
    this.mergedSha = opts.mergedSha;
  }
}

async function req<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    credentials: "include",
    headers: { "content-type": "application/json", ...(init?.headers ?? {}) },
    ...init,
  });
  const data = (await res.json().catch(() => ({}))) as {
    error?: string;
    code?: string;
    status?: string;
    mergedSha?: string | null;
  };
  if (!res.ok) {
    throw new ApiError(data.error ?? `HTTP ${res.status}`, {
      status: res.status,
      code: data.code,
      taskStatus: data.status,
      mergedSha: data.mergedSha,
    });
  }
  return data as T;
}

export interface ProviderInfo extends ProviderRow {
  models: ProviderModelOption[];
  capabilities: ProviderCapabilities;
  brainCapable: boolean;
}

export interface BotGlobalSkill {
  bot_id: string;
  skill_id: string;
  skill_version: string;
  scope: "brain" | "worker" | "both";
  name: string | null;
  description: string | null;
  status: string | null;
}

export interface BotInfo extends BotProfileRow {
  bot_card: string;
  global_memory: string;
  global_skills: BotGlobalSkill[];
  session_count: number;
  busy_session_count: number;
  active_worker_count: number;
  project_ids: string[];
}

export interface TreeTask {
  task_id: string;
  instance_id: string;
  bot_id: string;
  project_id: string;
  origin_session_id: string | null;
  channel_id: string;
  provider_id: string | null;
  model: string | null;
  slug: string;
  branch_name: string;
  brief: string;
  status: TaskStatus;
  attempt: number;
  tool_call_count: number;
  stall_alert_at: number | null;
  human_intervened: number;
  error_message: string | null;
  diff_summary: string | null;
  updated_at: number;
}

export interface TreeResponse {
  bots: BotProfileRow[];
  projects: TreeProject[];
  instances: Omit<TreeInstance, "sessions" | "tasks">[];
  sessions: SessionRow[];
  tasks: TreeTask[];
  providers: ProviderInfo[];
  inboxCount: number;
}

export interface TreeInstance {
  instance_id: string;
  bot_id: string;
  project_id: string;
  display_name: string;
  ticket_blocked: number;
  created_at: number;
  sessions: SessionRow[];
  tasks: TreeTask[];
}

export interface TreeProject {
  project_id: string;
  display_name: string;
  machine_id: string;
  repo_path: string;
  base_branch: string;
  integration_branch: string;
  brain_worktree_path: string | null;
  integration_tip_sha: string | null;
  last_promoted_sha: string | null;
  integration_alert: string | null;
  integration_alert_at: number | null;
  config_json: string;
  created_at: number;
  instances: TreeInstance[];
}

export interface MemoryProposalChangeDetail {
  target_scope: "shared" | "global" | "project";
  target_path: string;
  kind?: string;
  title?: string;
  summary?: string;
  base_version: number | null;
  proposed_body: string;
}

export interface InboxItem {
  item_type: string;
  ref_id: string;
  instance_id: string | null;
  waiting_since: number;
  priority: number;
  detail: any;
}

export interface StderrEntry {
  line: string;
  ts: number;
}

export interface SessionSnapshot {
  session: SessionRow;
  tasks: TreeTask[];
  logs: Record<string, StderrEntry[]>;
  activeWorkerIds: string[];
}

export const api = {
  me: () => req<{ authenticated: boolean }>("/api/auth/me"),
  login: (password: string) =>
    req<{ ok: boolean }>("/api/auth/login", { method: "POST", body: JSON.stringify({ password }) }),
  logout: () => req<{ ok: boolean }>("/api/auth/logout", { method: "POST" }),

  // Tree & Providers
  tree: () => req<TreeResponse>("/api/tree"),
  providers: () => req<{ providers: ProviderInfo[] }>("/api/providers"),
  createProvider: (body: {
    provider_id?: string;
    kind: ProviderKind;
    display_name: string;
    binary_path: string;
    args?: string[];
    default_model?: string | null;
    enabled?: boolean;
  }) => req<{ provider: ProviderInfo }>("/api/providers", { method: "POST", body: JSON.stringify(body) }),
  updateProvider: (id: string, body: Record<string, unknown>) =>
    req<{ provider: ProviderInfo }>(`/api/providers/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    }),
  deleteProvider: (id: string) =>
    req<{ ok: boolean }>(`/api/providers/${encodeURIComponent(id)}`, { method: "DELETE" }),
  probeProvider: (id: string) =>
    req<{ provider: ProviderInfo }>(`/api/providers/${encodeURIComponent(id)}/probe`, { method: "POST" }),

  // Sessions
  createSession: (body: {
    bot_id?: string;
    project_id?: string | null;
    instance_id?: string | null;
    provider_id?: string;
    model?: string | null;
    title?: string;
  }) => req<{ session: SessionRow }>("/api/sessions", { method: "POST", body: JSON.stringify(body) }),
  updateSession: (
    sessionId: string,
    body: { title?: string; provider_id?: string; model?: string | null }
  ) =>
    req<{ staged: boolean; session: SessionRow }>(`/api/sessions/${encodeURIComponent(sessionId)}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    }),
  deleteSession: (sessionId: string) =>
    req<{ ok: boolean }>(`/api/sessions/${encodeURIComponent(sessionId)}`, { method: "DELETE" }),
  sessionSnapshot: (sessionId: string) =>
    req<SessionSnapshot>(`/api/sessions/${encodeURIComponent(sessionId)}/snapshot`),

  // Messages
  messages: (channelId: string, afterRev = 0) =>
    req<{ messages: MessageRow[] }>(
      `/api/channels/${encodeURIComponent(channelId)}/messages?after_rev=${afterRev}`
    ),
  sendMessage: (channelId: string, content: string, delivery: MessageDelivery) =>
    req<{ messageId: number; turnStarted: boolean }>(
      `/api/channels/${encodeURIComponent(channelId)}/messages`,
      {
        method: "POST",
        body: JSON.stringify({ content, delivery }),
      }
    ),

  // Projects / Bots / Instances
  projects: () => req<{ projects: TreeProject[] }>("/api/projects"),
  createProject: (body: { display_name: string; repo_path: string; base_branch?: string }) =>
    req<{ project: TreeProject }>("/api/projects", { method: "POST", body: JSON.stringify(body) }),
  promoteProject: (projectId: string, mode: "pr" | "ff-only" = "pr") =>
    req<{ promotedSha: string; mode: string; output: string }>(
      `/api/projects/${encodeURIComponent(projectId)}/promote`,
      {
        method: "POST",
        body: JSON.stringify({ mode }),
      }
    ),
  syncUpstream: (projectId: string) =>
    req<{ outcome: string; tipSha: string }>(
      `/api/projects/${encodeURIComponent(projectId)}/sync-upstream`,
      {
        method: "POST",
        body: JSON.stringify({}),
      }
    ),
  resolveAlert: (projectId: string, action: "accept" | "reset") =>
    req<{ tipSha: string }>(`/api/projects/${encodeURIComponent(projectId)}/resolve-alert`, {
      method: "POST",
      body: JSON.stringify({ action }),
    }),
  bots: () => req<{ bots: BotInfo[] }>("/api/bots"),
  createBot: (body: {
    bot_id?: string;
    display_name: string;
    role_title?: string;
    bio?: string;
    avatar_color?: string;
    default_provider_id?: string | null;
    default_model?: string | null;
    bot_card?: string;
  }) =>
    req<{ bot: BotInfo; homeSession: SessionRow }>("/api/bots", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  updateBot: (
    botId: string,
    body: {
      display_name?: string;
      role_title?: string;
      bio?: string;
      avatar_color?: string;
      default_provider_id?: string | null;
      default_model?: string | null;
    }
  ) =>
    req<{ bot: BotInfo }>(`/api/bots/${encodeURIComponent(botId)}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    }),
  deleteBot: (botId: string) =>
    req<{ ok: boolean }>(`/api/bots/${encodeURIComponent(botId)}`, { method: "DELETE" }),
  createInstance: (body: {
    bot_id: string;
    project_id: string;
    display_name: string;
    provider_id?: string;
    model?: string | null;
  }) =>
    req<{ instance: TreeInstance; homeSession: SessionRow }>("/api/instances", {
      method: "POST",
      body: JSON.stringify(body),
    }),

  // Tasks
  taskLogs: (taskId: string) =>
    req<{ logs: StderrEntry[] }>(`/api/tasks/${encodeURIComponent(taskId)}/logs`),
  taskDiff: (taskId: string) =>
    req<{
      baseSha: string;
      headSha: string;
      stat: string;
      diff: string;
      status: string;
      mergedSha?: string | null;
      errorMessage?: string | null;
      branchName?: string;
    }>(`/api/tasks/${encodeURIComponent(taskId)}/diff`),
  approveTask: (taskId: string) =>
    req<{
      outcome: "merged" | "rebased_needs_rereview" | "conflict";
      mergedSha?: string;
      autoRebased?: boolean;
      baseSha?: string;
      headSha?: string;
      reason?: "overlapping_files" | "checks_failed" | "strict_policy";
      overlappingFiles?: string[];
      message?: string;
    }>(`/api/tasks/${encodeURIComponent(taskId)}/approve`, { method: "POST" }),
  rejectTask: (taskId: string, feedback: string) =>
    req<{ ok: boolean }>(`/api/tasks/${encodeURIComponent(taskId)}/reject`, {
      method: "POST",
      body: JSON.stringify({ feedback }),
    }),
  confirmHuman: (taskId: string) =>
    req<{ status: string }>(`/api/tasks/${encodeURIComponent(taskId)}/confirm-human`, {
      method: "POST",
    }),
  retryTask: (taskId: string) =>
    req<{ ok: boolean }>(`/api/tasks/${encodeURIComponent(taskId)}/retry`, { method: "POST" }),
  cancelTask: (taskId: string) =>
    req<{ ok: boolean }>(`/api/tasks/${encodeURIComponent(taskId)}/cancel`, { method: "POST" }),

  // Inbox
  inbox: () => req<{ items: InboxItem[] }>("/api/inbox"),
  ackInbox: (item_type: string, ref_id: string) =>
    req<{ ok: boolean }>("/api/inbox/ack", {
      method: "POST",
      body: JSON.stringify({ item_type, ref_id }),
    }),
  decidePermission: (id: string, decision: "allow" | "deny") =>
    req<{ ok: boolean }>(`/api/permissions/${encodeURIComponent(id)}/decide`, {
      method: "POST",
      body: JSON.stringify({ decision }),
    }),

  // Memory
  memoryDocs: () => req<{ docs: any[] }>("/api/memory/docs"),
  saveMemoryDoc: (body: any) =>
    req<{ doc: any }>("/api/memory/docs", { method: "POST", body: JSON.stringify(body) }),
  memoryProposals: () => req<{ proposals: any[] }>("/api/memory/proposals"),
  approveProposal: (id: string) =>
    req<{ outcome: string; message?: string }>(
      `/api/memory/proposals/${encodeURIComponent(id)}/approve`,
      { method: "POST" }
    ),
  rejectProposal: (id: string) =>
    req<{ ok: boolean }>(`/api/memory/proposals/${encodeURIComponent(id)}/reject`, {
      method: "POST",
    }),

  // Skills & Tickets
  skills: () => req<{ skills: any[]; bindings: any[]; botBindings: any[] }>("/api/skills"),
  setSkillStatus: (skillId: string, version: string, status: "approved" | "disabled") =>
    req<{ ok: boolean }>("/api/skills/status", {
      method: "POST",
      body: JSON.stringify({ skillId, version, status }),
    }),
  bindSkill: (
    instanceId: string,
    skillId: string,
    skillVersion: string,
    scope: "brain" | "worker" | "both" = "both"
  ) =>
    req<{ ok: boolean }>("/api/skills/bind", {
      method: "POST",
      body: JSON.stringify({ instanceId, skillId, skillVersion, scope }),
    }),
  unbindSkill: (instanceId: string, skillId: string) =>
    req<{ ok: boolean }>("/api/skills/unbind", {
      method: "POST",
      body: JSON.stringify({ instanceId, skillId }),
    }),
  disableSkillOnInstance: (instanceId: string, skillId: string, skillVersion: string) =>
    req<{ ok: boolean }>("/api/skills/disable-instance", {
      method: "POST",
      body: JSON.stringify({ instanceId, skillId, skillVersion }),
    }),
  bindSkillToBot: (
    botId: string,
    skillId: string,
    skillVersion: string,
    scope: "brain" | "worker" | "both" = "both"
  ) =>
    req<{ ok: boolean }>("/api/skills/bind-bot", {
      method: "POST",
      body: JSON.stringify({ botId, skillId, skillVersion, scope }),
    }),
  unbindSkillFromBot: (botId: string, skillId: string) =>
    req<{ ok: boolean }>("/api/skills/unbind-bot", {
      method: "POST",
      body: JSON.stringify({ botId, skillId }),
    }),
  tickets: () => req<{ tickets: any[] }>("/api/tickets"),
  cancelTicket: (id: string) =>
    req<{ ticket: any }>(`/api/tickets/${encodeURIComponent(id)}/cancel`, { method: "POST" }),
};
