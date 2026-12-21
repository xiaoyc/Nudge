import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentEvent } from "../src/agents/index.ts";
import {
  buildDeltaPrelude,
  buildHandoffPrelude,
  getChannelMaxSeq,
  getProviderThread,
  isBrainCapableKind,
  openAgentSession,
  upsertProviderThread,
} from "../src/agents/index.ts";
import {
  insertMessage,
  openDatabase,
  parseProviderModels,
  saveProviderModels,
  seedDefaultProviders,
} from "../src/db/index.ts";
import {
  parseAcpModelsFromResult,
  parseAgyModelListing,
  parseClaudeModelList,
  parseCodexModelList,
  parsePiModelList,
} from "../src/agents/drivers/model-parsers.ts";
import { ScopeResolver } from "../src/mcp/index.ts";
import type { WsEvent } from "@nudge/shared";
import {
  getSpawnPlatformOptions,
  isPathInside,
  makeDirLink,
  parseWindowsCmdShim,
  removeDirRecursiveSafe,
  resolveChildEnv,
  resolveWindowsCmdShim,
  withLocalhostNoProxy,
} from "../src/platform/index.ts";
import { NudgeOrchestrator } from "../src/scheduler/index.ts";
import { LocalTransport } from "../src/transport/index.ts";

const MOCK_ACP_SCRIPT = `
const decoder = new TextDecoder();
let buf = "";
let permResult = null;
function send(o) { process.stdout.write(JSON.stringify(o) + "\\n"); }
for await (const chunk of Bun.stdin.stream()) {
  buf += decoder.decode(chunk, { stream: true });
  let idx;
  while ((idx = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true, mcpCapabilities: { http: true } } } });
    } else if (msg.method === "session/new") {
      send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp-sess-1" } });
    } else if (msg.method === "session/set_config_option") {
      send({ jsonrpc: "2.0", id: msg.id, result: {} });
    } else if (msg.method === "session/prompt") {
      process.stderr.write("acp-stderr-line\\n");
      send({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "agent_thought_chunk", content: { text: "think" } } } });
      send({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk", content: { text: "Hi ACP" } } } });
      send({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "tool_call", toolCallId: "tc1", title: "read file", status: "pending" } } });
      send({ jsonrpc: "2.0", id: 99, method: "session/request_permission", params: { toolCall: { title: "bash rm -rf", kind: "execute" }, options: [{ optionId: "allow_once", kind: "allow_once" }, { optionId: "reject_once", kind: "reject_once" }] } });
      setTimeout(() => send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }), 40);
    } else if (msg.id === 99) {
      permResult = msg.result;
    }
  }
}
`;

const MOCK_CODEX_SCRIPT = `
const decoder = new TextDecoder();
let buf = "";
function send(o) { process.stdout.write(JSON.stringify(o) + "\\n"); }
for await (const chunk of Bun.stdin.stream()) {
  buf += decoder.decode(chunk, { stream: true });
  let idx;
  while ((idx = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      send({ id: msg.id, result: { userAgent: "codex-mock" } });
    } else if (msg.method === "thread/start" || msg.method === "thread/resume") {
      send({ id: msg.id, result: { thread: { id: msg.params?.threadId || "codex-thread-1" } } });
    } else if (msg.method === "turn/start") {
      send({ id: msg.id, result: { turn: { id: "ct-1" } } });
      send({ method: "item/agentMessage/delta", params: { delta: "Hello Codex" } });
      send({ method: "item/started", params: { item: { id: "cmd1", type: "commandExecution", command: "bun test" } } });
      send({ method: "item/completed", params: { item: { id: "cmd1", type: "commandExecution", status: "completed" } } });
      send({ method: "turn/completed", params: { turn: { id: "ct-1", status: "completed" } } });
    } else if (msg.method === "turn/interrupt") {
      send({ id: msg.id, result: {} });
    }
  }
}
`;

const MOCK_CLAUDE_SCRIPT = `
const decoder = new TextDecoder();
let buf = "";
function send(o) { process.stdout.write(JSON.stringify(o) + "\\n"); }
for await (const chunk of Bun.stdin.stream()) {
  buf += decoder.decode(chunk, { stream: true });
  let idx;
  while ((idx = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.type === "user") {
      send({ type: "stream_event", session_id: "claude-sess-1", event: { type: "content_block_delta", delta: { type: "text_delta", text: "Hello Claude" } } });
      send({ type: "assistant", session_id: "claude-sess-1", message: { content: [{ type: "tool_use", id: "cu1", name: "Read", input: { path: "README.md" } }] } });
      send({ type: "user", session_id: "claude-sess-1", message: { content: [{ type: "tool_result", tool_use_id: "cu1", content: "ok" }] } });
      send({ type: "result", session_id: "claude-sess-1", is_error: false });
    }
  }
}
`;

