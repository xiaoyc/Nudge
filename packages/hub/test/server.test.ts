import { describe, expect, test } from "bun:test";
import { openDatabase } from "../src/db/index.ts";
import { ScopeResolver } from "../src/mcp/index.ts";
import { NudgeOrchestrator } from "../src/scheduler/index.ts";
import { ConsoleAuth, createConsoleServer } from "../src/server/index.ts";
import { LocalTransport } from "../src/transport/index.ts";

describe("Console server auth, tree, messages, and inbox", () => {
  test("enforces login cookie, returns tree, supports rev sync and inbox ack", async () => {
    const db = openDatabase(":memory:");
    db.exec(`
      INSERT INTO machines (machine_id, status, capabilities, last_seen_at) VALUES ('local', 'online', '{}', 100);
      INSERT INTO projects (project_id, display_name, machine_id, repo_path, integration_branch, created_at)
        VALUES ('p1', 'Proj', 'local', '/tmp/r', 'nudge/p1/integration', 100);
      INSERT INTO bot_profiles VALUES ('b1', 'Arch', 100);
      INSERT INTO channels VALUES ('ch_b1', 'brain_chat', 'Arch@Proj', 'open', 100), ('ch_t1', 'task_chat', 'fix-ui', 'open', 100);
      INSERT INTO bot_instances (instance_id, bot_id, project_id, display_name, brain_cli, worker_cli, brain_channel_id, status, created_at)
        VALUES ('i1', 'b1', 'p1', 'Arch@Proj', 'opencode acp', 'opencode acp', 'ch_b1', 'idle', 100);
      INSERT INTO tasks (task_id, instance_id, channel_id, machine_id, slug, branch_name, status, brief, status_changed_at, created_at, updated_at)
        VALUES ('t1', 'i1', 'ch_t1', 'local', 'fix-ui', 'task/t1-fix-ui', 'failed', 'b', 100, 100, 100);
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

      const treeRes = await fetch(`${base}/api/tree`, { headers: { cookie } });
      const treeJson = (await treeRes.json()) as any;
      expect(treeJson.tree.length).toBe(1);
      expect(treeJson.tree[0].tasks.length).toBe(1);
      expect(treeJson.inboxCount).toBe(1);

      const inboxRes = await fetch(`${base}/api/inbox`, { headers: { cookie } });
      const inboxJson = (await inboxRes.json()) as any;
      expect(inboxJson.items[0].item_type).toBe("task_failed");

      const ackRes = await fetch(`${base}/api/inbox/ack`, {
        method: "POST",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({
          item_type: inboxJson.items[0].item_type,
          ref_id: inboxJson.items[0].ref_id,
        }),
      });
      expect(ackRes.status).toBe(200);
      const afterAck = (await (await fetch(`${base}/api/inbox`, { headers: { cookie } })).json()) as any;
      expect(afterAck.items.length).toBe(0);

      // integration_alert cannot be ignored via ack
      const badAck = await fetch(`${base}/api/inbox/ack`, {
        method: "POST",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({ item_type: "integration_alert", ref_id: "p1@123" }),
      });
      expect(badAck.status).toBe(400);
    } finally {
      server.stop(true);
      db.close();
    }
  });
});
