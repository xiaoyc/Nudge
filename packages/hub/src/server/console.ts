import { existsSync, readFileSync } from "node:fs";
import { join, normalize, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import type { Database } from "bun:sqlite";
import {
  isActiveWorkTaskStatus,
  type BotProfileRow,
  type MessageDelivery,
  type ProviderKind,
  type SessionRow,
  type TaskRow,
  type TaskStatus,
  type WsEvent,
} from "@nudge/shared";
import { getDriverCapabilities, isBrainCapableKind, probeProviderById } from "../agents/index.ts";
import {
  createProvider,
  createSessionInTx,
  deleteProvider,
  ensureGlobalHomeSession,
  ensureInstanceHomeSession,
  getBotProfile,
  getDefaultBrainProvider,
  getProvider,
  listMessagesSinceRev,
  listProviders,
  parseProviderModels,
  ProviderNotBrainCapableError,
  seedDefaultProviders,
  updateProvider,
  withImmediateTransaction,
} from "../db/index.ts";
import {
  approveMemoryProposal,
  createMemoryProposal,
  exportMemoryMirror,
  rejectMemoryProposal,
  upsertMemoryDoc,
} from "../memory/index.ts";
import { isPathInside } from "../platform/index.ts";
import type { NudgeOrchestrator } from "../scheduler/index.ts";
import {
  bindSkillToBot,
  bindSkillToInstance,
  disableSkillOnInstance,
  getSkillsRegistryRoot,
  importGitSkill,
  importLocalSkill,
  setSkillStatus,
  unbindSkillFromBot,
  unbindSkillFromInstance,
} from "../skills/index.ts";
import { cancelTicket } from "../tickets/index.ts";
import type { ExecutorTransport } from "../transport/index.ts";
import {
  approveAndMergeTask,
  getTaskRealDiff,
  handleWorkerEndTurn,
  initProjectBrainWorktree,
  isTaskWorktreePresent,
  promoteProject,
  resolveIntegrationAlert,
  syncUpstream,
  teardownSessionWorktree,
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

function enrichProvider(p: ReturnType<typeof listProviders>[number]) {
  return {
    ...p,
    models: parseProviderModels(p),
    capabilities: getDriverCapabilities(p.kind),
    brainCapable: isBrainCapableKind(p.kind),
  };
}

function enrichBots(db: Database) {
  const bots = db
    .query("SELECT * FROM bot_profiles ORDER BY created_at ASC")
    .all() as BotProfileRow[];
  const docs = db
    .query(
      "SELECT bot_id, kind, rel_path, content FROM memory_docs WHERE scope = 'global' AND kind IN ('bot_card', 'memory')"
    )
    .all() as Array<{ bot_id: string; kind: string; rel_path: string; content: string }>;
  const botSkills = db
    .query(
      `SELECT bs.bot_id, bs.skill_id, bs.skill_version, bs.scope, s.name, s.description, s.status
       FROM bot_profile_skills bs
       LEFT JOIN skills s ON s.skill_id = bs.skill_id AND s.version = bs.skill_version`
    )
    .all() as Array<{
    bot_id: string;
    skill_id: string;
    skill_version: string;
    scope: string;
    name: string | null;
    description: string | null;
    status: string | null;
  }>;
  const sessions = db
    .query("SELECT bot_id, project_id, status FROM sessions")
    .all() as Array<{ bot_id: string; project_id: string | null; status: string }>;
  const tasks = db
    .query(
      `SELECT i.bot_id, i.project_id, t.status
       FROM tasks t
       JOIN bot_instances i ON i.instance_id = t.instance_id`
    )
    .all() as Array<{ bot_id: string; project_id: string; status: TaskStatus }>;
  const instances = db
    .query("SELECT bot_id, project_id FROM bot_instances")
    .all() as Array<{ bot_id: string; project_id: string }>;

  return bots.map((b) => {
    const botDocs = docs.filter((d) => d.bot_id === b.bot_id);
    const cardDoc = botDocs.find((d) => d.kind === "bot_card");
    const memDoc = botDocs.find((d) => d.kind === "memory" && d.rel_path === "MEMORY.md");
    const mySessions = sessions.filter((s) => s.bot_id === b.bot_id);
    const myTasks = tasks.filter((t) => t.bot_id === b.bot_id);
    const projectIds = Array.from(
      new Set([
        ...instances.filter((i) => i.bot_id === b.bot_id).map((i) => i.project_id),
        ...mySessions.map((s) => s.project_id).filter((id): id is string => Boolean(id)),
      ])
    );

    return {
      ...b,
      bot_card: cardDoc?.content ?? "",
      global_memory: memDoc?.content ?? "",
      global_skills: botSkills.filter((sk) => sk.bot_id === b.bot_id),
      session_count: mySessions.length,
      busy_session_count: mySessions.filter((s) => s.status === "busy").length,
      active_worker_count: myTasks.filter((t) => isActiveWorkTaskStatus(t.status)).length,
      project_ids: projectIds,
    };
  });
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
        return Response.json({ ok: true, name: "nudge-hub", version: "0.2.0" });
      }

      if (path === "/ws") {
        if (!auth.isAuthenticated(req)) {
          return new Response("Unauthorized", { status: 401 });
        }
        const ok = srv.upgrade(req, { data: { channels: new Set<string>() } });
        return ok ? undefined : new Response("WebSocket upgrade failed", { status: 500 });
      }

      if (path === "/api/auth/login" && method === "POST") {
        const body = (await req.json().catch(() => ({}))) as { password?: string };
        if (!auth.verifyPassword(String(body.password ?? ""))) {
          return Response.json({ error: "口令错误" }, { status: 401 });
        }
        const sess = auth.createSession();
        return Response.json({ ok: true }, { headers: { "set-cookie": sess.cookieHeader } });
      }
      if (path === "/api/auth/logout" && method === "POST") {
        auth.deleteSession(req);
        return Response.json({ ok: true }, { headers: { "set-cookie": auth.clearCookieHeader() } });
      }
      if (path === "/api/auth/me" && method === "GET") {
        return Response.json({ authenticated: auth.isAuthenticated(req) });
      }

      if (path.startsWith("/api/")) {
        if (!auth.checkOrigin(req)) {
          return Response.json({ error: "CSRF origin rejected" }, { status: 403 });
        }
        if (!auth.isAuthenticated(req)) {
          return Response.json({ error: "Unauthorized" }, { status: 401 });
        }

        try {
          // Providers
          if (path === "/api/providers" && method === "GET") {
            return Response.json({ providers: listProviders(opts.db).map(enrichProvider) });
          }
          if (path === "/api/providers" && method === "POST") {
            const b = (await req.json()) as {
              provider_id?: string;
              kind: ProviderKind;
              display_name: string;
              binary_path: string;
              args?: string[];
              default_model?: string | null;
              enabled?: boolean;
            };
            const provider = createProvider(opts.db, b);
            broadcast({ type: "providers_changed" });
            return Response.json({ provider: enrichProvider(provider) }, { status: 201 });
          }
          const provMatch = path.match(/^\/api\/providers\/([^/]+)$/);
          if (provMatch && method === "PATCH") {
            const id = decodeURIComponent(provMatch[1]!);
            const b = (await req.json()) as Record<string, unknown>;
            const updated = updateProvider(opts.db, id, b as any);
            if (!updated) return Response.json({ error: "Provider not found" }, { status: 404 });
            broadcast({ type: "providers_changed" });
            return Response.json({ provider: enrichProvider(updated) });
          }
          if (provMatch && method === "DELETE") {
            const id = decodeURIComponent(provMatch[1]!);
            const ok = deleteProvider(opts.db, id);
            if (!ok) return Response.json({ error: "Provider not found" }, { status: 404 });
            broadcast({ type: "providers_changed" });
            return Response.json({ ok: true });
          }
          const provProbeMatch = path.match(/^\/api\/providers\/([^/]+)\/probe$/);
          if (provProbeMatch && method === "POST") {
            const id = decodeURIComponent(provProbeMatch[1]!);
            const probed = await probeProviderById(opts.db, id);
            broadcast({ type: "providers_changed" });
            return Response.json({ provider: enrichProvider(probed) });
          }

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
              config_json?: string;
            };
            const projectId = b.project_id ?? `proj_${randomUUID().slice(0, 8)}`;
            const baseBranch = b.base_branch ?? "main";
            const integrationBranch = b.integration_branch ?? `nudge/${projectId}/integration`;
            const now = Date.now();
            withImmediateTransaction(opts.db, () => {
              opts.db
                .query(
                  "INSERT OR IGNORE INTO machines (machine_id, transport, status, max_slots, max_brains, capabilities, last_seen_at) VALUES ('local', 'local', 'online', 3, 4, '{}', ?)"
                )
                .run(now);
              opts.db
                .query(
                  `INSERT INTO projects (project_id, display_name, machine_id, repo_path, base_branch, integration_branch, config_json, created_at)
                   VALUES (?, ?, 'local', ?, ?, ?, ?, ?)`
                )
                .run(
                  projectId,
                  b.display_name,
                  b.repo_path,
                  baseBranch,
                  integrationBranch,
                  b.config_json ?? "{}",
                  now
                );
              // Zero-friction onboarding: ensure global default bot + project home session
              seedDefaultProviders(opts.db, now);
              opts.db
                .query(
                  `INSERT OR IGNORE INTO bot_profiles (bot_id, display_name, role_title, avatar_color, created_at)
                   VALUES ('bot_default', '默认助手', '通用助手', '#52525b', ?)`
                )
                .run(now);
              ensureInstanceHomeSession(
                opts.db,
                "bot_default",
                projectId,
                undefined,
                undefined,
                isBrainCapableKind
              );
            });
            const init = await initProjectBrainWorktree(
              opts.db,
              opts.transport,
              projectId,
              opts.wtConfigPath
            );
            const project = opts.db.query("SELECT * FROM projects WHERE project_id = ?").get(projectId);
            return Response.json({ project, init }, { status: 201 });
          }

          const projPatchMatch = path.match(/^\/api\/projects\/([^/]+)$/);
          if (projPatchMatch && method === "PATCH") {
            const projectId = decodeURIComponent(projPatchMatch[1]!);
            const existing = opts.db
              .query("SELECT * FROM projects WHERE project_id = ?")
              .get(projectId) as ProjectRow | null;
            if (!existing) return Response.json({ error: "Project not found" }, { status: 404 });
            const b = (await req.json()) as {
              display_name?: string;
              base_branch?: string;
              config_json?: string;
            };
            opts.db
              .query(
                "UPDATE projects SET display_name = ?, base_branch = ?, config_json = ? WHERE project_id = ?"
              )
              .run(
                b.display_name ?? existing.display_name,
                b.base_branch ?? existing.base_branch,
                b.config_json ?? existing.config_json,
                projectId
              );
            const project = opts.db.query("SELECT * FROM projects WHERE project_id = ?").get(projectId);
            return Response.json({ project });
          }

          const promoteMatch = path.match(/^\/api\/projects\/([^/]+)\/promote$/);
          if (promoteMatch && method === "POST") {
            const body = (await req.json().catch(() => ({}))) as { mode?: "pr" | "ff-only" };
            const res = await promoteProject(
              opts.db,
              opts.transport,
              decodeURIComponent(promoteMatch[1]!),
              "human:console",
              body
            );
            return Response.json(res);
          }

          // Bots (first-class CRUD) & Instances
          if (path === "/api/bots" && method === "GET") {
            return Response.json({ bots: enrichBots(opts.db) });
          }
          if (path === "/api/bots" && method === "POST") {
            const b = (await req.json()) as {
              bot_id?: string;
              display_name: string;
              role_title?: string;
              bio?: string;
              avatar_color?: string;
              default_provider_id?: string | null;
              default_model?: string | null;
              bot_card?: string;
            };
            if (!b.display_name?.trim()) {
              return Response.json({ error: "display_name is required" }, { status: 400 });
            }
            if (b.default_provider_id) {
              const p = getProvider(opts.db, b.default_provider_id);
              if (!p) {
                return Response.json({ error: `Provider not found: ${b.default_provider_id}` }, { status: 400 });
              }
              if (!p.enabled) {
                return Response.json({ error: `Provider '${p.provider_id}' is disabled` }, { status: 400 });
              }
              if (!isBrainCapableKind(p.kind)) {
                return Response.json(
                  {
                    error: `Provider '${p.provider_id}' (${p.kind}) 不支持 MCP 注入，仅限作为 Subagent 调用`,
                    code: "PROVIDER_NOT_BRAIN_CAPABLE",
                  },
                  { status: 400 }
                );
              }
            }
            const botId = b.bot_id?.trim() || `bot_${randomUUID().slice(0, 8)}`;
            const now = Date.now();
            const homeSession = withImmediateTransaction(opts.db, () => {
              seedDefaultProviders(opts.db, now);
              opts.db
                .query(
                  `INSERT INTO bot_profiles (
                    bot_id, display_name, role_title, bio, avatar_color,
                    default_provider_id, default_model, created_at
                  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
                )
                .run(
                  botId,
                  b.display_name.trim(),
                  b.role_title?.trim() ?? "",
                  b.bio?.trim() ?? "",
                  b.avatar_color?.trim() || "#18181b",
                  b.default_provider_id ?? null,
                  b.default_model ?? null,
                  now
                );
              if (b.bot_card !== undefined && b.bot_card.trim()) {
                upsertMemoryDoc(opts.db, {
                  scope: "global",
                  botId,
                  kind: "bot_card",
                  relPath: "BOT_CARD.md",
                  title: `${b.display_name.trim()} · 角色卡`,
                  content: b.bot_card,
                });
              }
              return ensureGlobalHomeSession(
                opts.db,
                botId,
                b.default_provider_id,
                b.default_model,
                isBrainCapableKind
              );
            });
            broadcast({ type: "bots_changed" });
            return Response.json(
              { bot: enrichBots(opts.db).find((x) => x.bot_id === botId), homeSession },
              { status: 201 }
            );
          }

          const botMatch = path.match(/^\/api\/bots\/([^/]+)$/);
          if (botMatch && method === "PATCH") {
            const botId = decodeURIComponent(botMatch[1]!);
            const existing = getBotProfile(opts.db, botId);
            if (!existing) return Response.json({ error: "Bot not found" }, { status: 404 });
            const b = (await req.json()) as {
              display_name?: string;
              role_title?: string;
              bio?: string;
              avatar_color?: string;
              default_provider_id?: string | null;
              default_model?: string | null;
            };
            if (b.default_provider_id) {
              const p = getProvider(opts.db, b.default_provider_id);
              if (!p) {
                return Response.json({ error: `Provider not found: ${b.default_provider_id}` }, { status: 400 });
              }
              if (!isBrainCapableKind(p.kind)) {
                return Response.json(
                  {
                    error: `Provider '${p.provider_id}' (${p.kind}) 不支持 MCP 注入，仅限作为 Subagent 调用`,
                    code: "PROVIDER_NOT_BRAIN_CAPABLE",
                  },
                  { status: 400 }
                );
              }
            }
            opts.db
              .query(
                `UPDATE bot_profiles SET
                  display_name = ?,
                  role_title = ?,
                  bio = ?,
                  avatar_color = ?,
                  default_provider_id = ?,
                  default_model = ?
                 WHERE bot_id = ?`
              )
              .run(
                b.display_name?.trim() || existing.display_name,
                b.role_title !== undefined ? b.role_title.trim() : existing.role_title,
                b.bio !== undefined ? b.bio : existing.bio,
                b.avatar_color !== undefined ? b.avatar_color.trim() || "#18181b" : existing.avatar_color,
                b.default_provider_id !== undefined
                  ? b.default_provider_id
                  : existing.default_provider_id,
                b.default_model !== undefined ? b.default_model : existing.default_model,
                botId
              );
            broadcast({ type: "bots_changed" });
            return Response.json({ bot: enrichBots(opts.db).find((x) => x.bot_id === botId) });
          }

          if (botMatch && method === "DELETE") {
            const botId = decodeURIComponent(botMatch[1]!);
            const existing = getBotProfile(opts.db, botId);
            if (!existing) return Response.json({ error: "Bot not found" }, { status: 404 });
            const sessIds = opts.db
              .query("SELECT session_id FROM sessions WHERE bot_id = ?")
              .all(botId) as Array<{ session_id: string }>;
            for (const s of sessIds) {
              await opts.orchestrator.stopSession(s.session_id);
            }
            opts.db.query("DELETE FROM bot_profiles WHERE bot_id = ?").run(botId);
            broadcast({ type: "bots_changed" });
            broadcast({ type: "inbox_changed" });
            return Response.json({ ok: true });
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
              provider_id?: string;
              model?: string | null;
            };
            const now = Date.now();
            const instanceId = b.instance_id ?? `inst_${randomUUID().slice(0, 8)}`;
            const homeSession = withImmediateTransaction(opts.db, () => {
              seedDefaultProviders(opts.db, now);
              opts.db
                .query(
                  `INSERT INTO bot_instances (instance_id, bot_id, project_id, display_name, ticket_blocked, created_at)
                   VALUES (?, ?, ?, ?, 0, ?)`
                )
                .run(instanceId, b.bot_id, b.project_id, b.display_name, now);
              return createSessionInTx(opts.db, {
                botId: b.bot_id,
                projectId: b.project_id,
                kind: "home",
                title: "主线",
                providerId: b.provider_id,
                model: b.model,
                isBrainCapable: isBrainCapableKind,
                now,
              });
            });
            broadcast({ type: "bots_changed" });
            return Response.json(
              {
                instance: opts.db
                  .query("SELECT * FROM bot_instances WHERE instance_id = ?")
                  .get(instanceId),
                homeSession,
              },
              { status: 201 }
            );
          }

          // Master-detail v6.1 tree: bots, projects, instances, ALL sessions (incl. global), enriched tasks
          if (path === "/api/tree" && method === "GET") {
            const bots = opts.db
              .query("SELECT * FROM bot_profiles ORDER BY created_at ASC")
              .all() as BotProfileRow[];
            const projects = opts.db
              .query("SELECT * FROM projects ORDER BY created_at ASC")
              .all() as ProjectRow[];
            const instances = opts.db
              .query("SELECT * FROM bot_instances ORDER BY created_at ASC")
              .all() as Array<Record<string, unknown>>;
            const sessions = opts.db
              .query(
                "SELECT * FROM sessions ORDER BY CASE WHEN kind = 'home' THEN 0 ELSE 1 END, updated_at DESC"
              )
              .all() as SessionRow[];
            const tasks = opts.db
              .query(
                `SELECT t.task_id, t.instance_id, t.origin_session_id, t.channel_id, t.provider_id, t.model,
                        t.slug, t.branch_name, t.brief, t.status, t.attempt, t.tool_call_count, t.stall_alert_at,
                        t.human_intervened, t.error_message, t.diff_summary, t.updated_at,
                        i.bot_id, i.project_id
                 FROM tasks t
                 JOIN bot_instances i ON i.instance_id = t.instance_id
                 ORDER BY t.updated_at DESC`
              )
              .all() as Array<Record<string, unknown>>;
            const inboxCount = (
              opts.db.query("SELECT COUNT(*) AS c FROM inbox_items").get() as { c: number }
            ).c;

            const treeProjects = projects.map((proj) => ({
              ...proj,
              instances: instances
                .filter((i) => i.project_id === proj.project_id)
                .map((inst) => ({
                  ...inst,
                  sessions: sessions.filter((s) => s.instance_id === inst.instance_id),
                  tasks: tasks.filter((t) => t.instance_id === inst.instance_id),
                })),
            }));

            return Response.json({
              bots,
              projects: treeProjects,
              instances,
              sessions,
              tasks,
              providers: listProviders(opts.db).map(enrichProvider),
              inboxCount,
            });
          }

          // Sessions (multi-chat CRUD: global + project with lazy ensureBotInstance)
          if (path === "/api/sessions" && method === "POST") {
            const b = (await req.json()) as {
              bot_id?: string;
              project_id?: string | null;
              instance_id?: string | null;
              provider_id?: string;
              model?: string | null;
              title?: string;
            };

            let botId = b.bot_id ?? null;
            let projectId: string | null = b.project_id === undefined ? null : b.project_id;

            if (b.instance_id) {
              const inst = opts.db
                .query("SELECT bot_id, project_id FROM bot_instances WHERE instance_id = ?")
                .get(b.instance_id) as { bot_id: string; project_id: string } | null;
              if (!inst) return Response.json({ error: "Instance not found" }, { status: 404 });
              botId = inst.bot_id;
              projectId = inst.project_id;
            }

            if (!botId) {
              return Response.json({ error: "bot_id or instance_id is required" }, { status: 400 });
            }
            const bot = getBotProfile(opts.db, botId);
            if (!bot) return Response.json({ error: "Bot not found" }, { status: 404 });
            if (projectId !== null) {
              const proj = opts.db
                .query("SELECT project_id FROM projects WHERE project_id = ?")
                .get(projectId);
              if (!proj) return Response.json({ error: "Project not found" }, { status: 404 });
            }

            try {
              const session = withImmediateTransaction(opts.db, () => {
                const chosenProvId =
                  b.provider_id ?? bot.default_provider_id ?? getDefaultBrainProvider(opts.db)?.provider_id;
                const title =
                  b.title?.trim() ||
                  (projectId === null
                    ? `全局对话 · ${chosenProvId ?? "chat"}`
                    : `新对话 · ${chosenProvId ?? "chat"}`);
                return createSessionInTx(opts.db, {
                  botId: botId!,
                  projectId,
                  kind: "chat",
                  title,
                  providerId: b.provider_id,
                  model: b.model,
                  isBrainCapable: isBrainCapableKind,
                });
              });
              broadcast({ type: "bots_changed" });
              return Response.json({ session }, { status: 201 });
            } catch (err) {
              if (err instanceof ProviderNotBrainCapableError) {
                return Response.json({ error: err.message, code: err.code }, { status: 400 });
              }
              const msg = err instanceof Error ? err.message : String(err);
              if (msg.startsWith("Provider not found")) {
                return Response.json({ error: msg }, { status: 400 });
              }
              throw err;
            }
          }

          const sessSnapMatch = path.match(/^\/api\/sessions\/([^/]+)\/snapshot$/);
          if (sessSnapMatch && method === "GET") {
            const sessionId = decodeURIComponent(sessSnapMatch[1]!);
            const snap = opts.orchestrator.getSessionSnapshot(sessionId);
            if (!snap) return Response.json({ error: "Session not found" }, { status: 404 });
            return Response.json(snap);
          }

          const sessMatch = path.match(/^\/api\/sessions\/([^/]+)$/);
          if (sessMatch && method === "PATCH") {
            const sessionId = decodeURIComponent(sessMatch[1]!);
            const existing = opts.db
              .query("SELECT * FROM sessions WHERE session_id = ?")
              .get(sessionId) as SessionRow | null;
            if (!existing) return Response.json({ error: "Session not found" }, { status: 404 });

            const b = (await req.json()) as {
              title?: string;
              provider_id?: string;
              model?: string | null;
            };
            if (b.title !== undefined && b.title.trim()) {
              opts.db
                .query("UPDATE sessions SET title = ?, updated_at = ? WHERE session_id = ?")
                .run(b.title.trim(), Date.now(), sessionId);
            }
            if (b.provider_id !== undefined || b.model !== undefined) {
              try {
                const res = await opts.orchestrator.requestSessionSwitch(sessionId, {
                  providerId: b.provider_id,
                  model: b.model,
                });
                return Response.json(res);
              } catch (err: any) {
                if (err?.code === "PROVIDER_NOT_BRAIN_CAPABLE") {
                  return Response.json({ error: err.message, code: err.code }, { status: 400 });
                }
                throw err;
              }
            }
            const updated = opts.db
              .query("SELECT * FROM sessions WHERE session_id = ?")
              .get(sessionId) as SessionRow;
            return Response.json({ staged: false, session: updated });
          }

          if (sessMatch && method === "DELETE") {
            const sessionId = decodeURIComponent(sessMatch[1]!);
            const existing = opts.db
              .query("SELECT * FROM sessions WHERE session_id = ?")
              .get(sessionId) as SessionRow | null;
            if (!existing) return Response.json({ error: "Session not found" }, { status: 404 });
            if (existing.kind === "home") {
              return Response.json({ error: "不能删除默认 home 会话" }, { status: 400 });
            }
            await opts.orchestrator.stopSession(sessionId);
            await teardownSessionWorktree(opts.db, opts.transport, sessionId, {
              wtConfigPath: opts.wtConfigPath,
            }).catch(() => {});
            opts.db.query("DELETE FROM sessions WHERE session_id = ?").run(sessionId);
            return Response.json({ ok: true });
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

          const taskLogsMatch = path.match(/^\/api\/tasks\/([^/]+)\/logs$/);
          if (taskLogsMatch && method === "GET") {
            const taskId = decodeURIComponent(taskLogsMatch[1]!);
            return Response.json({ logs: opts.orchestrator.getWorkerStderr(taskId) });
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
            const hasWt = task.resources_released_at === null && isTaskWorktreePresent(task);
            const resumeMode = hasWt ? "resume" : "prepare";
            if (hasWt) {
              opts.db
                .query(
                  "UPDATE tasks SET status = 'queued', resume_mode = 'resume', pending_prompt = ?, tool_call_count = 0, stall_alert_at = NULL, status_changed_at = ?, updated_at = ? WHERE task_id = ?"
                )
                .run(b.feedback, now, now, taskId);
            } else {
              opts.db
                .query(
                  "UPDATE tasks SET status = 'queued', prep_step = 0, worktree_path = NULL, resources_released_at = NULL, cli_session_id = NULL, resume_mode = 'prepare', pending_prompt = ?, tool_call_count = 0, stall_alert_at = NULL, status_changed_at = ?, updated_at = ? WHERE task_id = ?"
                )
                .run(b.feedback, now, now, taskId);
            }
            broadcast({ type: "inbox_changed" });
            broadcast({ type: "task_status", taskId, status: "queued", updatedAt: now });
            return Response.json({ ok: true, status: "queued", resumeMode });
          }

          const confirmHumanMatch = path.match(/^\/api\/tasks\/([^/]+)\/confirm-human$/);
          if (confirmHumanMatch && method === "POST") {
            const taskId = decodeURIComponent(confirmHumanMatch[1]!);
            const task = opts.db.query("SELECT * FROM tasks WHERE task_id = ?").get(taskId) as TaskRow | null;
            if (!task) return Response.json({ error: "Not found" }, { status: 404 });
            if (!isTaskWorktreePresent(task)) {
              return Response.json(
                { error: `Task worktree missing for ${taskId}`, code: "WORKTREE_MISSING" },
                { status: 409 }
              );
            }
            const res = await handleWorkerEndTurn(opts.db, opts.transport, taskId, {
              wtConfigPath: opts.wtConfigPath,
            });
            broadcast({ type: "inbox_changed" });
            broadcast({ type: "task_status", taskId, status: res.status, updatedAt: Date.now() });
            return Response.json(res);
          }

          const retryMatch = path.match(/^\/api\/tasks\/([^/]+)\/retry$/);
          if (retryMatch && method === "POST") {
            const taskId = decodeURIComponent(retryMatch[1]!);
            const task = opts.db.query("SELECT * FROM tasks WHERE task_id = ?").get(taskId) as TaskRow | null;
            if (!task) return Response.json({ error: "Not found" }, { status: 404 });
            const now = Date.now();
            const hasWt = task.resources_released_at === null && isTaskWorktreePresent(task);
            if (!hasWt) {
              opts.db
                .query(
                  "UPDATE tasks SET status = 'queued', attempt = attempt + 1, prep_step = 0, worktree_path = NULL, resources_released_at = NULL, cli_session_id = NULL, resume_mode = 'prepare', tool_call_count = 0, stall_alert_at = NULL, status_changed_at = ?, updated_at = ? WHERE task_id = ?"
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
            broadcast({ type: "task_status", taskId, status: "queued", updatedAt: now });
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
            broadcast({ type: "task_status", taskId, status: "cancelled", updatedAt: Date.now() });
            return Response.json({ ok: true, status: "cancelled" });
          }

          // Inbox (Needs you SSOT)
          if (path === "/api/inbox" && method === "GET") {
            const items = opts.db
              .query("SELECT * FROM inbox_items ORDER BY priority ASC, waiting_since ASC")
              .all() as Array<{ item_type: string; ref_id: string; instance_id: string | null; waiting_since: number; priority: number }>;
            const registryRoot = getSkillsRegistryRoot();
            const enriched = items.map((it) => {
              let detail: unknown = null;
              if (["review", "merge_conflict", "human_confirm", "task_stalled", "task_guardrail", "task_failed"].includes(it.item_type)) {
                const rawId = it.ref_id.split(/[#@]/)[0]!;
                const taskRow = opts.db
                  .query("SELECT task_id, machine_id, slug, branch_name, worktree_path, status, error_message, diff_summary, tool_call_count, stall_alert_at FROM tasks WHERE task_id = ?")
                  .get(rawId) as {
                  task_id: string;
                  machine_id: string;
                  slug: string;
                  branch_name: string;
                  worktree_path: string | null;
                  status: string;
                  error_message: string | null;
                  diff_summary: string | null;
                  tool_call_count: number;
                  stall_alert_at: number | null;
                } | null;
                detail = taskRow
                  ? { ...taskRow, worktree_missing: !isTaskWorktreePresent(taskRow) }
                  : null;
              } else if (it.item_type === "permission") {
                detail = opts.db
                  .query("SELECT request_id, task_id, tool_name, detail, status FROM permission_requests WHERE request_id = ?")
                  .get(it.ref_id);
              } else if (it.item_type === "memory_review") {
                const row = opts.db
                  .query(
                    `SELECT mp.proposal_id, mp.bot_id, mp.instance_id, mp.action_type, mp.diff_preview, mp.changes_json, mp.status,
                            bp.display_name AS bot_name, bi.display_name AS instance_name
                     FROM memory_proposals mp
                     LEFT JOIN bot_profiles bp ON bp.bot_id = mp.bot_id
                     LEFT JOIN bot_instances bi ON bi.instance_id = mp.instance_id
                     WHERE mp.proposal_id = ?`
                  )
                  .get(it.ref_id) as {
                  proposal_id: string;
                  bot_id: string;
                  bot_name: string | null;
                  instance_id: string | null;
                  instance_name: string | null;
                  action_type: string;
                  diff_preview: string;
                  changes_json: string;
                  status: string;
                } | null;
                if (row) {
                  let changes: unknown[] = [];
                  try {
                    const parsed = JSON.parse(row.changes_json);
                    if (Array.isArray(parsed)) changes = parsed;
                  } catch {
                    changes = [];
                  }
                  detail = {
                    proposal_id: row.proposal_id,
                    bot_id: row.bot_id,
                    bot_name: row.bot_name,
                    instance_id: row.instance_id,
                    instance_name: row.instance_name,
                    action_type: row.action_type,
                    diff_preview: row.diff_preview,
                    status: row.status,
                    changes,
                  };
                }
              } else if (it.item_type === "skill_review") {
                const sep = it.ref_id.lastIndexOf("@");
                const skillId = sep > 0 ? it.ref_id.slice(0, sep) : it.ref_id;
                const version = sep > 0 ? it.ref_id.slice(sep + 1) : "";
                const skill = opts.db
                  .query(
                    "SELECT skill_id, version, name, description, source_type, source_url, content_hash, status FROM skills WHERE skill_id = ? AND version = ?"
                  )
                  .get(skillId, version) as {
                  skill_id: string;
                  version: string;
                  name: string;
                  description: string;
                  source_type: string;
                  source_url: string | null;
                  content_hash: string;
                  status: string;
                } | null;
                if (skill) {
                  let skill_md_preview: string | null = null;
                  const baseDir = resolve(registryRoot, skill.skill_id, skill.version);
                  const mdPath = resolve(baseDir, "SKILL.md");
                  if (isPathInside(mdPath, baseDir) && existsSync(mdPath)) {
                    try {
                      const raw = readFileSync(mdPath, "utf8");
                      skill_md_preview = raw.length > 4000 ? `${raw.slice(0, 4000)}\n…（已截断）` : raw;
                    } catch {
                      skill_md_preview = null;
                    }
                  }
                  detail = { ...skill, skill_md_preview };
                }
              } else if (it.item_type === "dead_letter") {
                detail = opts.db
                  .query(
                    "SELECT event_id, event_type, target_machine_id, retry_count, last_error FROM outbox_events WHERE event_id = ?"
                  )
                  .get(Number(it.ref_id));
              } else if (it.item_type === "ticket_timeout") {
                detail = opts.db
                  .query(
                    "SELECT ticket_id, title, from_instance_id, to_instance_id, blocking, status, details FROM tickets WHERE ticket_id = ?"
                  )
                  .get(it.ref_id);
              } else if (it.item_type === "machine_offline") {
                const machineId = it.ref_id.split("@")[0]!;
                detail = opts.db
                  .query("SELECT machine_id, transport, status, last_seen_at FROM machines WHERE machine_id = ?")
                  .get(machineId);
              } else if (it.item_type === "integration_alert") {
                const projectId = it.ref_id.split("@")[0]!;
                detail = opts.db
                  .query(
                    "SELECT project_id, display_name, integration_branch, integration_alert, integration_alert_at FROM projects WHERE project_id = ?"
                  )
                  .get(projectId);
              }
              return { ...it, detail };
            });
            return Response.json({ items: enriched });
          }

          if (path === "/api/inbox/ack" && method === "POST") {
            const b = (await req.json()) as { item_type: string; ref_id: string };
            const nonAckable = new Set([
              "review",
              "merge_conflict",
              "permission",
              "human_confirm",
              "memory_review",
              "skill_review",
              "integration_alert",
            ]);
            if (nonAckable.has(b.item_type)) {
              return Response.json(
                { error: `${b.item_type} requires an explicit decision and cannot be acknowledged` },
                { status: 400 }
              );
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

          // Upstream sync & alert resolution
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

          // Memory SSOT & proposals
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
            const b = (await req.json()) as {
              botId?: string;
              instanceId?: string | null;
              actionType: "update_memory" | "upsert_topic" | "archive_compact";
              diffPreview: string;
              changes: any[];
            };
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

          // Skills market
          if (path === "/api/skills" && method === "GET") {
            const skills = opts.db.query("SELECT * FROM skills ORDER BY created_at DESC").all();
            const bindings = opts.db.query("SELECT * FROM instance_skills").all();
            const botBindings = opts.db.query("SELECT * FROM bot_profile_skills").all();
            return Response.json({ skills, bindings, botBindings });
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
          if (path === "/api/skills/unbind" && method === "POST") {
            const b = (await req.json()) as { instanceId: string; skillId: string };
            unbindSkillFromInstance(opts.db, b.instanceId, b.skillId);
            return Response.json({ ok: true });
          }
          if (path === "/api/skills/disable-instance" && method === "POST") {
            const b = (await req.json()) as { instanceId: string; skillId: string; skillVersion: string };
            disableSkillOnInstance(opts.db, b.instanceId, b.skillId, b.skillVersion);
            return Response.json({ ok: true });
          }
          if (path === "/api/skills/bind-bot" && method === "POST") {
            const b = (await req.json()) as { botId: string; skillId: string; skillVersion: string; scope?: "brain" | "worker" | "both" };
            bindSkillToBot(opts.db, b.botId, b.skillId, b.skillVersion, b.scope);
            broadcast({ type: "bots_changed" });
            return Response.json({ ok: true });
          }
          if (path === "/api/skills/unbind-bot" && method === "POST") {
            const b = (await req.json()) as { botId: string; skillId: string };
            unbindSkillFromBot(opts.db, b.botId, b.skillId);
            broadcast({ type: "bots_changed" });
            return Response.json({ ok: true });
          }

          // Cross-bot Tickets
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

      if (opts.staticDir && existsSync(opts.staticDir)) {
        const rel = path === "/" ? "index.html" : path.replace(/^\/+/, "");
        const safePath = normalize(join(opts.staticDir, rel));
        if (rel === "index.html" || (isPathInside(safePath, opts.staticDir) && existsSync(safePath))) {
          return new Response(Bun.file(rel === "index.html" ? join(opts.staticDir, "index.html") : safePath));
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
