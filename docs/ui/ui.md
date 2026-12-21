# Nudge v6 架构与三栏工作台重构规格书

> **文档状态**：定稿规格（v6，替代旧草图）。  
> **硬性约束**：严格遵循仓库根目录 [AGENTS.md](../../AGENTS.md) —— **彻底根治、零兼容层、直接重构至干净 v6**（开发期测试库可随时丢弃重建，无历史数据迁移包袱）。  
> **体验参考**：吸收 **Cumora** 的轻量化三栏留白与 **Orca / T3 Code** 的多 Chat / 多 Provider 编排与统一驱动模型，深度建立在 Nudge 已验证的 v5.4 调度、MCP 隔离、Worktrunk 合并与 SQLite SSOT 骨干之上。

---

## 1. 定位、部署拓扑与核心目标

### 1.1 生产主拓扑：Linux 常驻 Hub + 全端瘦客户端

```text
  Windows 浏览器 ──┐
  macOS 浏览器   ──┼──► Tailscale HTTPS / WSS ──► Linux Hub（24/7 常驻，控制面 + 执行面）
  iPhone PWA     ──┘                               ├─ Console + API + WS  (127.0.0.1:4174 -> tailscale serve)
                                                   ├─ MCP Listener        (127.0.0.1:4175)
                                                   ├─ SQLite SSOT         (~/.nudge/nudge.db, WAL + FTS5)
                                                   ├─ Git Repos & Worktrunk Worktrees
                                                   └─ CLI 引擎池 (opencode / agy / codex / claude / pi)
```

- **Windows / macOS / iPhone**：纯 Web/PWA 瘦客户端，不依赖本地运行时，不受合盖或休眠影响，跨设备随时接续。
- **Linux**：生产推荐常驻宿主（进程组管理、Worktrunk CoW/软链、真实 PTY 终端、systemd 自启）。
- **三端开发原生兼容**：Hub 底层 OS 差异全部收口至 `packages/hub/src/platform/os.ts`，保证 Linux / macOS / Windows 均可直接运行开发与单测，绝不在业务层打平台补丁。

### 1.2 本次 v6 彻底重构解决的 5 个根因问题

1. **单实例单会话束缚**：旧版把 `brain_channel_id`、`brain_runtime_id`、`brain_cli_session_id`、`status` 写死在 `bot_instances` 上，`mcp_sessions` 按 `instance_id` 一刀切吊销 Token，导致同一项目/同一 Bot 无法并发开多个独立 Chat 或使用不同 Provider。
2. **CLI 协议硬编码与混装**：`orchestrator.ts` 硬编码调用 `openOpenCodeSession`，未接通 `adapter.ts`；旧草图把非 ACP 的 Codex / Pi 硬塞进 `src/acp/`。
3. **跨平台 POSIX 硬编码**：`local.ts`、`prepare.ts`、`merge.ts` 中存在 4 处 POSIX 专属调用与路径分隔符 Bug。
4. **前端割裂与静态假壳**：`App.tsx` 膨胀为单文件大组件；配置与审批分散在多页抽屉；`TerminalDrawer.tsx` 是无后端通信的静态空壳。
5. **概念双账本风险**：旧草图试图用 `work_items` 覆盖跨 Bot 协作 `tickets`、用 `subagent_runs` 复制 `tasks`、用 `nudge.yaml` 平行于 Worktrunk——v6 彻底消除双账本。

---

## 2. v6 领域模型与单一真相源（SSOT）

```text
Provider (全局引擎池：opencode / agy / codex / claude-code / pi)

Project (repo_path, base_branch, integration_branch, _brain_ro, merge_lock_task_id)
  └── BotInstance (bot_id × project_id：记忆隔离锚点、Skill 绑定、跨 Bot 工单身份)
        ├── Session 1..N  [★ 一等公民：同 Project / 同 Bot 原生并发多 Chat]
        │     ├── channel_id (独立消息流)
        │     ├── kind ('home' | 'chat')
        │     ├── provider_id, model, staged_provider_id, staged_model
        │     ├── runtime_id, status ('idle' | 'busy'), prefix_hash, applied_state
        │     └── SessionProviderThread 0..N (session_id, provider_id → thread_ref, last_synced_seq)
        │
        ├── Task 0..N  [保留 13 状态机：Subagent + Worktree + Merge 唯一真源]
        │     └── + origin_session_id, provider_id, model
        │
        └── Ticket 0..N  [保留跨 Bot 异步协作工单 + 多跳 DFS 死锁环检测]

inbox_items (13 分支 SQL 视图) ──► 前端 `Needs you` 队列唯一真源
```

### 核心职责边界

