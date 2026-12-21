# Nudge — 可执行任务看板（TASKS）

> 严格对齐 [docs/DESIGN.md](./docs/DESIGN.md)（v5.4 冻结版）与 [docs/PLAN.md](./docs/PLAN.md)。  
> 状态图例：`[x]` 已完成 · `[/]` 进行中 / 部分完成（等待前置依赖） · `[ ]` 待开始

## 进度总览

| 阶段 | 目标 | 总计 | 已完成 | 进行中 | 待开始 |
| :--- | :--- | :---: | :---: | :---: | :---: |
| **M0** | 项目更名、建仓与基线冻结 | 5 | 5 | 0 | 0 |
| **Phase 0** | 4 项纯本地前置探针 | 4 | 4 | 0 | 0 |
| **Phase 1a** | 主从最小闭环（约 2 周） | 14 | 12 | 0 | 2 |
| **Phase 1b** | 主力体验补齐 | 6 | 0 | 0 | 6 |
| **Phase 2** | SSOT 记忆 + 会话轮换 + Skill | 6 | 0 | 0 | 6 |
| **Phase 3** | 跨 Bot 工单 + 多 CLI + 上云/加固 | 5 | 0 | 0 | 5 |
| **Phase 4+** | 轻量 Bots 群聊（暂不支持） | 1 | 0 | 0 | 1 |

---

## M0：项目更名、建仓与基线冻结

- [x] **M0-01** 创建本地项目目录 `/Users/yung/Documents/Repros/Nudge` 与 `.gitignore`、`README.md`
  - 设计依据：更名指令（`Nudge`） · DoD：目录结构完整，敏感/DB/`.nudge/` 已忽略
- [x] **M0-02** 迁移并统一更名 `docs/DESIGN.md`（v5.4 冻结版）与 `HANDOFF.md`
  - 设计依据：全文命名统一 · DoD：品牌/路径/前缀统一为 `Nudge` / `~/.nudge/` / `.nudge/` / `nudge-*` / `NUDGE_*`
- [x] **M0-03** 编写工程总计划 `docs/PLAN.md` 与任务看板 `TASKS.md`
  - 设计依据：§11 分阶段路线 · DoD：覆盖 M0 → P0 → P1a/1b → P2 → P3 → P4+，每项含 DoD
- [x] **M0-04** 初始化本地 Git 仓库（`main` 分支）并完成基线 commit
  - 依赖：M0-01~03 · DoD：`git status` 干净，初始 commit 已生成
- [x] **M0-05** 登录 GitHub（`gh auth login`）并创建/推送同名私有仓库 `Nudge`
  - 依赖：M0-04 · DoD：`origin` 指向 `https://github.com/xiaoyc/Nudge` 且 `main` 已推送

---

## Phase 0：前置探针（预计 1 天，4 项纯本地必测）

- [x] **P0-01** 运行时 SQLite FTS5 `trigram` + v5.4 完整 DDL 冒烟（`scripts/phase0/01-sqlite-ddl.ts`）—— **PASS（bun 1.5.0 + Homebrew SQLite 3.55.0）**
  - 设计依据：§9.1、§11 #1 · DoD：在 Bun（macOS `setCustomSQLite` 指向 Homebrew SQLite）或 Node 24 + `better-sqlite3` 下零报错通过 `fts_probe`、全量 DDL、`CHECK`、`ON CONFLICT ... WHERE`、级联删除、13 分支 `inbox_items` 与 `VACUUM` 后检索（注：系统 `sqlite3 3.54.0` 已先通过；待安装 `bun` + Homebrew `sqlite` 后复跑 TS 版）
- [x] **P0-02** Worktrunk (`wt`) 隔离配置 + 非默认集成分支全链路（`scripts/phase0/02-worktrunk.sh`）—— **PASS（wt v0.85.1；须加 `--no-cd`、`--foreground`、`stdin: 'ignore'`，JSON 读 `items[].worktree.path`）**
  - 设计依据：§5.1–5.4、§11 #2 · DoD：脚本已就绪；待安装 `wt` 后实测 `WORKTRUNK_CONFIG_PATH`、`.worktreeinclude` CoW、Schema 2 JSON、`wt merge --no-remove`/`--no-hooks`、`wt remove -D` 与脏目录 `wt remove -f -D` 全部通过
- [x] **P0-03** 首选 1 家主力 CLI 的 ACP 全生命周期（`scripts/phase0/03-cli-acp.ts`）—— **PASS（`opencode v2.6.0` & `agy 1.6.1` `initialize` + `kill(-pid)`）**
  - 设计依据：§2.4、§3.2、§4.2、§11 #3 · DoD：已完成 `opencode v2.6.0` 与 `agy 1.6.1` 真实 `acp initialize` 握手（均支持 `loadSession=true` 与 `mcpCapabilities.http=true`；`agy` 额外支持 `systemPrompt.append=true` 与 `turnUsage=true`，`opencode` 额外支持 `steering.supported=true`）；待装 `bun` 后补测 `session/new`/`cancel`/权限覆盖与 Skill 屏蔽
