import type { MessageDelivery, MessageRow } from "@nudge/shared";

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

export interface TreeTask {
  task_id: string;
  instance_id: string;
  channel_id: string;
  slug: string;
  branch_name: string;
  status: string;
  attempt: number;
  tool_call_count: number;
  stall_alert_at: number | null;
  human_intervened: number;
  updated_at: number;
}

export interface TreeInstance {
  instance_id: string;
  bot_id: string;
  project_id: string;
  project_name: string;
  integration_branch: string;
  repo_path: string;
  display_name: string;
  brain_channel_id: string;
  status: string;
  tasks: TreeTask[];
}

export interface InboxItem {
  item_type: string;
  ref_id: string;
  instance_id: string | null;
  waiting_since: number;
  priority: number;
  detail: any;
}

export const api = {
  me: () => req<{ authenticated: boolean }>("/api/auth/me"),
  login: (password: string) => req<{ ok: boolean }>("/api/auth/login", { method: "POST", body: JSON.stringify({ password }) }),
  logout: () => req<{ ok: boolean }>("/api/auth/logout", { method: "POST" }),
  tree: () => req<{ tree: TreeInstance[]; inboxCount: number }>("/api/tree"),
  messages: (channelId: string, afterRev = 0) =>
    req<{ messages: MessageRow[] }>(`/api/channels/${encodeURIComponent(channelId)}/messages?after_rev=${afterRev}`),
  sendMessage: (channelId: string, content: string, delivery: MessageDelivery) =>
    req<{ messageId: number; turnStarted: boolean }>(`/api/channels/${encodeURIComponent(channelId)}/messages`, {
      method: "POST",
      body: JSON.stringify({ content, delivery }),
    }),
  projects: () => req<{ projects: any[] }>("/api/projects"),
  createProject: (body: { display_name: string; repo_path: string; base_branch?: string }) =>
    req<{ project: any }>("/api/projects", { method: "POST", body: JSON.stringify(body) }),
  promoteProject: (projectId: string, mode: "pr" | "ff-only" = "pr") =>
    req<{ promotedSha: string; mode: string; output: string }>(`/api/projects/${encodeURIComponent(projectId)}/promote`, {
      method: "POST",
      body: JSON.stringify({ mode }),
    }),
  syncUpstream: (projectId: string) =>
    req<{ outcome: string; tipSha: string }>(`/api/projects/${encodeURIComponent(projectId)}/sync-upstream`, {
      method: "POST",
      body: JSON.stringify({}),
    }),
  resolveAlert: (projectId: string, action: "accept" | "reset") =>
    req<{ tipSha: string }>(`/api/projects/${encodeURIComponent(projectId)}/resolve-alert`, {
      method: "POST",
      body: JSON.stringify({ action }),
    }),
  bots: () => req<{ bots: any[] }>("/api/bots"),
  createBot: (display_name: string) => req<{ bot: any }>("/api/bots", { method: "POST", body: JSON.stringify({ display_name }) }),
  createInstance: (body: { bot_id: string; project_id: string; display_name: string; brain_cli?: string; worker_cli?: string }) =>
    req<{ instance: any }>("/api/instances", { method: "POST", body: JSON.stringify(body) }),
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
    req<{ ok: boolean }>(`/api/tasks/${encodeURIComponent(taskId)}/reject`, { method: "POST", body: JSON.stringify({ feedback }) }),
  confirmHuman: (taskId: string) => req<{ status: string }>(`/api/tasks/${encodeURIComponent(taskId)}/confirm-human`, { method: "POST" }),
  retryTask: (taskId: string) => req<{ ok: boolean }>(`/api/tasks/${encodeURIComponent(taskId)}/retry`, { method: "POST" }),
  cancelTask: (taskId: string) => req<{ ok: boolean }>(`/api/tasks/${encodeURIComponent(taskId)}/cancel`, { method: "POST" }),
  inbox: () => req<{ items: InboxItem[] }>("/api/inbox"),
  ackInbox: (item_type: string, ref_id: string) =>
    req<{ ok: boolean }>("/api/inbox/ack", { method: "POST", body: JSON.stringify({ item_type, ref_id }) }),
  decidePermission: (id: string, decision: "allow" | "deny") =>
    req<{ ok: boolean }>(`/api/permissions/${encodeURIComponent(id)}/decide`, { method: "POST", body: JSON.stringify({ decision }) }),
  memoryDocs: () => req<{ docs: any[] }>("/api/memory/docs"),
  saveMemoryDoc: (body: any) => req<{ doc: any }>("/api/memory/docs", { method: "POST", body: JSON.stringify(body) }),
  memoryProposals: () => req<{ proposals: any[] }>("/api/memory/proposals"),
  approveProposal: (id: string) => req<{ outcome: string; message?: string }>(`/api/memory/proposals/${encodeURIComponent(id)}/approve`, { method: "POST" }),
  rejectProposal: (id: string) => req<{ ok: boolean }>(`/api/memory/proposals/${encodeURIComponent(id)}/reject`, { method: "POST" }),
  skills: () => req<{ skills: any[]; bindings: any[] }>("/api/skills"),
  setSkillStatus: (skillId: string, version: string, status: "approved" | "disabled") =>
    req<{ ok: boolean }>("/api/skills/status", { method: "POST", body: JSON.stringify({ skillId, version, status }) }),
  bindSkill: (instanceId: string, skillId: string, skillVersion: string, scope: "brain" | "worker" | "both" = "both") =>
    req<{ ok: boolean }>("/api/skills/bind", { method: "POST", body: JSON.stringify({ instanceId, skillId, skillVersion, scope }) }),
  tickets: () => req<{ tickets: any[] }>("/api/tickets"),
  cancelTicket: (id: string) => req<{ ticket: any }>(`/api/tickets/${encodeURIComponent(id)}/cancel`, { method: "POST" }),
};