| 实体 | 职责 | 生命周期与关键约束 |
| :--- | :--- | :--- |
| **`providers`** | 全局 CLI 引擎配置池 | 全局定义可执行路径、协议驱动类型、默认模型、探活状态；**不存**无真实数据源的 `quota_usage_pct` |
| **`projects`** | 仓库级工程锚点 | 持有 `repo_path`、`base_branch`、`integration_branch`、`_brain_ro`、`merge_lock_task_id`、`config_json` |
| **`bot_profiles`** | 持久协作身份 | 跨项目身份；人设唯一来源是 `memory_docs(kind='bot_card')` |
| **`bot_instances`** | 项目隔离锚点（已瘦身） | **仅**承载 `(bot_id, project_id)` 唯一关系、记忆/Skill 隔离与跨 Bot 工单身份；**彻底移除**旧单会话运行态字段 |
| **`sessions`** | 独立对话线程 | `1 instance → N sessions`；同 Project 下可并发多个使用不同 Provider 的 Chat |
| **`session_provider_threads`** | 跨 Provider 会话映射 | 记录某 `session_id` 在每个 `provider_id` 上的原生 `thread_ref` 与 `last_synced_seq`，支撑 `Codex → Pi → Codex` 精确切回 |
| **`tasks`** | Subagent 沙箱与交付单元 | 保留 13 状态机与并发槽位认领/护栏/6 步合并对账；新增 `origin_session_id`（完工回流源 Chat）及 `provider_id`/`model` |
| **`tickets`** | 跨 Bot 异步协作工单 | 保持不变（`from_instance_id → to_instance_id`、`blocked_on_ticket`、DFS 环检测） |
| **`inbox_items`** | 人工决策视图 | 13 分支 SQL VIEW，直接驱动左栏 `Needs you` 红点队列 |

### 开箱即用默认机制（消除重表单）
- 新建 `Project` 时，自动在同事务内确保存在一个通用默认 `BotProfile`（如 `bot_default`），自动绑定该项目的默认 `BotInstance`，并创建一个 `kind='home'` 的默认 `Session`（使用当前默认已启用 Provider）。
- 用户进入任意项目即可一键 `+` 新开不同 Provider 的 `chat` Session，无需先走“建项目 → 建角色 → 绑实例”三步重表单。

---

## 3. 数据库 Schema v6 设计（`packages/hub/src/db/schema.sql`）

- `schema_migrations` 版本直接定为 **`v6.0.0`**。
- 测试数据可丢弃重建，直接以干净的 v6 Schema 启动，不保留任何旧列名或过渡迁移兼容层。

### 3.1 新增与重构的核心表 DDL

```sql
-- 1. 全局 Provider 引擎池
CREATE TABLE providers (
    provider_id     TEXT PRIMARY KEY,
    kind            TEXT NOT NULL CHECK (kind IN ('acp', 'codex', 'claude', 'pi')),
    display_name    TEXT NOT NULL,
    binary_path     TEXT NOT NULL,
    args_json       TEXT NOT NULL DEFAULT '[]',       -- 固定启动参数，如 ["acp"] / ["--mode", "rpc"]
    default_model   TEXT,
    enabled         INTEGER NOT NULL DEFAULT 1,
    probe_status    TEXT NOT NULL DEFAULT 'unknown' CHECK (probe_status IN ('unknown', 'ready', 'missing', 'error')),
    probe_version   TEXT,
    probe_error     TEXT,
    models_json     TEXT NOT NULL DEFAULT '[]',       -- 探测缓存的可选模型列表
    probed_at       INTEGER,
    created_at      INTEGER NOT NULL,
    updated_at      INTEGER NOT NULL
);

-- 2. BotInstance 彻底瘦身：仅保留 Bot × Project 隔离锚点与工单挂起态
CREATE TABLE bot_instances (
    instance_id        TEXT PRIMARY KEY,
    bot_id             TEXT NOT NULL REFERENCES bot_profiles(bot_id) ON DELETE CASCADE,
    project_id         TEXT NOT NULL REFERENCES projects(project_id) ON DELETE CASCADE,
    display_name       TEXT NOT NULL,
    default_worker_provider_id TEXT REFERENCES providers(provider_id) ON DELETE SET NULL,
    default_worker_model       TEXT,
    ticket_blocked     INTEGER NOT NULL DEFAULT 0,    -- 仅表示跨 Bot 阻塞工单挂起，不再与会话 busy 混用
    created_at         INTEGER NOT NULL,
    UNIQUE (bot_id, project_id)
);

-- 3. 多会话一等公民表（同 Project / 同 Bot 并发多 Chat、多 Provider）
CREATE TABLE sessions (
    session_id          TEXT PRIMARY KEY,
    instance_id         TEXT NOT NULL REFERENCES bot_instances(instance_id) ON DELETE CASCADE,
    channel_id          TEXT NOT NULL UNIQUE REFERENCES channels(channel_id),
    kind                TEXT NOT NULL CHECK (kind IN ('home', 'chat')),
    title               TEXT NOT NULL,
    provider_id         TEXT NOT NULL REFERENCES providers(provider_id),
    model               TEXT,
    staged_provider_id  TEXT REFERENCES providers(provider_id),
    staged_model        TEXT,
    runtime_id          TEXT,                         -- NULL 表示当前未挂载运行中进程
    status              TEXT NOT NULL DEFAULT 'idle' CHECK (status IN ('idle', 'busy')),
    prefix_hash         TEXT,                         -- 当前冻结前缀 hash
    applied_state       TEXT,                         -- JSON：已通告到本会话的记忆/Skill 版本快照
    session_started_at  INTEGER,
    created_at          INTEGER NOT NULL,
    updated_at          INTEGER NOT NULL
);
CREATE UNIQUE INDEX ux_sessions_home ON sessions(instance_id) WHERE kind = 'home';
CREATE INDEX ix_sessions_instance ON sessions(instance_id, updated_at DESC);

-- 4. 跨 Provider 会话线程映射（支撑 A -> B -> A 恢复与增量 Delta 同步）
CREATE TABLE session_provider_threads (
    session_id       TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
    provider_id      TEXT NOT NULL REFERENCES providers(provider_id) ON DELETE CASCADE,
    thread_ref       TEXT NOT NULL,                   -- CLI 原生 sessionId / threadId
    last_synced_seq  INTEGER NOT NULL DEFAULT 0,      -- 上次退出该 Provider 时已同步的 messages.seq
    updated_at       INTEGER NOT NULL,
    PRIMARY KEY (session_id, provider_id)
);

-- 5. MCP 会话原生绑定 session_id（彻底根除多会话互踢 Token）
CREATE TABLE mcp_sessions (
    nonce       TEXT PRIMARY KEY,
    session_id  TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
    role        TEXT NOT NULL CHECK (role IN ('brain')),
    runtime_id  TEXT,
    issued_at   INTEGER NOT NULL,
    revoked_at  INTEGER
);
CREATE INDEX ix_mcp_sessions_active ON mcp_sessions(session_id) WHERE revoked_at IS NULL;

-- 6. tasks 在保留现有 13 状态机全部列基础上，新增 3 列关联源 Chat 与执行引擎
--    origin_session_id  TEXT REFERENCES sessions(session_id) ON DELETE SET NULL
--    provider_id        TEXT REFERENCES providers(provider_id) ON DELETE SET NULL
--    model              TEXT

-- 7. brain_inbox_events 在保留现有全部列基础上，新增精确投递目标会话
--    target_session_id  TEXT REFERENCES sessions(session_id) ON DELETE SET NULL
--    （task_* 事件优先投递 tasks.origin_session_id；ticket_* 或无源事件投递 instance 的 home session）
```

