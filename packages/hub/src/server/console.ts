import { existsSync } from "node:fs";
import { join, normalize } from "node:path";
import { randomUUID } from "node:crypto";
import type { Database } from "bun:sqlite";
import type { MessageDelivery, TaskRow, WsEvent } from "@nudge/shared";
import { listMessagesSinceRev } from "../db/index.ts";
import type { NudgeOrchestrator } from "../scheduler/index.ts";
import type { ExecutorTransport } from "../transport/index.ts";
import { approveMemoryProposal, createMemoryProposal, exportMemoryMirror, rejectMemoryProposal, upsertMemoryDoc } from "../memory/index.ts";
import { bindSkillToInstance, importGitSkill, importLocalSkill, setSkillStatus } from "../skills/index.ts";
import { cancelTicket } from "../tickets/index.ts";
import {
  approveAndMergeTask,
  resolveIntegrationAlert,
  syncUpstream,
  getTaskRealDiff,
  handleWorkerEndTurn,
  initProjectBrainWorktree,
  promoteProject,
  teardownTaskWorktree,
  type ProjectRow,
} from "../worktree/index.ts";
import { ConsoleAuth } from "./auth.ts";

export interface ConsoleServerOptions {
  db: Database;
  transport: ExecutorTransport;
  orchestrator: NudgeOrchestrator;
  auth?: ConsoleAuth;
  hostname?: string;
  port?: number;
  staticDir?: string;
  wtConfigPath?: string;
}

interface WsData {
  channels: Set<string>;
}

