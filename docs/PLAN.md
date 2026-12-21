# Nudge — 工程实施总计划（v5.4）

> **约束来源**：本计划严格依据 [DESIGN.md](./DESIGN.md)（v5.4 冻结开发版）制定。任何涉及数据模型、状态机、合并流程或组件选型的改动，必须先同步更新设计文档，禁止边写代码边漂移。

---

## 一、目标 Monorepo 目录规划（Phase 1a 起逐步落地）

```text
Nudge/
├── package.json              # Bun workspaces 根配置
├── tsconfig.base.json
├── docs/
│   ├── DESIGN.md             # v5.4 冻结总体设计
│   └── PLAN.md               # 本文件
├── scripts/
│   └── phase0/               # 前置探针（写业务代码前必须通过）
├── packages/
│   ├── shared/               # 共享类型、Zod schema、WS 事件、脱敏正则、slug 清洗
│   ├── hub/                  # Bun 单进程控制面
│   │   ├── src/db/           # 连接工厂（setCustomSQLite + 连接级 PRAGMA）、DDL 迁移
│   │   ├── src/transport/    # ExecutorTransport 接口 + LocalTransport（~150 行）
│   │   ├── src/acp/          # 统一 ACP 解析器、CLI Adapter、stdio→HTTP MCP 桥接
│   │   ├── src/mcp/          # HTTP MCP Server、ScopeResolver、BEGIN IMMEDIATE 门禁
│   │   ├── src/worktree/     # Worktrunk 封装、nudge-prepare、合并锁、6 步启动对账
│   │   ├── src/scheduler/    # outbox_events 轮询器、brain_inbox_events 精确快照消费
│   │   ├── src/memory/       # Phase 2: SSOT 记忆引擎、FTS5/LIKE、会话轮换、/review
│   │   ├── src/skills/       # Phase 2: 本地 Skill 注册、hash 锁定、.nudge/skills 挂载
│   │   ├── src/tickets/      # Phase 3: 跨 Bot 工单、DFS 环检测、超时解挂
│   │   └── src/server/       # Console Listener + MCP Listener 分端口、登录、WSS、推送钩子
│   └── web/                  # React + Vite + Tailwind + shadcn/ui + ai-elements PWA
│       ├── src/lib/          # WS 客户端、toUIMessage()、rev 增量同步
│       ├── src/components/   # 主从任务树、Inbox 4 动作、3 个固定交互卡
│       └── src/vendor/       # Phase 1a 第 2 周：钉 commit 的 Plannotator review-editor
├── HANDOFF.md
├── TASKS.md
└── README.md
```

---

## 二、分阶段里程碑路线图

### M0：项目更名、建仓与基线冻结
- 建立本地 `/Users/yung/Documents/Repros/Nudge` 与 GitHub 同名仓库 `Nudge`；
- 迁移并统一命名 `docs/DESIGN.md`、`HANDOFF.md`、`README.md`；
- 输出本计划 `docs/PLAN.md` 与任务看板 `TASKS.md`；
- 对更名后的 `docs/DESIGN.md` §9.1 DDL 完成 `sqlite3 :memory:` 建表冒烟校验。