> **其余表保留 v5.4 原设计并清理外键级联**：`machines`、`projects`、`bot_profiles`、`channels`、`turns`、`messages`（含 `rev` 与 `tool_call` 部分唯一索引）、`read_cursors`、`tickets`、`outbox_events`、`permission_requests`、`audit_log`、`skills`、`bot_profile_skills`、`instance_skills`、`memory_docs`、`memory_doc_versions`、`memory_proposals`、`memory_fts`、`inbox_acks`、`inbox_items`。

### 3.2 与 `sessions` 同步重构的 5 个后端耦合点

1. **`packages/hub/src/mcp/auth.ts`**：
   - `McpScope` 新增 `sessionId`、`channelId`、`defaultWorkerProviderId`、`defaultWorkerModel`（移除旧 `brainChannelId` / `workerCli`）。
   - `issueToken({ sessionId, runtimeId })`、`revokeSessionTokens(sessionId)` 精确按会话签发/吊销，彻底消除并发 Chat 互踢。
2. **`packages/hub/src/mcp/gate.ts`**：
   - 写工具门禁 `checkWriteGateInTx` 改查 `bot_instances.ticket_blocked` 与 **当前 `scope.channelId`**（即本 Session 的消息流）上的 `redirect` / `steer` 未吸收消息。
3. **`packages/hub/src/memory/prefix.ts`**：
   - `buildTailSystemUpdate(db, sessionId)` 改读 `sessions.applied_state`，避免多个并发 Chat 互相覆盖“已通知的记忆版本快照”。
4. **`packages/hub/src/scheduler/brain-inbox.ts`**：
   - 双重门控改为检查 **`targetSession.status === 'idle'`** 且 **`targetSession.channel_id`** 无运行中 turn（`targetSession = target_session_id ?? homeSession`）。
   - 严禁“只要有活跃 Subagent 就把父会话标 `busy`”，确保用户在后台跑 Worker 时仍可正常发消息。
5. **`packages/hub/src/tickets/tickets.ts`**：
   - 阻塞工单挂起/解挂改写 `bot_instances.ticket_blocked = 1 / 0`，彻底与 `sessions.status` 解耦。

---

## 4. 统一 Agent 执行层（`packages/hub/src/agents/`）

彻底删除并替代现有 `packages/hub/src/acp/` 中拼凑通用 CLI 的脆弱分支。

### 4.1 目录结构

```text
packages/hub/src/agents/
├── index.ts                # 统一导出
├── types.ts                # ProviderKind / Capabilities / AgentEvent / AgentSession / AgentDriver
├── registry.ts             # Driver 注册表与统一会话工厂 openAgentSession()
├── handoff.ts              # 跨 Provider 预算交接包构建与 Delta 同步
├── probe.ts                # Provider 本地探活（二进制、版本、可用模型）
├── nudge-mcp-bridge.ts     # 零落盘 stdio -> HTTP Bearer MCP 转发脚本（env 传 Token）
└── drivers/
    ├── acp.ts              # opencode acp / agy acp（复用现有验证通过的 JSON-RPC ACP 协议栈）
    ├── codex.ts            # Codex 原生 app-server JSON-RPC 协议驱动
    ├── claude.ts           # Claude Code stream-json 双向流驱动
    └── pi.ts               # Pi --mode rpc JSON-lines 协议驱动
```

### 4.2 核心 TypeScript 契约（`types.ts`）

