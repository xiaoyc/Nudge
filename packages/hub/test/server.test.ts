import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase, seedDefaultProviders } from "../src/db/index.ts";
import { ScopeResolver } from "../src/mcp/index.ts";
import { createMemoryProposal } from "../src/memory/index.ts";
import { NudgeOrchestrator } from "../src/scheduler/index.ts";
import { ConsoleAuth, createConsoleServer } from "../src/server/index.ts";
import { importLocalSkill } from "../src/skills/index.ts";
import { LocalTransport } from "../src/transport/index.ts";

describe("Console server v6 auth, tree, providers, sessions, and inbox", () => {
  test("enforces login cookie, returns v6 tree, manages sessions & providers, blocks non-brain provider on chat", async () => {
    const db = openDatabase(":memory:");
    seedDefaultProviders(db, 100);
    db.exec(`
      INSERT INTO machines (machine_id, status, capabilities, last_seen_at) VALUES ('local', 'online', '{}', 100);
      INSERT INTO projects (project_id, display_name, machine_id, repo_path, integration_branch, created_at)
        VALUES ('p1', 'Proj', 'local', '/tmp/r', 'nudge/p1/integration', 100);
      INSERT INTO bot_profiles (bot_id, display_name, created_at) VALUES ('b1', 'Arch', 100);
      INSERT INTO channels VALUES ('ch_s1', 'brain_chat', 'Home', 'open', 100), ('ch_t1', 'task_chat', 'fix-ui', 'open', 100);
      INSERT INTO bot_instances (instance_id, bot_id, project_id, display_name, created_at)
        VALUES ('i1', 'b1', 'p1', 'Arch@Proj', 100);
      INSERT INTO sessions (session_id, bot_id, project_id, instance_id, channel_id, kind, title, provider_id, status, created_at, updated_at)
        VALUES ('s1', 'b1', 'p1', 'i1', 'ch_s1', 'home', '主线', 'opencode', 'idle', 100, 100);
      INSERT INTO tasks (task_id, instance_id, origin_session_id, channel_id, machine_id, slug, branch_name, status, brief, status_changed_at, created_at, updated_at)
        VALUES ('t1', 'i1', 's1', 'ch_t1', 'local', 'fix-ui', 'task/t1-fix-ui', 'failed', 'b', 100, 100, 100);
    `);

    const transport = new LocalTransport();
    const resolver = new ScopeResolver(db, "sec");
    const orchestrator = new NudgeOrchestrator({
      db,
      transport,
      scopeResolver: resolver,
      getMcpUrl: () => "http://127.0.0.1:0/mcp",
    });
    const auth = new ConsoleAuth("pw-123");
    const { server } = createConsoleServer({ db, transport, orchestrator, auth, port: 0 });
    const base = `http://127.0.0.1:${server.port}`;

    try {
      expect((await fetch(`${base}/api/tree`)).status).toBe(401);
      expect(
        (
          await fetch(`${base}/api/auth/login`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ password: "wrong" }),
          })
        ).status
      ).toBe(401);

      const login = await fetch(`${base}/api/auth/login`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ password: "pw-123" }),
      });
      expect(login.status).toBe(200);
      const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
      const headers = { cookie, "content-type": "application/json" };

      // Create multiple chat sessions under the same instance with different providers
      const cCodex = await fetch(`${base}/api/sessions`, {
        method: "POST",
        headers,
        body: JSON.stringify({ instance_id: "i1", provider_id: "codex", title: "Codex Chat" }),
      });
      expect(cCodex.status).toBe(201);
      const codexSess = ((await cCodex.json()) as any).session;

      // Reject non-brain-capable provider (pi) for brain chat session
      const cPi = await fetch(`${base}/api/sessions`, {
        method: "POST",
        headers,
        body: JSON.stringify({ instance_id: "i1", provider_id: "pi", title: "Bad Pi" }),
      });
      expect(cPi.status).toBe(400);
      expect(((await cPi.json()) as any).code).toBe("PROVIDER_NOT_BRAIN_CAPABLE");

      // Cannot delete home session
      expect((await fetch(`${base}/api/sessions/s1`, { method: "DELETE", headers })).status).toBe(400);

      // Reconnect snapshot
      const snapRes = await fetch(`${base}/api/sessions/${codexSess.session_id}/snapshot`, { headers });
      expect(snapRes.status).toBe(200);
      const snapJson = (await snapRes.json()) as any;
      expect(snapJson.session.provider_id).toBe("codex");
      expect(snapJson.tasks.length).toBe(1);
      expect(typeof snapJson.tasks[0].brief).toBe("string");

      // Tree reflects bots, projects, flat sessions & tasks
      const treeJson = (await (await fetch(`${base}/api/tree`, { headers })).json()) as any;
      expect(treeJson.bots.length).toBe(1);
      expect(treeJson.projects.length).toBe(1);
      expect(treeJson.sessions.length).toBe(2);
      expect(treeJson.tasks.length).toBe(1);
      expect(treeJson.tasks[0].bot_id).toBe("b1");
      expect(treeJson.tasks[0].project_id).toBe("p1");
      expect(typeof treeJson.tasks[0].brief).toBe("string");
      expect(treeJson.providers.length).toBe(5);
      expect(treeJson.inboxCount).toBe(1);

      // Full Bot CRUD + global session + lazy bot_instance creation on project session
      const cBot = await fetch(`${base}/api/bots`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          display_name: "Nova",
          role_title: "PM",
          bio: "Roadmap planner",
          avatar_color: "#6d28d9",
          default_provider_id: "claude",
          bot_card: "# Nova\nStrategic PM",
        }),
      });
      expect(cBot.status).toBe(201);
      const novaJson = (await cBot.json()) as any;
      expect(novaJson.bot.role_title).toBe("PM");
      expect(novaJson.bot.bot_card).toContain("Strategic PM");
      expect(novaJson.homeSession.project_id).toBeNull();
      expect(novaJson.homeSession.instance_id).toBeNull();

      // Update Bot
      const uBot = await fetch(`${base}/api/bots/${novaJson.bot.bot_id}`, {
        method: "PATCH",
        headers,
        body: JSON.stringify({ role_title: "Lead PM" }),
      });
      expect(uBot.status).toBe(200);
      expect(((await uBot.json()) as any).bot.role_title).toBe("Lead PM");

      // Create global chat session for Nova
      const gSess = await fetch(`${base}/api/sessions`, {
        method: "POST",
        headers,
        body: JSON.stringify({ bot_id: novaJson.bot.bot_id, project_id: null, title: "Planning" }),
      });
      expect(gSess.status).toBe(201);
      const gSessJson = (await gSess.json()) as any;
      expect(gSessJson.session.project_id).toBeNull();
      expect(gSessJson.session.provider_id).toBe("claude");

      // Create project session for Nova -> lazily creates bot_instances row!
      const pSess = await fetch(`${base}/api/sessions`, {
        method: "POST",
        headers,
        body: JSON.stringify({ bot_id: novaJson.bot.bot_id, project_id: "p1", title: "Spec p1" }),
      });
      expect(pSess.status).toBe(201);
      const pSessJson = (await pSess.json()) as any;
      expect(pSessJson.session.project_id).toBe("p1");
      expect(pSessJson.session.instance_id).toBeTruthy();

      // Delete Nova cascades cleanly
      expect(
        (await fetch(`${base}/api/bots/${novaJson.bot.bot_id}`, { method: "DELETE", headers })).status
      ).toBe(200);

      // Delete chat session
      expect(
        (await fetch(`${base}/api/sessions/${codexSess.session_id}`, { method: "DELETE", headers })).status
      ).toBe(200);

      // Inbox ack & integration_alert protection
      const inboxJson = (await (await fetch(`${base}/api/inbox`, { headers })).json()) as any;
      expect(inboxJson.items[0].item_type).toBe("task_failed");
      const ackRes = await fetch(`${base}/api/inbox/ack`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          item_type: inboxJson.items[0].item_type,
          ref_id: inboxJson.items[0].ref_id,
        }),
      });
      expect(ackRes.status).toBe(200);
      const afterAck = (await (await fetch(`${base}/api/inbox`, { headers })).json()) as any;
      expect(afterAck.items.length).toBe(0);

      const badAck = await fetch(`${base}/api/inbox/ack`, {
        method: "POST",
        headers,
        body: JSON.stringify({ item_type: "integration_alert", ref_id: "p1@123" }),
      });
      expect(badAck.status).toBe(400);
    } finally {
      server.stop(true);
      db.close();
    }
  });

  test("enriches memory_review and skill_review inbox details and blocks acking decision gates", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "nudge-inbox-"));
    const prevReg = process.env.NUDGE_SKILLS_REGISTRY;
    process.env.NUDGE_SKILLS_REGISTRY = join(tmp, "registry");
    const db = openDatabase(":memory:");
    seedDefaultProviders(db, 100);
    db.exec(`
      INSERT INTO machines (machine_id, status, capabilities, last_seen_at) VALUES ('local', 'online', '{}', 100);
      INSERT INTO projects (project_id, display_name, machine_id, repo_path, integration_branch, created_at)
        VALUES ('p1', 'Proj', 'local', '/tmp/r', 'nudge/p1/integration', 100);
      INSERT INTO bot_profiles (bot_id, display_name, created_at) VALUES ('b1', 'Arch', 100);
      INSERT INTO bot_instances (instance_id, bot_id, project_id, display_name, created_at)
        VALUES ('i1', 'b1', 'p1', 'Arch@Proj', 100);
    `);

    const skillSrc = join(tmp, "demo-skill");
    mkdirSync(skillSrc, { recursive: true });
    writeFileSync(join(skillSrc, "SKILL.md"), "# Demo Skill\nCheck a11y rules.");

    const prop = createMemoryProposal(db, {
      instanceId: "i1",
      actionType: "update_memory",
      diffPreview: "+ new rule",
      changes: [
        {
          target_scope: "project",
          target_path: "MEMORY.md",
          kind: "memory",
          title: "Project Memory",
          base_version: 1,
          proposed_body: "# Project\n- new rule",
        },
      ],
    });
    importLocalSkill(db, {
      skillId: "demo-skill",
      version: "0.1.0",
      name: "Demo Skill",
      description: "Checks a11y rules",
      sourceDir: skillSrc,
    });

    const transport = new LocalTransport();
    const resolver = new ScopeResolver(db, "sec");
    const orchestrator = new NudgeOrchestrator({
      db,
      transport,
      scopeResolver: resolver,
      getMcpUrl: () => "http://127.0.0.1:0/mcp",
    });
    const auth = new ConsoleAuth("pw-123");
    const { server } = createConsoleServer({ db, transport, orchestrator, auth, port: 0 });
    const base = `http://127.0.0.1:${server.port}`;

    try {
      const login = await fetch(`${base}/api/auth/login`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ password: "pw-123" }),
      });
      const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
      const headers = { cookie, "content-type": "application/json" };

      const inboxJson = (await (await fetch(`${base}/api/inbox`, { headers })).json()) as {
        items: Array<{ item_type: string; ref_id: string; detail: any }>;
      };
      const memItem = inboxJson.items.find((x) => x.item_type === "memory_review");
      expect(memItem).toBeDefined();
      expect(memItem!.detail.instance_name).toBe("Arch@Proj");
      expect(memItem!.detail.action_type).toBe("update_memory");
      expect(memItem!.detail.diff_preview).toBe("+ new rule");
      expect(memItem!.detail.changes).toHaveLength(1);
      expect(memItem!.detail.changes[0].target_path).toBe("MEMORY.md");
      expect(memItem!.detail.changes[0].base_version).toBe(1);

      const skillItem = inboxJson.items.find((x) => x.item_type === "skill_review");
      expect(skillItem).toBeDefined();
      expect(skillItem!.detail.name).toBe("Demo Skill");
      expect(skillItem!.detail.description).toBe("Checks a11y rules");
      expect(skillItem!.detail.source_type).toBe("local");
      expect(skillItem!.detail.skill_md_preview).toContain("# Demo Skill");

      for (const [item_type, ref_id] of [
        ["memory_review", prop.proposal_id],
        ["skill_review", "demo-skill@0.1.0"],
        ["review", "t1"],
        ["merge_conflict", "t1"],
        ["permission", "perm1"],
        ["human_confirm", "t1"],
        ["integration_alert", "p1@1"],
      ] as const) {
        const res = await fetch(`${base}/api/inbox/ack`, {
          method: "POST",
          headers,
          body: JSON.stringify({ item_type, ref_id }),
        });
        expect(res.status).toBe(400);
      }
    } finally {
      server.stop(true);
      db.close();
      if (prevReg === undefined) delete process.env.NUDGE_SKILLS_REGISTRY;
      else process.env.NUDGE_SKILLS_REGISTRY = prevReg;
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("handles missing and real worktrees across inbox, confirm-human, retry, and cancel", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "nudge-wt-missing-"));
    const realRepo = join(tmp, "repo");
    const realWt = join(tmp, "wt-real");
    const missingWt = join(tmp, "wt-deleted");
    const missingRepo = join(tmp, "no-such-repo");

    mkdirSync(realRepo, { recursive: true });
    Bun.spawnSync(["git", "init", "-b", "main"], { cwd: realRepo, stdin: "ignore" });
    Bun.spawnSync(["git", "config", "user.name", "Test"], { cwd: realRepo, stdin: "ignore" });
    Bun.spawnSync(["git", "config", "user.email", "t@nudge.local"], { cwd: realRepo, stdin: "ignore" });
    writeFileSync(join(realRepo, "README.md"), "baseline\n");
    Bun.spawnSync(["git", "add", "."], { cwd: realRepo, stdin: "ignore" });
    Bun.spawnSync(["git", "commit", "-m", "init"], { cwd: realRepo, stdin: "ignore" });
    const baseSha = Bun.spawnSync(["git", "rev-parse", "main"], {
      cwd: realRepo,
      stdin: "ignore",
      stdout: "pipe",
    })
      .stdout.toString()
      .trim();

    Bun.spawnSync(["git", "worktree", "add", "-b", "task/t_real-wt", realWt, "main"], {
      cwd: realRepo,
      stdin: "ignore",
    });
    writeFileSync(join(realWt, "feature.ts"), "export const ok = true;\n");
    Bun.spawnSync(["git", "add", "."], { cwd: realWt, stdin: "ignore" });
    Bun.spawnSync(["git", "commit", "-m", "feat: add feature"], { cwd: realWt, stdin: "ignore" });

    const db = openDatabase(":memory:");
    const now = Date.now();
    seedDefaultProviders(db, now);
    db.exec(`
      INSERT INTO machines (machine_id, status, capabilities, last_seen_at) VALUES ('local', 'online', '{}', ${now});
      INSERT INTO bot_profiles (bot_id, display_name, created_at) VALUES ('b1', 'Bot', ${now});
      INSERT INTO channels VALUES
        ('ch_s1', 'brain_chat', 'Home', 'open', ${now}),
        ('ch_missing', 'task_chat', 'missing-wt', 'open', ${now}),
        ('ch_retry', 'task_chat', 'retry-wt', 'open', ${now}),
        ('ch_real', 'task_chat', 'real-wt', 'open', ${now});
    `);
    db.query(
      "INSERT INTO projects (project_id, display_name, machine_id, repo_path, base_branch, integration_branch, created_at) VALUES ('p_miss', 'Miss', 'local', ?, 'main', 'nudge/p_miss/integration', ?)"
    ).run(missingRepo, now);
    db.query(
      "INSERT INTO projects (project_id, display_name, machine_id, repo_path, base_branch, integration_branch, created_at) VALUES ('p_real', 'Real', 'local', ?, 'main', 'main', ?)"
    ).run(realRepo, now);
    db.exec(`
      INSERT INTO bot_instances (instance_id, bot_id, project_id, display_name, created_at) VALUES
        ('i_miss', 'b1', 'p_miss', 'MissBot', ${now}),
        ('i_real', 'b1', 'p_real', 'RealBot', ${now});
      INSERT INTO sessions (session_id, bot_id, project_id, instance_id, channel_id, kind, title, provider_id, status, created_at, updated_at) VALUES
        ('s1', 'b1', 'p_miss', 'i_miss', 'ch_s1', 'home', 'Main', 'opencode', 'idle', ${now}, ${now});
    `);
    db.query(
      `INSERT INTO tasks (task_id, instance_id, origin_session_id, channel_id, machine_id, slug, branch_name, worktree_path, base_sha, status, brief, prep_step, status_changed_at, created_at, updated_at)
       VALUES ('t_missing', 'i_miss', 's1', 'ch_missing', 'local', 'missing-wt', 'task/t_missing-wt', NULL, NULL, 'human_active', 'b', 0, ?, ?, ?)`
    ).run(now, now, now);
    db.query(
      `INSERT INTO permission_requests (request_id, channel_id, task_id, instance_id, tool_name, detail, status, created_at)
       VALUES ('perm_missing', 'ch_missing', 't_missing', 'i_miss', 'bash: git status', '{}', 'pending', ?)`
    ).run(now);
    db.query(
      `INSERT INTO tasks (task_id, instance_id, origin_session_id, channel_id, machine_id, slug, branch_name, worktree_path, base_sha, status, brief, prep_step, status_changed_at, created_at, updated_at)
       VALUES ('t_retry', 'i_miss', 's1', 'ch_retry', 'local', 'retry-wt', 'task/t_retry-wt', ?, NULL, 'human_active', 'b', 3, ?, ?, ?)`
    ).run(missingWt, now, now, now);
    db.query(
      `INSERT INTO tasks (task_id, instance_id, origin_session_id, channel_id, machine_id, slug, branch_name, worktree_path, base_sha, status, brief, prep_step, status_changed_at, created_at, updated_at)
       VALUES ('t_real', 'i_real', NULL, 'ch_real', 'local', 'real-wt', 'task/t_real-wt', ?, ?, 'human_active', 'b', 4, ?, ?, ?)`
    ).run(realWt, baseSha, now, now, now);

    const transport = new LocalTransport();
    const resolver = new ScopeResolver(db, "sec");
    const orchestrator = new NudgeOrchestrator({
      db,
      transport,
      scopeResolver: resolver,
      getMcpUrl: () => "http://127.0.0.1:0/mcp",
    });
    const auth = new ConsoleAuth("pw-wt");
    const { server } = createConsoleServer({ db, transport, orchestrator, auth, port: 0 });
    const base = `http://127.0.0.1:${server.port}`;

    try {
      const login = await fetch(`${base}/api/auth/login`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ password: "pw-wt" }),
      });
      const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
      const headers = { cookie, "content-type": "application/json" };

      // 1. Missing worktree flags in inbox, returns 409 on confirm-human, cancels cleanly and expires permissions
      const inbox1 = (await (await fetch(`${base}/api/inbox`, { headers })).json()) as {
        items: Array<{ item_type: string; ref_id: string; detail: any }>;
      };
      const missItem = inbox1.items.find((x) => x.item_type === "human_confirm" && x.ref_id === "t_missing");
      expect(missItem).toBeDefined();
      expect(missItem!.detail.worktree_missing).toBe(true);
      const realItem = inbox1.items.find((x) => x.item_type === "human_confirm" && x.ref_id === "t_real");
      expect(realItem).toBeDefined();
      expect(realItem!.detail.worktree_missing).toBe(false);

      const confirmMissing = await fetch(`${base}/api/tasks/t_missing/confirm-human`, {
        method: "POST",
        headers,
      });
      expect(confirmMissing.status).toBe(409);
      expect(((await confirmMissing.json()) as any).code).toBe("WORKTREE_MISSING");

      const cancelMissing = await fetch(`${base}/api/tasks/t_missing/cancel`, {
        method: "POST",
        headers,
      });
      expect(cancelMissing.status).toBe(200);
      const cancelledRow = db
        .query("SELECT status, resources_released_at FROM tasks WHERE task_id = 't_missing'")
        .get() as { status: string; resources_released_at: number | null };
      expect(cancelledRow.status).toBe("cancelled");
      expect(cancelledRow.resources_released_at).not.toBeNull();
      const permRow = db
        .query("SELECT status, decided_at FROM permission_requests WHERE request_id = 'perm_missing'")
        .get() as { status: string; decided_at: number | null };
      expect(permRow.status).toBe("expired");
      expect(permRow.decided_at).not.toBeNull();

      const inbox2 = (await (await fetch(`${base}/api/inbox`, { headers })).json()) as {
        items: Array<{ item_type: string; ref_id: string }>;
      };
      expect(inbox2.items.some((x) => x.item_type === "human_confirm" && x.ref_id === "t_missing")).toBe(false);
      expect(inbox2.items.some((x) => x.item_type === "permission" && x.ref_id === "perm_missing")).toBe(false);

      // 2. Retry with deleted worktree directory resets task back to prepare mode
      const retryRes = await fetch(`${base}/api/tasks/t_retry/retry`, {
        method: "POST",
        headers,
      });
      expect(retryRes.status).toBe(200);
      const retryRow = db
        .query("SELECT status, resume_mode, prep_step, worktree_path FROM tasks WHERE task_id = 't_retry'")
        .get() as { status: string; resume_mode: string; prep_step: number; worktree_path: string | null };
      expect(retryRow.status).toBe("queued");
      expect(retryRow.resume_mode).toBe("prepare");
      expect(retryRow.prep_step).toBe(0);
      expect(retryRow.worktree_path).toBeNull();

      // 3. Real git worktree confirm-human succeeds and transitions to waiting_review
      const confirmReal = await fetch(`${base}/api/tasks/t_real/confirm-human`, {
        method: "POST",
        headers,
      });
      expect(confirmReal.status).toBe(200);
      const confirmRealJson = (await confirmReal.json()) as {
        status: string;
        headSha: string;
        diffSummary: string;
      };
      expect(confirmRealJson.status).toBe("waiting_review");
      expect(confirmRealJson.headSha.length).toBeGreaterThanOrEqual(7);
      expect(confirmRealJson.diffSummary).toContain("feature.ts");
    } finally {
      server.stop(true);
      db.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
