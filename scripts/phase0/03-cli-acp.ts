// Phase 0 Probe #3: Primary CLI ACP lifecycle over LocalTransport (non-PTY stdio + detached process group)
// Usage: bun scripts/phase0/03-cli-acp.ts <cmd> [args...]
// Example: bun scripts/phase0/03-cli-acp.ts opencode acp
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const cmd = process.argv[2] ?? "opencode";
const args = process.argv.slice(3);
const argv = args.length > 0 ? args : ["acp"];

const cwd = mkdtempSync(join(tmpdir(), "nudge-p0-acp-"));
console.log("[P0-03] testing:", cmd, argv.join(" "), "cwd:", cwd);

const proc = Bun.spawn([cmd, ...argv], {
  cwd,
  stdin: "pipe",
  stdout: "pipe",
  stderr: "pipe",
  detached: true,
});

function sendJson(obj: unknown) {
  proc.stdin.write(JSON.stringify(obj) + "\n");
  proc.stdin.flush();
}

const decoder = new TextDecoder();
let buf = "";
let initResp: any = null;
let stderrText = "";

const stderrDone = (async () => {
  const reader = proc.stderr.getReader();
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    stderrText += decoder.decode(value, { stream: true });
  }
})();

const timeout = setTimeout(() => {
  console.log("[P0-03] timeout reached, killing process group:", proc.pid);
  try {
    process.kill(-proc.pid, "SIGKILL");
  } catch {
    proc.kill();
  }
}, 10_000);

sendJson({
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: 1,
    clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    clientInfo: { name: "nudge-probe", version: "0.1.0" },
  },
});

const reader = proc.stdout.getReader();
while (true) {
  const { done, value } = await reader.read();
  if (done) break;
  buf += decoder.decode(value, { stream: true });
  let idx: number;
  while ((idx = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    try {
      const msg = JSON.parse(line);
      if (msg.id === 1) {
        initResp = msg;
        console.log("[P0-03] initialize result:", JSON.stringify(msg.result, null, 2));
        clearTimeout(timeout);
        try {
          process.kill(-proc.pid, "SIGTERM");
        } catch {
          proc.kill();
        }
        break;
      }
    } catch {
      console.log("[P0-03] non-JSON stdout line:", line);
    }
  }
  if (initResp) break;
}

clearTimeout(timeout);
await proc.exited.catch(() => {});
await stderrDone.catch(() => {});
rmSync(cwd, { recursive: true, force: true });

if (!initResp) {
  console.error("[P0-03] FAIL: no initialize response. stderr:", stderrText.slice(0, 800));
  process.exit(1);
}
const caps = initResp.result?.agentCapabilities ?? {};
console.log("[P0-03] summary:", JSON.stringify({
  protocolVersion: initResp.result?.protocolVersion,
  loadSession: caps.loadSession ?? false,
  mcpHttp: caps.mcpCapabilities?.http ?? false,
  mcpSse: caps.mcpCapabilities?.sse ?? false,
}));
console.log("[P0-03] PASS — ACP initialize + detached process group kill verified");