```ts
export type ProviderKind = "acp" | "codex" | "claude" | "pi";

export interface ProviderCapabilities {
  supportsNativeResume: boolean;
  supportsModelHotSwap: boolean;
  supportsNativeMcp: boolean;     // 能注入 Nudge MCP Server（HTTP 或 stdio bridge）
  supportsReadOnlyMode: boolean;  // 能约束 Brain 只读（plan / 写权限拦截）
  supportsSteer: boolean;         // 支持运行中 steer 插话
}

export interface AgentPermissionRequest {
  requestId: string;
  toolName: string;
  kind?: string;
  rawInput?: unknown;
  options?: Array<{ id: string; label?: string; kind?: string }>;
}

export type AgentEvent =
  | { type: "text_delta"; turnId: string; delta: string }
  | { type: "thought_delta"; turnId: string; delta: string }
  | {
      type: "tool_call";
      turnId: string;
      toolCallId: string;
      title: string;
      preserveExistingTitle?: boolean;
      status: string;
      kind?: string | null;
      rawInput?: unknown;
      rawOutput?: unknown;
    }
  | { type: "stderr_line"; line: string }
  | { type: "turn_end"; turnId: string; stopReason: string }
  | { type: "exit"; code: number | null; signal: string | null };

export interface AgentSessionOptions {
  provider: {
    providerId: string;
    kind: ProviderKind;
    binaryPath: string;
    args: string[];
  };
  transport: ExecutorTransport;
  machine: string;
  cwd: string;
  role: "brain" | "worker";
  model?: string | null;
  threadRef?: string | null;
  mcp?: { url: string; token: string; name?: string } | null;
  env?: Record<string, string | undefined>;
  requestTimeoutMs?: number;
  promptTimeoutMs?: number;
  onEvent: (ev: AgentEvent) => void;
  onPermission?: (req: AgentPermissionRequest) => Promise<"allow" | "deny">;
}

export interface AgentSession {
  readonly runtimeId: string | null;
  readonly threadRef: string | null;
  readonly activeTurnId: string | null;
  readonly capabilities: ProviderCapabilities;
  prompt(turnId: string, text: string): Promise<{ stopReason: string }>;
  steer?(text: string): Promise<boolean>;
  cancel(turnId: string): Promise<boolean>;
  setModel?(model: string): Promise<boolean>;
  stop(): Promise<void>;
}

export interface AgentDriver {
  readonly kind: ProviderKind;
  open(opts: AgentSessionOptions): Promise<AgentSession>;
  probe(binaryPath: string, args: string[]): Promise<{
    status: "ready" | "missing" | "error";
    version?: string;
    models?: string[];
    error?: string;
  }>;
}
```

> **统一事件落库器**：由 `orchestrator.ts` 注册统一的 `SessionEventSink` 消费 `AgentEvent`——流式 delta 直推 WS + 2 秒/边界重组脱敏落 `messages`；`tool_call` 调用 `upsertToolCallMessage`（同步推进 `rev` 与 `tasks.tool_call_count`）；`stderr_line` 写入内存环形缓冲（每 Worker 最近 200 行）并推 `worker_stderr` WS 事件。协议驱动自身不再直接持有 `Database` 依赖。

### 4.3 四类原生协议驱动矩阵（覆盖 5 个 CLI）

| 驱动 | 覆盖 CLI | 协议与启动方式 | Resume 机制 | 模型切换 | MCP 注入 | Brain 只读约束 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **`acp`** | `opencode acp`<br>`agy acp` | JSON-RPC stdio（现有已实测协议栈） | `session/load`（受 `loadSession` 门控） | `session/set_config_option("model", ...)` | 原生 HTTP `mcpServers` 或降级 `nudge-mcp-bridge.ts` | `mode=plan` + 权限回调拒绝写操作 |
| **`codex`** | `codex` | `codex app-server` JSON-RPC stdio | `thread/resume` | `turn/start` 或配置参数 | 启动配置注入 Nudge MCP | sandbox read-only / approval 回调拦截 |
| **`claude`** | `claude` | `--output-format stream-json --input-format stream-json` | `--resume <threadRef>` | 支持则动态切换，否则重启进程并 resume | `--mcp-config` 传入 bridge / HTTP | `--permission-mode plan` + 拦截写工具 |
| **`pi`** | `pi` | `pi --mode rpc` JSON lines stdio | RPC 会话恢复（按探测能力） | RPC `set_model` | 按实测能力声明（未支持则标记仅限 Worker/纯对话） | 未支持则禁止充当 Brain |

> **Brain 安全底线**：在 `POST /api/sessions` 或切换 Provider 时，若目标是 `kind='home'` 或需调用 `delegate_task`/`memory_*` 的 Brain 会话，后端严格检查 `capabilities.supportsNativeMcp && capabilities.supportsReadOnlyMode`；未满足则返回 `400 PROVIDER_NOT_BRAIN_CAPABLE`，UI 选择器同步置灰并注明“仅限 Worker”。

### 4.4 跨 Provider 切换与交接（`handoff.ts`）

1. **同 Provider 切模型**：
   - 会话空闲：直接调用 `session.setModel()`（不支持则重启进程并按 `thread_ref` 恢复），更新 `sessions.model`。
   - 会话忙碌（流式输出中）：写入 `sessions.staged_model`，前端显示 `下一轮生效` 徽标；本轮结束/下轮用户发消息前原子应用并清空 staged 字段。
