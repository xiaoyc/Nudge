// Nudge zero-disk stdio -> HTTP MCP bridge
// Env: NUDGE_MCP_URL, NUDGE_MCP_TOKEN (injected via process env, never written to disk)
const url = process.env.NUDGE_MCP_URL;
const token = process.env.NUDGE_MCP_TOKEN;
if (!url || !token) {
  process.stderr.write("Missing NUDGE_MCP_URL or NUDGE_MCP_TOKEN\n");
  process.exit(1);
}

const decoder = new TextDecoder();
let buf = "";
for await (const chunk of Bun.stdin.stream()) {
  buf += decoder.decode(chunk, { stream: true });
  let idx: number;
  while ((idx = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: line,
    });
    const text = (await res.text()).trim();
    if (text) process.stdout.write(text + "\n");
  }
}

export {};