### Phase 0：前置探针（预计 1 天，4 项纯本地必测）
**准入门禁**：全部 4 项探针拿到确定结论（通过或明确降级）后，才允许进入 Phase 1a 业务编码。
1. **P0-1 SQLite FTS5 `trigram` + v5.4 DDL**：验证 Bun `Database.setCustomSQLite` 指向 Homebrew SQLite（或备选 Node 24 + `better-sqlite3`），跑通 §9.1 全量 DDL、级联删除、部分唯一索引 Upsert `WHERE`、`CHECK`、`VACUUM` 后检索。
2. **P0-2 Worktrunk (`wt`) 隔离配置 + 非默认集成分支**：验证 `WORKTRUNK_CONFIG_PATH=~/.nudge/wt-automation.toml`、`.worktreeinclude` + `[pre-start] copy = "wt step copy-ignored"`、Schema 2 `wt list --format=json`、`wt step commit/rebase`、`wt merge --no-remove`（含 `--no-hooks`）、`wt remove -D` 与脏目录 `wt remove -f -D`。
3. **P0-3 首选 1 家主力 CLI 的 ACP 全生命周期**：验证 `LocalTransport` 非 PTY stdio 流、`initialize` 握手能力、`session/cancel`、`kill(-pid)` 整树清理、`session/load`/`--resume` 续接、`--append-system-prompt`、`request_permission` 覆盖面、不破坏登录态的全局 Skill 屏蔽。
4. **P0-4 MCP Token 零落盘注入**：优先验证 `mcpCapabilities.http` 下 ACP HTTP `mcpServers` Header；备选验证内置 15~25 行 `nudge-mcp-bridge.ts`（`stdio→HTTP`，Token 经 `mcpServers[0].env` 内存注入）。

### Phase 1a：主从最小闭环（目标约 2 周，先能 work）
拆为 6 个连续子里程碑：
- **1a-1 存储层与核心契约**：Bun workspaces 初始化、`packages/shared`、SQLite 连接工厂（连接级 `foreign_keys = ON` / `busy_timeout = 5000` / `synchronous = NORMAL`）、§9.1 v5.4 DDL 迁移、脱敏正则（高置信前缀，白名单放行 40/64 位 Hex SHA 与 UUID）。
- **1a-2 执行传输与主力 CLI ACP**：`ExecutorTransport` + `LocalTransport`（独立进程组 `-pid` 清理）、统一 ACP 解析器、逻辑边界重组落 `messages`（同事务推进单调 `rev`）、内存 delta 直推 WSS、续接与 `mcp_sessions` nonce 吊销。
- **1a-3 HTTP MCP + ScopeResolver + 逐消息门禁**：Console（`PORT_UI`）与 MCP（`PORT_MCP`）分端口监听、Bearer Token 验签、`nudge-mcp-bridge.ts` 零落盘桥接、派活组 5 个 MCP 工具（`delegate_task` / `resume_task` / `get_task_result` / `list_tasks` / `cancel_task`）、`BEGIN IMMEDIATE` 门禁（`redirect` 绝不吸收/丢弃，`steer` 拒绝即吸收并丢弃排队副本）。
- **1a-4 Worktrunk 编排、合并与 6 步启动对账**：`nudge-prepare`（4 步幂等封装 + `prep_step` 断点 + `-f -D` 回滚）、`_brain_ro` 初始化与 `index.lock` 退避重试、Subagent `end_turn` 提交契约（`wt step commit --yes` + checks）、项目级合并锁 + `wt merge --no-remove`（基线未变 `--no-hooks`）+ 原子落账 `merged_sha`/`integration_tip_sha` + `wt remove -D`、`promote`（push + 开 PR）、完整 §10.1 状态机与 §6.3 6 步启动对账（含 `merging` 退回重刷 `base_sha/head_sha`）。
- **1a-5 极简调度、唤醒收件箱与登录鉴权**：极简 `outbox_events` 40 行租约轮询器、`brain_inbox_events` 精确快照消费（`claimed_turn_id` + `WHERE id IN (...)` + `end_turn` 后复查 + 双重门控 + `WHERE status='busy'` CAS）、基础登录口令/Cookie + Origin/CSRF 校验 + `audit_log` + 20 行移动端推送通知钩子（ntfy/Bark/Telegram/Web Push）。
- **1a-6 Web/PWA 前端最小工作台**：`shadcn/ui` + Tailwind + `vercel/ai-elements`（`streamdown` + `@source`）、30 行 `toUIMessage()`、Cumora 外壳（极窄 Rail + 可拖宽任务树 + 手机悬浮底栏）、主 Agent 派发卡片 + Subagent 独立详情页（`rev` 增量同步）、4 类核心 Inbox（审阅/冲突/权限/失败）、第 1 周极简 unified diff + 第 2 周钉 commit vendor Plannotator `review-editor`。