- [x] **P0-04** MCP Token 零落盘注入（`scripts/phase0/nudge-mcp-bridge.ts` + `04-mcp-token.ts`）—— **PASS（`nudge-mcp-bridge.ts` 端到端通过 + 两家 CLI 均支持 `mcpCapabilities.http=true`）**
  - 设计依据：§2.3 S3、§11 #4 · DoD：已确认 `opencode v2.6.0` 与 `agy 1.6.1` 均原生支持 `mcpCapabilities.http=true`；待装 `bun` 后实测 HTTP Header 注入与 `nudge-mcp-bridge.ts` 备选脚本

---

## Phase 1a：主从最小闭环（约 2 周，先能 work）

> **准入门禁**：P0-01 ~ P0-04 全部 `[x]` 后开工。

- [x] **P1A-01** 初始化 Bun Monorepo 工作区（`packages/shared`、`packages/hub`、`packages/web`）
  - 依赖：P0-01 · DoD：typecheck/lint/test 命令可跑通
- [x] **P1A-02** 实现 SQLite 连接工厂、启动 `fts_probe` 自检、§9.1 v5.4 DDL 迁移与连接级 PRAGMA
  - 设计依据：§9.1 · 依赖：P1A-01 · DoD：所有新连接自动执行 `foreign_keys=ON`/`busy_timeout=5000`/`synchronous=NORMAL`
- [x] **P1A-03** 实现 `packages/shared`：类型、Zod schema、WS 事件、高置信密钥正则脱敏（放行 40/64 位 Hex SHA 与 UUID）、slug 清洗
  - 设计依据：§4.3、§5.1、§8.5.2 · 依赖：P1A-01 · DoD：单元测试覆盖 SHA/UUID 不被误打码与敏感前缀命中
- [x] **P1A-04** 实现 `ExecutorTransport` 接口与 `LocalTransport`（~150 行 `spawn` + `detached:true` + `kill(-pid)`）
  - 设计依据：§2.4 · 依赖：P1A-01 · DoD：可并发起 3 条独立非 PTY stdio 管道，退出/强杀无孤儿进程
- [x] **P1A-05** 实现主力 CLI ACP Adapter、统一解析器与逻辑边界重组落 `messages`（同事务推进 `rev`）
  - 设计依据：§3.2 · 依赖：P0-03、P1A-02、P1A-04 · DoD：内存 delta 直推 WSS，逻辑边界脱敏落库，支持 `rev > last_seen_rev` 增量同步
- [x] **P1A-06** 实现 `mcp_sessions` nonce 签发/吊销、ScopeResolver 与内置 `nudge-mcp-bridge`
  - 设计依据：§2.3 S3、§9.2 · 依赖：P0-04、P1A-02 · DoD：续接换新 nonce 旧 token 立即失效，绝不信任模型传参身份
- [x] **P1A-07** 实现 HTTP MCP Server（派活组 5 工具）与 `BEGIN IMMEDIATE` 逐消息门禁（两档：`queued` + `redirect` 保护）
  - 设计依据：§6.1.3、§9.2 · 依赖：P1A-05、P1A-06 · DoD：`redirect` 仅拒绝工具调用、绝不置 `absorbed_at`、绝不丢弃排队消息
- [x] **P1A-08** 实现 Worktrunk 封装与 `nudge-prepare`（4 步幂等 + `prep_step` 断点 + `WORKTRUNK_CONFIG_PATH` 隔离 + `_brain_ro` 初始化）
  - 设计依据：§5.1、§5.3 · 依赖：P0-02、P1A-02 · DoD：任意步失败可 `-f -D` 回滚并释放端口，`.nudge/` 已写入 `.git/info/exclude`
- [x] **P1A-09** 实现 `end_turn` 提交契约、项目级合并锁、`wt merge --no-remove`（基线未变 `--no-hooks`）、`wt remove -D` 与 `promote`（push + PR）
  - 设计依据：§5.3、§5.4、§10.1 · 依赖：P1A-08 · DoD：基线漂移退回 `waiting_review`；`_brain_ro` 同步含 `index.lock` 退避重试；端口仅在 `resources_released_at` 置位后释放
- [x] **P1A-10** 实现 §10.1 核心状态机与 §6.3 6 步启动对账（含 `merging` 退回重刷 `base_sha/head_sha` 与 `_brain_ro` 自愈）
  - 设计依据：§6.3、§10.1 · 依赖：P1A-09 · DoD：强杀重启后无僵尸 `running` turn / `pending` permission / `busy` 实例
