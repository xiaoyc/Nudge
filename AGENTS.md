# Nudge 工程约束（AGENTS.md）

本文件定义 Nudge 仓库的硬性工程规则。所有开发、重构、Bug 修复与设计演进均须严格遵守。

---

## 1. 彻底根治，零兼容层（Zero Compatibility Shims）

- **禁止修修补补**：遇到架构缺陷、模型耦合、协议错位或 Bug 时，必须从根因彻底修复，禁止堆砌兼容包装层、废弃字段别名、双写双账本或过渡假壳。
- **单一步骤全链路同步**：修改 Schema、领域模型或通信契约时，必须在同一次改动中同步更新 `packages/hub/src/db/schema.sql`、`packages/shared`、`packages/hub`、`packages/web` 及全部相关测试。
- **不背历史包袱**：当前开发阶段的本地 SQLite 测试数据（`~/.nudge/nudge.db`）可随时丢弃重建。保持 Schema 干净，不为测试数据编写历史兼容补丁。

## 2. 部署拓扑与跨平台原语（Linux Hub + 全端瘦客户端）

- **生产主拓扑**：**Linux 主机常驻 Nudge Hub**（控制面 + 执行面：代码仓库、Worktrunk Worktrees、CLI 引擎池）；**Windows、macOS、iPhone** 均作为 **Web/PWA 瘦客户端**，通过 Tailscale HTTPS/WSS 连接 Linux Hub。
- **全端响应体验**：前端必须同时适配桌面端（三栏工作台）与移动端（`<768px` PWA 单手操作，不得回退）。
- **Hub 三端原生兼容，严禁散落平台补丁**：
  - 禁止在业务代码中硬编码 POSIX 假设（如 `process.kill(-pid)`、`["sh", "-c", ...]`、`chmod -R`、硬编码 `"/"` 路径前缀校验）。
  - 禁止在业务层到处散落 `if (process.platform === "win32")` 补丁。
  - 所有 OS 差异（进程树终止、跨平台 Shell 执行、目录软链/Junction、递归权限恢复、路径包含校验）必须统一收口在 **`packages/hub/src/platform/os.ts`** 原语模块中。

## 3. 领域模型与单一真相源（SSOT）红线

- **SQLite 是唯一真相源**，严禁引入平行双账本：
  - 保留 `tasks`（13 状态机）承载 Subagent / Worktree / Merge 生命周期，**禁止**另建与之重叠的 `subagent_runs` 表。
  - 保留 `tickets` 承载跨 Bot 异步协作工单（含多跳 DFS 环检测），**禁止**将其篡改为面向人类的需求单。
  - 保留 Worktrunk（`.worktreeinclude` + `.config/wt.toml`）与 `projects.config_json` 作为 Worktree 配置单一真源，**禁止**引入与之冲突的平行配置文件（如 `nudge.yaml`）。
- **`sessions` 是一等公民**：同一 Project / 同一 Bot 下原生支持并发多个独立 Chat（且可使用不同 Provider）。`mcp_sessions`、写门禁（`gate.ts`）、运行态锁（`status = 'idle' | 'busy'`）与上下文状态必须绑定到 `session_id`，而非 `instance_id`。
- **`inbox_items` SQL 视图**是前端 `Needs you` 决策队列的唯一数据源。

## 4. 统一 Agent 执行层规范

- **禁止硬编码 CLI**：严禁在 `orchestrator.ts` 或调度逻辑中硬编码具体 CLI 启动函数（如 `openOpenCodeSession`）。
- **协议无关抽象**：所有 CLI（`opencode`、`agy`、`codex`、`claude-code`、`pi`）必须统一经 **`packages/hub/src/agents/`** 的 `AgentSession` 抽象层与对应原生协议驱动接入（参考 Orca / T3 Code 的归一化事件设计）；**禁止**把非 ACP 协议（如 Codex `app-server`、Claude `stream-json`、Pi RPC）硬塞进 ACP 协议壳。
- **主会话单引擎 + 动态 Subagent 原则**：Bot 仅维护单一默认引擎/模型配置（`default_provider_id` / `default_model`），项目主会话在独立隔离 Git Worktree 中默认具备可写执行能力（`executionMode: "workspace_write"`，可选 `read_only`）；仅在用户通过自然语言要求拆分/并行/隔离或点名其他引擎时，才经 `delegate_task` 动态派发 Subagent（并通过 `list_providers` 发现可用引擎与模型）。任何充当主会话的 Provider 驱动必须显式声明并满足 **MCP 注入**（`supportsNativeMcp`）；未满足的驱动仅限作为 Subagent 调用。

## 5. 诚实实现与验证底线

- **禁止假壳与虚构指标**：严禁提交未接入真实后端能力的静态占位 UI（如无 PTY/WS 通信的空壳终端组件）或无真实数据源的虚构字段（如无协议依据的额度百分比 `quota_usage_pct`）。
- **真实对账，不靠前端猜**：Hub 重启后 stdio 管道不可恢复，禁止伪造“PID 探活继续接管输出”；启动对账必须诚实重置运行态并基于 `session_provider_threads` 原生续接。
- **必跑验证**：代码变更完成后必须通过以下验证：
  - `bun run typecheck`
  - `bun test`
  - 前端变更须额外通过 `bun --cwd packages/web run build`