### Phase 1b：主力体验补齐
- 接入第 2 家 ACP CLI；
- 开放大脑 `steer`（统一走排队 + MCP 门禁吸收）与 Subagent 可选 `_session/steering`；
- 完整 Decision Inbox 视图类型、`sync_upstream` 自动化；
- 静默卡死 watchdog（`stall_alert_at` → `task_stalled`）与活跃死循环护栏（主动 `cancel_turn` → `paused_guardrail` → `task_guardrail`）；
- `xterm.js` 黑框调试终端抽屉（`node-pty` / Bun Terminal API）；
- 3 个固定 `shadcn/ui` + Zod 结构化交互卡（问卷/报告/动态参数审批）。

### Phase 2：SSOT 记忆 + 会话轮换 + 实例级 Skill
- 冻结前缀（优先 `--append-system-prompt`，48 KiB 总预算）、尾部增量注入（`[Nudge System Update]`，`end_turn` 后更新 `brain_applied_state`）、会话轮换（交接摘要 + 客观 DB 状态快照）；
- FTS5 trigram + `< 3` 字符 LIKE 兜底、`/review` 提案（`memory_docs.version` + `changes_json` 多文件原子批准 + 16 KiB 自动归档）、只读镜像导出 `~/.nudge/memory/`；
- 本地 Skill 注册（入库即锁 `content_hash`）、角色/实例绑定、`.nudge/skills/` 文件级只读拷贝；
- 开放 `memory_read_topic` / `memory_search` / `skill_read` MCP 工具。

### Phase 3：跨 Bot 工单 + 其余 CLI + 可选上云 / 安全加固
- 跨 Bot 异步工单 `request_help` / `resolve_help`（同事务 DFS 环检测、`in_progress` 状态推进、`timeout_at` 自动解挂 + `urgent=1` 唤醒、人工取消解挂）；
- 其余 CLI 方言适配、Skill 市场 Git SHA 锁定与审核 UI、完整 PWA 优化、`brain_pre_review` 可选开关；
- 可选上云 VPS 部署（切换 `HcTransport`：`hc machine`/`hc stream --on <m>`/`tar | hc exec -i`/Tailscale 私网 IP 回连 MCP，启用 `paused_offline`）；
- 按需开启 §12 安全加固开关（分级 Passkey、防篡改拦截、参数级命令黑名单、`sandbox-exec`/`bwrap` OS 沙箱、Litestream + `age` 加密备份）。

### Phase 4+：暂不支持（待版本稳定后再开发）
- 轻量 Bots 群聊与自由多 Bot 协作（借鉴 `yetone/cumora`：`channel_members`、SQLite `HELD` 新鲜度门禁、分阶段 `@bot`/小脑 Triage + `max_bot_hops`、讨论与写代码解耦）。

---

## 三、严格防漂移执行纪律

1. **禁止跳过 Phase 0**：未经 4 项探针验证的能力假设，不得写进 Phase 1a 核心路径。
2. **禁止擅自加回已砍掉的组件**：不引入 `kvet/queuert`、`@ag-ui/client`、Phase 1~2 `Google A2UI`，Phase 1~2 不强绑 `herdr-core`。
3. **每次完成任务必更新 `TASKS.md`**：只有满足 DoD 并通过实测验证的任务才可勾选 `[x]`。
4. **DDL 变更唯一源**：所有表/索引/视图改动必须先改 `docs/DESIGN.md` §9.1 并通过 SQLite 冒烟测试，再同步迁移脚本。
5. **高危清理统一口径**：合并落账后 `wt remove -D --yes`；取消/回滚/丢弃 `failed` 现场统一 `wt remove -f -D --yes`；`.nudge/` 清理前必 `chmod -R u+w .nudge/`。