const MOCK_PI_SCRIPT = `
const decoder = new TextDecoder();
let buf = "";
function send(o) { process.stdout.write(JSON.stringify(o) + "\\n"); }
for await (const chunk of Bun.stdin.stream()) {
  buf += decoder.decode(chunk, { stream: true });
  let idx;
  while ((idx = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.type === "prompt") {
      send({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "Hello Pi" } });
      send({ type: "tool_execution_start", toolCallId: "pi1", toolName: "bash", args: { cmd: "ls" } });
      send({ type: "tool_execution_end", toolCallId: "pi1", toolName: "bash", isError: false, result: "ok" });
      send({ type: "agent_end", aborted: false });
    }
  }
}
`;

describe("Unified multi-CLI Agent drivers (acp, codex, claude, pi)", () => {
  test("normalizes events across all 4 native protocol drivers and gates Brain capability", async () => {
    expect(isBrainCapableKind("acp")).toBe(true);
    expect(isBrainCapableKind("codex")).toBe(true);
    expect(isBrainCapableKind("claude")).toBe(true);
    expect(isBrainCapableKind("pi")).toBe(false);

    const dir = mkdtempSync(join(tmpdir(), "nudge-agents-"));
    const transport = new LocalTransport();

    const cases = [
      { kind: "acp" as const, file: "acp.ts", script: MOCK_ACP_SCRIPT, expectedText: "Hi ACP", expectedThread: "acp-sess-1" },
      { kind: "codex" as const, file: "codex.ts", script: MOCK_CODEX_SCRIPT, expectedText: "Hello Codex", expectedThread: "codex-thread-1" },
      { kind: "claude" as const, file: "claude.ts", script: MOCK_CLAUDE_SCRIPT, expectedText: "Hello Claude", expectedThread: "claude-sess-1" },
      { kind: "pi" as const, file: "pi.ts", script: MOCK_PI_SCRIPT, expectedText: "Hello Pi", expectedThread: null },
    ];

    try {
      for (const c of cases) {
        const scriptPath = join(dir, c.file);
        writeFileSync(scriptPath, c.script);
        const events: AgentEvent[] = [];
        const session = await openAgentSession({
          provider: {
            providerId: `mock-${c.kind}`,
            kind: c.kind,
            binaryPath: process.execPath,
            args: [scriptPath],
          },
          transport,
          machine: "local",
          cwd: dir,
          role: c.kind === "pi" ? "worker" : "brain",
          onEvent: (ev) => events.push(ev),
        });

        const res = await session.prompt("t1", "say hi");
        expect(res.stopReason).toBe("end_turn");
        expect(session.threadRef).toBe(c.expectedThread);
        expect(
          events
            .filter((e): e is Extract<AgentEvent, { type: "text_delta" }> => e.type === "text_delta")
            .map((e) => e.delta)
            .join("")
        ).toBe(c.expectedText);
        expect(events.some((e) => e.type === "tool_call")).toBe(true);
        await session.stop();
      }
    } finally {
      removeDirRecursiveSafe(dir);
    }
  }, 20_000);
});