2. **首次跨 Provider 切换（A → B，无 B 的 `thread_ref`）**：
   - 若正在忙碌，先写入 `staged_provider_id` / `staged_model`，不强杀当前流。
   - 切换生效时：记录旧 Provider 在 `session_provider_threads` 的 `last_synced_seq = max(messages.seq)` → 停止旧进程并吊销旧 MCP nonce → 从 `messages` 账本按 **Token 预算（默认 12k tokens）** 提取原始结构化交接包（最近关键对话 + 工具调用名/路径/退出码 + 当前未终态 `tasks` Objective Snapshot，**严禁**调 LLM 写模糊摘要）→ 新建 B 会话并将交接包作为首轮 Context Prelude 附带发送 → 写入一条 `messages(kind='system', meta={event:'provider_switched', from, to})` 分割线。
3. **切回已用过的 Provider（A → B → A）**：
   - 查 `session_provider_threads` 获取 A 的 `thread_ref` 与 `last_synced_seq`。
   - 优先按 `thread_ref` 原生恢复，并将 `messages.seq > last_synced_seq` 的离开期间增量轮次打包补发；若原生恢复失败，干净降级为新建原生会话 + 预算交接。

### 4.5 进程生命周期与重启对账（诚实原则）

- `orchestrator.ts` 按 `session_id` 维护 `activeBrainSessions: Map<string, ActiveSession>`，按 `task_id` 维护 `activeWorkerSessions: Map<string, ActiveWorkerSession>`（附带最近 200 行 `stderr` 环形缓冲）。
- **禁止伪造 PID 探活接管**：stdio 管道在 Hub 进程退出后永久断开。`reconcileOnStartup` 执行干净的 6 步对账：
  1. 取消僵尸 `running` turns、过期 `pending` 权限请求；
  2. 将所有 `sessions` 重置为 `status = 'idle', runtime_id = NULL`；
  3. 吊销所有遗留 `mcp_sessions`；
  4. 核对并自愈各项目 `_brain_ro` 与 `tasks`（`preparing`/`running`/`cancelling`/`merging`）；
  5. 重置过期 `in_flight` `outbox_events` 与未消费 `brain_inbox_events.claimed_turn_id`；
  6. 后续用户发消息时，按 `session_provider_threads` 原生 `thread_ref` 自动无感续接。

---

## 5. 跨平台 OS 原语与 Worktree / 合并闭环

### 5.1 新增 `packages/hub/src/platform/os.ts`

一次性清除仓库现有 4 处 POSIX 硬编码，禁止业务层出现零散 `process.platform` 分支：

| 原语函数 | 替换位置 | Linux / macOS 行为 | Windows 行为 |
| :--- | :--- | :--- | :--- |
| `killProcessTree(pid, proc, sig)` | `transport/local.ts` | `process.kill(-pid, sig)` → 超时 `SIGKILL` | `taskkill /PID <pid> /T /F` 级联清理子进程树 |
| `runShellCommand(cmd)` | `worktree/merge.ts` (`checksCmd`) | `["sh", "-c", cmd]` | `["cmd.exe", "/d", "/s", "/c", cmd]` |
| `makeDirLink(target, linkPath)` | `worktree/prepare.ts` (`sharedDirectories`) | `symlinkSync(target, linkPath, "dir")` | `symlinkSync(target, linkPath, "junction")`（免管理员） |
| `removeDirRecursiveSafe(dir)` | `worktree/prepare.ts` (`cleanNudgeDir`) | 原生递归 `chmodSync(p, 0o755)` 后 `rmSync` | 原生递归清除只读属性后 `rmSync`（零外部 `chmod`） |
| `isPathInside(child, parent)` | `worktree/prepare.ts` (`.env` 复制校验) | 使用 `path.relative(resolve(parent), resolve(child))` 判定 | 同左（跨平台分隔符完全一致） |

### 5.2 Worktree 单一真源（弃用 `nudge.yaml`）

- 继续以 **Worktrunk（`.worktreeinclude` + `.config/wt.toml`）** 负责 Worktree 创建、CoW、Hooks、`wt step commit`、`wt step rebase`、`wt merge`、`wt remove`。
- Hub 侧扩展配置统一存 **`projects.config_json`**：
  ```json
  {
    "checksCmd": "bun test",
    "autoCommit": true,
    "driftMergePolicy": "smart",
    "sharedDirectories": ["node_modules"],
    "copyFiles": [".env.local"],
    "maxToolCalls": 80,
    "maxTaskDurationMs": 1800000
  }
  ```
- `prepare.ts` 保持 4 步幂等断点（创建 Worktree → 拷贝 `copyFiles` + 链接 `sharedDirectories` → 挂载只读 `.nudge/skills` 与 `.nudge/context` → 分配 `port_offset`），异常时逆序 `wt remove -f -D --foreground` 回滚。

### 5.3 清晰的两阶段合并闭环（不混同概念）

