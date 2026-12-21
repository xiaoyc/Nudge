import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { probeStaleEnabledProviders } from "./agents/index.ts";
import { openDatabase, seedDefaultProviders } from "./db/index.ts";
import { ScopeResolver, startMcpServer } from "./mcp/index.ts";
import { NudgeOrchestrator } from "./scheduler/index.ts";
import { ConsoleAuth, createConsoleServer, sendPushNotification } from "./server/index.ts";
import { LocalTransport } from "./transport/index.ts";
import { reconcileOnStartup } from "./worktree/index.ts";

const dbPath = process.env.NUDGE_DB_PATH ?? join(homedir(), ".nudge", "nudge.db");
const uiPort = Number(process.env.NUDGE_PORT_UI ?? 4174);
const mcpPort = Number(process.env.NUDGE_PORT_MCP ?? 4175);
const staticDir = resolve(import.meta.dir, "../../web/dist");

const db = openDatabase(dbPath);
seedDefaultProviders(db);
const transport = new LocalTransport();
const scopeResolver = new ScopeResolver(db, process.env.NUDGE_MCP_SECRET);

// Ensure local machine entry exists
db.query(
  "INSERT OR IGNORE INTO machines (machine_id, transport, status, max_slots, max_brains, capabilities, last_seen_at) VALUES ('local', 'local', 'online', 3, 4, '{}', ?)"
).run(Date.now());

const reconcileSummary = await reconcileOnStartup(db, transport, scopeResolver);
console.log("[nudge-hub] startup reconcile:", reconcileSummary);

const mcpServer = startMcpServer({
  db,
  scopeResolver,
  hostname: "127.0.0.1",
  port: mcpPort,
});
console.log(`[nudge-hub] MCP listener ready at http://127.0.0.1:${mcpServer.port}/mcp`);

let broadcastRef: ((ev: any) => void) | null = null;

const orchestrator = new NudgeOrchestrator({
  db,
  transport,
  scopeResolver,
  getMcpUrl: () => `http://127.0.0.1:${mcpServer.port}/mcp`,
  onWsEvent: (ev) => broadcastRef?.(ev),
  onInboxAlert: (alert) => {
    void sendPushNotification(alert);
  },
});

const auth = new ConsoleAuth();
const consoleSrv = createConsoleServer({
  db,
  transport,
  orchestrator,
  auth,
  hostname: "127.0.0.1",
  port: uiPort,
  staticDir,
});
broadcastRef = consoleSrv.broadcast;

orchestrator.startLoop(1500);
console.log(`[nudge-hub] Console listener ready at http://127.0.0.1:${consoleSrv.server.port}`);
if (!process.env.NUDGE_UI_PASSWORD) {
  console.log("[nudge-hub] Dev UI password: nudge-dev (set NUDGE_UI_PASSWORD to override)");
}
void probeStaleEnabledProviders(db, {
  onProbed: () => consoleSrv.broadcast({ type: "providers_changed" }),
});

const shutdown = async () => {
  console.log("[nudge-hub] shutting down...");
  await orchestrator.shutdown();
  mcpServer.stop(true);
  consoleSrv.server.stop(true);
  db.close();
  process.exit(0);
};

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