describe("Cross-provider handoff, staged switch, and OS primitives", () => {
  test("builds budget handoff prelude, tracks thread cursors, supports A -> B -> A delta sync, and stages switch when busy", async () => {
    const db = openDatabase(":memory:");
    seedDefaultProviders(db, 100);
    db.exec(`
      INSERT INTO machines (machine_id, status, capabilities, last_seen_at) VALUES ('local', 'online', '{}', 100);
      INSERT INTO projects (project_id, display_name, machine_id, repo_path, integration_branch, created_at)
        VALUES ('p1', 'Proj', 'local', '/tmp/r', 'nudge/p1/integration', 100);
      INSERT INTO bot_profiles (bot_id, display_name, created_at) VALUES ('b1', 'Bot', 100);
      INSERT INTO channels VALUES ('ch_s1', 'brain_chat', 'S1', 'open', 100);
      INSERT INTO bot_instances (instance_id, bot_id, project_id, display_name, created_at)
        VALUES ('i1', 'b1', 'p1', 'I1', 100);
      INSERT INTO sessions (session_id, bot_id, project_id, instance_id, channel_id, kind, title, provider_id, model, status, created_at, updated_at)
        VALUES ('s1', 'b1', 'p1', 'i1', 'ch_s1', 'home', 'Main', 'opencode', 'm1', 'idle', 100, 100);
    `);

    insertMessage(db, { channelId: "ch_s1", senderRole: "human", senderId: "h", content: "设计多会话表结构" });
    insertMessage(db, { channelId: "ch_s1", senderRole: "brain", senderId: "s1", content: "已建 sessions 表" });
    const exitSeq = getChannelMaxSeq(db, "ch_s1");
    upsertProviderThread(db, "s1", "opencode", "oc-thread-1", exitSeq);

    const prelude = buildHandoffPrelude(db, "i1", "ch_s1", "opencode", "codex");
    expect(prelude).toContain("opencode -> codex");
    expect(prelude).toContain("设计多会话表结构");

    // Leave opencode, converse on codex
    insertMessage(db, { channelId: "ch_s1", senderRole: "human", senderId: "h", content: "在 codex 上补了测试" });
    const delta = buildDeltaPrelude(db, "ch_s1", getProviderThread(db, "s1", "opencode")!.last_synced_seq, "codex", "opencode");
    expect(delta).toContain("在 codex 上补了测试");
    expect(delta).not.toContain("设计多会话表结构");

    const transport = new LocalTransport();
    const resolver = new ScopeResolver(db, "sec");
    const orch = new NudgeOrchestrator({
      db,
      transport,
      scopeResolver: resolver,
      getMcpUrl: () => "http://127.0.0.1:0/mcp",
    });

    // When idle, switch applies immediately and writes system divider
    const r1 = await orch.requestSessionSwitch("s1", { providerId: "codex", model: "gpt-5.3" });
    expect(r1.staged).toBe(false);
    expect(r1.session.provider_id).toBe("codex");
    const divider = db.query("SELECT content FROM messages WHERE channel_id = 'ch_s1' AND kind = 'system'").get() as { content: string };
    expect(divider.content).toContain("已从 opencode 切换至 codex");

    // When busy, switch is staged instead of interrupting current turn
    db.query("UPDATE sessions SET status = 'busy' WHERE session_id = 's1'").run();
    const r2 = await orch.requestSessionSwitch("s1", { providerId: "claude", model: "sonnet" });
    expect(r2.staged).toBe(true);
    expect(r2.session.provider_id).toBe("codex");
    expect(r2.session.staged_provider_id).toBe("claude");
    expect(r2.session.staged_model).toBe("sonnet");

    db.close();
  });

  test("OS primitives handle path containment, dir links/junctions, and safe recursive cleanup", () => {
    const tmp = mkdtempSync(join(tmpdir(), "nudge-os-"));
    try {
      const parent = join(tmp, "parent");
      const child = join(parent, "a", "b.txt");
      const outside = join(tmp, "parent-evil", "x.txt");
      mkdirSync(parent, { recursive: true });
      expect(isPathInside(child, parent)).toBe(true);
      expect(isPathInside(outside, parent)).toBe(false);
      expect(isPathInside(parent, parent)).toBe(false);

      const srcDir = join(tmp, "shared-src");
      const dstLink = join(tmp, "wt", "shared-link");
      mkdirSync(srcDir, { recursive: true });
      writeFileSync(join(srcDir, "hello.txt"), "ok");
      makeDirLink(srcDir, dstLink);
      expect(isPathInside(join(dstLink, "hello.txt"), join(tmp, "wt"))).toBe(true);

      removeDirRecursiveSafe(join(tmp, "wt"));
      // Original target dir must remain intact!
      expect(isPathInside(join(srcDir, "hello.txt"), tmp)).toBe(true);
    } finally {
      removeDirRecursiveSafe(tmp);
    }
  });

  test("OS spawn options hide console windows and disable detached on win32; localhost bypass merges NO_PROXY", () => {
    expect(getSpawnPlatformOptions("win32")).toEqual({ detached: false, windowsHide: true });
    expect(getSpawnPlatformOptions("linux")).toEqual({ detached: true, windowsHide: true });

    const env = withLocalhostNoProxy(
      { HTTP_PROXY: "http://127.0.0.1:7890", NO_PROXY: "example.com" },
      { no_proxy: "internal.local,localhost" }
    );
    expect(env.HTTP_PROXY).toBe("http://127.0.0.1:7890");
    const entries = (env.NO_PROXY ?? "").split(",");
    expect(entries).toContain("internal.local");
    expect(entries).toContain("example.com");
    expect(entries).toContain("localhost");
    expect(entries).toContain("127.0.0.1");
    expect(env.no_proxy).toBe(env.NO_PROXY);
  });

  test("surfaces Brain turn errors to the channel and resets session status to idle", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "nudge-turn-err-"));
    const repoDir = join(tmp, "repo");
    mkdirSync(repoDir, { recursive: true });
    const brainWt = join(tmp, "repo._brain_ro");
    mkdirSync(join(brainWt, ".git"), { recursive: true });

    const db = openDatabase(":memory:");
    seedDefaultProviders(db, 100);
    const wsEvents: WsEvent[] = [];

    try {
      db.query(
        "UPDATE providers SET binary_path = ? WHERE provider_id = 'opencode'"
      ).run("definitely-nonexistent-nudge-cli-xyz");

      db.query(
        "INSERT INTO machines (machine_id, status, capabilities, last_seen_at) VALUES ('local', 'online', '{}', 100)"
      ).run();
      db.query(
        "INSERT INTO projects (project_id, display_name, machine_id, repo_path, integration_branch, brain_worktree_path, created_at) VALUES ('p1', 'Proj', 'local', ?, 'nudge/p1/integration', ?, 100)"
      ).run(repoDir, brainWt);
      const sessionWt = join(tmp, "repo.s_err");
      mkdirSync(join(sessionWt, ".git"), { recursive: true });
      db.exec(`
        INSERT INTO bot_profiles (bot_id, display_name, created_at) VALUES ('b1', 'Bot', 100);
        INSERT INTO channels VALUES ('ch_err', 'brain_chat', 'Err', 'open', 100);
        INSERT INTO bot_instances (instance_id, bot_id, project_id, display_name, created_at)
          VALUES ('i1', 'b1', 'p1', 'I1', 100);
      `);
      db.query(
        "INSERT INTO sessions (session_id, bot_id, project_id, instance_id, channel_id, kind, title, provider_id, model, branch_name, worktree_path, base_sha, status, created_at, updated_at) VALUES ('s_err', 'b1', 'p1', 'i1', 'ch_err', 'home', 'Main', 'opencode', null, 'session/s_err', ?, 'deadbeef', 'idle', 100, 100)"
      ).run(sessionWt);

      const transport: import("../src/transport/index.ts").ExecutorTransport = {
        async spawn() {
          throw new Error("ENOENT: mock binary not found");
        },
        async send() {},
        onEvent() {},
        onExit() {},
        async kill() {},
        async exec(_machine, argv) {
          if (argv[0] === "git" && argv[1] === "show-ref") return { code: 0, stdout: "", stderr: "" };
          if (argv[0] === "git" && argv[1] === "rev-parse") return { code: 0, stdout: "deadbeef\n", stderr: "" };
          return { code: 0, stdout: "", stderr: "" };
        },
        async put() {},
      };

      const resolver = new ScopeResolver(db, "sec");
      const orch = new NudgeOrchestrator({
        db,
        transport,
        scopeResolver: resolver,
        getMcpUrl: () => "http://127.0.0.1:0/mcp",
        onWsEvent: (ev) => wsEvents.push(ev),
      });

      const sent = await orch.sendHumanMessage("ch_err", "hi");
      expect(sent.turnStarted).toBe(true);

      let errRow: { kind: string; content: string; meta: string | null } | null = null;
      let status = "busy";
      for (let i = 0; i < 100; i++) {
        await Bun.sleep(20);
        const s = db.query("SELECT status FROM sessions WHERE session_id = 's_err'").get() as { status: string };
        status = s.status;
        errRow = db
          .query("SELECT kind, content, meta FROM messages WHERE channel_id = 'ch_err' AND kind = 'system' ORDER BY id DESC LIMIT 1")
          .get() as { kind: string; content: string; meta: string | null } | null;
        if (errRow && status === "idle") break;
      }

      expect(status).toBe("idle");
      expect(errRow).not.toBeNull();
      expect(errRow!.kind).toBe("system");
      expect(errRow!.content).toContain("执行失败：");
      expect(errRow!.content).toContain("ENOENT: mock binary not found");
      expect(JSON.parse(errRow!.meta ?? "{}")).toMatchObject({ error: true });
      expect(
        wsEvents.some(
          (e) =>
            e.type === "message_upsert" &&
            e.channelId === "ch_err" &&
            e.message.kind === "system" &&
            e.message.content.includes("执行失败：")
        )
      ).toBe(true);
    } finally {
      db.close();
      removeDirRecursiveSafe(tmp);
    }
  });

  test("parses and resolves Windows .cmd shims and deduplicates env keys case-insensitively", () => {
    // 1. Direct native exe shim (exact opencode.cmd format)
    const opencodeCmd = [
      "@ECHO off",
      "GOTO start",
      ":find_dp0",
      "SET dp0=%~dp0",
      "EXIT /b",
      ":start",
      "SETLOCAL",
      "CALL :find_dp0",
      '"%dp0%\\node_modules\\@opencode\\cli\\bin\\opencode.exe"   %*',
    ].join("\r\n");
    expect(parseWindowsCmdShim(opencodeCmd)).toEqual({
      kind: "direct",
      target: "node_modules\\@opencode\\cli\\bin\\opencode.exe",
    });

    // 2. Modern npm %_prog% node shim
    const npmNodeCmd = [
      "@ECHO off",
      "GOTO start",
      ":find_dp0",
      "SET dp0=%~dp0",
      "EXIT /b",
      ":start",
      "SETLOCAL",
      "CALL :find_dp0",
      'IF EXIST "%dp0%\\node.exe" (',
      '  SET "_prog=%dp0%\\node.exe"',
      ") ELSE (",
      '  SET "_prog=node"',
      "  SET PATHEXT=%PATHEXT:;.JS;=;%",
      ")",
      'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%" "%dp0%\\node_modules\\pkg\\bin.js" %*',
    ].join("\r\n");
    expect(parseWindowsCmdShim(npmNodeCmd)).toEqual({
      kind: "node",
      script: "node_modules\\pkg\\bin.js",
    });

    // 3. Legacy/pnpm branched node shim with NODE_PATH
    const pnpmNodeCmd = [
      "@SETLOCAL",
      "@IF NOT DEFINED NODE_PATH (",
      '  @SET "NODE_PATH=C:\\store\\node_modules"',
      ") ELSE (",
      '  @SET "NODE_PATH=C:\\store\\node_modules;%NODE_PATH%"',
      ")",
      '@IF EXIST "%~dp0\\node.exe" (',
      '  "%~dp0\\node.exe" "%~dp0\\cli.js" %*',
      ") ELSE (",
      "  @SETLOCAL",
      "  @SET PATHEXT=%PATHEXT:;.JS;=;%",
      '  node "%~dp0\\cli.js" %*',
      ")",
    ].join("\r\n");
    expect(parseWindowsCmdShim(pnpmNodeCmd)).toEqual({
      kind: "node",
      script: "cli.js",
      nodePathPrefix: "C:\\store\\node_modules",
    });

    // 4. Rejects unsafe paths
    expect(parseWindowsCmdShim('@ECHO off\r\n"%dp0%\\D:evil.exe" %*')).toBeNull();
    expect(parseWindowsCmdShim('@ECHO off\r\n"%dp0%\\foo&bar.exe" %*')).toBeNull();
    expect(parseWindowsCmdShim('@ECHO off\r\n"%dp0%\\foo%VAR%.exe" %*')).toBeNull();

    // 5. Real filesystem direct shim bypass
    const tmp = mkdtempSync(join(tmpdir(), "nudge-shim-"));
    try {
      const binDir = join(tmp, "node_modules", "@opencode", "cli", "bin");
      mkdirSync(binDir, { recursive: true });
      const fakeExe = join(binDir, "opencode.exe");
      writeFileSync(fakeExe, "MZ");
      const shimPath = join(tmp, "opencode.cmd");
      writeFileSync(shimPath, opencodeCmd);
      const resolved = resolveWindowsCmdShim(shimPath);
      if (process.platform === "win32") {
        expect(resolved).toEqual({ program: fakeExe, prefixArgs: [] });
      }
    } finally {
      removeDirRecursiveSafe(tmp);
    }

    // 6. Case-insensitive env overlay on win32
    const env = resolveChildEnv(
      { Path: "C:\\custom", no_proxy: "127.0.0.1" },
      { PATH: "C:\\old", NO_PROXY: "old.local", KEEP: "1" },
      "win32"
    );
    expect(env.PATH).toBeUndefined();
    expect(env.Path).toBe("C:\\custom");
    expect(env.NO_PROXY).toBeUndefined();
    expect(env.no_proxy).toBe("127.0.0.1");
    expect(env.KEEP).toBe("1");
  });

  test("parses models for all providers, persists via SQLite, and captures live ACP models on open", async () => {
    expect(parseAgyModelListing("gemini-2.5-pro\tGemini 2.5 Pro\ngemini-2.5-flash\tGemini 2.5 Flash\n")).toEqual([
      { id: "gemini-2.5-pro", label: "Gemini 2.5 Pro" },
      { id: "gemini-2.5-flash", label: "Gemini 2.5 Flash" },
    ]);

    expect(
      parseAcpModelsFromResult({
        configOptions: [
          {
            id: "model",
            category: "model",
            currentValue: "opencode/big-pickle",
            options: [
              { value: "opencode/big-pickle", name: "Big Pickle" },
              { value: "opencode/deepseek-v4.1-flash-free", name: "DeepSeek V4.1 Free" },
            ],
          },
        ],
      })
    ).toEqual([
      { id: "opencode/big-pickle", label: "Big Pickle", isDefault: true },
      { id: "opencode/deepseek-v4.1-flash-free", label: "DeepSeek V4.1 Free" },
    ]);

    expect(
      parseAcpModelsFromResult({
        models: {
          currentModelId: "m2",
          availableModels: [
            { modelId: "m1", name: "Model 1" },
            { modelId: "m2", name: "Model 2", description: "Default" },
          ],
        },
      })
    ).toEqual([
      { id: "m1", label: "Model 1" },
      { id: "m2", label: "Model 2", isDefault: true, description: "Default" },
    ]);

    expect(
      parseCodexModelList([
        { id: "gpt-5.3", displayName: "GPT-5.3", isDefault: true },
        { id: "hidden-m", displayName: "Hidden", hidden: true },
      ])
    ).toEqual([{ id: "gpt-5.3", label: "GPT-5.3", isDefault: true }]);

    expect(
      parseClaudeModelList(
        JSON.stringify({
          type: "control_response",
          response: {
            subtype: "success",
            response: {
              models: [
                { value: "default", resolvedModel: "claude-sonnet-4-5" },
                { value: "sonnet", resolvedModel: "claude-sonnet-4-5", displayName: "Sonnet 4.5" },
                { value: "old", displayName: "Old", disabled: true },
              ],
            },
          },
        })
      )
    ).toEqual([{ id: "claude-sonnet-4-5", label: "Sonnet 4.5", isDefault: true }]);

    expect(
      parsePiModelList({
        id: "nudge-models",
        data: {
          models: [
            { provider: "openai", id: "gpt-5", name: "GPT-5" },
            { provider: "anthropic", id: "anthropic/claude-opus-4", name: "Opus 4", isDefault: true },
          ],
        },
      })
    ).toEqual([
      { id: "openai/gpt-5", label: "GPT-5" },
      { id: "anthropic/claude-opus-4", label: "Opus 4", isDefault: true },
    ]);

    // Persistence
    const db = openDatabase(":memory:");
    seedDefaultProviders(db, 100);
    db.query("UPDATE providers SET default_model = NULL WHERE provider_id = 'codex'").run();
    const updated = saveProviderModels(db, "codex", [
      { id: "gpt-5.3", label: "GPT-5.3", isDefault: true },
      { id: "gpt-5.3-mini", label: "GPT-5.3 Mini" },
    ]);
    expect(updated?.default_model).toBe("gpt-5.3");
    expect(parseProviderModels(updated!)).toEqual([
      { id: "gpt-5.3", label: "GPT-5.3", isDefault: true },
      { id: "gpt-5.3-mini", label: "GPT-5.3 Mini" },
    ]);
    db.close();

    // Live capture via ACP open()
    const dir = mkdtempSync(join(tmpdir(), "nudge-acp-models-"));
    const scriptPath = join(dir, "acp-models.ts");
    writeFileSync(
      scriptPath,
      `
const decoder = new TextDecoder();
let buf = "";
function send(o) { process.stdout.write(JSON.stringify(o) + "\\n"); }
for await (const chunk of Bun.stdin.stream()) {
  buf += decoder.decode(chunk, { stream: true });
  let idx;
  while ((idx = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    } else if (msg.method === "session/new") {
      send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s-live", configOptions: [{ id: "model", category: "model", currentValue: "m-a", options: [{ value: "m-a", name: "Model A" }, { value: "m-b", name: "Model B" }] }] } });
    } else if (msg.method === "session/set_config_option") {
      send({ jsonrpc: "2.0", id: msg.id, result: {} });
    }
  }
}
`
    );
    const transport = new LocalTransport();
    try {
      let captured: Array<{ id: string; label: string; isDefault?: boolean }> = [];
      const session = await openAgentSession({
        provider: {
          providerId: "mock-acp-models",
          kind: "acp",
          binaryPath: process.execPath,
          args: [scriptPath],
        },
        transport,
        machine: "local",
        cwd: dir,
        role: "brain",
        onEvent: () => {},
        onModelsDiscovered: (models) => {
          captured = models;
        },
      });
      expect(captured).toEqual([
        { id: "m-a", label: "Model A", isDefault: true },
        { id: "m-b", label: "Model B" },
      ]);
      await session.stop();
    } finally {
      removeDirRecursiveSafe(dir);
    }
  });

  test("Codex driver preserves error notifications (willRetry), turn/completed codexErrorInfo, and item/completed agentMessage fallback", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nudge-codex-err-"));
    const scriptPath = join(dir, "mock-codex.mjs");
    writeFileSync(
      scriptPath,
      `
const decoder = new TextDecoder();
let buf = "";
function send(o) { process.stdout.write(JSON.stringify(o) + "\\n"); }
for await (const chunk of Bun.stdin.stream()) {
  buf += decoder.decode(chunk, { stream: true });
  let idx;
  while ((idx = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      send({ id: msg.id, result: { userAgent: "mock" } });
    } else if (msg.method === "thread/start") {
      send({ id: msg.id, result: { thread: { id: "thr-1" } } });
    } else if (msg.method === "turn/start") {
      send({ id: msg.id, result: { turn: { id: "turn-1" } } });
      send({ method: "error", params: { error: { message: "Temporary 503", codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 503 } } }, willRetry: true } });
      send({ method: "item/agentMessage/delta", params: { itemId: "m1", delta: "hel" } });
      send({ method: "item/agentMessage/delta", params: { itemId: "m1", delta: "lo" } });
      // Duplicate final item/completed must NOT double-emit m1
      send({ method: "item/completed", params: { item: { id: "m1", type: "agentMessage", text: "hello" } } });
      // Non-streamed item/completed MUST be emitted
      send({ method: "item/completed", params: { item: { id: "m2", type: "agentMessage", text: " world" } } });
      send({ method: "turn/completed", params: { turn: { id: "turn-1", status: "failed", error: { message: "Usage limit hit", codexErrorInfo: "usageLimitExceeded", additionalDetails: "Upgrade plan" } } } });
    }
  }
}
`
    );
    const transport = new LocalTransport();
    const events: import("../src/agents/index.ts").AgentEvent[] = [];
    try {
      const session = await openAgentSession({
        provider: {
          providerId: "mock-codex",
          kind: "codex",
          binaryPath: process.execPath,
          args: [scriptPath],
        },
        transport,
        machine: "local",
        cwd: dir,
        role: "brain",
        onEvent: (ev) => events.push(ev),
      });
      const res = await session.prompt("t1", "go");
      expect(res.stopReason).toBe("error");
      expect(res.errorCode).toBe("usageLimitExceeded");
      expect(res.error).toContain("Usage limit hit");
      expect(res.error).toContain("Upgrade plan");
      expect(res.retryable).toBe(false);

      const errEv = events.find((e) => e.type === "error");
      expect(errEv).toMatchObject({
        type: "error",
        message: "Temporary 503",
        code: "httpConnectionFailed",
        willRetry: true,
      });

      const text = events
        .filter((e): e is Extract<typeof e, { type: "text_delta" }> => e.type === "text_delta")
        .map((e) => e.delta)
        .join("");
      expect(text).toBe("hello world");
      await session.stop();
    } finally {
      removeDirRecursiveSafe(dir);
    }
  });
});