1. **Task 级合并并清理**：复用现有 `POST /api/tasks/:id/approve`（原子项目合并锁 → 基线漂移智能 rebase → `wt merge --no-remove` 合入本地集成分支 → SQLite 账本提交 → `_brain_ro` 同步 → `wt remove -D --foreground` 清理 Worktree 与分支并释放端口）。
2. **Project 级推广发 PR**：复用现有 `POST /api/projects/:id/promote`（`pr` 推送并发起 PR，或 `ff-only` 快进主干）与 `POST /api/projects/:id/sync-upstream`。

### 5.4 增量 Diff 快照（Phase 3）

- 每次 Worker 回合结束（`end_turn`），在 `wt step commit` 后记录轻量 git ref：`refs/nudge/turns/<task_id>/<turn_seq>`。
- `GET /api/tasks/:id/diff?scope=all|turn` 支持切换查看“相对集成分支全部改动”或“最近一轮增量改动”。
- **生命周期清理**：
  - `approveAndMergeTask` 发生 `rebase` 后，清理已失效的旧 turn refs（或重新锚定到最新基线），避免跨 rebase diff 失真；
  - `teardownTaskWorktree` 与合并清理完成时，批量执行 `git update-ref -d` 清除该任务全部 `refs/nudge/turns/<task_id>/*`，杜绝引用膨胀。

---

## 6. v6 HTTP API 与 WebSocket 契约

### 6.1 核心 REST 端点

| 分组 | 方法与路径 | 说明 |
| :--- | :--- | :--- |
| **Providers** | `GET /api/providers` | 获取全局 Provider 池与探活状态 |
| | `POST /api/providers` / `PATCH /api/providers/:id` / `DELETE /api/providers/:id` | 增改删 Provider 配置 |
| | `POST /api/providers/:id/probe` | 真实探测本地 CLI 二进制、版本、模型列表 |
| **Projects** | `GET /api/projects` / `POST /api/projects` / `PATCH /api/projects/:id` | 项目管理（新建自动创建默认助手与 `home` Session） |
| | `POST /api/projects/:id/promote` / `sync-upstream` / `resolve-alert` | 推广 PR、同步上游、处理集成分支告警 |
| **Bots** | `GET /api/bots` / `POST /api/bots` / `GET /api/instances` / `POST /api/instances` | 角色与项目实例管理 |
| **Tree** | `GET /api/tree` | 一次性返回 `projects → instances → sessions + tasks` 完整导航树与 `inboxCount` |
| **Sessions** | `POST /api/sessions` | 在指定 `instance_id` 下新开 `chat` Session（指定 `provider_id`、`model`、`title`） |
| | `PATCH /api/sessions/:id` | 重命名或切换 `provider_id` / `model`（忙碌时自动写入 staged 字段） |
| | `DELETE /api/sessions/:id` | 关闭并清理非 `home` Session（活跃进程先停并吊销 MCP nonce） |
| | `GET /api/sessions/:id/snapshot` | **重连对账快照**：返回最新 Session 状态、关联 `tasks` 列表、各活跃 Worker 的 `stderr` 尾部 |
| **Messages** | `GET /api/channels/:id/messages?after_rev=N` / `POST /api/channels/:id/messages` | 增量消息同步与发送（支持 `queued` / `steer` / `redirect`） |
| **Tasks** | `GET /api/tasks/:id` / `GET /api/tasks/:id/diff?scope=all\|turn` | 任务详情与真实 Git Diff（Phase 3 支持 `scope=turn`） |
| | `GET /api/tasks/:id/logs` | 获取 Worker 内存环形缓冲 `stderr` 日志 |
| | `POST /api/tasks/:id/approve` / `reject` / `confirm-human` / `retry` / `cancel` | 现有闭环动作（全部保留并保持状态校验） |
| **Inbox** | `GET /api/inbox` / `POST /api/inbox/ack` / `POST /api/permissions/:id/decide` | 13 分支 `Needs you` 队列与审批 |
| **管理** | `/api/memory/*`、`/api/skills/*`、`/api/tickets/*` | 记忆、提案、Skill 市场与跨 Bot 工单 |

### 6.2 `WsEvent` 统一联合类型（`packages/shared/src/types.ts`）

```ts
export type WsEvent =
  | { type: "message_upsert"; channelId: string; message: MessageRow }
  | { type: "message_delta"; channelId: string; turnId: string; kind: "text" | "thought"; delta: string }
  | {
      type: "session_status";
      sessionId: string;
      status: "idle" | "busy";
      providerId: string;
      model: string | null;
      stagedProviderId: string | null;
      stagedModel: string | null;
      updatedAt: number;
    }
  | { type: "task_status"; taskId: string; status: TaskStatus; updatedAt: number }
  | { type: "worker_stderr"; taskId: string; line: string; ts: number }
  | { type: "inbox_changed" }
  | { type: "providers_changed" };
```

---

## 7. 瘦客户端三栏工作台架构（`packages/web`）

### 7.1 桌面端（Windows / macOS 浏览器，`>=1024px`）三栏布局

