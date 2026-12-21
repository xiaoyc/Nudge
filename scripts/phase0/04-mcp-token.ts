// Phase 0 Probe #4: Zero-disk MCP Bearer token injection via nudge-mcp-bridge.ts
// Usage: bun scripts/phase0/04-mcp-token.ts
import { resolve } from "node:path";

const expectedToken = "nudge-nonce-" + crypto.randomUUID();
const seenAuth: string[] = [];

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(req) {
    const auth = req.headers.get("authorization") ?? "";
    seenAuth.push(auth);
    const body = (await req.json()) as { id?: number; method?: string };
    return new Response(
      JSON.stringify({
        jsonrpc: "2.0",
        id: body.id ?? 1,
        result: { ok: true, method: body.method, authorized: auth === `Bearer ${expectedToken}` },
      }),
      { headers: { "content-type": "application/json" } }
    );
  },
});

const bridgePath = resolve(import.meta.dir, "nudge-mcp-bridge.ts");
const proc = Bun.spawn(["bun", bridgePath], {
  stdin: "pipe",
  stdout: "pipe",
  stderr: "pipe",
  env: {
    ...process.env,
    NUDGE_MCP_URL: `http://127.0.0.1:${server.port}/mcp`,
    NUDGE_MCP_TOKEN: expectedToken,
  },
});

proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) + "\n");
proc.stdin.end();

const out = await new Response(proc.stdout).text();
const err = await new Response(proc.stderr).text();
const code = await proc.exited;
server.stop(true);

if (code !== 0) {
  console.error("[P0-04] FAIL bridge exited", code, err);
  process.exit(1);
}
const parsed = JSON.parse(out.trim());
if (!parsed?.result?.authorized || seenAuth[0] !== `Bearer ${expectedToken}`) {
  console.error("[P0-04] FAIL auth mismatch:", parsed, seenAuth);
  process.exit(1);
}
console.log("[P0-04] PASS — zero-disk stdio->HTTP MCP bridge passed Bearer nonce via env:", parsed.result);