export function createConsoleServer(opts: ConsoleServerOptions) {
  const auth = opts.auth ?? new ConsoleAuth();
  const hostname = opts.hostname ?? "127.0.0.1";
  const port = opts.port ?? 4174;
  const sockets = new Set<Bun.ServerWebSocket<WsData>>();

  const broadcast = (ev: WsEvent) => {
    const raw = JSON.stringify(ev);
    for (const ws of sockets) {
      if ("channelId" in ev) {
        if (ws.data.channels.size === 0 || ws.data.channels.has(ev.channelId)) {
          ws.send(raw);
        }
      } else {
        ws.send(raw);
      }
    }
  };

  const server = Bun.serve<WsData>({
    hostname,
    port,
    async fetch(req, srv) {
      const url = new URL(req.url);
      const path = url.pathname;
      const method = req.method.toUpperCase();

      if (path === "/api/health") {
        return Response.json({ ok: true, name: "nudge-hub", version: "0.1.0" });
      }

      // WebSocket upgrade
      if (path === "/ws") {
        if (!auth.isAuthenticated(req)) {
          return new Response("Unauthorized", { status: 401 });
        }
        const ok = srv.upgrade(req, { data: { channels: new Set<string>() } });
        return ok ? undefined : new Response("WebSocket upgrade failed", { status: 500 });
      }

      // Auth routes
      if (path === "/api/auth/login" && method === "POST") {
        const body = (await req.json().catch(() => ({}))) as { password?: string };
        if (!auth.verifyPassword(String(body.password ?? ""))) {
          return Response.json({ error: "口令错误" }, { status: 401 });
        }
        const sess = auth.createSession();
        return Response.json(
          { ok: true },
          { headers: { "set-cookie": sess.cookieHeader } }
        );
      }
      if (path === "/api/auth/logout" && method === "POST") {
        auth.deleteSession(req);
        return Response.json(
          { ok: true },
          { headers: { "set-cookie": auth.clearCookieHeader() } }
        );
      }
      if (path === "/api/auth/me" && method === "GET") {
        return Response.json({ authenticated: auth.isAuthenticated(req) });
      }

      // Protect all /api/* routes
      if (path.startsWith("/api/")) {
        if (!auth.checkOrigin(req)) {
          return Response.json({ error: "CSRF origin rejected" }, { status: 403 });
        }
        if (!auth.isAuthenticated(req)) {
          return Response.json({ error: "Unauthorized" }, { status: 401 });
        }

        try {
          // Projects
          if (path === "/api/projects" && method === "GET") {
            const projects = opts.db.query("SELECT * FROM projects ORDER BY created_at DESC").all();
            return Response.json({ projects });
          }
          if (path === "/api/projects" && method === "POST") {
            const b = (await req.json()) as {
              project_id?: string;
              display_name: string;
              repo_path: string;
              base_branch?: string;
              integration_branch?: string;
            };
            const projectId = b.project_id ?? `proj_${randomUUID().slice(0, 8)}`;
            const baseBranch = b.base_branch ?? "main";
            const integrationBranch = b.integration_branch ?? `nudge/${projectId}/integration`;
            const now = Date.now();
            // Ensure default local machine row exists
            opts.db
              .query(
                "INSERT OR IGNORE INTO machines (machine_id, transport, status, max_slots, max_brains, capabilities, last_seen_at) VALUES ('local', 'local', 'online', 3, 4, '{}', ?)"
              )
              .run(now);
            opts.db
              .query(
                `INSERT INTO projects (project_id, display_name, machine_id, repo_path, base_branch, integration_branch, created_at)
                 VALUES (?, ?, 'local', ?, ?, ?, ?)`
              )
              .run(projectId, b.display_name, b.repo_path, baseBranch, integrationBranch, now);
            const init = await initProjectBrainWorktree(
              opts.db,
              opts.transport,
              projectId,
              opts.wtConfigPath
            );
            const project = opts.db.query("SELECT * FROM projects WHERE project_id = ?").get(projectId);
            return Response.json({ project, init }, { status: 201 });
          }

          const promoteMatch = path.match(/^\/api\/projects\/([^/]+)\/promote$/);
          if (promoteMatch && method === "POST") {
            const body = (await req.json().catch(() => ({}))) as { mode?: "pr" | "ff-only" };
            const res = await promoteProject(opts.db, opts.transport, decodeURIComponent(promoteMatch[1]!), "human:console", body);
            return Response.json(res);
          }

          // Bots & Instances
          if (path === "/api/bots" && method === "GET") {
            const bots = opts.db.query("SELECT * FROM bot_profiles ORDER BY created_at DESC").all();
            return Response.json({ bots });
          }
          if (path === "/api/bots" && method === "POST") {
            const b = (await req.json()) as { bot_id?: string; display_name: string };
            const botId = b.bot_id ?? `bot_${randomUUID().slice(0, 8)}`;
            opts.db
              .query("INSERT INTO bot_profiles (bot_id, display_name, created_at) VALUES (?, ?, ?)")
              .run(botId, b.display_name, Date.now());
            return Response.json(
              { bot: opts.db.query("SELECT * FROM bot_profiles WHERE bot_id = ?").get(botId) },
              { status: 201 }
            );
          }

          if (path === "/api/instances" && method === "GET") {
            const instances = opts.db.query("SELECT * FROM bot_instances ORDER BY created_at DESC").all();
            return Response.json({ instances });
          }
          if (path === "/api/instances" && method === "POST") {
            const b = (await req.json()) as {
              instance_id?: string;
              bot_id: string;
              project_id: string;
              display_name: string;
              brain_cli?: string;
              worker_cli?: string;
            };
            const now = Date.now();
            const instanceId = b.instance_id ?? `inst_${randomUUID().slice(0, 8)}`;
            const channelId = `ch_${instanceId}`;
            opts.db
              .query("INSERT INTO channels (channel_id, type, title, status, created_at) VALUES (?, 'brain_chat', ?, 'open', ?)")
              .run(channelId, b.display_name, now);
            opts.db
              .query(
                `INSERT INTO bot_instances (instance_id, bot_id, project_id, display_name, brain_cli, worker_cli, brain_channel_id, status, created_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, 'idle', ?)`
              )
              .run(
                instanceId,
                b.bot_id,
                b.project_id,
                b.display_name,
                b.brain_cli ?? "opencode acp",
                b.worker_cli ?? "opencode acp",
                channelId,
                now
              );
            return Response.json(
              { instance: opts.db.query("SELECT * FROM bot_instances WHERE instance_id = ?").get(instanceId) },
              { status: 201 }
            );
          }

          // Master-detail tree (§8.4)
          if (path === "/api/tree" && method === "GET") {
            const instances = opts.db
              .query(
                `SELECT i.*, p.display_name AS project_name, p.integration_branch, p.repo_path
                 FROM bot_instances i JOIN projects p ON p.project_id = i.project_id
                 ORDER BY i.created_at ASC`
              )
              .all() as Array<Record<string, unknown>>;
            const tasks = opts.db
              .query(
                "SELECT task_id, instance_id, channel_id, slug, branch_name, status, attempt, tool_call_count, stall_alert_at, human_intervened, updated_at FROM tasks ORDER BY updated_at DESC"
              )
              .all() as Array<Record<string, unknown>>;
            const inboxCount = (
              opts.db.query("SELECT COUNT(*) AS c FROM inbox_items").get() as { c: number }
            ).c;
            const tree = instances.map((inst) => ({
              ...inst,
              tasks: tasks.filter((t) => t.instance_id === inst.instance_id),
            }));
            return Response.json({ tree, inboxCount });
          }

          // Messages (with rev incremental sync)
          const msgMatch = path.match(/^\/api\/channels\/([^/]+)\/messages$/);
          if (msgMatch && method === "GET") {
            const channelId = decodeURIComponent(msgMatch[1]!);
            const afterRev = Number(url.searchParams.get("after_rev") ?? "0") || 0;
            const messages = listMessagesSinceRev(opts.db, channelId, afterRev);
            return Response.json({ messages });
          }
          if (msgMatch && method === "POST") {
            const channelId = decodeURIComponent(msgMatch[1]!);
            const b = (await req.json()) as { content: string; delivery?: MessageDelivery };
            if (!b.content?.trim()) return Response.json({ error: "Empty content" }, { status: 400 });
            const res = await opts.orchestrator.sendHumanMessage(
              channelId,
              b.content,
              b.delivery ?? "queued"
            );
            return Response.json(res, { status: 201 });
          }

          // Tasks
          const taskMatch = path.match(/^\/api\/tasks\/([^/]+)$/);
          if (taskMatch && method === "GET") {
            const taskId = decodeURIComponent(taskMatch[1]!);
            const task = opts.db.query("SELECT * FROM tasks WHERE task_id = ?").get(taskId);
            if (!task) return Response.json({ error: "Not found" }, { status: 404 });
            return Response.json({ task });
          }

          const diffMatch = path.match(/^\/api\/tasks\/([^/]+)\/diff$/);
          if (diffMatch && method === "GET") {
            const taskId = decodeURIComponent(diffMatch[1]!);
            const task = opts.db.query("SELECT * FROM tasks WHERE task_id = ?").get(taskId) as TaskRow | null;
            if (!task) return Response.json({ error: "Not found" }, { status: 404 });
            const inst = opts.db
              .query("SELECT project_id FROM bot_instances WHERE instance_id = ?")
              .get(task.instance_id) as { project_id: string };
            const project = opts.db
              .query("SELECT * FROM projects WHERE project_id = ?")
              .get(inst.project_id) as ProjectRow;
            const diff = await getTaskRealDiff(opts.transport, project, task);
            return Response.json({
              ...diff,
              status: task.status,
              mergedSha: task.merged_sha,
              errorMessage: task.error_message,
              branchName: task.branch_name,
            });
          }

          const approveMatch = path.match(/^\/api\/tasks\/([^/]+)\/approve$/);
          if (approveMatch && method === "POST") {
            const taskId = decodeURIComponent(approveMatch[1]!);
            const task = opts.db.query("SELECT * FROM tasks WHERE task_id = ?").get(taskId) as TaskRow | null;
            if (!task) return Response.json({ error: "Not found" }, { status: 404 });
            if (task.status === "merged") {
              return Response.json(
                {
                  error: "任务已合并，无需重复操作",
                  code: "ALREADY_MERGED",
                  status: "merged",
                  mergedSha: task.merged_sha,
                },
                { status: 409 }
              );
            }
            if (task.status !== "waiting_review") {
              return Response.json(
                {
                  error: `当前任务状态为 ${task.status}，无法批准合并`,
                  code: "INVALID_STATUS",
                  status: task.status,
                },
                { status: 409 }
              );
            }
            const result = await approveAndMergeTask(
              opts.db,
              opts.transport,
              taskId,
              "human:console",
              { wtConfigPath: opts.wtConfigPath }
            );
            const nextStatus =
              result.outcome === "merged"
                ? "merged"
                : result.outcome === "conflict"
                  ? "merge_conflict"
                  : "waiting_review";
            broadcast({ type: "inbox_changed" });
            broadcast({ type: "task_status", taskId, status: nextStatus, updatedAt: Date.now() });
            return Response.json(result);
          }

          const rejectMatch = path.match(/^\/api\/tasks\/([^/]+)\/reject$/);
          if (rejectMatch && method === "POST") {
            const taskId = decodeURIComponent(rejectMatch[1]!);
            const b = (await req.json()) as { feedback: string };
            const task = opts.db.query("SELECT * FROM tasks WHERE task_id = ?").get(taskId) as TaskRow | null;
            if (!task) return Response.json({ error: "Not found" }, { status: 404 });
            if (!["waiting_review", "merge_conflict"].includes(task.status)) {
              return Response.json(
                {
                  error: `当前任务状态为 ${task.status}，无法退回`,
                  code: "INVALID_STATUS",
                  status: task.status,
                },
                { status: 409 }
              );
            }
            const now = Date.now();
            const resumeMode = task.worktree_path && task.resources_released_at === null ? "resume" : "prepare";
            opts.db
              .query(
                "UPDATE tasks SET status = 'queued', resume_mode = ?, pending_prompt = ?, tool_call_count = 0, stall_alert_at = NULL, status_changed_at = ?, updated_at = ? WHERE task_id = ?"
              )
              .run(resumeMode, b.feedback, now, now, taskId);
            broadcast({ type: "inbox_changed" });
            broadcast({ type: "task_status", taskId, status: "queued", updatedAt: now });
            return Response.json({ ok: true, status: "queued", resumeMode });
          }

          const confirmHumanMatch = path.match(/^\/api\/tasks\/([^/]+)\/confirm-human$/);
          if (confirmHumanMatch && method === "POST") {
            const taskId = decodeURIComponent(confirmHumanMatch[1]!);
            const res = await handleWorkerEndTurn(opts.db, opts.transport, taskId, {
              wtConfigPath: opts.wtConfigPath,
            });
            broadcast({ type: "inbox_changed" });
            return Response.json(res);
          }

          const retryMatch = path.match(/^\/api\/tasks\/([^/]+)\/retry$/);
          if (retryMatch && method === "POST") {
            const taskId = decodeURIComponent(retryMatch[1]!);
            const task = opts.db.query("SELECT * FROM tasks WHERE task_id = ?").get(taskId) as TaskRow | null;
            if (!task) return Response.json({ error: "Not found" }, { status: 404 });
            const now = Date.now();
            const hasWt = Boolean(task.worktree_path) && task.resources_released_at === null;
            if (!hasWt) {
              opts.db
                .query(
                  "UPDATE tasks SET status = 'queued', attempt = attempt + 1, prep_step = 0, resources_released_at = NULL, cli_session_id = NULL, resume_mode = 'prepare', tool_call_count = 0, stall_alert_at = NULL, status_changed_at = ?, updated_at = ? WHERE task_id = ?"
                )
                .run(now, now, taskId);
            } else {
              opts.db
                .query(
                  "UPDATE tasks SET status = 'queued', attempt = attempt + 1, resume_mode = 'resume', tool_call_count = 0, stall_alert_at = NULL, status_changed_at = ?, updated_at = ? WHERE task_id = ?"
                )
                .run(now, now, taskId);
            }
            broadcast({ type: "inbox_changed" });
            return Response.json({ ok: true, status: "queued" });
          }

          const cancelMatch = path.match(/^\/api\/tasks\/([^/]+)\/cancel$/);
          if (cancelMatch && method === "POST") {
            const taskId = decodeURIComponent(cancelMatch[1]!);
            const task = opts.db.query("SELECT * FROM tasks WHERE task_id = ?").get(taskId) as TaskRow | null;
            if (!task) return Response.json({ error: "Not found" }, { status: 404 });
            if (task.status === "merging") {
              return Response.json({ error: "Cannot cancel while merging" }, { status: 409 });
            }
            await teardownTaskWorktree(opts.db, opts.transport, taskId, {
              wtConfigPath: opts.wtConfigPath,
              targetStatus: "cancelled",
            });
            broadcast({ type: "inbox_changed" });
            return Response.json({ ok: true, status: "cancelled" });
          }

          // Inbox
          if (path === "/api/inbox" && method === "GET") {
            const items = opts.db
              .query("SELECT * FROM inbox_items ORDER BY priority ASC, waiting_since ASC")
              .all() as Array<{ item_type: string; ref_id: string; instance_id: string | null; waiting_since: number; priority: number }>;
            const enriched = items.map((it) => {
              let detail: unknown = null;
              if (["review", "merge_conflict", "human_confirm", "task_stalled", "task_guardrail", "task_failed"].includes(it.item_type)) {
                const rawId = it.ref_id.split(/[#@]/)[0]!;
                detail = opts.db
                  .query("SELECT task_id, slug, branch_name, status, error_message, diff_summary, tool_call_count, stall_alert_at FROM tasks WHERE task_id = ?")
                  .get(rawId);
              } else if (it.item_type === "permission") {
                detail = opts.db
                  .query("SELECT request_id, task_id, tool_name, detail, status FROM permission_requests WHERE request_id = ?")
                  .get(it.ref_id);
              }
              return { ...it, detail };
            });
            return Response.json({ items: enriched });
          }

          if (path === "/api/inbox/ack" && method === "POST") {
            const b = (await req.json()) as { item_type: string; ref_id: string };
            if (b.item_type === "integration_alert") {
              return Response.json({ error: "integration_alert must be resolved, not ignored" }, { status: 400 });
            }
            opts.db
              .query("INSERT OR REPLACE INTO inbox_acks (item_type, ref_id, acked_at) VALUES (?, ?, ?)")
              .run(b.item_type, b.ref_id, Date.now());
            broadcast({ type: "inbox_changed" });
            return Response.json({ ok: true });
          }

          const permMatch = path.match(/^\/api\/permissions\/([^/]+)\/decide$/);
          if (permMatch && method === "POST") {
            const requestId = decodeURIComponent(permMatch[1]!);
            const b = (await req.json()) as { decision: "allow" | "deny" };
            const ok = opts.orchestrator.decidePermission(requestId, b.decision);
            if (!ok) return Response.json({ error: "Permission request not pending" }, { status: 404 });
            return Response.json({ ok: true });
          }


          // Upstream sync & alert resolution (Phase 1b)
          const syncMatch = path.match(/^\/api\/projects\/([^/]+)\/sync-upstream$/);
          if (syncMatch && method === "POST") {
            const b = (await req.json().catch(() => ({}))) as { forceReset?: boolean };
            const res = await syncUpstream(opts.db, opts.transport, decodeURIComponent(syncMatch[1]!), b);
            broadcast({ type: "inbox_changed" });
            return Response.json(res);
          }
          const resolveAlertMatch = path.match(/^\/api\/projects\/([^/]+)\/resolve-alert$/);
          if (resolveAlertMatch && method === "POST") {
            const b = (await req.json()) as { action: "accept" | "reset" };
            const res = await resolveIntegrationAlert(opts.db, opts.transport, decodeURIComponent(resolveAlertMatch[1]!), b.action);
            broadcast({ type: "inbox_changed" });
            return Response.json(res);
          }

          // Memory SSOT & /review proposals (Phase 2)
          if (path === "/api/memory/docs" && method === "GET") {
            const docs = opts.db.query("SELECT * FROM memory_docs ORDER BY scope, rel_path").all();
            return Response.json({ docs });
          }
          if (path === "/api/memory/docs" && method === "POST") {
            const b = (await req.json()) as { scope: "shared" | "global" | "project"; botId?: string | null; projectId?: string | null; kind: "user_profile" | "bot_card" | "memory" | "topic" | "history"; relPath: string; title?: string; summary?: string; content: string };
            const doc = upsertMemoryDoc(opts.db, b);
            exportMemoryMirror(opts.db);
            return Response.json({ doc });
          }
          if (path === "/api/memory/proposals" && method === "GET") {
            const proposals = opts.db.query("SELECT * FROM memory_proposals ORDER BY created_at DESC").all();
            return Response.json({ proposals });
          }
          if (path === "/api/memory/proposals" && method === "POST") {
            const b = (await req.json()) as { instanceId: string; actionType: "update_memory" | "upsert_topic" | "archive_compact"; diffPreview: string; changes: any[] };
            const proposal = createMemoryProposal(opts.db, b);
            broadcast({ type: "inbox_changed" });
            return Response.json({ proposal }, { status: 201 });
          }
          const mpApprove = path.match(/^\/api\/memory\/proposals\/([^/]+)\/approve$/);
          if (mpApprove && method === "POST") {
            const res = approveMemoryProposal(opts.db, decodeURIComponent(mpApprove[1]!));
            if (res.outcome === "approved") exportMemoryMirror(opts.db);
            broadcast({ type: "inbox_changed" });
            return Response.json(res);
          }
          const mpReject = path.match(/^\/api\/memory\/proposals\/([^/]+)\/reject$/);
          if (mpReject && method === "POST") {
            rejectMemoryProposal(opts.db, decodeURIComponent(mpReject[1]!));
            broadcast({ type: "inbox_changed" });
            return Response.json({ ok: true });
          }

          // Skills market (Phase 2 & 3)
          if (path === "/api/skills" && method === "GET") {
            const skills = opts.db.query("SELECT * FROM skills ORDER BY created_at DESC").all();
            const bindings = opts.db.query("SELECT * FROM instance_skills").all();
            return Response.json({ skills, bindings });
          }
          if (path === "/api/skills/import" && method === "POST") {
            const b = (await req.json()) as any;
            const skill = b.sourceType === "git" ? importGitSkill(opts.db, b) : importLocalSkill(opts.db, b);
            broadcast({ type: "inbox_changed" });
            return Response.json({ skill }, { status: 201 });
          }
          if (path === "/api/skills/status" && method === "POST") {
            const b = (await req.json()) as { skillId: string; version: string; status: "approved" | "disabled" };
            setSkillStatus(opts.db, b.skillId, b.version, b.status);
            broadcast({ type: "inbox_changed" });
            return Response.json({ ok: true });
          }
          if (path === "/api/skills/bind" && method === "POST") {
            const b = (await req.json()) as { instanceId: string; skillId: string; skillVersion: string; scope?: "brain" | "worker" | "both" };
            bindSkillToInstance(opts.db, b.instanceId, b.skillId, b.skillVersion, b.scope);
            return Response.json({ ok: true });
          }

          // Cross-bot Tickets (Phase 3)
          if (path === "/api/tickets" && method === "GET") {
            const tickets = opts.db.query("SELECT * FROM tickets ORDER BY updated_at DESC").all();
            return Response.json({ tickets });
          }
          const tkCancel = path.match(/^\/api\/tickets\/([^/]+)\/cancel$/);
          if (tkCancel && method === "POST") {
            const ticket = cancelTicket(opts.db, decodeURIComponent(tkCancel[1]!));
            broadcast({ type: "inbox_changed" });
            return Response.json({ ticket });
          }

          return Response.json({ error: "Not Found" }, { status: 404 });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          return Response.json({ error: message }, { status: 500 });
        }
      }

      // Serve built web static assets if present
      if (opts.staticDir && existsSync(opts.staticDir)) {
        const rel = path === "/" ? "index.html" : path.replace(/^\/+/, "");
        const safePath = normalize(join(opts.staticDir, rel));
        if (safePath.startsWith(opts.staticDir) && existsSync(safePath)) {
          return new Response(Bun.file(safePath));
        }
        const indexHtml = join(opts.staticDir, "index.html");
        if (existsSync(indexHtml)) {
          return new Response(Bun.file(indexHtml));
        }
      }

      return new Response("Nudge Hub running", { status: 200 });
    },
    websocket: {
      open(ws) {
        sockets.add(ws);
      },
      message(ws, raw) {
        try {
          const msg = JSON.parse(String(raw)) as { type?: string; channelId?: string };
          if (msg.type === "subscribe" && msg.channelId) {
            ws.data.channels.add(msg.channelId);
          } else if (msg.type === "unsubscribe" && msg.channelId) {
            ws.data.channels.delete(msg.channelId);
          }
        } catch {
          // ignore malformed frames
        }
      },
      close(ws) {
        sockets.delete(ws);
      },
    },
  });

  return { server, auth, broadcast };
}