```text
+-----------------------+-----------------------------------------------+------------------------------+
| [N] Nudge      [⌘K]  | Chat: 重构鉴权 · proj_nudge (integration)     | [Workers] [Diff] [Bot]       |
| [⚡ Needs you    (3)] |                                               |                              |
+-----------------------+-----------------------------------------------+------------------------------+
| Projects & Chats      |                                               | ● auth-fix · codex    运行中 |
| ▾ nudge               |   [极简气泡消息流 + 可折叠 thought/tool_call] |   └─ 24 tool calls           |
|   ▸ Nova (Tech Lead)  |                                               | [Worker 消息流 | stderr 日志]|
|     ● 主线 · opencode |   ──────── 已从 OpenCode 切换至 Codex ──────  | [发指令介入] [重试] [取消]   |
|     ○ 重构 · codex [+] |                                               |                              |
|     ● PR42 · claude   |   [StructuredCard: 决策 / 报告 / 审批卡]      | ──────────────────────────── |
| ▸ shop-api       [+]  |                                               | 🌿 branch: task/t_a1-auth    |
|                       +-----------------------------------------------+ [合并并清理] [带批注退回]    |
|                       | 🟢 auth-fix · codex   🟡 docs · pi   (2 活跃) |                              |
|                       +-----------------------------------------------+                              |
|                       | [输入消息... Enter 改道 / Shift+Enter 换行]   |                              |
|                       | [Codex · gpt-5.3 ▾] [@Skill] [排队][打断][改道]|                              |
+-----------------------+-----------------------------------------------+------------------------------+
| [⚙ Providers] [📁 Projects] [⋯ 管理中心]                                                             |
+------------------------------------------------------------------------------------------------------+
```

### 7.2 移动端（iPhone PWA，`<768px`）响应式降级

- 保留并增强底部毛玻璃浮动 Tab 栏：**`Needs you`**（红点计数）/ **`会话`** / **`工作台`**（进入项目管理与全局设置）。
- 在 **`会话`** 页顶部放置紧凑按钮：左侧唤起 **`vaul` Drawer** 切换 Project / Chat，右侧唤起 **`vaul` Drawer** 查看当前 Chat 的 `Workers` / `Diff` / `Bot`。
- 确保单手可完成审批 `Needs you`、审阅 Diff 行级批注、批准合并与发消息介入。

### 7.3 关键区域规范

- **左栏**：顶部固定 `Needs you (N)`；中部 `Project → BotInstance → Session` 折叠树，悬停 `+` 一键弹出轻量 `Provider + Model` 快捷选择器新开 Chat；底部固定 **`Providers`**、**`Projects`**（含 Sync / Promote）、**`管理中心`**（全局 `USER.md`、Skill 市场导入与审批、跨 Bot Tickets 列表——不丢失任何已有功能）。
- **中栏**：头部只读显示所属 `Project` 与 `integration_branch`（**禁止中途热切仓库**，切仓库即切左栏项目或新开 Chat）；输入框上方常驻 **`LiveSubagentStrip`**（展示当前 Session 或 Instance 的未终态 `tasks`，点击直达右栏 `Workers` Tab）；输入框工具栏集成 `[Provider · Model ▾]`（忙碌时显示 `下一轮生效`）、`[@Skill]` 及三档投递（`排队 / 打断 / 改道`）。
- **右栏（可折叠 3 Tab Inspector）**：
  - **`Workers`**：列出 Subagent，选中后切换查看其真实消息流（`messages`）或 `stderr` 实时日志流，支持直接发指令介入（`human_active`）、`confirm-human`、重试、取消。
  - **`Diff`**：由现有 `DiffReviewDrawer.tsx` 改造为常驻 Tab，保留行级批注与漂移 rebase 复审；顶部常驻 **Merge Bar**（区分 Task 级「合并并清理」与 Project 级「Sync / Promote」）。
  - **`Bot`**：现场编辑当前 Bot 的 `bot_card`/项目记忆、审批 `memory_proposals`、开关当前实例已绑定的 Skills。

### 7.4 单一状态 Store 与重连对账（`src/stores/workspace.ts`）

- 整个前端共享一份 Store（`tree`、`providers`、`inboxItems`、`selectedSessionId`、`messagesByChannel`、`workerStderrByTask`、`inspectorTab`、`activeWorkerTaskId`）。
- **左栏状态点、中栏 `LiveSubagentStrip`、右栏 `WorkersTab` 必须读取同一份派生 Selector**，杜绝三处状态撕裂。
- WS 断线重连后统一触发：`api.tree()` + `api.inbox()` + `api.sessionSnapshot(selectedSessionId)` + `api.messages(channelId, lastRev)`。

### 7.5 前端文件拆解、删除与新增映射

| 现有文件 | 动作 | 目标文件 |
| :--- | :--- | :--- |
| `src/App.tsx` | 彻底拆解为纯布局壳 | `src/layout/WorkspaceShell.tsx` + `src/stores/workspace.ts` |
| `src/components/TerminalDrawer.tsx` | **删除静态空壳** | （Phase 3 在 Linux Hub 上接入真实 PTY + WS 终端后按需新增） |
| `src/components/DiffReviewDrawer.tsx` | 改造为常驻 Tab + Merge Bar | `src/components/inspector/DiffTab.tsx` |
| `src/components/InboxView.tsx` | 升级为 `Needs you` 队列视图 | `src/components/views/NeedsYouView.tsx` |
| `src/components/ManagementViews.tsx` | 拆解下沉 | `src/components/modals/ProviderPoolModal.tsx` + `src/components/views/ProjectsView.tsx` + `src/components/views/AdminHubView.tsx` + `src/components/inspector/BotTab.tsx` |
| `src/components/StructuredCards.tsx` | 保留并扩展（补 Provider 切换分割线） | `src/components/chat/StructuredCards.tsx` |
| *新增* | 补齐核心组件 | `src/components/sidebar/ProjectChatTree.tsx`、`src/components/chat/LiveSubagentStrip.tsx`、`src/components/chat/ComposerBar.tsx`、`src/components/inspector/WorkersTab.tsx`、`src/components/mobile/MobileDrawers.tsx` |

