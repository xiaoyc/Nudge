import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase, seedDefaultProviders } from "../src/db/index.ts";
import { callMcpTool, ScopeResolver } from "../src/mcp/index.ts";
import { pauseOfflineMachineEvents, resumeOnlineMachineEvents } from "../src/scheduler/index.ts";
import { backupDatabaseVacuumInto, checkReadOnlyShellCommand, verifyIntegrationTipUnchanged } from "../src/security/index.ts";
import { cancelTicket, scanExpiredTickets } from "../src/tickets/index.ts";
import { HcTransport } from "../src/transport/index.ts";

function setup() {
  const db = openDatabase(":memory:");
  const now = Date.now();
  seedDefaultProviders(db, now);
  db.exec(`
    INSERT INTO machines (machine_id, status, capabilities, last_seen_at) VALUES ('local', 'online', '{}', ${now}), ('remote1', 'offline', '{}', ${now});
    INSERT INTO projects (project_id, display_name, machine_id, repo_path, integration_branch, integration_tip_sha, created_at)
      VALUES ('p1', 'Proj', 'local', '/tmp/p1', 'nudge/p1/integration', 'abc1234', ${now});
    INSERT INTO bot_profiles (bot_id, display_name, created_at) VALUES ('a', 'A', ${now}), ('b', 'B', ${now}), ('c', 'C', ${now});
    INSERT INTO channels VALUES ('ch_a', 'brain_chat', 'A', 'open', ${now}), ('ch_b', 'brain_chat', 'B', 'open', ${now}), ('ch_c', 'brain_chat', 'C', 'open', ${now});
    INSERT INTO bot_instances (instance_id, bot_id, project_id, display_name, ticket_blocked, created_at)
      VALUES ('ia', 'a', 'p1', 'IA', 0, ${now}),
             ('ib', 'b', 'p1', 'IB', 0, ${now}),
             ('ic', 'c', 'p1', 'IC', 0, ${now});
    INSERT INTO sessions (session_id, bot_id, project_id, instance_id, channel_id, kind, title, provider_id, status, created_at, updated_at)
      VALUES ('sa', 'a', 'p1', 'ia', 'ch_a', 'home', 'A', 'opencode', 'idle', ${now}, ${now}),
             ('sb', 'b', 'p1', 'ib', 'ch_b', 'home', 'B', 'opencode', 'idle', ${now}, ${now}),
             ('sc', 'c', 'p1', 'ic', 'ch_c', 'home', 'C', 'opencode', 'idle', ${now}, ${now});
  `);
  return { db, resolver: new ScopeResolver(db, "sec") };
}

describe("Phase 3: Cross-bot tickets (DFS cycle detection), offline queue, HcTransport, and §12 hardening", () => {
  test("blocks multi-hop wait-for cycles (B->A->C->B), resolves & unblocks ticket_blocked, handles timeout and cancel", () => {
    const { db, resolver } = setup();
    const sA = resolver.resolveToken(resolver.issueToken({ sessionId: "sa" }).token);
    const sB = resolver.resolveToken(resolver.issueToken({ sessionId: "sb" }).token);
    const sC = resolver.resolveToken(resolver.issueToken({ sessionId: "sc" }).token);

    const rBA = callMcpTool({ db }, sB, "request_help", { target_instance: "ia", title: "B asks A", details: "d", blocking: true });
    expect(rBA.isError).toBeUndefined();
    const tkBA = JSON.parse(rBA.content[0]!.text).ticket_id;

    // B is now ticket_blocked = 1 while session status stays independent
    expect((db.query("SELECT ticket_blocked FROM bot_instances WHERE instance_id = 'ib'").get() as any).ticket_blocked).toBe(1);

    // A asks C succeeds
    const rAC = callMcpTool({ db }, sA, "request_help", { target_instance: "ic", title: "A asks C", details: "d", blocking: true });
    expect(rAC.isError).toBeUndefined();
    const tkAC = JSON.parse(rAC.content[0]!.text).ticket_id;

    // C asks B would form cycle B->A->C->B -> MUST reject!
    const rCB = callMcpTool({ db }, sC, "request_help", { target_instance: "ib", title: "cycle", details: "d", blocking: true });
    expect(rCB.isError).toBe(true);
    expect(rCB.content[0]?.text).toContain("成环");

    // A cannot resolve tkAC (only target C can)
    expect(callMcpTool({ db }, sA, "resolve_help", { ticket_id: tkAC, result: "no" }).isError).toBe(true);

    // C resolves tkAC -> A unblocks ticket_blocked = 0
    expect(callMcpTool({ db }, sC, "resolve_help", { ticket_id: tkAC, result: "done sha=123" }).isError).toBeUndefined();
    expect((db.query("SELECT ticket_blocked FROM bot_instances WHERE instance_id = 'ia'").get() as any).ticket_blocked).toBe(0);

    // Timeout auto-unblocks B
    db.query("UPDATE tickets SET timeout_at = 1 WHERE ticket_id = ?").run(tkBA);
    expect(scanExpiredTickets(db, 10)).toEqual([tkBA]);
    expect((db.query("SELECT ticket_blocked FROM bot_instances WHERE instance_id = 'ib'").get() as any).ticket_blocked).toBe(0);

    // Human cancel works on new ticket
    const r2 = callMcpTool({ db }, sB, "request_help", { target_instance: "ia", title: "cancel me", details: "d", blocking: true });
    const tk2 = JSON.parse(r2.content[0]!.text).ticket_id;
    cancelTicket(db, tk2);
    expect((db.query("SELECT status FROM tickets WHERE ticket_id = ?").get(tk2) as any).status).toBe("cancelled");
    expect((db.query("SELECT ticket_blocked FROM bot_instances WHERE instance_id = 'ib'").get() as any).ticket_blocked).toBe(0);
    db.close();
  });

  test("supports paused_offline / online resume, HcTransport instantiation, and §12 optional hardening helpers", () => {
    const { db } = setup();
    db.exec("INSERT INTO outbox_events (idempotency_key, target_machine_id, event_type, payload, status, created_at) VALUES ('o1', 'remote1', 'spawn_task', '{}', 'pending', 100);");
    expect(pauseOfflineMachineEvents(db, "remote1")).toBe(1);
    expect((db.query("SELECT status FROM outbox_events WHERE idempotency_key = 'o1'").get() as any).status).toBe("paused_offline");
    expect(resumeOnlineMachineEvents(db, "remote1")).toBe(1);
    expect((db.query("SELECT status FROM outbox_events WHERE idempotency_key = 'o1'").get() as any).status).toBe("pending");

    expect(new HcTransport()).toBeTruthy();
    expect(checkReadOnlyShellCommand("rg --pre sh foo").allowed).toBe(false);
    expect(checkReadOnlyShellCommand("git diff --output=/tmp/x").allowed).toBe(false);
    expect(checkReadOnlyShellCommand("rg foo src/").allowed).toBe(true);

    expect(verifyIntegrationTipUnchanged(db, "p1", "tampered")).toBe(false);
    expect((db.query("SELECT integration_alert FROM projects WHERE project_id = 'p1'").get() as any).integration_alert).toContain("防篡改");

    const dir = mkdtempSync(join(tmpdir(), "nudge-bak-"));
    try {
      const bak = join(dir, "backup.db");
      backupDatabaseVacuumInto(db, bak);
      expect(existsSync(bak)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    db.close();
  });
});