- [x] **P1A-11** 实现极简 `outbox_events` 40 行租约轮询器与 `brain_inbox_events` 精确快照消费
  - 设计依据：§6.1、§9.1 · 依赖：P1A-02、P1A-05 · DoD：思考期间新到事件不被误置 `consumed_at`；`end_turn` 后复查新事件；双重门控生效
- [x] **P1A-12** 实现 Console（`PORT_UI`）/ MCP（`PORT_MCP`）分端口监听、基础登录/Cookie/CSRF、`audit_log` 与 20 行移动推送钩子
  - 设计依据：§2.3 S1/S2、§8.3 · 依赖：P1A-07 · DoD：Tailscale Serve 可访问控制台，MCP 仅绑 `127.0.0.1`
- [ ] **P1A-13** 搭建 Web/PWA 外壳（`shadcn/ui` + `vercel/ai-elements` + `toUIMessage()` + Cumora 布局 + 主从任务树 + Subagent 独立详情页）
  - 设计依据：§8.4、§8.5 · 依赖：P1A-05、P1A-12 · DoD：派发卡片、任务树与独立聊天流实时联动，手机 `<768px` 悬浮底栏可用
- [ ] **P1A-14** 实现核心 4 类 Inbox（审阅/冲突/权限/失败），第 1 周极简 Diff，第 2 周嵌入钉 commit 的 Plannotator `review-editor`
  - 设计依据：§8.1、§8.2 · 依赖：P1A-09、P1A-13 · DoD：完整跑通「派活 → 写代码 → 审 Diff 批准/批注退回 → 合并清理 → 唤醒大脑」闭环

---

## Phase 1b：主力体验补齐

- [ ] **P1B-01** 接入第 2 家 ACP CLI Adapter
- [ ] **P1B-02** 开放大脑 `steer`（统一走排队 + MCP 门禁吸收）与 Subagent 可选 `_session/steering`
- [ ] **P1B-03** 补齐完整 Decision Inbox 类型与 `sync_upstream` 自动化（含内容树比对重置）
- [ ] **P1B-04** 实现静默卡死 watchdog（`stall_alert_at` → `task_stalled`）与活跃死循环护栏（主动 `cancel_turn` → `paused_guardrail` → `task_guardrail`）
- [ ] **P1B-05** 懒加载 `xterm.js` 黑框调试终端抽屉（`node-pty` / Bun Terminal API）
- [ ] **P1B-06** 实现 3 个固定 `shadcn/ui` + Zod 结构化交互卡（澄清问卷/报告/动态参数审批）

---

## Phase 2：SSOT 记忆 + 会话轮换 + 实例级 Skill

- [ ] **P2-01** 冻结前缀组装（优先 `--append-system-prompt`，48 KiB 总预算与截断策略）
- [ ] **P2-02** 尾部增量注入（`[Nudge System Update]`，`end_turn` 后更新 `brain_applied_state`）与会话轮换（交接摘要 + 客观 DB 快照）
- [ ] **P2-03** FTS5 `trigram` + `< 3` 字符 LIKE 兜底（覆盖 `active`/`sleeping`）与只读镜像导出 `~/.nudge/memory/`
- [ ] **P2-04** `/review` 提案流程（`memory_docs.version` 乐观并发 + `changes_json` 多文件原子批准 + 16 KiB 自动归档）
- [ ] **P2-05** 本地 Skill 市场（入库锁 `content_hash`）、实例绑定与 `.nudge/skills/` 文件级只读挂载
- [ ] **P2-06** 开放记忆与技能组 MCP 工具（`memory_read_topic` / `memory_search` / `skill_read`）

---

## Phase 3：跨 Bot 工单 + 其余 CLI + 可选上云 / 加固

- [ ] **P3-01** 跨 Bot 工单 `request_help` / `resolve_help`（同事务 DFS 环检测、`end_turn` CAS、双重门控、`timeout_at` 自动解挂与人工取消）
- [ ] **P3-02** 其余 CLI 方言适配与 Skill 市场 Git SHA 锁定 + 审核 UI
- [ ] **P3-03** 完整手机 PWA 优化与可选 `brain_pre_review` 开关
- [ ] **P3-04** 可选上云部署适配器 `HcTransport`（`herdr-core`：`hc machine`/`hc stream --on <m>`/`tar | hc exec -i`/Tailscale 私网 IP 回连 MCP）与 `paused_offline` 离线队列
- [ ] **P3-05** 按需开启 §12 安全加固开关（分级 Passkey、防篡改拦截、参数级命令黑名单、OS 沙箱、Litestream + `age` 加密备份）

---

## Phase 4+：后续规划（暂不支持，待版本稳定后开发）

- [ ] **P4-01** 轻量 Bots 群聊与自由多 Bot 协作（借鉴 `yetone/cumora`：`channel_members`、SQLite `HELD` 新鲜度门禁、分阶段 `@bot`/小脑 Triage + `max_bot_hops`、讨论与写代码解耦）