---

## 8. 分阶段实施路线与验收标准

> 各阶段无倒置依赖，每阶段结束均须通过 `bun run typecheck`、`bun test` 及前端构建校验。

### Phase 1：后端 v6 基石 + 跨平台原语 + 多会话 + 统一 Agent 层
- [ ] 新增 `packages/hub/src/platform/os.ts`，一次性替换 `local.ts`、`prepare.ts`、`merge.ts` 中 4 处 POSIX 硬编码，并在 `prepare.ts` 接入 `sharedDirectories` 软链/Junction 与 `copyFiles`。
- [ ] 重写 `packages/hub/src/db/schema.sql` 至干净 `v6.0.0`（`providers`、瘦身 `bot_instances`、`sessions`、`session_provider_threads`、`mcp_sessions.session_id`、`tasks.origin_session_id`、`brain_inbox_events.target_session_id`）。
- [ ] 同步重构 `mcp/auth.ts`、`mcp/gate.ts`、`memory/prefix.ts`、`scheduler/brain-inbox.ts`、`tickets/tickets.ts`、`worktree/reconcile.ts`。
- [ ] 建立 `packages/hub/src/agents/`（`types.ts`、`registry.ts`、`handoff.ts`、`probe.ts`、`drivers/acp.ts`、`drivers/codex.ts`、`drivers/claude.ts`、`drivers/pi.ts`），彻底移除 `src/acp/` 硬编码路径与 `orchestrator.ts` 对 `openOpenCodeSession` 的直接依赖。
- [ ] 实现 v6 REST API（含 `providers`、`sessions`、`snapshot`、`logs`）与扩展 `WsEvent`。
- [ ] **验收标准**：
  1. 清空 `~/.nudge/nudge.db` 启动直接建干净 v6 库；
  2. 自动化测试验证：同一 Project / 同一 BotInstance 下并发创建 3 个不同 Provider 的 Session，各自 MCP Token 与写门禁完全独立互不干扰；
  3. 自动化测试验证：`A → B → A` 跨 Provider 切换、预算交接包构建、`staged_provider_id` 防打断生效与 `thread_ref` 切回 Delta 补发；
  4. `bun run typecheck && bun test` 全绿（Linux / Windows 均无平台硬编码报错）。

### Phase 2：三栏瘦客户端工作台 + Subagent 一级可见性 + 移动端适配
- [ ] 拆解 `App.tsx`，落地 `stores/workspace.ts` 与响应式三栏骨架（桌面三栏 + `<768px` 底部 Tab & `vaul` Sheet）。
- [ ] 删除静态空壳 `TerminalDrawer.tsx`。
- [ ] 落地左栏 `Needs you`、`ProjectChatTree`（悬停 `+` 快捷选 Provider 开新 Chat）、`ProviderPoolModal`（含真实探活）、`ProjectsView`、`AdminHubView`。
- [ ] 落地中栏 `LiveSubagentStrip` 与 `ComposerBar`（`[Provider · Model ▾]` + `下一轮生效` 指示 + 三档投递）。
- [ ] 落地右栏 `WorkersTab`（真实消息流 + `stderr` 日志缓冲 + 介入/重试/取消）、`DiffTab`（含常驻 Merge Bar）与 `BotTab`。
- [ ] **验收标准**：
  1. 桌面端可在同一项目下开多个不同 Provider 的 Chat 并同时派发 Subagent，左/中/右三处状态实时一致且刷新页面后自动对账恢复；
  2. iPhone 窄屏（390×844）下可单手完成看 `Needs you`、审 Diff 加批注、批准合并、切换 Chat 与发消息；
  3. `bun --cwd packages/web run build` 与 `bun run typecheck` 全绿。

### Phase 3：增量 Diff + Linux 真实 PTY 终端 + 极简开箱体验
- [ ] Worker 回合结束打 `refs/nudge/turns/<task_id>/<turn_seq>`，实现 `GET /api/tasks/:id/diff?scope=turn` 并在 `DiffTab` 增加“全部 / 本轮增量”切换；补全 rebase 清理与 teardown `git update-ref -d` 回收。
- [ ] 基于真实 PTY（如 Linux `node-pty` / Bun Terminal API）+ WebSocket 双向通道接入 xterm.js 终端，挂载到 `WorkersTab` 作为按需打开的真实调试终端。
- [ ] 增加首次启动极简引导（探测本机已装 CLI → 选仓库 → 一键创建默认项目与首个 Chat）。
- [ ] **验收标准**：
  1. 多轮修改的任务可精准只审“本轮改动”，合并/取消后 `.git/refs/nudge/turns/<task_id>/` 无残留；
  2. 在 Linux Hub 上通过浏览器/iPhone 可打开对应 Worker Worktree 的真实交互终端并执行命令。
