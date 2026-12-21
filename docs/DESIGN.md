# Nudge — 个人白盒多 Bot 编码系统总体设计方案（v5.4 冻结开发版）

> **项目正式定名**：**Nudge**（原设计稿代号 ADE / ybots）。本地目录为 `/Users/yung/Documents/Repros/Nudge`，GitHub 仓库名为 `Nudge`；核心路径与前缀统一为 `~/.nudge/`、`.nudge/`、`nudge/<project_id>/integration` 与 `NUDGE_*`。

> **v5.4 冻结开发版修订说明**：基于高级审核架构师（Freeze Review）的实证复审与独立核查，一次性修复 **13 项（P0: 6 / P1: 5 / P2: 2，含原清单全部 16 项）**，消除开源组件契约错位、并发竞态与 DDL 断链，并砍掉 3 个过度超前的组件（正文以 `〔V54-#〕` 标记，详见**附录 F**）：
> 1. **传输层回归务实默认 `LocalTransport`（`machines.transport DEFAULT 'local'`）**：核实 `herdr-core` (`hc`) 仍处 `v0.1.x` 且存在 3 处与原假设冲突的接口（`hc stream` 强制 `--on <m>`、`hc put` 仅支持往已有 PTY 终端旁传单文件、`hc forward` 仅支持正向 `-L` 不支持反向 `-R` 回连云端 MCP）。Phase 1~2 改用原生 `spawn` + 独立进程组（`-pid`）清理的 `LocalTransport`（零 `sshd`、零守护进程）；`ExecutorTransport` 接口保留，**Phase 3 上云时再插拔 `HcTransport`（并修正上云契约：传目录改 `tar | hc exec -i`，云端 MCP 监听 Tailscale 私网 IP 直连）**（§1、§2、§8.4、§9.1、§11）。
> 2. **修正 Worktrunk (`wt`) 真实契约**：`wt remove` 默认仅比对仓库默认分支（`main`）且 `--yes` 不含 `-f`/`-D`，故合并落账后清理改为 **`wt remove -D <task_branch> --yes`**（Unix 可加 `--reap`），取消/失败回滚改为 **`wt remove -f -D <task_branch> --yes`**；删除虚构的 `cow_dirs` 字段，CoW 改用仓库根目录 **`.worktreeinclude` + `.config/wt.toml` 的 `[pre-start] copy = "wt step copy-ignored"`**；调用 `wt` 统一注入 **`WORKTRUNK_CONFIG_PATH=~/.nudge/wt-automation.toml`**（禁用宿主机 `[commit.generation]`、固定 `json-schema = 2`）；基线未变且 `checks` 已过时 `wt merge` 传 `--no-hooks` 避免重复测试；§6.3 `merging` 退回 `waiting_review` 时重刷 `base_sha/head_sha`（§5、§6.3、§10.1）。
> 3. **封堵并发竞态与告警断链**：`brain_inbox_events` 增 `claimed_turn_id`，`end_turn` 时**严禁按 `instance_id` 全表置位**，仅更新本次精确快照 `id IN (...)` 且 `end_turn` 后立即复查新到事件；常规 `end_turn` 加 `WHERE status = 'busy'` CAS 保护（防冲掉 `blocked_on_ticket`），唤醒投递同时校验无 running turn；活跃死循环超限必须主动发 `cancel_turn` 止血并置 **`paused_guardrail`**，`tasks` 增 `stall_alert_at` 且 `inbox_items` 补全 `task_stalled`/`task_guardrail`；§10.1 补齐 `waiting_review/merge_conflict/failed → human_active` 转移；补齐 `_brain_ro` 初始化与 `index.lock` 退避重试（§3.2、§5.3、§6.1–6.3、§8.1、§9.1、§10）。
> 4. **运行时锁定与组件减负**：锁定 **Bun + `bun:sqlite`（macOS 启动强制 `Database.setCustomSQLite` 指向 Homebrew SQLite）**，备选 Node 24 + `better-sqlite3`，**排除官方二进制未编译 FTS5 的 `node:sqlite`**；砍掉 `kvet/queuert`（直接用 §9.1 极简 `outbox_events` + 40 行轮询器）、`@ag-ui/client` 与 Phase 1~2 `Google A2UI`（前端 WS 直投 `UIMessage` 给 `ai-elements`，3 类交互卡用 `shadcn/ui` + Zod 固定组件）；**主 Agent（大脑）`steer` 统一走排队 + MCP 门禁吸收**（零 `_session/steering` 竞态）；ACP HTTP `mcpServers` 降级改用 15 行内置 **`stdio→HTTP` 转发脚本**（经 `env` 内存传 Token，彻底零落盘）；去掉误伤 Git SHA 的通用“熵值脱敏”（§2.3 S3、§2.5、§4.2–4.3、§6.1.2、§8.5、§11）。
> 5. **SQLite 约束闭环与精简 Phase 0**：补齐 `permission_requests`/`tickets` 的 `ON DELETE CASCADE` 与 `messages.turn_id` 的 `ON DELETE SET NULL`、`projects` 的 `integration_alert` CHECK、连接级 PRAGMA 约束及部分唯一索引 Upsert `WHERE` 谓词提示；Phase 0 精简为 **4 项本地探针（预计 1 天）**，清理 macOS 误写的 `loginctl enable-linger` 等残留（§9.1、§11、`HANDOFF.md`）。

> **v5.3 冻结开发版修订说明**：在 v5.2 基础上完成第三轮深度逻辑自洽评审，并按 **"能交给成熟开源组件接管的绝不自研，深度依托开源底座、专注上层编排与体验"** 的原则落地 4 项核心确立（正文以 `〔V53-#〕` 标记，详见**附录 E**）：
> 1. **确立 `herdr-core` (`hc`) 为核心远端执行与网络底座（面向未来 Hub 上云）**：深度依赖 `herdr-core`（`HcTransport` 作为主实现，保留 `ExecutorTransport` 隔离接口防版本漂移），彻底告别自研远程机器注册、SSH 连接池、断网重连、远端命令执行、文件分发与端口转发：`hc machine` 管节点与重连（配合 Tailscale 穿透家用 NAT）、**`hc stream --on <m>` 走非 PTY 纯二进制管道承载每个主/子 Agent 独立的 ACP 会话**、`hc exec --on <m>` 跑 `wt`/`git`、`hc put` 传文件、`hc forward` 转发端口与云端 MCP、`hc run --bg` 提供持久化黑框调试终端（§2.4、§2.6）。
> 2. **Worktree / Merge 全面委托给 Worktrunk (`wt`)**：去掉自研的 `_integration` worktree、git rebase/squash/branch-D 与脆弱的 `patch-id` 逻辑；由 `wt` 一站式接管创建（`wt switch -c`）、项目级 CoW/检查/清理钩子（`.config/wt.toml`）、未提交兜底（`wt step commit`）、合并（`wt merge <integration_branch> --branch <task_branch> --yes --no-remove`）与清理（`wt remove --yes`）。Hub 只保留项目级串行锁、SQLite 状态账本与崩溃对账（§5、§6.3）。
> 3. **Outbox / Inbox 借鉴开源实践并根治并发硬伤**：常规可靠投递优先复用开源 TypeScript + SQLite 同事务队列 **`kvet/queuert`**（或无合并魔法的极简 `outbox_events` 表），将"大脑唤醒聚合"拆出为极简 6 列 **`brain_inbox_events`** 表——一举根治 `in_flight → pending` 唯一索引崩溃、`busy` 大脑空转成死信、被合并事件丢失幂等键 3 个 P0 并发缺陷；Decision Inbox 保留 30 行 SQL VIEW，前端交互借鉴 **`langchain-ai/agent-inbox`** 与 **`humanlayer/humanlayer`** 的统一 4 动作审批门模型，新增**类 Orca / T3 Code 的主从会话树与 Subagent 独立进度视图（§8.4）**与移动端轻量推送通知钩子（§8.3）。
> 4. **全链路 P0/P1 自洽性修复**：修正 `redirect` 插话门禁竞态（不再提前吸收/丢弃打断消息）；取消 `_brain_ro` 的 `chmod -R a-w`、清理前恢复 `.nudge/` 写权限；补全 §6.3 启动对账（`turns`、`permission_requests`、`bot_instances='busy'`）；明确 `integration_tip_sha` 是崩溃恢复核心锚点而非纯安全项；取消 `acp_events` 逐 chunk 落库改为逻辑边界重组脱敏落 `messages`（补 `rev` 同步游标）；统一 `human_active` 槽位/watchdog、`tickets.timed_out`、MCP 原生 `mcpServers` 传 Token、`memory_docs.version` 与复合 `changes_json`、活跃死循环护栏与文档残留清理。

> **v5.2 务实开发版修订说明**：在 v5.1 完整架构的基础上，按**"先尽快跑通、不强绑重依赖、保留以后上云灵活性"**的原则做了 4 项精简与调整：
> 1. **直连 CLI，不强绑 herdr-core**：Hub 直接通过 `spawn + stdio`（非 PTY 干净管道）与 Claude Code / Codex / pi / agy 通信（与 T3 Code 等现代 ACP 架构一致），**读 CLI 不走 herdr-core**，因此不存在"hc 不支持非 TTY"的问题。herdr-core 仅作为可选的"网页/手机黑框终端"组件（§2.4）。
> 2. **Local-first 默认，但保留上云插座**：业务层只认 `ExecutorTransport` 接口，默认插 `LocalTransport`；未来若将 Hub 部署上云，只需换插 `SshTransport` 或极薄的远端 stdio 桥（或 hc），业务代码零重写（§2.4、§2.6）。
> 3. **强安全项后置为可选加固（§12）**：现阶段目标是"先能 work"，暂不强制逐次 Passkey、`sandbox-exec`/`bwrap` 沙箱、防外部篡改拦截与复杂命令黑名单；只保留低成本的防误操作底线（分端口、登录口令/会话、进程级 MCP Token）以及崩溃恢复必需的 `integration_tip_sha` 记录，并在 `spawn` 入口预留沙箱 wrapper 槽位（§2.3、§12）。
> 4. **worktree 与合并全面复用 Worktrunk (`wt`)**：借鉴 Orca 的极简人工合并思路，用开源 CLI **Worktrunk (`wt`)** 全面接管 worktree 创建、CoW 拷贝、`.config/wt.toml` 钩子、合并与清理，`nudge-prepare` 退化为极薄封装，降低自研 git 脚本出错风险（§5）。

**v5 修订说明**：本版在 v4 基础上完成一轮架构评审（逻辑自洽性 + 可优化性），并根据"执行机 99% 常开、可接受整机离线时系统不可用"这一前提，将默认部署形态从 **云端 Hub + 本地 BYOA** 调整为 **Local-first Hub（Hub 与 CLI、代码同机）**。正文中的 `〔R#〕` 标记指向附录 A 中对应的评审条目（问题、严重度、修复）。

v5 相对 v4 的主要变化：

1. **部署形态**：Hub 默认与代码、CLI 同机运行，手机经 Tailscale Serve 访问；云端 Hub 降级为可选形态（§2.6）。直接消除"源码/对话落云""跨 WAN 调 MCP""云端持有本机远程执行权限"三类问题〔R3e、R4〕。
2. **传输层抽象**：默认用 Hub 直接 spawn 子进程 + stdio（非 PTY）承载 ACP；herdr-core 变为可选适配器，并要求先通过 Phase 0 探针〔R4〕。
3. **补齐合并流程**：新增集成分支 / 集成 worktree、合并策略、冲突回退、`promote` 步骤；任务记录 `base_sha/head_sha`〔R1〕。
4. **重写插话门禁**：用逐消息 `delivery/absorbed_at` + `turns` 表取代"turn 开始水位线"，修复推进语义、Steer 冲突、Follow-up 泄漏、迟到 cancel〔R2〕。
5. **安全信任链重写**：删除 Funnel；审批接口与网络身份解耦（Passkey 二次确认）；Token 生命周期与吊销；"只读大脑"三层防线；Worker 权限策略与同机信任边界〔R3〕。
6. **会话轮换**：解决"冻结前缀 + 永久会话"导致新记忆永远到不了大脑的问题〔R5〕。
7. **状态机转移表 + 验收链路明确**：默认"人类先审、合并后再唤醒大脑"，去掉双环路〔R6〕。
8. **Schema 全面修订**：FTS5 rowid、唯一约束、USER.md 落点、`projects`/`turns`/`acp_events`/`permission_requests`/`mcp_sessions`/`audit_log` 等新表，Inbox 改为 SQL VIEW〔R7–R13〕。
9. **流程优化**：幂等 `nudge-prepare` 脚本、wake 合并、两段式删除顺序、跨 Bot 环检测、MCP 工具补全（10 个）〔R14–R22〕。
10. **Plannotator 复用加约束**：钉 commit、核对许可证、只 vendor 稳定组件〔R23〕。

> **v5.1 二次评审补丁**：在 v5 基础上又做了一轮逻辑自洽性审核，正文中以 `〔N#〕` 标记修订处，问题、严重度与修复详见**附录 D**。要点：① 集成分支从"按实例"改为"按项目（仓库）"，修复同仓多 Bot 互相看不到成果的问题；② squash 合并后 `git branch -d` 必然失败、`failed` 任务提前释放端口等流程 bug；③ 同 UID 下 Worker 可绕过 Passkey 直接改 DB / 改集成分支 ref，补 tip 校验与诚实边界；④ 记忆变更改为"尾部增量注入"，会话轮换只在上下文阈值时触发，保住 Prompt Cache；⑤ Outbox 缺 `in_flight` 状态、wake 遇到 busy/blocked 的语义、Inbox 终态条目永久堆积等若干缺口。

---

# **1. 设计目标与核心定位**

本方案旨在构建一套 **100% 白盒可控、零遥测、本机极速免费写代码 + 手机随时遥控** 的个人 AI 编码协作中枢（Agentic Development Environment, ADE）。

## **1.1 核心目标**

* **Local-first Hub + 手机遥控**：单进程 Hub 常驻在常开的执行机上，托管状态、记忆、任务账本、Skill 市场与 Web/PWA 控制台；Hub 直接拉起本机已登录的 CLI（agy、codex、opencode、pi），源码、对话流水、订阅密钥全部留在本机。手机通过 Tailscale 私网访问。执行机关机/休眠时系统整体不可用（已接受，建议关闭自动休眠并由系统服务自启）。
* **Local-first 默认 + 可插拔远端底座（`LocalTransport` 起步，Phase 3 上云换 `HcTransport`）**：Hub 通过 `ExecutorTransport` 接口统一调度，**Phase 1~2 默认使用 `LocalTransport`**（本机直连 `child_process.spawn` + 独立进程组 `-pid` 清理，零 `sshd`、零守护进程）；**Phase 3 上云时**换插基于 `herdr-core` (`hc`) 的 `HcTransport` 或 `SshTransport`（配合 Tailscale 穿透家用 NAT），上层业务代码零重写〔R4、V54-1〕。
* **全员清爽聊天体验 + 主从进度可视化（类 Orca / T3 Code）**：主 Agent 与每个 Subagent 各自独占一条独立的非 PTY stdio 管道（Phase 1 为本地 `spawn` 管道，Phase 3 上云为 `hc stream`）和 `channel_id`，网页端可直观看到主 Agent 派发了哪几个 Subagent、完成/进行/待审/暂停/失败状态，点击任意 Subagent 即进入其独立消息流、进度与 Diff 详情页（§8.4）。
* **防串味 + 不发胖的合体记忆**：SQLite 单一真相源，按 (bot_id, project_id) 硬隔离；三层渐进加载；16 KiB 上限自动归档提案；开场冻结保 Prompt Cache，**配会话轮换保证新记忆可达**〔R5〕；人类 /review 审批；毫秒级全文检索。
* **高可靠异步调度**：极简 SQLite 事务队列（`outbox_events` + 40 行租约轮询器）+ 大脑唤醒收件箱（`brain_inbox_events` 幂等聚合、精确快照消费）、原子认领、逐消息门禁的三档插话策略、Worktrunk 集成分支合并流程、跨 Bot 工单环检测〔R1、R2、V53-1、V54-4、V54-9〕。
* **Skill 零污染**：中心化市场 + 四层隔离；入库即锁 hash，挂载为只读拷贝〔R11〕。

## **1.2 Hub 核心定位速览**

一句话：**Hub 是"总控大脑、账本中心与唯一真相源"，只做轻状态的调度、鉴权与持久化，绝不亲自写业务代码或代替大模型推理。**

| 维度 | Hub 核心负责（控制面） | Hub 坚决不负责 |
| :---- | :---- | :---- |
| **交互入口** | Web/PWA 后端、WSS 实时推流、聊天历史与 Diff 审阅、Decision Inbox、移动端轻量推送 | 不把控制台暴露到公网 |
| **进程与远端执行** | 通过 `ExecutorTransport`（Phase 1 默认 `LocalTransport`，Phase 3 上云插拔 `HcTransport` / `SshTransport`）管理主/子 Agent 独立会话登记表与生命周期 | 不在 Phase 1 强绑 `0.1.x` 远端守护进程；上云后不自研远程机器注册与 SSH 连接池 |
| **AI 会话** | 解析 ACP JSON 流、组装冻结前缀、签发进程级 MCP Token、会话轮换 | 不自建 LLM 循环，不读取 CLI 订阅密钥 |
| **记忆与 Skill** | SQLite SSOT、ScopeResolver 强鉴权、/review 与审核流 | 不使用 FUSE |
| **多任务协作** | 项目级合并锁、状态账本、极简 `outbox_events` + `brain_inbox_events`、跨 Bot 工单 | 不自研底层 git worktree/squash/rebase 脚本（全面交给 `wt`）；不替人类做合并到主分支的最终决定（`promote` 需人类触发） |

---

# **2. 总体架构、安全信任链与职责边界**

## **2.1 拓扑（Local-first 默认起步 + Phase 3 可插拔 `herdr-core` 上云）〔V54-1〕**

```
  手机 / 其它设备浏览器
        │  tailnet（WireGuard 加密），仅 Tailscale Serve，禁用 Funnel
        ▼
┌──────────────────── Hub 控制面（Phase 1~2 同机；Phase 3 可迁云端 VPS）────────────────────┐
│  Hub（单进程，系统服务自启：macOS launchd / Linux systemd）                                │
│   ├─ SQLite WAL + FTS5（唯一真相源；Bun + Homebrew SQLite / Node + better-sqlite3）       │
│   ├─ ScopeResolver / Orchestrator / 记忆引擎 / Skill 市场 / Decision Inbox                │
│   ├─ Console Listener   127.0.0.1:PORT_UI   （经 tailscale serve）                        │
│   ├─ MCP Listener       127.0.0.1:PORT_MCP  （同机直连；上云绑 Tailscale 私网 IP）        │
│   └─ ExecutorTransport：Phase 1 默认 LocalTransport；Phase 3 上云换 HcTransport/Ssh       │
└───────────────────────────────────────┬───────────────────────────────────────────────────┘
                                        │ Phase 1~2：本地 spawn + 非 PTY stdio（独立进程组 -pid）
                                        │ Phase 3 上云：hc machine / hc stream --on <m> / hc exec
                                        │   • 传目录/Skill：tar | hc exec -i（不用 hc put）
                                        │   • 云端 MCP 回连：Tailscale 私网 IP 直连（不用 hc forward）
                                        │   • 预览远端服务 / 黑框终端：hc forward(-L) / hc run --bg
                                        ▼
┌──────────────────── 执行机（Phase 1 本机；Phase 3 可扩展至 1..N 台）──────────────────────┐
│   ├─ 主 Agent（只读 _brain_ro，独立非 PTY 管道 + 进程级 MCP Token）                       │
│   ├─ Subagent 1（独立 Worktree，独立非 PTY 管道，默认无 Token）                           │
│   ├─ Subagent 2..N（各自独占 Worktree 与独立非 PTY 管道）                                 │
│  代码仓库 / Worktrunk (`wt`) / 本机已登录的 CLI 订阅                                      │
└───────────────────────────────────────────────────────────────────────────────────────────┘
```

关键性质：

* **单机极简起步、平滑上云**：Phase 1~2 Hub 与 CLI 同机运行，默认 `LocalTransport`（零 `sshd`、零守护进程、零网络抖动）；Phase 3 若将 Hub 迁至云端 VPS，只需换插 `HcTransport` 或 `SshTransport`（配合 Tailscale 私网 IP 穿透家用 NAT），**上层业务代码零修改**。
* **网络抖动与离线**：Phase 1 Local-first 下执行机离线即系统不可用；Phase 3 多机/云端形态下启用 `paused_offline` 离线感知队列（§6.1）。
* **Hub 崩溃/重启**：由 launchd/systemd 拉起；启动后执行**6 步对账**（§6.3）：先清理僵尸运行态（`turns`/`permission_requests`/`bot_instances='busy'`），核对并自愈各项目 `_brain_ro` 目录，再结合 `wt list --format=json`（Schema 2）与 `integration_tip_sha` 核对 `tasks` 与合并状态，按 `cli_session_id` 续接或标记失败。

## **2.2 数据流向与密级〔R3e〕**

| 数据 | 存放位置 | 说明 |
| :---- | :---- | :---- |
| 源码、Worktree、`.env` | 执行机本地 | 不出机 |
| 对话流水（含工具输出、代码片段）、Diff、任务账本、记忆 | 执行机 SQLite | Local-first 下不出机；**统一入库管道先脱敏再落库**（见 §4.3） |
| 发往 LLM 的内容 | CLI → 模型供应商 | 由 CLI 自身行为决定，Hub 不介入 |
| 手机端查看 | tailnet 端到端加密传输 | 浏览器内存中呈现，Hub 不向第三方转发 |
| 云端可选形态 | 对话/Diff 会落云端库 | 见 §2.6：必须显式承认"源码片段落云"并做分级 |

> 澄清（回应 v4 评审）：CLI 在本机读代码并给出结论，这件事本身不出机。v4 的问题在于 **Hub 在云端**——ACP 流（含工具输出、被读取的文件片段、diff）要经 Hub 解析、落库、推给网页，于是片段会随之落到云端库。v5 把 Hub 放回本机，这个问题自然消失。

## **2.3 基础隔离与信任边界（v5.2：默认轻量，强加固见 §12）〔R3〕**

**威胁模型**：默认阶段仅运行自己信任的本地仓库，目标是**先跑通主链路**。因此拆成两层：**① 默认启用的低成本底线**（防止误操作和身份串味，几乎无开发/使用摩擦）；**② 可选的安全加固开关**（§12，在要跑不可信仓库或把 Hub 放上云端时按需打开）。

### 默认启用（低成本工程底线）

* **S1 控制台不暴露公网**：仅 `tailscale serve`（tailnet 内可达），**不使用 Funnel**〔R3a〕。
* **S2 分端口 + 基础登录会话**：
  * Console（`PORT_UI`）与 MCP（`PORT_MCP`）**分端口、分监听**；MCP 绝不暴露到公网（同机绑 `127.0.0.1`；Phase 3 Hub 上云时，**直接绑定云端 Hub 的 Tailscale 私网 IP `100.x.x.x:PORT_MCP` 供执行机经 WireGuard 私网直连**，不使用 `hc forward`〔V54-1〕）。
  * 控制台读写接口使用**应用层登录会话**（Phase 1 简单口令/Session Cookie 即可，并校验 Origin/CSRF；**逐次 Passkey 二次确认移至 §12**）〔R3b、N12〕。
* **S3 进程级 MCP Token 与吊销〔R3c、V53-13、V54-8〕**：
  * Hub 每次拉起主 Agent，在 `mcp_sessions` 登记 `nonce`，签发绑定 `(instance_id, role='brain', nonce)` 的 Token；TTL = 进程生命周期，退出/续接换新 nonce，旧 nonce 吊销。
  * **Token 传递（彻底零落盘）**：
    1. **首选**：通过 **ACP 原生 `session/new` / `session/load` 的 `mcpServers` 参数经 `stdin` 注入 HTTP URL 与 `Authorization: Bearer` Header**（需握手响应 `agentCapabilities.mcpCapabilities.http === true`）——零磁盘残留、不进 `ps eww`；
    2. **通用零落盘降级〔V54-8〕**：若目标 CLI 不支持 ACP HTTP `mcpServers`，改用所有 ACP CLI 必支持的 **`stdio` 型 `mcpServers`**，命令指向 Hub 自带的约 15 行极薄转发脚本（如 `bun nudge-mcp-bridge.ts`），Token 通过 `mcpServers[0].env = [{ name: "NUDGE_MCP_TOKEN", value: token }]` 经 `stdin` JSON 内存注入——**无需写 `0600` 临时文件，彻底避免全局配置文件覆盖污染**。
  * ScopeResolver 仅从 Token 提取身份，不信任模型传参；Subagent 默认不注入 Token，长文档走 `.ade/context/` 只读导出。
* **S4 主 Agent 默认只读（轻量版）〔V53-3〕**：
  * 开启 CLI 原生只读/plan 模式 + ACP 权限回调拒绝文件写/破坏性工具 + 专用只读 worktree `_brain_ro`（detached HEAD 指向集成分支）；
  * **不对 `_brain_ro` 执行 `chmod -R a-w`**（否则会阻断 Hub 自身的 `git reset --hard` 快进同步；同 UID 下 `chmod` 也防不住恶意脚本）。改为每次快进同步前检查 `git status --porcelain`，若意外变脏则写入 `audit_log` 告警并 `git reset --hard && git clean -fd`；开启 §12 OS 沙箱后由内核仅对 Brain 子进程只读挂载 `_brain_ro`，Hub 自身保持正常写权限。
  * 细粒度的"参数级命令黑名单"拦截（`rg --pre`、`fd -x`、`git --output` 等）移至 §12。
* **S5 Worker 工作目录隔离**：每个任务独占独立 worktree，`.nudge/` 写入 `.git/info/exclude`；`git push` / 删除他人 worktree 等明显高危动作默认在 ACP 权限回调里弹进 Inbox 让人点一下。**`sandbox-exec`/`bwrap` 系统级沙箱移至 §12**（`spawn` 入口预留可选 `wrapper` 槽位，零返工）。
* **S6 本机备份**：SQLite 定时 `VACUUM INTO` 到本机/局域网备份目录〔R13〕。

> **以下强安全项已移至 §12（可选加固，Phase 1 不阻塞开发）**：逐次/分级 Passkey 二次确认、Cloudflare Access 备选与 RP ID 说明、同 UID 防外部篡改拦截（注：`integration_tip_sha` 持续记录属于 §6.3 崩溃恢复核心机制，Phase 1 保留）、参数级命令黑名单、`sandbox-exec`/`bwrap` 沙箱与 `.git/objects` 细粒度规则、Litestream 客户端加密。

## **2.4 传输层抽象：`ExecutorTransport` 接口（Phase 1 默认 `LocalTransport`，Phase 3 上云 `HcTransport`）〔R4、V53-17、V54-1〕**

**核心结论（v5.4 实证修正）**：经核查 `herdrdev/herdr-core`（当前 `v0.1.x`）真实 CLI 契约，发现 3 处与 v5.3 假设直接冲突：`hc stream` 强制要求 `--on <MACHINE>`（同机也需自连 `sshd` 多跳）、`hc put <terminal> <file>` 仅支持往已存在的 `hc run` PTY 终端旁传单文件（不支持 `nudge-prepare` 无终端递归传目录与 `sha256` 校验）、`hc forward <machine> <local:remote>` 仅为正向转发（类 `ssh -L`，无法把云端 Hub MCP 反向暴露给执行机）；且强杀本地客户端存在远端孤儿进程隐患（上游 Issue #137）。

因此回归最务实的分层策略：**Phase 1~2 默认使用 `LocalTransport`**（零 `sshd`、零守护进程、零额外版本风险）；业务层仅认极薄的 `ExecutorTransport` 接口，**Phase 3 上云管理多台远端执行机时，再按修正后的契约实现并切换 `HcTransport`（`herdr-core`）或 `SshTransport`**。

```ts
interface ExecutorTransport {
  // Phase 1~2 默认实现 LocalTransport；Phase 3 上云插拔 HcTransport / SshTransport
  spawn(machine: string, spec: {cwd, argv, env, mode: 'stdio', wrapper?: string[]}): Promise<RuntimeHandle>; // Local: spawn(detached:true)；Hc: hc stream --on <m>
  send(h: RuntimeHandle, line: string): Promise<void>;
  onEvent(h: RuntimeHandle, cb: (ev: {seq: number, stream: 'stdout' | 'stderr', line: string}) => void): void;
  onExit(h: RuntimeHandle, cb: (ev: {code: number | null, signal: string | null}) => void): void;
  kill(h: RuntimeHandle, signal?: string): Promise<void>; // Local: kill(-pid) 整树清理
  exec(machine: string, argv: string[], opts?): Promise<{code, stdout, stderr}>; // Local: spawn；Hc: hc exec --on <m>
  put(machine: string, localPath: string, remotePath: string, sha256?: string): Promise<void>; // Local: fs.cp；Hc: tar -czf - | hc exec -i --on <m>（不用 hc put）
  forward?(machine: string, spec: {localPort: number, remotePort: number}): Promise<void>; // 仅用于正向映射远端开发预览端口（ssh -L / hc forward）
}
```

* **默认实现 `LocalTransport`（Phase 1~2，约 150 行）**：
  * 直接 `child_process.spawn`（设置独立进程组 `detached: true`，`kill` 时发 `-pid` 确保整棵子进程树无孤儿残留）；
  * 非 PTY 纯净 `stdin/stdout/stderr` 字节流，每个主/子 Agent 各自独占一条管道并映射为独立 `channel_id`（详见 §8.4）；
  * `put` 直接用本地文件实拷贝并校验 `sha256`。
* **Phase 3 上云适配器 `HcTransport`（基于 `herdr-core`）**：
  * **机器注册与巡检**：`hc machine add/ls/status`（配合 Tailscale 穿透家用 NAT）；
  * **非 PTY 独立流**：`hc stream --on <machine> --cwd <cwd> <argv>...`（须钉死已验证版本，并防范强杀孤儿进程问题）；
  * **目录分发修正**：弃用 `hc put`，统一走 **`tar -czf - ... | hc exec -i --on <m> --cwd <remotePath> tar -xzf -`** 并在同次 `exec` 校验 sha256；
  * **端口转发修正**：`hc forward` 仅用于将执行机开发预览端口正向映射到访问端；云端 MCP 回连走 Tailscale 私网 IP 直连（§2.3 S2）；
  * **严禁绕过 Hub 派活**：彻底禁用 `herdr-core` 自带 agent 编排命令；
  * **可选黑框调试终端**：按需调用 `hc run --bg --on <machine>` + `hc attach`（Local-first 下可用 `node-pty` / Bun Terminal API）。

## **2.5 职责边界：复用与自研**

| 层次 / 能力 | 直接复用（按阶段启用） | 自研（聚焦上层白盒掌控） |
| :---- | :---- | :---- |
| **执行与远端网络** | **Phase 1~2**：原生 `spawn` + Tailscale 私网；**Phase 3 上云**：**`herdr-core` (`hc`)**（`hc machine`/`hc stream`/`hc exec`/`hc forward`/`hc run --bg`）或 OpenSSH ControlMaster | 极薄 `ExecutorTransport` 接口 + `LocalTransport`（~150 行）；Phase 3 按需写 `HcTransport` |
| **大模型循环与订阅** | 本机已登录的 ACP CLI（Phase 1 打透 1~2 家） | 统一 ACP 解析器 + CLI 方言适配层 |
| **全文检索** | SQLite FTS5（trigram；锁定 Bun + Homebrew SQLite 或 Node 24 + `better-sqlite3`〔V54-6〕） | 记忆引擎（SSOT、ScopeResolver、冻结前缀、会话轮换、/review） |
| **Worktree 与合并** | **Worktrunk (`wt`)**（全面接管：建/切/CoW `.worktreeinclude`/`.config/wt.toml` hooks/自动 commit/rebase/squash 合并/清理/JSON Schema 2）、uv/pnpm 缓存 | 极薄 `nudge-prepare`（仅补 `.env`/`.nudge/`/端口池）+ `WORKTRUNK_CONFIG_PATH` 隔离 + 项目级合并锁与 DB 账本 |
| **多 Bot 协同与队列** | 零外部队列库（v5.4 砍掉 `kvet/queuert`〔V54-7〕） | §9.1 极简 `outbox_events` + 40 行 `BEGIN IMMEDIATE` 轮询器 + `brain_inbox_events` 聚合唤醒 + 逐消息门禁 + 工单环检测 |
| **Skill 市场** | SKILL.md 社区规范 | 入库即锁 hash、实例级绑定、只读拷贝挂载 |
| **前端与 Inbox** | **`shadcn/ui`** + Tailwind + **`vercel/ai-elements`**（依赖 `@ai-sdk/react` `UIMessage` + `streamdown`）+ **Plannotator** 稳定 Diff/批注组件（钉 commit）；按需 **`xterm.js`**；交互参考 **`yetone/cumora`**、**`humanlayer`** / **`langchain-ai/agent-inbox`** 4 动作审批门与 **`vibe-kanban` / Orca / T3**（Phase 1~2 砍掉 `AG-UI`/`A2UI`〔V54-7〕） | 主从会话树（§8.4）+ 30 行 WS→`UIMessage` 投影 + 3 个固定 `shadcn/ui` 交互卡 + SQL VIEW (`inbox_items`) + PWA + 轻量推送钩子 |

## **2.6 Hub 上云部署形态（Phase 3 可选演进路线）**

Phase 1~2 在本机同机运行稳定后，**Phase 3 可按需将 Hub 部署至云端 VPS**（实现执行机休眠/断网时手机照常看历史、留任务、管多台电脑）。借助 `ExecutorTransport` 接口，上云无需重写业务代码，只需切换适配器并完成以下配置：

* **网络与 MCP 回连**：执行机与云端 Hub 加入同一 Tailscale 私网，云端通过 `hc machine add`（或 `SshTransport`）注册各台执行机；**云端 MCP Listener 绑定云端 Tailscale 私网 IP `100.x.x.x:PORT_MCP` 供执行机经 WireGuard 私网直连**（绝不暴露公网，亦不使用 `hc forward` 反向回连〔V54-1〕）；文件/Skill 分发走 `tar | hc exec -i`；
* **数据密级书面确认**：对话流水、工具输出、Diff 会落云端 SQLite，启用统一前置脱敏（§4.3），按需只存摘要或客户端加密备份；
* **安全加固**：云端对执行机拥有的远程执行权限视为最高风险资产，上云前按需开启 **§12 可选安全加固**（分级 Passkey、沙箱、防篡改校验）；
* **离线感知**：启用 `outbox_events` 的 `paused_offline` 与 `target_machine_id`（§6.1），执行机离线时任务排队暂停、上线心跳恢复后自动派发。

---

# **3. 核心实体：角色与项目实例分离**

## **3.1 BotProfile、BotInstance 与 Project**

* **Project（项目，新增 `projects` 表）**：`project_id` 不再悬空，作为 `bot_instances` 与 `memory_docs` 的外键〔R9〕。**v5.1：仓库级属性上移到 Project〔N1〕**——`machine_id`、`repo_path`、`base_branch`、`integration_branch`、`integration_tip_sha`、`_brain_ro` worktree 都是"一个仓库一份"的东西（v5.3 全面交由 `wt` 合并后不再需要常驻 `_integration` worktree〔V53-4〕；项目级扩展配置统一放 `.config/wt.toml` 与 `projects.config_json`〔V53-16〕）。v5 把它们放在 `bot_instances` 上，而 `UNIQUE(bot_id, project_id)` 又允许多个 Bot 共享同一项目，导致：① 同一项目两个实例可以指向不同的 `repo_path`（数据不一致）；② 每个实例各有集成分支，支付 Bot 合并的成果前端 Bot 永远看不到，跨 Bot 工单"A 修好了、唤醒 B"后 B 仍在旧代码上工作；③ 多条集成分支各自 `promote`，在 `main` 上互相冲突。
* **BotProfile（角色定义，主键 `bot_id`）**：跨项目不变的身份。**角色设定的唯一来源是 `memory_docs(kind='bot_card')`（BOT.md）**，不再在 `bot_profiles` 里保留 `role_prompt`，避免双源〔R9〕；默认推荐 Skill 存入 `bot_profile_skills`。
* **BotInstance（项目实例，主键 `instance_id`，`UNIQUE(bot_id, project_id)`）**：角色在某个项目上的分身，持有项目级记忆、Skill 覆盖、CLI 选择与主 Agent 运行态；仓库与分支信息一律从所属 Project 读取〔N1〕。

示例：

```json
{
  "project": {
    "project_id": "proj_shop",
    "machine_id": "my-mac",
    "repo_path": "/Users/me/code/shop-api",
    "base_branch": "origin/main",
    "integration_branch": "ade/proj_shop/integration"
  },
  "instance": {
    "instance_id": "inst_pay_shop",
    "bot_id": "bot_pay",
    "project_id": "proj_shop",
    "display_name": "支付架构师 @ 商城API",
    "brain_cli": "agy acp",
    "worker_cli": "codex-acp"
  }
}
```

* **主 Agent（只读大脑）**：读代码、查项目记忆、拆解需求、调用 MCP 派活、在 Subagent 合并后做**整合判断与后续拆解**、跨 Bot 求助。**合并前的验收由人类在 Inbox 完成**（v5 明确，去掉 v4 中"大脑验收 + 人类审阅"双环路造成的顺序歧义与重复 token 消耗）〔R6〕。
* **Subagent（写代码分身）**：由主 Agent 派发，独占 Worktree，完整读写与单测权限（受 §2.3 S5 约束）；不加载长期记忆。
* **整机离线**：Local-first 下执行机离线即系统不可用。多机扩展时，目标机离线的任务进入 `queued/paused_offline`，上线后由 Outbox 补发。

## **3.2 主从统一"前台登记表"与流式落库**

| 实体类型 | 聊天通道 ID | 运行句柄 `runtime_id` | 工作目录 | 永久会话存档号 |
| :---- | :---- | :---- | :---- | :---- |
| **主 Agent** | ch_inst_pay_shop | `local:<pid>`（Phase 3 上云为 `hc stream` 句柄） | `<repo_path>` 同级 `_brain_ro`（按项目共享，只读） | sess_brain_01 |
| **Subagent 1** | ch_task_01 | `local:<pid>`（Phase 3 上云为 `hc stream` 句柄） | 由 `wt list --format=json` 解析并落库 `worktree_path` | sess_a1b2 |

* **精准双向路由**：网页消息按 `channel_id` 查表找到 `runtime_id` 写入 stdio；运行时事件带 `runtime_id` 反查落库并推送。
* **流式推流与逻辑边界落库〔R10、V53-11、V53-12〕**：
  * **不再逐 token chunk 写 SQLite（v5.3 取消 `acp_events` 表）**：逐 chunk 落库既造成严重 WAL 写放大，又会导致未脱敏密钥分片滞留数据库与备份；断流/重启恢复依靠 `cli_session_id` 续接。
  * **流式 delta 内存直推 WSS**，在**逻辑边界**（消息/思考结束、工具调用状态变化、turn 结束，或每 2 秒快照）由 Hub 对重组后的完整内容执行一次脱敏，再落入 `messages`。
  * `messages` 增加单调递增的 **`rev` 修订号**（每次新增或 `tool_call` 原地 upsert 均在同一 `BEGIN IMMEDIATE` 事务内推进 `MAX(rev)+1`），手机浏览器从后台唤醒时按 `rev > last_seen_rev` 增量同步，确保不会漏掉工具卡片状态更新。如需原始 ACP 排错日志，按配置开关写入本地轮转 JSONL（不入 SSOT 库）。
* **进程重启自动续接〔V54-8〕**：进程死亡后，Hub 在原目录拉起新进程，传入原 `cli_session_id`（Adapter 层同时兼容 ACP `session/load` 与 CLI 启动参数 `--resume <cli_session_id>`，受握手 `agentCapabilities.loadSession` 门控）；并**吊销旧 nonce、签发新 nonce**。续接后可能存在悬空 tool call（CLI 相关），列入 Phase 0 实测。
* **双维度卡死与失控检测〔R14、N10、V53-6、V53-16、V54-5、V54-10〕**：
  * **静默卡死（watchdog）**：监控 `tasks.last_activity_at`，超阈值无事件则写 **`tasks.stall_alert_at = now()`**，通过 `inbox_items('task_stalled')` 告警进 Inbox（任务恢复活动或状态变更时自动清零 `stall_alert_at = NULL`），由人类决定 cancel 或续接。**仅排除**"正在等待 `permission_requests`"与"**无运行中 turn 的** `human_active`"（若 `human_active` 中 Agent 正在执行 turn 并卡死，照常告警）。
  * **活跃死循环护栏**：监控单任务累计运行时长（`max_task_duration`）与工具调用次数（`tasks.tool_call_count` 对比 `max_tool_calls`，可按项目在 `projects.config_json` 配置）。**计数口径**：仅在同一 `tool_call_id` 首次 `INSERT` 时 `+1`（后续 `in_progress/completed` upsert 不重复计数）；人类退回批注/`resume_task`/护栏续接时清零为 `0`。**超限动作**：必须主动发 `cancel_turn` 止血并将任务置为 **`paused_guardrail`**（保留 worktree 与 `cli_session_id`），在 `inbox_items('task_guardrail')` 呈现，由人类决定续接（重置配额）或取消，彻底防止 Worker 陷入死循环空烧额度。

---

# **4. 记忆系统（SQLite SSOT + Cumora 隔离 + Wanda 管家，零 FUSE）**

## **4.1 SQLite 为唯一真相源**

* 所有 Bot 全局记忆、项目记忆、专题、脱敏对话与审批提案以 SQLite 为 SSOT，写入走 ACID 事务并同步 FTS5。
* **磁盘 Markdown 是只读镜像**：每次 /review 落库后异步导出到 `~/.nudge/memory/`（可定时 Git 提交）。默认阶段由工作目录边界隔离，开启 **§12 OS 沙箱** 后由内核对 Worker/Brain 强制禁读。
* **USER.md 不再是文件特例**：作为 `memory_docs(scope='shared', kind='user_profile', bot_id=NULL)` 存库，**在控制台编辑**并带版本（`memory_doc_versions`），取消"本地编辑 + mtime 监听"以免破坏 SSOT〔R9〕。
* 记忆版本快照存 `memory_doc_versions`，取代磁盘 `backups/`。

导出镜像结构：

```
~/.nudge/memory/
├── shared/USER.md
└── bots/<bot_id>/
    ├── global/{BOT.md, MEMORY.md}                 # MEMORY 硬上限 16 KiB
    └── projects/<project_id>/{PROJECT_MEMORY.md, topics/, history/}
```

## **4.2 三段式供给 + 会话轮换〔R5〕**

* **开场冻结前缀〔V54-8〕**：会话第 1 轮，Hub 拼装 USER + BOT + MEMORY + PROJECT_MEMORY + active 专题索引 + 已绑定 Skill 摘要，作为静态前缀，轮内不改，吃满 Prompt Cache。记录 `brain_prefix_hash` 与 `brain_session_started_at`。**注意**：ACP `session/new` 无标准 `systemPrompt` 字段；Phase 0 优先实测目标 CLI 是否支持原生 `--append-system-prompt` 启动参数（既吃满原生 System Prompt Cache，又免疫首轮 `redirect` 打断导致丢失设定），不支持时才回退到首轮 `session/prompt` 头部拼装。
* **前缀总预算〔N15〕**：v5 只对 MEMORY 设了 16 KiB 上限，PROJECT_MEMORY、专题索引、Skill 摘要都没有上限，前缀仍会发胖。建议：PROJECT_MEMORY 同样 16 KiB 硬上限并走同一归档流程；前缀整体设预算（如 48 KiB），超预算时按"专题索引 → Skill 摘要"顺序截断为仅标题，并在 Inbox 提示。
* **HTTP MCP 按需查询**：`memory_read_topic`、`memory_search`、`skill_read`，由 ScopeResolver 按 Token 校验 (bot_id, project_id)。
* **Subagent 长文档**：Hub 在 worktree 的 `.ade/context/` 下导出**只读**文件（该目录已在 `.git/info/exclude`，任务结束清理），取代"只读 Token"〔R3c〕。
* **会话轮换（新增）**：前缀只在新会话生效，而会话又可"永久续接"，因此必须定义轮换，否则 /review 批准的新记忆、新绑定 Skill、新专题永远到不了运行中的大脑。
  * **v5.1/v5.3 优化：先"尾部增量注入"，再考虑轮换〔N7、V53-15〕**。Prompt Cache 是前缀匹配，**在对话尾部追加内容不会使缓存失效**；而轮换会丢掉全部对话上下文（只剩有损的交接摘要）并从零重建缓存。因此记忆/Skill 变更的默认动作改为：在大脑下一次收到 prompt（人类消息或 `brain_inbox_events` 唤醒）时，由 Hub 在 ACP `session/prompt` 文本前拼一段标准化的 `[Nudge System Update]` 块（diff 形式，并声明"以本条为准，覆盖开场前缀中的对应段落"；前端渲染时折叠展示，不污染人类对话气泡），并在该回合**正常 `end_turn` 后**更新 `brain_applied_state`（防回合中途 cancel 导致通告丢失却不再重发）。
  * **轮换触发条件（v5.1 收窄）**：
    1. **上下文阈值**：CLI 上报的 token 使用量超过配置比例（累计的变更通告也在此时自然合并进新前缀）；
    2. **累计变更过大**：尚未并入前缀的变更通告总量超过阈值（如 8 KiB）或发生 `archive_compact`（常驻层被重写），且大脑处于 `end_turn` 空闲；
    3. **手动**：控制台"新会话"按钮。
  
  轮换动作：先让当前会话生成一段**交接摘要**（写入 `messages`，kind=`system`），再以新前缀 + 交接摘要 + **Hub 由 DB 生成的客观状态快照**（未完成任务列表、未结工单、最近合并记录，不依赖模型总结的准确性）开新会话，更新 `brain_cli_session_id`。

## **4.3 写入防脏、16 KiB 闭环与中文检索**

* **提案式更新**：禁止 AI 私自改写核心记忆。后台拉起"无工具权限"的审查回合生成提案（`memory_proposals`，明确 global/project 落点），人类一键批准后原子落库、写版本快照。**审查回合在本机用 CLI 跑**（Local-first 下无"笔记本离线"问题）；触发条件由配置决定（新增 N 轮或空闲 M 分钟），额度消耗可在控制台查看〔R15〕。
* **提案并发保护与复合提案〔N9、V53-9〕**：`memory_docs` 维护显式 `version` 列（默认 1，每次更新自增）；`memory_proposals` 使用结构化 **`changes_json`** 数组承载单文件更新或 `archive_compact` 多文件复合提案（每项含 `target_scope`、`target_path`、`base_version`、`proposed_body`）。批准时在同一事务内逐项校验目标文档当前 `version == base_version`（新建为 `NULL`），任一项不匹配即整份提案置 `stale` 并基于新版本重新生成，**禁止直接覆盖**，彻底杜绝 lost update 与复合归档无法原子落库的问题。
* **16 KiB 触顶自动归档**：提案使常驻层（UTF-8 `byte_size`）超限时切换"压缩归档模式"，生成包含两条变更的 `archive_compact` 组合提案：低频细节下沉为新 topic，精简摘要回写常驻层。
* **统一脱敏入库管道〔R3e、N16、V53-11、V54-10〕**：原始流式事件在内存重组为完整 `message / thought / tool_call` 后，经**高置信度密钥前缀与赋值模式正则**脱敏再落入 `messages`（匹配 `sk-...`、`ghp_...`、`github_pat_...`、`AKIA...`、`xox[baprs]-...`、`Bearer <token>`、`-----BEGIN ... PRIVATE KEY-----`、`.env` 敏感键值），**取消盲目“熵值脱敏”**并显式白名单放行 40/64 位纯十六进制 Git SHA/Hash 与标准 UUID，避免把正常提交哈希打码。
  * **审阅以 git 为准**：脱敏会改写内容，代码中形似密钥的常量也可能被打码。Inbox 代码审阅与合并判断一律使用 Hub 现场执行的 `git diff base_sha..head_sha`，而不是聊天流里的 diff 卡片。
* **FTS5〔R7、V53-14〕**：外部内容表；`memory_docs` 使用显式 `INTEGER PRIMARY KEY`，避免 VACUUM 重排 rowid 导致索引错位；触发器仅在 `title/content` 变化时重建索引；严禁 `INSERT OR REPLACE`。trigram 分词对**任意语言长度 `< 3` 字符的查询词**（包括 2 字中文及 `DB`、`PR`、`UI`、`Go`、`ID`、`wt` 等英文短词）均不命中，统一由应用层 `LIKE` 兜底（始终 JOIN 并按 `bot_id/project_id` 过滤）。`memory_search` 覆盖 `active` 与 `sleeping` 全部专题（仅冻结前缀排除 `sleeping`）。

---

# **5. Worktree 编排、合并流程与人工插手保护（全面委托 Worktrunk `wt`）**

## **5.1 幂等 `nudge-prepare` 极薄封装（Worktrunk `wt` 全面接管）〔R14、V53-4、V53-16〕**

**核心原则（不重复造轮子）**：将最容易出错的整个 git worktree 与合并生命周期**全面交给成熟开源 Rust CLI [Worktrunk](https://github.com/max-sixty/worktrunk)（`wt`）接管**——包括创建、CoW 依赖拷贝、`.config/wt.toml` 钩子（`pre-start` 准备环境、`pre-merge` 跑测试检查、`pre-remove` 停开发服务）、未提交改动兜底（`wt step commit`）、rebase/squash 合并（`wt merge`）、清理 worktree 与分支（`wt remove`）以及结构化状态查询（`wt list --format=json`）。

* **项目级配置与自动化隔离〔V53-16、V54-2〕**：
  * 依赖重建、`checks` 检查命令、开发服务起停钩子写在仓库标准 **`.config/wt.toml`** 中；**CoW 拷贝**通过仓库根目录 **`.worktreeinclude` 模式文件**配合 `.config/wt.toml` 的 **`[pre-start]` 钩子 `copy = "wt step copy-ignored"`** 实现（注意：`.config/wt.toml` 无 `cow_dirs` 字段，且绝不能放入异步后台执行的 `[post-start]`，否则 Subagent 启动会与拷贝 `node_modules` 并发撞车）；
  * **配置隔离（必做）**：Hub 调用所有 `wt` 命令时统一注入环境变量 **`WORKTRUNK_CONFIG_PATH=~/.nudge/wt-automation.toml`**（禁用 `[commit.generation]` 防止误触宿主机 LLM 提交信息生成或挂死等待 `/dev/tty`；固定 `[list] json-schema = 2` 与统一 `worktree-path` 模板）；
  * ADE 专属补充配置（如基线变化是否自动复审、活跃死循环阈值、未提交自动 commit 策略）存入 `projects.config_json`；
  * **工作目录（`cwd`）约定**：`wt step commit / rebase` 在 `task.worktree_path` 下执行；`wt switch -c / wt merge --branch / wt remove / wt list` 在 `project.repo_path` 下执行。
  * **Phase 0 实测 4 条必守自动化参数（`wt v0.85.1`）**：① `wt switch -c` 必加 `--no-cd`（防未装 shell integration 时弹交互提示）；② `wt list --format=json`（Schema 2）工作树路径字段为 **`items[].worktree.path`**（非 `items[].path`）；③ `wt remove` 必加 **`--foreground`**（默认后台删除，否则 Hub 无法在返回时确认删除完成并安全释放端口）；④ Hub 调所有 `wt` 子命令必关闭 stdin（`stdin: 'ignore'` / `</dev/null`，防 `step commit`/`merge` 弹 LLM 提交信息配置询问）。
* **`nudge-prepare` 退化为 4 步极薄封装**：只做 `wt` 不管的 3 件事（`.env` 补拷贝、`.nudge/` 只读挂载、`port_offset` 与 DB 账本）。内置 trap 回滚，每步写 `tasks.prep_step`，崩溃后可从断点幂等重入。

> 若目标环境暂未安装 `wt` 或 Phase 0 验证发现不兼容边缘场景，可回退为纯 `git worktree` 薄封装，接口与 DB 结构完全不变。

分配 `port_offset` 时由 DB 保证 `UNIQUE(machine_id, port_offset)`（按 `resources_released_at IS NULL` 判定活跃）。

1. **建 Worktree 与准备依赖（交给 `wt`）**：执行 `wt switch -c task/<task_id>-<slug> --base <integration_branch> --yes`（由 `wt` 从集成分支当前 tip 切出分支、建 worktree 并同步执行 `.config/wt.toml` 的 `[pre-start]` `wt step copy-ignored` CoW 钩子）；从 **`wt list --format=json`**（Schema 2 信封对象 `{ repository, collected, items: [...] }`）按分支名解析真实 `path` 写入 `tasks.worktree_path`，并记录 `base_sha`。`slug` 由模型提供，须经清洗（仅 `[a-z0-9-]`，长度 ≤ 40，拒绝 `..` 与路径分隔符），且分支与路径均带 `task_id` 前缀保证物理唯一〔R17〕。
2. **安全实拷贝 `.env` 与补充忽略文件**（若未在 `.worktreeinclude` 中配置）：拦截 `..` 穿越、跳过已存在文件、实文件拷贝。
3. **挂载 Skill 与上下文到 `.nudge/`〔R11、V53-3〕**：Skill 包按 sha256 校验后**实拷贝到 `.ade/skills/`，仅对文件 `chmod a-w`（不锁目录权限，避免阻断后续 `wt remove` / `rm -rf`）**；上下文写入 `.ade/context/`。项目首次注册时**一次性**把 `.nudge/` 写入主仓库 `.git/info/exclude`（所有 worktree 共用，无并发竞态）。
4. **分配端口偏移 + 可选 ADE 钩子**：写入 `port_offset` 并注入 `NUDGE_MAIN_REPO/NUDGE_WORKTREE/NUDGE_BRANCH/NUDGE_PORT_OFFSET` 执行可选补充初始化脚本。

任意一步失败：脚本内逆向清理（`chmod -R u+w .nudge/ && rm -rf .nudge/` → **`wt remove -f -D <task_branch> --yes`**〔V54-2〕→ 释放端口），返回 `failed`。**Hub 重启时结合 `wt list --format=json` 对账所有 `preparing` 任务**，对仍存活的 worktree 做幂等补完，对已不可恢复者标记 `failed`。

## **5.2 人工插手保护〔R6、V53-6〕**

* 用户进入 Subagent 聊天窗指导时，`human_intervened=1`，任务单向进入 `human_active`；须待用户点击"确认完成"才转入 `waiting_review`。该状态在 Inbox 中仅在"无运行中 turn"时作为"待确认完成"出现，不与"Agent 正在干活"混淆。
* **防槽位饿死〔V53-6〕**：`human_active` 下若无运行中 turn 且空闲超过配置时长（如 10 分钟），Hub 自动休眠（结束）Worker 进程释放并发槽位，任务保持 `human_active`；用户再次发消息时按 `cli_session_id` 自动续接。

## **5.3 合并流程（Orca 极简策略 + `wt merge` 全面接管）〔R1、V53-4、V53-8、V53-10〕**

**务实原则**：参考 **Orca** 的多 worktree 工作流——不做自动排队合并，由人类在 Diff 面板里**一次点一个"批准合并"**，有冲突直接退回对应 Subagent 自己解。**所有 git 合并操作全部交给 `wt` 接管**，Hub 只管三件事：① 项目级串行合并锁；② SQLite 状态账本；③ 崩溃对账。

* **集成分支与 `_brain_ro` 初始化（去掉常驻 `_integration` worktree）〔N1、V53-4、V54-11〕**：每个 **Project** 维护一条本地分支 `integration_branch`（默认 `nudge/<project_id>/integration`），初始化自 `base_branch`，同项目所有 BotInstance 共享。**无需维护常驻 `_integration` worktree**（`wt merge <integration_branch>` 可直接 fast-forward 目标分支）；项目注册时 Hub 执行 `git worktree add --detach <brain_worktree_path> <integration_branch>` 初始化共享的 `_brain_ro`（启动对账时校验目录存活并自愈）。
* **Subagent `end_turn` 提交契约〔V53-8〕**：Subagent 结束一轮后，Hub 检查 `git status --porcelain`；若存在未提交改动，按 `projects.config_json` 策略执行 **`wt step commit --yes`**（自动归档为 checkpoint 提交）或自动退回一轮要求 Agent 自行整理提交，杜绝"写了代码但未 `git commit` 导致 `git diff base_sha..head_sha` 被判空"的实战乌龙。随后运行项目 `checks`（若有配置），通过后写 `head_sha` 转 `waiting_review` 并结束 Worker 进程。
* **合并串行化〔N4〕**：同一项目的合并必须持有**项目级合并锁**（DB 中 `projects.merge_lock_task_id` 原子抢占），防止两个"批准"并发改写 `integration_branch`。
* **批准合并（Inbox 点"批准"），v5.4 极简 6 步〔N4、V53-4、V53-10、V54-2〕**：
  1. 原子抢占 `projects.merge_lock_task_id`；*(若开启 §12 防篡改，校验 `git rev-parse <integration_branch> == projects.integration_tip_sha`)*。
  2. **基线漂移检查**：若 `tasks.base_sha != git rev-parse <integration_branch>`（审阅期间有别的任务先合并了），在任务 worktree 内调用 **`wt step rebase <integration_branch> --yes`**：
     * 冲突 → 置 `merge_conflict`，释放合并锁，**自动退回该 Subagent** 解冲突再提审；
     * 无冲突 → 更新 `base_sha`/`head_sha`；Phase 1a 默认回到 `waiting_review` 标注"基线已变化，请复审"（Phase 1b 可配置为重跑 checks 通过后自动继续；**去掉脆弱的 `patch-id` 判定**）。
  3. **委托 `wt merge` 执行合并**：调用 **`wt merge <integration_branch> --branch <task_branch> --yes --no-remove`**（按项目配置可选 `--no-squash`）。
     * **避免双跑测试锁阻塞〔V54-2〕**：当 `tasks.base_sha == actual_integration_tip` 且 `end_turn` 已通过项目 `checks` 时，传 **`--no-hooks`** 跳过重复的 `[pre-merge]` 测试，毫秒级完成 fast-forward；
     * **为何传 `--no-remove`**：仅推迟清理一步，让 Hub 先把 `merged_sha` 原子记入 SQLite 账本，再调 `wt remove -D` 释放目录和端口，确保任意时刻崩溃均可 100% 对账。
  4. **原子落账**：读取 `merged_sha = git rev-parse <integration_branch>`，**同一 SQLite 事务内**更新 `tasks(status='merged', merged_sha=...)`、`projects(integration_tip_sha=merged_sha, merge_lock_task_id=NULL)`，并写入 `brain_inbox_events(event_type='task_merged')`。
  5. **事件驱动同步大脑视图〔V54-11〕**：在 `_brain_ro` 中检查 `git status --porcelain`（若意外变脏记 `audit_log` 告警），然后 `git reset --hard <merged_sha> && git clean -fd` 快进到最新集成分支（遇共享 `_brain_ro` 的 `index.lock` 竞争时做退避重试，如 100ms × 5 次）。
  6. **执行 §5.4 清理**（调 `wt remove -D <task_branch> --yes` 并释放端口）。
* **上游同步 `sync_upstream`〔N2、V53-10〕**（人类触发或 `promote` PR 合并后触发）：
  * 支持无远端的纯本地仓库（`base_branch` 可为 `main` 或 `origin/main`）；有远端时先 `git fetch`；
  * **已全部 promote 判定**：PR squash 合并会产生全新提交 SHA，`is-ancestor` 必然为假；改为检测 **`git diff --quiet <integration_tip_sha> <base_branch>`**（内容树一致）或人类在 PR 合并后显式点击"PR 已合，重置集成分支" → 直接将 `integration_branch` 重置到最新 `base_branch`；
  * 否则：建临时 worktree 检出 `integration_branch` 并 `git merge <base_branch>`（有冲突则保留并进 Inbox 告警 `integration_alert` 由人类处理，合并后移除临时 worktree）；
  * 完成后更新 `integration_tip_sha`、快进 `_brain_ro`。
* **`promote`（人类触发）**：将集成分支推送/开 PR/快进到真实 `main`，是独立步骤（默认登录会话，生产化后可按 §12 开启逐次 Passkey）；Hub 不自动改动用户主分支。禁止直接 `update-ref` 改已检出的 `main`：默认路径为"push 集成分支 + 开 PR"；"本地快进"仅在主工作区干净时于主工作区内执行 `git merge --ff-only`。记录 `projects.last_promoted_sha`，promote 页面展示 `last_promoted_sha..tip` 的完整变更。
* `tasks` 记录 `base_sha`、`head_sha`、`merged_sha`，Diff 与"真实 diff 核验"均相对 `base_sha`；任何 rebase 都同步更新 `base_sha`。

## **5.4 基于 `wt remove` 的两段式安全清理〔R18、N5、N6、V53-3、V53-4、V54-2〕**

顺序：① Hub 先清理 `.nudge/`（`chmod -R u+w .nudge/ && rm -rf .nudge/`，防止只读权限或未跟踪文件阻塞清理）→ ② 按场景调用 `wt remove`（由 `wt` 自动执行 `.config/wt.toml` 的 `pre-remove` 停开发服务钩子；Unix 下建议附 `--reap` 自动清理残留后台进程）：
  * **已合入集成分支后清理**：调 **`wt remove -D <task_branch> --yes`**——因 `wt remove` 默认**仅对照仓库默认分支（`main`）**判断集成状态，未 `promote` 前不加 `-D` 会静默保留 `task/*` 分支造成泄漏；
  * **`cancelled` / `nudge-prepare` 失败回滚 / 人类丢弃 `failed` 现场**：调 **`wt remove -f -D <task_branch> --yes`**——`--yes` 仅跳过钩子确认，不含 `-f`（丢弃未提交改动）与 `-D`（强删未合并分支），必须显式携带，防止脏工作区阻塞步骤 ③ 导致端口永久锁死；
→ ③ `wt remove` 成功后回收 `port_offset`（置 `tasks.resources_released_at = now()`）。

* **`failed` 任务若人类选择保留 worktree 供排查**，则暂不调用 `wt remove`、也不置 `resources_released_at`，防止端口被新任务抢占〔N6〕；待人类点击丢弃或以 `prepare` 模式重试前再执行 `-f -D` 清理。

---

# **6. 可靠调度内核、开源队列选型与跨 Bot 工单**

## **6.1 防错乱原语（拆分"极简作业队列"与"大脑唤醒收件箱"）〔V53-1、V54-4、V54-7〕**

> **v5.4 组件收口**：
> * **为什么不再引入 `kvet/queuert`**：`kvet/queuert` 本身是低星早期项目，长期维护风险高；且拆分出 `brain_inbox_events` 后，单进程 Hub 仅剩 5 种简单一次性内部动作，还需联动 `paused_offline`、`target_machine_id` 与 `inbox_items` SQL VIEW 死信展示。直接复用 §9.1 已有的极简 `outbox_events` 表 + 约 40 行 `BEGIN IMMEDIATE` 租约轮询器，比适配低星第三方工作流库的独立表结构更稳、更白盒、零升级风险。

因此本系统将异步可靠调度拆为**两个职责单一、零黑魔法的原语**：

1. **极简可靠作业队列（§9.1 `outbox_events` 表 + 40 行 `BEGIN IMMEDIATE` 轮询器）**：
   * 仅承载一次性动作：`spawn_task | resolve_ticket | cancel_turn | deliver_message | teardown_task`。
   * 与业务表更新在**同一 SQLite 事务内入队**；具备 `idempotency_key` 全局唯一、指数退避 `next_retry_at`、消费租约（`in_flight` + `lease_until`）与死信告警（`failed` 进 Inbox）。
   * 彻底删除 `coalesce_key` 与 `ux_outbox_coalesce`——普通作业不需要合并，零约束冲突。
   * **离线感知（仅 Phase 3 多机扩展）**：目标机离线 → `paused_offline`，不消耗重试；上线心跳到达后唤醒。Local-first 单机下不启用。
2. **大脑唤醒收件箱（`brain_inbox_events` 表，精确快照消费）〔R15、N8、V53-1、V54-3、V54-4〕**：
   * **写入（同事务、永久幂等）**：凡任务进入 `merged / failed / cancelled`（非大脑自行发起的取消）或工单 `assigned / resolved / cancelled / timed_out`，在同一 SQLite 事务内向 `brain_inbox_events` 执行 `INSERT OR IGNORE`（每条事件独立一行，`idempotency_key` 永久唯一，绝不丢幂等键）。
   * **消费（双重状态门控 + 精确快照 + 防吞新事件）**：
     * **双重门控〔V54-4〕**：仅当 **`bot_instances.status = 'idle' AND NOT EXISTS (SELECT 1 FROM turns WHERE channel_id = brain_channel_id AND status = 'running')`** 时才触发投递；`busy` 或旧 turn 未收尾时静默等待 `end_turn` 自动触发复查；`blocked_on_ticket` 时不拉取普通事件，待解挂回 `idle` 后**自然将结单结果与期间积累的完工事件一次性打包投递**。
     * **去抖防风暴**：普通事件（`urgent = 0`）采用 5~10 秒去抖窗口（以最早未消费事件的 `created_at` 计算等待上限，避免持续来事件导致饥饿）；工单事件（`urgent = 1`）零去抖立即投递。
     * **精确快照消费（严禁按 `instance_id` 全表置位）〔V54-3〕**：发起唤醒 `session/prompt` 前，先精确记录本次查出的 `delivered_ids[]` 并写入 `claimed_turn_id = turn_id`（组装为结构化汇总 prompt 喂给大脑）；待该唤醒回合正常 `end_turn` 时**仅执行 `UPDATE brain_inbox_events SET consumed_at = ? WHERE id IN (...精确快照...)`**（绝不能按 `instance_id` 清空，否则会吞掉大脑思考期间新到达的完工/工单事件！）。若回合中途崩溃或被 `redirect` 打断，未置 `consumed_at` 的事件自动保留重投；且**每次 `end_turn` 落库后必须立即再触发一次 `scheduleBrainInboxCheck(instance_id)`**，排空推理期间新入队的事件。
3. **原子认领（Atomic Claim）与槽位口径〔N11、V53-6、V53-8〕**：
   * 单条 SQL 认领 `queued` 任务，并在**同一事务内**校验机器并发槽位（`machines.max_slots` 对比当前活跃 Worker 数），避免超额。
   * **槽位口径**：占槽 = **正在消耗计算/进程资源的活跃 Worker**，即 `status IN ('preparing', 'running', 'merging')` **或** `status = 'human_active' AND runtime_id IS NOT NULL`（已休眠释放进程的 `human_active`、`waiting_review`、`merge_conflict` 均不占槽，防止用户忘记点"确认完成"饿死整机）。大脑进程不计入 Worker 槽位，另设 `max_brains`。
   * **多入口重排队区分**：`tasks` 新增 `resume_mode ('prepare' | 'resume')` 与 `pending_prompt`——新建或清理后重试的任务走 `prepare`（进 `preparing` 调 `nudge-prepare`）；`waiting_review` 退回批注或 `merge_conflict` 解冲突在槽满排队时写入 `resume_mode='resume'` 与 `pending_prompt`，抢到槽位后直接跳 `running`、按 `cli_session_id` 续接并喂入 `pending_prompt`（无须重跑 `nudge-prepare`）。
   * **Worker 生命周期**：进入 `waiting_review` 后默认结束 Worker 进程（置 `runtime_id = NULL`）释资源，退回时按 `cli_session_id` 续接。
4. **三档插话策略 + 逐消息门禁（v5.3 修正 `redirect` 竞态）〔R2、N17、V53-2〕**

### 6.1.1 数据模型

* `turns(turn_id, channel_id, status, started_at, ended_at)`：一次 CLI 推理回合。
* `messages` 增加：`turn_id`（发送时所处回合）、`delivery`（`steer | queued | redirect | n/a`）、`absorbed_at`（模型已"看到"该消息的时间）。
* `cancel_turn` 事件的 payload 必须含 `turn_id`；执行时若当前回合 ≠ `turn_id` 则**空操作**，避免迟到的 cancel 误杀下一轮。

### 6.1.2 人类消息的三档投递

| 用户操作 | `delivery` | 行为 |
| :---- | :---- | :---- |
| **默认插话** | `steer` | **主 Agent（大脑）统一走“排队 + `delivery='steer'`（`absorbed_at IS NULL`）”〔V54-9〕**：因大脑所有副作用 100% 经过 Hub MCP，一旦调用写工具即被 §6.1.3 门禁精准拦截并附原话吸收，完全免除原生 `_session/steering` 缓冲入队即确认导致的漏拦/双重注入竞态，全 CLI 通吃。**仅无 MCP 写门禁的 Subagent** 在 CLI 支持时可按需调用 `_session/steering` 或 pi steer（不支持则自动降级排队并提示） |
| **显式「排队」按钮** | `queued` | 不打扰本轮，`end_turn` 后作为下一轮 prompt 送入；**不参与门禁**（用户明确要求不打扰） |
| **显式「立即打断」按钮** | `redirect` | 经队列发 `cancel_turn(turn_id)`，CLI 确认中止后再作为新一轮 prompt 送入（送入时置 `absorbed_at`） |

### 6.1.3 MCP 写操作门禁

适用于 `delegate_task / resume_task / cancel_task / request_help / resolve_help`。**门禁检查与写工具数据库落盘必须在同一个 `BEGIN IMMEDIATE` 事务内执行**（同时串行化 LLM 同回合并行发起的多个写工具调用）。校验顺序：

1. 实例状态：`blocked_on_ticket` 时拒绝新的 `delegate_task / request_help`（防止模型挂起后继续行动）。
2. **优先检查 `redirect`〔V53-2〕**：查本通道是否存在 `sender_role='human' AND delivery='redirect' AND absorbed_at IS NULL` 的消息。
   * 若存在 → **仅拒绝工具调用**（返回 Tool Error："当前回合正在被用户打断，请停止本次操作"），**绝不置 `absorbed_at`、绝不丢弃待投递队列中的该消息**——确保 `cancel_turn` 生效后，用户的打断指令完整进入新回合，不会凭空蒸发。
3. **再检查 `steer`**：查本通道是否存在 `sender_role='human' AND delivery='steer' AND absorbed_at IS NULL` 的消息。
   * 若存在 → **拒绝**，向 CLI 返回 Tool Error，附这些消息的**完整原文**（仅超长时截断并注明）〔N17〕；**同时将它们置 `absorbed_at=now()`**（模型已通过 Tool Error 看到），并通知投递层**丢弃仍在排队中的同一条消息**，避免下一轮重复送入。
4. 模型据此调整决策后再次调用，门禁自然放行——不会出现"同一回合永远被拒"。

不再使用"turn 开始水位线"。`read_cursors` 仅用于 UI 未读提示。`queued` 与 `redirect` 消息在实际作为新一轮 prompt 送入时置 `absorbed_at`，保证该字段对所有人类消息语义一致。

## **6.2 跨 Bot 异步工单（防死锁 + 统一超时语义）〔V53-7〕**

* **流程〔V54-4〕**：B 调 `request_help(target_instance, …, blocking=true)` → 写 `tickets(status='open')`、建工单通道、写 `brain_inbox_events(to_instance, event_type='ticket_assigned', urgent=1)` → B 的当前 turn 以 Tool Result 告知"工单已建，请结束本轮" → 实例置 `blocked_on_ticket`（**所有常规 `end_turn` 回落必须加 CAS 条件 `UPDATE bot_instances SET status = 'idle' WHERE instance_id = ? AND status = 'busy'`，防止 1~3 秒后本轮 `end_turn` 把 `blocked_on_ticket` 覆盖回 `idle`**）→ A 的大脑被唤醒消费该工单事件时，将工单置为 **`in_progress`** → A 经自己的 Subagent 修复、人类在 Inbox 审过 Diff 并合并后，A 调 `resolve_help`（校验工单为 `open/in_progress`，`result` 中应包含 `merged_sha`）→ 事务内更新工单 `resolved`、解挂 B 回 `idle` 并写 `brain_inbox_events(from_instance, event_type='ticket_resolved', urgent=1)` → **遵守 §6.1 双重门控（`status='idle'` 且无 running turn）唤醒 B**（若 B 的旧 turn 尚未结束，待其 `end_turn` 后自动触发，避免重入 ACP 报错）。
* **修复如何到达 B〔N1〕**：同项目时，A 的修复合入项目共享的集成分支，B 后续切出的任务自然包含它；B 仍在进行的任务在合并时按 §5.3 步骤 2 rebase。跨项目时（如 SDK 仓库与业务仓库），修复对 B 不可见，结单结果只是"信息"，是否需要 `promote` + 升级依赖由 B 自行拆任务。
* **被阻塞实例收到工单**：A 若自己正 `blocked_on_ticket`，按 §6.1.3 第 1 条不能 `delegate_task`，因此指向 A 的新工单只能等待 A 解挂。这不是死锁（环检测已保证），但会拉长链路，需在工单页显示"目标方自身被阻塞"。
* **环检测（取代 v4 的"仅禁反向"）**：`blocking=1 AND status IN ('open','in_progress')` 的工单构成 wait-for 图（`from_instance → to_instance`）。`request_help` 在**同一 `BEGIN IMMEDIATE` 事务内**做 DFS 环检测，成环则拒绝并返回 Tool Error。这能挡住 B→A→C→B 之类的多跳环。
* **超时与人工干预（统一口径）〔V53-7〕**：
  * `timeout_at` 到期 → 同一事务内将工单置 `timed_out`、**自动将发起方从 `blocked_on_ticket` 解挂回 `idle`**、写入 `brain_inbox_events(event_type='ticket_timed_out', urgent=1)` 唤醒发起方（告知工单已超时，由其决定改道或汇报人类），同时在 Inbox 展示超时记录供人类知悉；
  * 超时前，人类可随时在工单页点击"取消工单并解挂"（工单置 `cancelled`，发起方回 `idle` 并唤醒）。
* **状态精简**：删除含义未定义的 `waiting_approval`；A 的修复审批本来就由 A 的 `tasks.waiting_review` 在 Inbox 呈现，不重复建模〔R6〕。
* 复用 `channels/messages/read_cursors`（已预留 `type='group'` 枚举）；**Bots 群聊与自由多 Bot 协作当前暂不支持，已标记为待版本稳定后的后续规划（Phase 4+，详见第 11 章）**。

## **6.3 Hub 启动对账（v5.3 补全 6 步闭环）〔N4、V53-5〕**

Hub 启动（含崩溃重启，所有直连子进程已退出）时按序执行：

1. **清理僵尸运行态（必做，防大脑/Inbox 永久锁死）〔V53-5〕**：
   * 将所有 `turns.status = 'running'` 置 `'cancelled'`（写入 `ended_at`）；
   * 将所有 `permission_requests.status = 'pending'` 置 `'expired'`（所属子进程已死，不可能再回复 ACP）；
   * 将所有 `bot_instances.status = 'busy'` 重置为 `'idle'`（**保留 `blocked_on_ticket`**），置空残留 `brain_runtime_id` 与任务 `runtime_id`。
2. **对账 `tasks`、`_brain_ro` 与合并状态（结合 `wt list --format=json` Schema 2）〔V54-2、V54-11〕**：
   * 校验各项目 `brain_worktree_path`（`_brain_ro`）存活，若目录丢失则 `git worktree add --detach` 自愈重建；
   * 扫描 `tasks.status IN ('preparing','running','cancelling','merging')`：
   * **`merging` 中断恢复〔V53-4、V54-2〕**：比对 `actual_tip = git rev-parse <integration_branch>` 与 `projects.integration_tip_sha`：
     * 相等（尚未合入）：若任务 worktree 残留 rebase 态则 `git rebase --abort`，**重新读取并写回 `head_sha = git rev-parse <task_branch>` 与 `base_sha = git merge-base <integration_branch> <task_branch>`**（防止 `wt merge` 在跑测试前已完成 squash/rebase 改写 SHA 导致审阅 Diff 悬空），再退回 `waiting_review`；
     * 不等（已前进）：因合并受独占锁 `projects.merge_lock_task_id` 保护，检查 `git diff --quiet <task_branch> <integration_branch>`——若内容树一致，确认是本任务 `wt merge` 已成功落盘、仅缺 DB 落账，补写 `merged_sha = actual_tip`、`integration_tip_sha = actual_tip`、置 `merged`、写 `brain_inbox_events` 并补完 §5.4 `wt remove -D --yes`；若树不一致（异常外部改动），写 `projects.integration_alert`（同步写 `integration_alert_at`）进 Inbox；
   * 释放所有残留的 `projects.merge_lock_task_id`；
   * `preparing` 任务比对 `wt list --format=json` 按 `prep_step` 续跑或回滚（`wt remove -f -D --yes`）；`running` 任务按 `cli_session_id` 续接或置 `failed`；`cancelling` 补完清理（`wt remove -f -D --yes`）置 `cancelled`。
3. **恢复作业队列**：扫描 `outbox_events` 中 `pending` 与 `lease_until` 已过期的 `in_flight` 任务重新调度。
4. **触发大脑收件箱扫描**：将 `brain_inbox_events` 中 `consumed_at IS NULL` 的残留 `claimed_turn_id` 清理并按双重门控与去抖策略重新安排投递。
5. **吊销遗留 MCP 会话**：将全部未吊销的 `mcp_sessions` 置 `revoked_at = now()`，后续拉起大脑时签发新 nonce。
6. **兜底告警**：将确实无法恢复的实体置 `failed` 并推 Inbox。

---

# **7. 中心化 Skill 市场与四层防污染隔离**

Skill 存于 `~/.nudge/skills_registry/{skill_id}/{version}/`（兼容 SKILL.md），支持本地自建与 Git URL（锁 Commit SHA）。

* **入库即锁 hash〔R11〕**：导入时立即计算整包 sha256 写入 `skills.content_hash`；审核页展示的就是该 hash 对应的内容，批准只改状态，**避免"审的与入库的不是同一份"（TOCTOU）**。
* **绑定校验**：`instance_skills` 与 `bot_profile_skills` 绑定时应用层校验目标 Skill 为 `approved`；Skill 被 `disabled` 时 ScopeResolver 在读取与挂载处拒绝（外键不级联）。

| 隔离层级 | v5 实现 |
| :---- | :---- |
| **1. 实例级与角色作用域** | `instance_skills`（继承 `bot_profile_skills` 默认，按项目增删），`scope`（brain/worker/both） |
| **2. 主 Agent 大脑** | 开局仅注入 brain/both 摘要，正文经 MCP `skill_read` 按需读取，ScopeResolver 校验绑定 |
| **3. Subagent 执行（保登录态红线）** | 严禁改写 HOME/XDG_CONFIG_HOME（会丢失 CLI 登录态）。优先用各 CLI 原生参数屏蔽全局扫描；仅把本次允许的 worker/both Skill **实拷贝放入 `.ade/skills/` 并仅对文件 `chmod a-w`（不锁目录权限）**。**Phase 0 实测；若某 CLI 无法屏蔽全局 Skill，则降级为"接受全局 Skill + 仅追加"，并在该 CLI 的 capabilities 中标注**（此前方案缺少该降级路径） |
| **4. 跨 Bot 与跨机** | 跨 Bot 绝不继承对方 Skill；多机时按 sha256 增量同步并在挂载时重新校验 |

---

# **8. 前端核心视图：Decision Inbox 与 Plannotator 复用**

## **8.1 Inbox 聚合模型（SQL VIEW + 开源审批门交互参考）〔R12、V53-1、V53-7〕**

> **开源设计参考（不重复造轮子）**：
> * **`humanlayer/humanlayer`**（Bun + TypeScript + Claude Code/OpenCode/Pi 控制面）：参考其**结构化审批门（Approval Gate）**抽象——高危/待审操作落库为不可变上下文卡片，经 Web/移动推送呈现给人类决策；
> * **`langchain-ai/agent-inbox`**：参考其极简统一的 **4 动作交互模型**（每张待办卡片统一收敛为 `Approve(批准) / Respond(带反馈退回) / Edit(改参数) / Ignore(知悉归档)`），大幅降低前端 UI 碎片化；
> * **`BloopAI/vibe-kanban`**：参考其“1 Task = 1 Worktree + Diff 审核门禁”的卡片流转体验；
> * 后端聚合层本质上是 ADE 自身核心业务表的只读视图（约 30 行 SQL VIEW `inbox_items` + `inbox_acks`），无需引入额外重框架。

v4 只覆盖 4 类待办，漏掉了最容易"静默腐烂"的几类，并缺少排序所需的 `waiting_since`。v5.3 用 VIEW `inbox_items`（定义见 §9.1）聚合：

| 待办类型 | 数据来源 | 人类操作 | 后端动作 |
| :---- | :---- | :---- | :---- |
| **代码审阅** | `tasks.status='waiting_review'` | 导读审阅、划词批注；批准或带批注退回 | 批准 → `wt merge` 合并（§5.3）+ `wt remove` 清理 + 写 `brain_inbox_events`；退回 → `resume_task` 喂回结构化批注 |
| **合并冲突** | `tasks.status='merge_conflict'` | 查看冲突、选择自动 rebase 或本地处理 | 退回 Subagent 解冲突 |
| **待确认完成** | `tasks.status='human_active'` 且当前无运行中的 turn | 点"确认完成" | 转 `waiting_review` |
| **权限请求** | `permission_requests.status='pending'` | 放行/拒绝（Worker 越界操作） | 回复 ACP `request_permission` |
| **失败与卡死** | `tasks.status='failed'` 且未确认；`stall_alert_at IS NOT NULL`（`task_stalled`）〔V54-5〕 | 重试/续接/取消/知悉 | 重试 = `failed → queued`（带 `attempt+1`）；续接 = `cli_session_id` 恢复；知悉 = 写 `inbox_acks` |
| **死循环暂停**〔V54-5〕 | `tasks.status='paused_guardrail'`（`task_guardrail`） | 查看耗时与调用数；续接/取消 | 续接 → 重置 `tool_call_count=0` 并按 `cli_session_id` 恢复；取消 → `wt remove -f -D --yes` |
| **死信** | `outbox_events.status='failed'` 且未确认 | 查看错误、重投/丢弃 | 重新入队 / 写 `inbox_acks` |
| **集成分支异常**（v5.1） | `projects.integration_alert IS NOT NULL`（`sync_upstream` 冲突、对账异常或 §12 防篡改拦截） | 查看异常提交，接受为新 tip 或回滚（不提供仅忽略按钮〔V54-12〕） | 更新 `integration_tip_sha` 或 reset，并清空告警 |
| **工单超时** | `tickets.status='timed_out'` 且未确认 | 查看超时上下文并知悉（发起方已自动解挂回 `idle`〔V53-7〕） | 写 `inbox_acks` |
| **记忆 /review** | `memory_proposals.status='pending'` | 核对多文件变更与 16 KiB 归档，批准/驳回 | 原子写入 `memory_docs`（校验 `version`、触发 FTS5）并导出镜像 |
| **Skill 审核** | `skills.status='pending_review'` | 审源码与 hash | 批准入库 |
| **机器离线**（多机） | `machines.status='offline'` | 知悉 | 写 `inbox_acks` |

所有修改类操作须过 §2.3 S2（默认登录会话；按需启用 §12 Passkey）并写 `audit_log`。

> **终态条目堆积〔N10〕**：v5 的 VIEW 按 `status='failed'` 取数，而 `failed` 是终态，失败任务与死信会**永久**留在 Inbox，几周后 Inbox 就失去信号价值。v5.1 新增 `inbox_acks(item_type, ref_id)` 表，人类"知悉"后写入，VIEW 以 `NOT EXISTS` 过滤；同理适用于工单超时与机器离线。另外 v5 中的 `human_active AND human_intervened=1` 条件冗余（`human_active` 必然 `human_intervened=1`），且会把"人正在对话、Agent 正在干活"的任务也放进待办；改为只有该任务通道没有 `running` 的 turn 时才出现。

## **8.2 Plannotator 复用清单（加约束）〔R23〕**

仓库 [backnotprop/plannotator](https://github.com/backnotprop/plannotator) 与本系统技术栈同构（Bun + TypeScript + React）。复用前必须：

1. **钉死 commit/tag** 并存档该版本的 LICENSE 文件。当前主仓库为 Apache-2.0 / MIT 双协议（任选其一），但网上流传的早期快照/fork 可能是 BSL 1.1，**许可证随版本变化**，不可想当然。
2. **逐路径核对**：下表中的路径（`packages/review-editor/`、`packages/inbox/`、Guided Reviews 文档路径等）在钉定 commit 上逐一确认存在后再动手。
3. **项目迭代很快**（周级发版，Inbox 仍在 preview 阶段），"直接照抄"会形成 fork 漂移。策略：**只 vendor 稳定的 Diff 渲染与批注组件，通过自写 adapter 对接 Hub API/WSS**；Inbox 列表与导航参考 Plannotator、`langchain-ai/agent-inbox` 与 `humanlayer` 的交互，**列表本身自己写**（数据模型与 §8.1 不同）。
4. **移动端体积**：其 Inbox 历史上单次加载脚本体积很大，PWA 在手机上需做代码分割并实测首屏。

| 仓库模块 | 策略 | 用途 |
| :---- | :---- | :---- |
| `packages/review-editor/` | 复用（钉 commit） | Diff 渲染、行级/划词批注 → 结构化反馈喂给 `resume_task` |
| `packages/ui/`、`packages/editor/`、`@plannotator/markdown-editor` | 复用（钉 commit 逐路径核对） | Markdown 渲染、评审视图状态层与 CodeMirror 6 批注编辑器；服务 Plan 审阅、记忆提案对比、Skill 源码审核〔V54-13〕 |
| Guided Reviews（解析器与 UI） | 复用 | 章节化导读；叠加 Hub 拉取的真实 git diff 核验防漏报 |
| `packages/inbox/` | 仅参考交互/快捷键 | 列表自写，数据源接 `inbox_items` |
| `packages/server/git.ts` | 参考 | Diff 收集的边界处理 |
| 各 CLI Hook/Plugin、后端 `inbox*`、分享/外链集成 | **不抄** | 后端与通信层由 Hub 统一掌控 |

## **8.3 移动端轻量推送通知钩子（v5.3 新增）〔V53-16〕**

手机遥控场景下，Subagent 常运行 5~20 分钟后才停在 `permission_requests` 或 `waiting_review`，用户不可能持续亮屏守着 Inbox。Hub 预留一个约 20 行代码的异步推送钩子：当 `inbox_items` 新增高优先级条目（`permission`、`review`、`merge_conflict`、`integration_alert`、`task_failed`、活跃死循环告警）时，异步触发可配置的外部轻量通知渠道（**ntfy / Bark / Telegram Bot / Web Push** 任选其一），消息正文只放任务标题、类型与深链 URL（不携带代码片段与敏感数据）。

## **8.4 主从会话树与 Subagent 独立进度视图（类 Orca / T3 Code）〔V53-17、V54-1〕**

* **底层物理隔离（零串流）**：主 Agent 与每一个 Subagent **各自独占**：
  * **1 条独立的非 PTY 管道**（Phase 1~2 为 `LocalTransport` 独立 `spawn` 管道；Phase 3 上云为 `hc stream --on <machine> <cli>`），对应各自独立的 `runtime_id`；
  * **1 个独立的 `channel_id`**（主 Agent 为 `ch_inst_<id>`，Subagent 为 `ch_task_<id>`）与独立的 `cli_session_id`；
  * **1 条独立的 WSS 订阅主题**（按 `channel_id` 推流与 `rev` 增量同步），消息、思考、工具卡片与人工插话**完全互不串台**。
* **网页端三层联动视图**：
  1. **主 Agent 聊天流内嵌「子任务派发卡片」**：每次主 Agent 调用 `delegate_task` 成功，即在主 Agent 聊天窗原位插入一张实时更新的状态卡片（显示 `slug`、目标机器、当前状态徽章、耗时/工具调用数），点击卡片直接跳转到该 Subagent 详情页。
  2. **侧边栏主从任务树（全局状态总览）**：按 `BotInstance（主 Agent）` 分组展开其名下全部 `tasks`，直观区分已完成（`merged`）、待审阅（`waiting_review`）、进行中（`running` / `preparing`）、人工接管（`human_active`）、暂停/冲突/失败（`paused_guardrail` / `merge_conflict` / `failed`）与排队中（`queued`），实时展示完成比例与未读红点。
  3. **Subagent 独立详情页**：点击任务树或派发卡片即进入该 Subagent 独占的完整聊天流（消息气泡、可折叠工具调用卡片、实时进度、`base_sha..head_sha` Diff 审阅面板）；用户可直接在此发指令介入（任务自动锁定 `human_active`，包括从 `waiting_review/merge_conflict/failed` 直接介入〔V54-11〕），或按需一键打开黑框调试终端（Phase 1b 可用 `node-pty`/Bun Terminal API，Phase 3 上云可用 `hc run --bg`）。

## **8.5 前端架构、开源组件栈与视觉交互规范〔V53-18、V54-7、V54-13〕**

整体策略：**“偷师 `yetone/cumora` 的外壳交互与手机端质感 ＋ 保留 ADE 的编码工作台内核与 `shadcn/ui` 技术栈”**，既漂亮大方、克制高级，又保持代码 100% 白盒可控。

### 8.5.1 开源组件栈

| 层级 | 选型 | 用途与说明 |
| :--- | :--- | :--- |
| **基础设计系统** | **React + TypeScript + Vite + Tailwind CSS + `shadcn/ui` + `lucide-react`** | 与 Plannotator 技术栈 100% 同构，明暗主题与设计变量统一，源码拷贝入库完全可控 |
| **AI 聊天与工具流** | **首选 `vercel/ai-elements`**（备选 `assistant-ui/assistant-ui`） | 按需拷贝源码（`Conversation` / `Message` / `PromptInput` / `ChainOfThought` / `Tool` / `CodeBlock`）。**注意〔V54-13〕**：`ai-elements` 强依赖 `@ai-sdk/react` / `ai` v5+ 的 `UIMessage`（`parts` 数组）类型与 `streamdown` 流式 Markdown 库（Tailwind 需配 `@source "../node_modules/streamdown/dist/*.js"`） |
| **Diff 审阅与批注** | **`backnotprop/plannotator`**（§8.2，钉 commit） | 复用 `packages/review-editor`、`packages/ui` 与独立的 `@plannotator/markdown-editor`（CodeMirror 6）及 Guided Reviews；Phase 1a 第 1 周可先用极简只读 unified diff + 文本框跑通状态机，第 2 周再嵌入 vendor 的 `review-editor` |
| **交互微件** | **`cmdk`**（`shadcn/ui` 自带）、**`vaul`**、**`sonner`** | 桌面 `⌘K` 命令面板瞬切主/子 Agent；手机底部半屏抽屉（审批/批注/权限）；轻量 Toast 提示 |
| **可选黑框调试终端** | **`xterm.js`（`@xterm/xterm`）** | Phase 1b 按需懒加载：Local-first 下对接 `node-pty` / Bun Terminal API；Phase 3 上云对接 `hc run --bg` |

### 8.5.2 前后端事件协议与结构化交互卡（砍掉 `AG-UI` 与 Phase 1~2 `A2UI`）〔V54-7〕

* **去中间层**：**不引入 `@ag-ui/client`**（避免 `ACP → Hub DB → AG-UI → UIMessage → ai-elements` 四重转换）。Hub WebSocket 只推送极简 JSON 事件（`message_upsert` / `message_delta` / `inbox_changed`），前端通过约 30 行纯函数 `toUIMessage()` 直接投影为 AI SDK 标准 `UIMessage`（`parts` 结构）喂给 `vercel/ai-elements`。
* **结构化交互卡（Phase 1~2 不用 `Google A2UI`）**：ADE 所需的 3 类卡片（需求澄清问卷卡、测试/重构对比报告卡、动态参数审批卡）结构高度固定，直接定义 `messages.kind/meta` + Zod Schema，用 3 个手写 `shadcn/ui` 卡片组件渲染（约 100 行代码），省去引入一整套协议渲染器的成本；待未来确实需要完全动态生成表单时再按需评估 `a2ui-project/a2ui`。

### 8.5.3 页面布局（桌面三栏 + 手机底栏）与 `yetone/cumora` 取舍

* **桌面端（三栏 + 右抽屉）**：
  1. **最左极窄 Icon Rail**：切换大模块（`Inbox` / 项目 / 记忆 / Skill / 执行机 / 设置）；
  2. **可拖拽宽度分组列表**：置顶卡片、可折叠主从任务树（§8.4）、实时状态圆点与红点计数；
  3. **中栏主舞台**：当前主 Agent 或 Subagent 的独立聊天流与输入框（默认改道 / 排队 / 立即打断）；
  4. **右侧按需抽屉**：懒加载 Plannotator Diff 审阅、任务进度明细、`xterm.js` 调试终端。
  * 辅助效率：全局 **`⌘K`** 命令面板 + macOS 风格即时生效设置页（支持 **`⌘F`** 检索）。
* **手机端 PWA（`< 768px`）**：参考 Cumora 的**悬浮液态玻璃底栏（Floating Liquid-Glass Tab Bar）**，固定 3 个 Tab——**`Inbox`（带红点）/ `会话` / `工作台`**（`promote`、记忆 `/review`、执行机在线状态），配合 `vaul` 底部抽屉、右滑返回与底部拇指热区 4 动作。后续若嫌 PWA 推送/手势不够爽，可像 Cumora 一样零重写套 **Capacitor** 打包原生 iOS/Android App。
* **对 `yetone/cumora` 的明确取舍**：
  * **借鉴**：极窄 Rail + 可拖宽折叠栏、手机悬浮毛玻璃底栏、中文排版节奏、Agent 实时状态感、`⌘K`/`⌘F` 设置体验、PWA→Capacitor 演进路径；
  * **不照搬**：手写原生 CSS Design Tokens（坚持 Tailwind + `shadcn/ui` 以无缝兼容 Plannotator）；通用团队 IM / 邮件收发 / 协作文档 / 日程 / Go FUSE / K8s。

### 8.5.4 视觉与性能 4 条铁律

1. **克制灰阶**：大面积中性灰阶（Tailwind `zinc` / `slate`），**仅把彩色留给状态圆点（绿/蓝/黄/红）与主确认按钮**；
2. **过程默认折叠，结果高亮**：思考链、读文件、跑命令默认折叠为单行胶囊（如 `▸ 读取 src/pay.ts · 0.2s`），绝不刷屏；
3. **字体与数字对齐**：正文用 `Inter` / 系统中文无衬线，代码/分支/SHA 用 `JetBrains Mono` / `Geist Mono`，耗时与计数启用 `tabular-nums`；
4. **首屏轻量化**：Plannotator（CodeMirror 6）与 `xterm.js` 全部做动态懒加载（lazy import），保证手机 4G/5G 秒开。

---

# **9. 统一数据模型（v5.4 完整 SQLite DDL）与 10 个 HTTP MCP 工具**

## **9.1 SQLite DDL（已在 SQLite 3.54.0 + FTS5 trigram 下实测建表与冒烟通过）**

> **v5.4 验证与运行时要点〔V54-5、V54-6、V54-12〕**：
> * **锁定单一后端运行时**：首选 **Bun + `bun:sqlite`**（macOS 启动必须在创建首个 `Database` 前调用 `Database.setCustomSQLite` 指向 Homebrew SQLite 动态库，并在启动时自检 `CREATE VIRTUAL TABLE temp.fts_probe USING fts5(x, tokenize='trigram')`）；备选 **Node 24 + `better-sqlite3`**；**排除官方二进制未编译 FTS5 的 Node `node:sqlite`**。
> * **连接级 PRAGMA**：`PRAGMA foreign_keys = ON`、`busy_timeout = 5000`、`synchronous = NORMAL` 不会持久化在库文件中，必须在 DB 连接工厂为**每一个新建连接**强制执行。
> * **部分唯一索引 Upsert**：更新 `tool_call` 状态时必须写全 **`ON CONFLICT(channel_id, tool_call_id) WHERE tool_call_id IS NOT NULL DO UPDATE SET ...`**，漏写 `WHERE` 会直接报 SQLite 语法错误。

```sql
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;     -- 连接级生效，DB 连接工厂须为每个新连接显式执行
PRAGMA busy_timeout = 5000;   -- 连接级生效

-- 1. 执行节点
CREATE TABLE machines (
    machine_id    TEXT PRIMARY KEY,
    transport     TEXT NOT NULL DEFAULT 'local' CHECK (transport IN ('local', 'hc', 'ssh')), -- v5.4〔V54-1〕：Phase 1~2 默认 local，Phase 3 上云按需切换 hc/ssh
    status        TEXT NOT NULL CHECK (status IN ('online', 'offline')),
    max_slots     INTEGER NOT NULL DEFAULT 3,      -- Worker 并发槽位，认领时同事务校验（口径见 §6.1）
    max_brains    INTEGER NOT NULL DEFAULT 4,      -- v5.1〔N11〕：大脑进程单独计数
    capabilities  TEXT NOT NULL,                   -- JSON: CLI 能力（steer/followup/cancel/mcpCapabilities.http/loadSession/appendSystemPrompt/skill 屏蔽/权限回调覆盖面）
    last_seen_at  INTEGER NOT NULL
);

-- 2. 项目、角色
CREATE TABLE projects (                            -- v5.1〔N1〕：仓库级属性上移；v5.3〔V53-4、V53-16〕：去掉 _integration worktree，补 config_json
    project_id               TEXT PRIMARY KEY,
    display_name             TEXT NOT NULL,
    machine_id               TEXT NOT NULL REFERENCES machines(machine_id),
    repo_path                TEXT NOT NULL,
    base_branch              TEXT NOT NULL DEFAULT 'origin/main',  -- 上游基线（支持纯本地 'main' 或远程跟踪 'origin/main'）
    integration_branch       TEXT NOT NULL,                        -- 本地集成分支，同项目所有实例共享（由 wt merge 快进）
    brain_worktree_path      TEXT,                                 -- _brain_ro，detached HEAD，同项目共享、只读（项目注册时创建、启动对账自愈）
    integration_tip_sha      TEXT,                                 -- Hub 认可的集成分支 tip（§6.3 崩溃恢复核心锚点；§12 开启后兼作防篡改校验）
    last_promoted_sha        TEXT,
    merge_lock_task_id       TEXT,                                 -- 项目级合并锁：UPDATE ... WHERE merge_lock_task_id IS NULL
    integration_alert        TEXT,                                 -- 对账异常 / sync_upstream 冲突 / §12 防篡改告警（非空进 Inbox，处理完置 NULL）
    integration_alert_at     INTEGER,
    config_json              TEXT NOT NULL DEFAULT '{}',           -- v5.3〔V53-16〕：.config/wt.toml 之外的 ADE 补充配置（死循环阈值、自动 commit 策略等）
    created_at               INTEGER NOT NULL,
    UNIQUE (machine_id, repo_path),
    CHECK (integration_alert IS NULL OR integration_alert_at IS NOT NULL) -- v5.4〔V54-12〕：防漏填时间戳生成 proj@0 被 inbox_acks 永久屏蔽
);

CREATE TABLE bot_profiles (                        -- 角色设定唯一来源：memory_docs(kind='bot_card')
    bot_id        TEXT PRIMARY KEY,
    display_name  TEXT NOT NULL,
    created_at    INTEGER NOT NULL
);

-- 3. 通道、Bot 项目实例、回合、消息
CREATE TABLE channels (
    channel_id    TEXT PRIMARY KEY,
    type          TEXT NOT NULL CHECK (type IN ('brain_chat', 'task_chat', 'ticket', 'group')),
    title         TEXT NOT NULL,
    status        TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed')),
    created_at    INTEGER NOT NULL
);

CREATE TABLE bot_instances (
    instance_id              TEXT PRIMARY KEY,
    bot_id                   TEXT NOT NULL REFERENCES bot_profiles(bot_id) ON DELETE CASCADE,
    project_id               TEXT NOT NULL REFERENCES projects(project_id),
    display_name             TEXT NOT NULL,
    brain_cli                TEXT NOT NULL,                            -- 仓库/分支/机器一律从 projects 读取〔N1〕
    worker_cli               TEXT NOT NULL,
    brain_channel_id         TEXT NOT NULL REFERENCES channels(channel_id),
    brain_runtime_id         TEXT,                                     -- HcTransport: hc stream 句柄/门牌号；LocalTransport: 'local:<pid>'
    brain_cli_session_id     TEXT,
    brain_prefix_hash        TEXT,                                     -- 当前会话冻结前缀的 hash
    brain_applied_state      TEXT,                                     -- v5.1〔N7〕：JSON，已通告到大脑的记忆/Skill 版本（end_turn 后更新）
    brain_session_started_at INTEGER,
    status                   TEXT NOT NULL DEFAULT 'idle' CHECK (status IN ('idle', 'busy', 'blocked_on_ticket')),
    created_at               INTEGER NOT NULL,
    UNIQUE (bot_id, project_id)
);

CREATE TABLE turns (
    turn_id       TEXT PRIMARY KEY,
    channel_id    TEXT NOT NULL REFERENCES channels(channel_id) ON DELETE CASCADE,
    status        TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'ended', 'cancelled')),
    started_at    INTEGER NOT NULL,
    ended_at      INTEGER
);

CREATE TABLE messages (                            -- 逻辑边界重组脱敏落库（v5.3 取消逐 chunk 落库 acp_events〔V53-11、V53-12〕）
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    channel_id    TEXT NOT NULL REFERENCES channels(channel_id) ON DELETE CASCADE,
    seq           INTEGER NOT NULL,                -- 通道内单调，BEGIN IMMEDIATE 事务内分配
    rev           INTEGER NOT NULL,                -- v5.3〔V53-12〕：每次插入或 tool_call upsert 均递增，供移动端断线增量同步
    turn_id       TEXT REFERENCES turns(turn_id) ON DELETE SET NULL, -- v5.4〔V54-12〕：防止删 turn 时触发外键阻断
    kind          TEXT NOT NULL DEFAULT 'text' CHECK (kind IN ('text', 'thought', 'tool_call', 'plan', 'diff', 'permission', 'system')),
    tool_call_id  TEXT,                            -- kind='tool_call' 时按此 upsert（须带 WHERE tool_call_id IS NOT NULL 谓词）并推进 rev
    sender_role   TEXT NOT NULL CHECK (sender_role IN ('human', 'brain', 'worker', 'system')),
    sender_id     TEXT NOT NULL,
    content       TEXT NOT NULL,                   -- 内存重组并脱敏后入库
    meta          TEXT,                            -- JSON：工具参数/结果摘要、diff 引用等
    delivery      TEXT NOT NULL DEFAULT 'n/a' CHECK (delivery IN ('steer', 'queued', 'redirect', 'n/a')),
    absorbed_at   INTEGER,                         -- 模型已"看到"该人类消息的时间（门禁依据）
    created_at    INTEGER NOT NULL,
    UNIQUE (channel_id, seq)
);
CREATE UNIQUE INDEX ux_messages_toolcall ON messages(channel_id, tool_call_id) WHERE tool_call_id IS NOT NULL;
CREATE INDEX ix_messages_gate ON messages(channel_id, sender_role, delivery) WHERE absorbed_at IS NULL;
CREATE INDEX ix_messages_channel_rev ON messages(channel_id, rev);

CREATE TABLE read_cursors (
    channel_id    TEXT NOT NULL REFERENCES channels(channel_id) ON DELETE CASCADE,
    reader_id     TEXT NOT NULL,
    last_read_seq INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (channel_id, reader_id)
);

-- 5. 子任务（Subagent 前台登记表）
CREATE TABLE tasks (
    task_id               TEXT PRIMARY KEY,
    instance_id           TEXT NOT NULL REFERENCES bot_instances(instance_id) ON DELETE CASCADE,
    channel_id            TEXT NOT NULL REFERENCES channels(channel_id),
    machine_id            TEXT NOT NULL REFERENCES machines(machine_id),  -- 冗余自 projects.machine_id，用于端口唯一索引
    slug                  TEXT NOT NULL CHECK (slug GLOB '[a-z0-9]*' AND slug NOT GLOB '*[^a-z0-9-]*' AND length(slug) <= 40),
    branch_name           TEXT NOT NULL UNIQUE,        -- 'task/<task_id>-<slug>'，task_id 前缀已保证物理唯一
    worktree_path         TEXT,
    base_sha              TEXT,                        -- 切出时集成分支 tip，Diff 的稳定锚点；任何 rebase 后同步更新
    head_sha              TEXT,
    merged_sha            TEXT,                        -- v5.1〔N5〕：合并产生的集成分支提交，对账依据
    attempt               INTEGER NOT NULL DEFAULT 1,  -- v5.1：failed → queued 重试计数
    port_offset           INTEGER,
    resources_released_at INTEGER,                     -- v5.1〔N6〕：wt remove 成功后写位，端口唯一性以此为准
    runtime_id            TEXT,                        -- NULL 表示 Worker 进程当前未运行（如 waiting_review 或休眠的 human_active）
    cli_session_id        TEXT,
    human_intervened      INTEGER NOT NULL DEFAULT 0,
    resume_mode           TEXT NOT NULL DEFAULT 'prepare' CHECK (resume_mode IN ('prepare', 'resume')), -- v5.3〔V53-8〕：queued 被认领后走新建还是续接
    pending_prompt        TEXT,                        -- v5.3〔V53-8〕：槽满排队时暂存的退回批注或解冲突指令
    status                TEXT NOT NULL CHECK (status IN (
                              'queued', 'preparing', 'running', 'paused_offline', 'paused_guardrail',
                              'human_active', 'waiting_review', 'merging', 'merge_conflict',
                              'merged', 'cancelling', 'cancelled', 'failed'
                          )),
    prep_step             INTEGER NOT NULL DEFAULT 0,  -- nudge-prepare 断点
    brief                 TEXT NOT NULL,
    diff_summary          TEXT,
    checks_result         TEXT,                        -- JSON：测试/lint 结果
    error_message         TEXT,
    tool_call_count       INTEGER NOT NULL DEFAULT 0,  -- v5.3〔V53-16〕/v5.4〔V54-10〕：仅新 tool_call_id 首次 INSERT 时 +1；返工/续接清零
    stall_alert_at        INTEGER,                     -- v5.4〔V54-5〕：watchdog 静默卡死告警时间（恢复活动时置 NULL）
    last_activity_at      INTEGER,                     -- watchdog（静默卡死检测）
    status_changed_at     INTEGER NOT NULL,            -- Inbox 的 waiting_since
    created_at            INTEGER NOT NULL,
    updated_at            INTEGER NOT NULL
);
CREATE INDEX ix_tasks_instance_status ON tasks(instance_id, status);
CREATE UNIQUE INDEX ux_tasks_active_port ON tasks(machine_id, port_offset)
    WHERE port_offset IS NOT NULL AND resources_released_at IS NULL;

-- 6. 跨 Bot 工单
CREATE TABLE tickets (
    ticket_id         TEXT PRIMARY KEY,
    channel_id        TEXT NOT NULL REFERENCES channels(channel_id),
    from_instance_id  TEXT NOT NULL REFERENCES bot_instances(instance_id) ON DELETE CASCADE, -- v5.4〔V54-12〕：补齐级联
    to_instance_id    TEXT NOT NULL REFERENCES bot_instances(instance_id) ON DELETE CASCADE, -- v5.4〔V54-12〕：补齐级联
    blocking          INTEGER NOT NULL DEFAULT 1,
    title             TEXT NOT NULL,
    details           TEXT NOT NULL,
    result            TEXT,
    status            TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'in_progress', 'resolved', 'cancelled', 'timed_out')),
    timeout_at        INTEGER,
    created_at        INTEGER NOT NULL,
    updated_at        INTEGER NOT NULL,
    CHECK (from_instance_id <> to_instance_id)
);

-- 7. 极简可靠作业队列 + 大脑唤醒收件箱〔V53-1、V54-4、V54-7〕
CREATE TABLE outbox_events (
    event_id          INTEGER PRIMARY KEY AUTOINCREMENT,
    idempotency_key   TEXT NOT NULL UNIQUE,
    target_machine_id TEXT,                        -- 仅多机扩展使用
    event_type        TEXT NOT NULL CHECK (event_type IN ('spawn_task', 'resolve_ticket', 'cancel_turn', 'deliver_message', 'teardown_task')),
    payload           TEXT NOT NULL,               -- JSON（cancel_turn 必含 turn_id）
    status            TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'in_flight', 'paused_offline', 'delivered', 'failed')),
    lease_until       INTEGER,                     -- in_flight 租约，过期视为消费者崩溃
    retry_count       INTEGER NOT NULL DEFAULT 0,
    next_retry_at     INTEGER NOT NULL DEFAULT 0,
    last_error        TEXT,
    created_at        INTEGER NOT NULL,
    delivered_at      INTEGER
);
CREATE INDEX ix_outbox_pending ON outbox_events(status, next_retry_at) WHERE status IN ('pending', 'in_flight');

CREATE TABLE brain_inbox_events (                  -- v5.3〔V53-1〕/v5.4〔V54-3〕：精确快照消费，严禁按 instance_id 全表置位
    id                INTEGER PRIMARY KEY AUTOINCREMENT,
    instance_id       TEXT NOT NULL REFERENCES bot_instances(instance_id) ON DELETE CASCADE,
    idempotency_key   TEXT NOT NULL UNIQUE,
    event_type        TEXT NOT NULL CHECK (event_type IN (
                          'task_merged', 'task_failed', 'task_cancelled',
                          'ticket_assigned', 'ticket_resolved', 'ticket_cancelled', 'ticket_timed_out'
                      )),
    urgent            INTEGER NOT NULL DEFAULT 0,  -- 1 = 工单事件零去抖；0 = 完工事件 5~10s 去抖合并
    payload           TEXT NOT NULL,               -- JSON
    claimed_turn_id   TEXT REFERENCES turns(turn_id) ON DELETE SET NULL, -- v5.4〔V54-3〕：绑定投递本次快照的回合 ID
    created_at        INTEGER NOT NULL,
    consumed_at       INTEGER                      -- 仅对本次投递的精确 id 列表在正常 end_turn 时置位
);
CREATE INDEX ix_brain_inbox_pending ON brain_inbox_events(instance_id, created_at) WHERE consumed_at IS NULL;

-- 8. Worker 权限请求
CREATE TABLE permission_requests (
    request_id    TEXT PRIMARY KEY,
    channel_id    TEXT NOT NULL REFERENCES channels(channel_id),
    task_id       TEXT REFERENCES tasks(task_id) ON DELETE CASCADE,                 -- v5.4〔V54-12〕：补齐级联
    instance_id   TEXT NOT NULL REFERENCES bot_instances(instance_id) ON DELETE CASCADE, -- v5.4〔V54-12〕：补齐级联
    tool_name     TEXT NOT NULL,
    detail        TEXT NOT NULL,                   -- JSON
    status        TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'denied', 'expired')),
    expires_at    INTEGER,                         -- 超时自动 expired 并按拒绝回复 ACP（Hub 重启对账亦全部置 expired）
    created_at    INTEGER NOT NULL,
    decided_at    INTEGER
);

-- 9. MCP 会话（nonce 登记与吊销）与审计
CREATE TABLE mcp_sessions (
    nonce         TEXT PRIMARY KEY,
    instance_id   TEXT NOT NULL REFERENCES bot_instances(instance_id) ON DELETE CASCADE,
    role          TEXT NOT NULL CHECK (role IN ('brain')),
    runtime_id    TEXT,
    issued_at     INTEGER NOT NULL,
    revoked_at    INTEGER                          -- 进程退出/续接/Hub 重启对账时置位
);

CREATE TABLE audit_log (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    actor         TEXT NOT NULL,                   -- 'human:<user_or_passkey_id>' / 'brain:<instance_id>' / 'hub'
    action        TEXT NOT NULL,
    ref_type      TEXT,
    ref_id        TEXT,
    detail        TEXT,
    created_at    INTEGER NOT NULL
);

-- 10. Skill 市场
CREATE TABLE skills (
    skill_id      TEXT NOT NULL,
    version       TEXT NOT NULL,
    name          TEXT NOT NULL,
    description   TEXT NOT NULL,
    source_type   TEXT NOT NULL CHECK (source_type IN ('local', 'git')),
    source_url    TEXT,
    content_hash  TEXT NOT NULL,                   -- 导入时立即计算并锁定；审核展示的即此 hash 对应内容
    status        TEXT NOT NULL DEFAULT 'pending_review' CHECK (status IN ('pending_review', 'approved', 'disabled')),
    created_at    INTEGER NOT NULL,
    PRIMARY KEY (skill_id, version)
);

CREATE TABLE bot_profile_skills (
    bot_id        TEXT NOT NULL REFERENCES bot_profiles(bot_id) ON DELETE CASCADE,
    skill_id      TEXT NOT NULL,
    skill_version TEXT NOT NULL,
    scope         TEXT NOT NULL DEFAULT 'both' CHECK (scope IN ('brain', 'worker', 'both')),
    PRIMARY KEY (bot_id, skill_id),
    FOREIGN KEY (skill_id, skill_version) REFERENCES skills(skill_id, version)
);

CREATE TABLE instance_skills (
    instance_id   TEXT NOT NULL REFERENCES bot_instances(instance_id) ON DELETE CASCADE,
    skill_id      TEXT NOT NULL,
    skill_version TEXT NOT NULL,
    scope         TEXT NOT NULL DEFAULT 'both' CHECK (scope IN ('brain', 'worker', 'both')),
    enabled       INTEGER NOT NULL DEFAULT 1,
    PRIMARY KEY (instance_id, skill_id),
    FOREIGN KEY (skill_id, skill_version) REFERENCES skills(skill_id, version)
);

-- 11. 记忆 SSOT
CREATE TABLE memory_docs (
    id            INTEGER PRIMARY KEY,             -- 显式整数主键，避免 VACUUM 重排 rowid 导致 FTS5 外部内容索引错位
    doc_id        TEXT NOT NULL UNIQUE,
    bot_id        TEXT REFERENCES bot_profiles(bot_id) ON DELETE CASCADE,
    scope         TEXT NOT NULL CHECK (scope IN ('shared', 'global', 'project')),
    project_id    TEXT REFERENCES projects(project_id),
    kind          TEXT NOT NULL CHECK (kind IN ('user_profile', 'bot_card', 'memory', 'topic', 'history')),
    rel_path      TEXT NOT NULL,
    title         TEXT NOT NULL DEFAULT '',
    summary       TEXT NOT NULL DEFAULT '',
    status        TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'sleeping')),
    version       INTEGER NOT NULL DEFAULT 1,      -- v5.3〔V53-9〕：显式版本号，供提案批准乐观并发校验
    content       TEXT NOT NULL,
    byte_size     INTEGER NOT NULL,
    updated_at    INTEGER NOT NULL,
    CHECK (
        (scope = 'shared'  AND bot_id IS NULL     AND project_id IS NULL) OR
        (scope = 'global'  AND bot_id IS NOT NULL AND project_id IS NULL) OR
        (scope = 'project' AND bot_id IS NOT NULL AND project_id IS NOT NULL)
    )
);
CREATE UNIQUE INDEX ux_memory_path ON memory_docs(scope, COALESCE(bot_id, ''), COALESCE(project_id, ''), rel_path);

CREATE TABLE memory_doc_versions (                 -- 取代磁盘 backups/
    doc_id        TEXT NOT NULL REFERENCES memory_docs(doc_id) ON DELETE CASCADE,
    version       INTEGER NOT NULL,
    content       TEXT NOT NULL,
    proposal_id   TEXT,
    created_at    INTEGER NOT NULL,
    PRIMARY KEY (doc_id, version)
);

CREATE TABLE memory_proposals (                    -- v5.3〔V53-9〕：changes_json 原生支持单文件与 archive_compact 复合多文件提案
    proposal_id   TEXT PRIMARY KEY,
    instance_id   TEXT NOT NULL REFERENCES bot_instances(instance_id) ON DELETE CASCADE,
    action_type   TEXT NOT NULL CHECK (action_type IN ('update_memory', 'upsert_topic', 'archive_compact')),
    diff_preview  TEXT NOT NULL,
    changes_json  TEXT NOT NULL,                   -- JSON 数组：[{target_scope, target_path, base_version, proposed_body}, ...]
    status        TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'stale')),
    created_at    INTEGER NOT NULL,
    reviewed_at   INTEGER
);

CREATE VIRTUAL TABLE memory_fts USING fts5(
    title, content,
    content='memory_docs', content_rowid='id',
    tokenize='trigram'
);

CREATE TRIGGER memory_docs_ai AFTER INSERT ON memory_docs BEGIN
    INSERT INTO memory_fts(rowid, title, content) VALUES (new.id, new.title, new.content);
END;
CREATE TRIGGER memory_docs_ad AFTER DELETE ON memory_docs BEGIN
    INSERT INTO memory_fts(memory_fts, rowid, title, content) VALUES ('delete', old.id, old.title, old.content);
END;
CREATE TRIGGER memory_docs_au AFTER UPDATE OF title, content ON memory_docs BEGIN   -- 仅内容变化时重建索引
    INSERT INTO memory_fts(memory_fts, rowid, title, content) VALUES ('delete', old.id, old.title, old.content);
    INSERT INTO memory_fts(rowid, title, content) VALUES (new.id, new.title, new.content);
END;

-- 12. Decision Inbox：SQL VIEW + 确认表（终态条目"知悉"后不再展示）
CREATE TABLE inbox_acks (
    item_type     TEXT NOT NULL,
    ref_id        TEXT NOT NULL,
    acked_at      INTEGER NOT NULL,
    PRIMARY KEY (item_type, ref_id)
);

CREATE VIEW inbox_items AS
SELECT * FROM (
    SELECT 'review'         AS item_type, task_id AS ref_id, instance_id, status_changed_at AS waiting_since, 1 AS priority
        FROM tasks WHERE status = 'waiting_review'
    UNION ALL SELECT 'merge_conflict', task_id, instance_id, status_changed_at, 2
        FROM tasks WHERE status = 'merge_conflict'
    UNION ALL SELECT 'permission', request_id, instance_id, created_at, 2
        FROM permission_requests WHERE status = 'pending'
    UNION ALL SELECT 'human_confirm', t.task_id, t.instance_id, t.status_changed_at, 3
        FROM tasks t WHERE t.status = 'human_active'
         AND NOT EXISTS (SELECT 1 FROM turns u WHERE u.channel_id = t.channel_id AND u.status = 'running')
    UNION ALL SELECT 'task_stalled', task_id || '@' || stall_alert_at, instance_id, stall_alert_at, 2     -- v5.4〔V54-5〕：watchdog 静默卡死
        FROM tasks WHERE stall_alert_at IS NOT NULL AND status IN ('running', 'human_active')
    UNION ALL SELECT 'task_guardrail', task_id || '#' || attempt, instance_id, status_changed_at, 2          -- v5.4〔V54-5〕：活跃死循环已中止暂停
        FROM tasks WHERE status = 'paused_guardrail'
    UNION ALL SELECT 'task_failed', task_id || '#' || attempt, instance_id, status_changed_at, 3
        FROM tasks WHERE status = 'failed'
    UNION ALL SELECT 'dead_letter', CAST(event_id AS TEXT), NULL, created_at, 4
        FROM outbox_events WHERE status = 'failed'
    UNION ALL SELECT 'ticket_timeout', ticket_id, from_instance_id, updated_at, 4
        FROM tickets WHERE status = 'timed_out'
    UNION ALL SELECT 'memory_review', proposal_id, instance_id, created_at, 5
        FROM memory_proposals WHERE status = 'pending'
    UNION ALL SELECT 'skill_review', skill_id || '@' || version, NULL, created_at, 6
        FROM skills WHERE status = 'pending_review'
    UNION ALL SELECT 'machine_offline', machine_id || '@' || last_seen_at, NULL, last_seen_at, 7
        FROM machines WHERE status = 'offline'
    UNION ALL SELECT 'integration_alert', project_id || '@' || COALESCE(integration_alert_at, 0), NULL, COALESCE(integration_alert_at, created_at), 1
        FROM projects WHERE integration_alert IS NOT NULL
) i
WHERE NOT EXISTS (SELECT 1 FROM inbox_acks a WHERE a.item_type = i.item_type AND a.ref_id = i.ref_id);
```

## **9.2 暴露给主 Agent 的 10 个 HTTP MCP 工具**

所有调用必须携带进程级 Bearer Token；ScopeResolver 验签并查 `mcp_sessions` 未吊销后绑定 `(instance_id, bot_id, project_id)`，严禁模型传参伪造身份。**写操作统一在同一个 `BEGIN IMMEDIATE` 事务内过 §6.1.3 门禁与业务落盘（串行化同回合并行工具调用）。**

| 分组 | 工具名 | 核心参数 | 作用与守门 |
| :---- | :---- | :---- | :---- |
| 记忆 | `memory_read_topic` | topic_name | 读本项目 L2 专题全文 |
|  | `memory_search` | query, limit? | 隔离范围内 FTS5（trigram + `< 3` 字符 LIKE 兜底，覆盖 active/sleeping 专题） |
| 技能 | `skill_read` | skill_id, file_path? | 读本实例已绑定且 `approved` 的 Skill |
| 派活 | `delegate_task` | slug, brief, cli?, skills? | 门禁 + 并发槽位；slug 清洗；走 `nudge-prepare`；`skills` 必须是本实例 worker/both 绑定的子集、`cli` 必须在配置白名单内（模型不能借参数拓宽权限） |
|  | `resume_task` | task_id, feedback | 校验任务归属本实例；门禁；仅允许 `waiting_review / merge_conflict / paused_guardrail / failed` 状态（`human_active` 时拒绝，避免与人类指导抢方向）；执行时重置 `tool_call_count=0` |
|  | `get_task_result` | task_id | 状态、变更导读、相对 `base_sha` 的 diff 摘要 |
|  | **`list_tasks`（新增）** | status?, limit? | 列出本实例任务；大脑重启/轮换后找回 task_id |
|  | **`cancel_task`（新增）** | task_id, reason | 取消卡死/过时的 Subagent（走 `cancel_turn` + `teardown_task`）；门禁 |
| 协调 | `request_help` | target_instance, title, details, blocking? | 门禁 + 环检测；仅发起方（from）可调用 |
|  | `resolve_help` | ticket_id, result | 仅目标方（to）可调用；**校验 `status IN ('open','in_progress')`**；事务内解挂发起方并写 `brain_inbox_events(urgent=1)` 立即唤醒 |

Phase 1 只需派活组 5 个（`delegate_task / resume_task / get_task_result / list_tasks / cancel_task`）；记忆与技能组（3 个）在 Phase 2，协调组（2 个）在 Phase 3。

---

# **10. 状态机转移表（v5.3 完整闭环）〔R6、V53-4、V53-6、V53-8〕**

## **10.1 `tasks.status`**

| 当前状态 | 事件 / 条件 | 下一状态 | 备注 |
| :---- | :---- | :---- | :---- |
| `queued` | Atomic Claim 成功且 `resume_mode='prepare'` | `preparing` | 新任务或 worktree 已清理的重试任务 |
| `queued` | Atomic Claim 成功且 `resume_mode='resume'` | `human_active`（若 `human_intervened=1`）或 `running` | 槽满排队后恢复：按 `cli_session_id` 续接并喂入 `pending_prompt`〔V53-8、V54-11〕 |
| `queued` | 目标机离线（多机） | `paused_offline` | 上线后回到 `queued` |
| `preparing` | `nudge-prepare`（含 `wt switch -c`）成功 | `running` | 写 `base_sha`、`worktree_path` |
| `preparing` | 任一步失败 / 对账判定不可恢复 | `failed` | 已回滚；进 Inbox；写 `brain_inbox_events` |
| `running` | 人类进入聊天窗并发指令 | `human_active` | `human_intervened=1`；此后 Agent 继续干活，状态单向保持 `human_active` |
| `running` | Subagent `end_turn` 存在未提交改动〔V53-8〕 | `running` 或继续检查 | 按配置执行 `wt step commit --yes` 自动归档，或自动退回一轮要求 Agent 自检提交 |
| `running` | Subagent `end_turn` 且自动检查通过 | `waiting_review` | 写 `head_sha`、`diff_summary`、`checks_result`；结束 Worker 进程（`runtime_id=NULL`） |
| `running` | Subagent `end_turn` 但检查失败〔N20〕 | `running` | Hub 自动将失败输出作为下一轮 prompt 送回，最多 K 次；超过后仍转 `waiting_review` 并在卡片上醒目标注"检查未通过" |
| `running` | Subagent `end_turn` 且无任何提交/改动 | `waiting_review` | 以"空结果"展示，人类可退回或取消 |
| `running` / `human_active`（存在 running turn） | watchdog 静默卡死超时〔V53-6、V54-5〕 | 保持原状态 + 写 `stall_alert_at` 进 Inbox | 人类决定续接或取消；恢复吐字/状态变更时清零 `stall_alert_at` |
| `running` / `human_active` | 触发活跃死循环护栏（超 `max_tool_calls` 或 `max_task_duration`）〔V54-5〕 | 主动 `cancel_turn` → **`paused_guardrail`** | 保留 worktree 与 `cli_session_id` 止血；Inbox 展示 `task_guardrail` |
| `paused_guardrail` | 人类续接 / 大脑 `resume_task`〔V54-5〕 | `running`（槽满则 `queued`） | 清零 `tool_call_count=0` 给新一轮配额，按 `cli_session_id` 续接 |
| `human_active`（无 running turn） | 空闲超过配置时长（如 10 分钟）〔V53-6〕 | 保持 `human_active` | 休眠结束 Worker 进程（`runtime_id=NULL`）释放槽位；人类再发消息时续接 |
| `human_active`（无 running turn） | 人类点"确认完成" | `waiting_review` | 结束 Worker 进程；若有未提交改动先走 `end_turn` 提交契约 |
| `waiting_review` | 人类批准 | `merging` | 登录会话（可选 §12 Passkey）；写 audit；取 `projects.merge_lock_task_id` |
| `waiting_review` | 人类带批注退回 / 大脑 `resume_task` | `running`（槽满则 `queued`） | 重置 `tool_call_count=0`；槽满置 `resume_mode='resume'`、`pending_prompt=批注`；槽足直接续接 Worker |
| `waiting_review` / `merge_conflict` / `failed` | 人类在 Subagent 详情页直接发指令介入〔V54-11〕 | `human_active`（槽满则 `queued`） | `human_intervened=1`；槽足直接续接（`failed` 且已清理则走 `prepare`）；槽满排队认领时因 `human_intervened=1` 进 `human_active` |
| `merging` | 基线已变，`wt step rebase` 无冲突〔V53-4、V53-10〕 | `waiting_review`（或自动继续） | 更新 `base_sha/head_sha`；Phase 1a 默认回 `waiting_review` 标注"请复审"（Phase 1b 可配重跑 checks 绿灯继续） |
| `merging` | `wt merge --no-remove` 成功 | `merged` | 写 `merged_sha`、`integration_tip_sha`、释放合并锁；写 `brain_inbox_events`；快进 `_brain_ro`；清 `.nudge/` 并调 **`wt remove -D --yes`**〔V54-2〕释放端口 |
| `merging` | `wt step rebase` 冲突 | `merge_conflict` | 释放合并锁 |
| `merge_conflict` | 自动退回 Subagent rebase 解冲突 | `running`（槽满则 `queued`） | 槽满时置 `resume_mode='resume'`、`pending_prompt=冲突说明`；或人类本地处理后手动置位 |
| `failed` | 人类"重试"〔N20、V53-8、V54-2〕 | `queued` | `attempt+1`、`tool_call_count=0`；worktree 仍在则 `resume_mode='resume'`，否则先 `wt remove -f -D --yes` 再重置 `prep_step=0`、`resources_released_at=NULL`、`cli_session_id=NULL`、`resume_mode='prepare'` |
| 除 `merging` 外的任意非终态 | `cancel_task` / 人类取消〔V54-2〕 | `cancelling` → `cancelled` | `cancel_turn(turn_id)` + 清 `.nudge/` + **`wt remove -f -D --yes`**；`merging` 中不允许取消，须等合并结果落定 |

终态：`merged / cancelled`。`failed` 为**半终态**：不占槽位、不再自动推进，但允许人类重试。任何状态释放端口与 worktree 以 `resources_released_at` 为准，而不是以状态推断〔N6〕。

> **关于 `human_active`〔N20、V53-6〕**：单向保持到"确认完成"或取消；无运行中 turn 且空闲超阈值自动休眠 Worker 进程释放槽位，既保证人工插手不被误自动提审，又杜绝槽位饿死。

## **10.2 主链路时序（默认"人类先审"）**

`delegate_task` → `queued` → `preparing`（`wt switch -c`）→ `running` →（`end_turn` 未提交走 `wt step commit` + checks）→ `waiting_review` →（人类批准）→ `merging`（`wt merge --no-remove`）→ `merged` → 写 `brain_inbox_events`（5~10s 去抖合并）→ 清理（`wt remove`）→ **一次**合并唤醒大脑做整合判断/拆下一批任务。合并前不唤醒大脑，避免双环路与重复 token 消耗；但任务 `failed` 或被人类取消时同样写入 `brain_inbox_events` 唤醒大脑〔N8、V53-1〕。`brain_pre_review`（大脑预验收）作为 Phase 3 的可选开关，届时再增加状态与工具。

## **10.3 `tickets.status` 与 `bot_instances.status`〔V53-7〕**

* `tickets`：`open` →（目标方大脑消费 `ticket_assigned` 唤醒时）→ `in_progress` → `resolved`；任意非终态时刻人类可 `cancelled`；`timeout_at` 到期 → 自动置 `timed_out`、解挂发起方回 `idle` 并写 `brain_inbox_events(urgent=1)` 唤醒发起方（Inbox 展示超时告警供知悉）。
* `bot_instances`：`idle ⇄ busy`（**所有常规 `end_turn` 回落必须加 CAS 条件 `WHERE status = 'busy'`〔V54-4〕**）；`request_help(blocking=1)` → `blocked_on_ticket`；工单 `resolved / cancelled / timed_out` → 回到 `idle` 并经 `brain_inbox_events(urgent=1)` **在满足“无 running turn”双重门控后**立即唤醒。`offline` 不再作为实例状态，**由 `machines.status` 派生**，避免双份状态漂移。

---

# **11. 务实的分阶段 MVP 路线（防烂尾）**

* **技术栈〔V54-6、V54-7〕**：TypeScript（**锁定 Bun + `bun:sqlite`，macOS 启动强制 `Database.setCustomSQLite` 指向 Homebrew SQLite**；备选 Node 24 + `better-sqlite3`；**排除无 FTS5 的 `node:sqlite`**）+ React PWA（Vite + Tailwind + `shadcn/ui` + `vercel/ai-elements` + Plannotator，§8.5）+ **`LocalTransport`**（Phase 3 上云按需换 `herdr-core` `hc`）+ Worktrunk (`wt`) + 极简 SQLite `outbox_events`。
* **范围瘦身建议（单人项目务必克制）**：跨 Bot 工单、Skill 市场的 Git SHA 拉取与审核 UI、记忆自动归档提案，三项整体后置；MVP 期用"仓库内 AGENTS.md + 手工维护的少量记忆文档"替代，确认主链路稳定后再上。

## **第零阶段（Phase 0）：前置探针（预计 1 天，4 项纯本地必测）〔V54-13〕**

> *已移出 Phase 0 阻塞项*：`herdr-core` (`hc`) 远端探针（移至 Phase 3 上云前；且去掉 macOS 下不存在的 `loginctl enable-linger`）、`kvet/queuert` 探针（已砍掉）、`sandbox-exec`/`bwrap` 沙箱与 `.git/objects` 实测（移至 §12 按需开启）。

1. **运行时 SQLite FTS5 `trigram` + v5.4 完整 DDL 冒烟〔V54-6、V54-12〕**：
   * 若用 Bun（macOS）：验证启动前调用 `Database.setCustomSQLite` 指向 Homebrew `libsqlite3.dylib` 并通过 `temp.fts_probe` 自检（或验证 Node 24 + `better-sqlite3`）；
   * 在真实运行时内跑通 §9.1 v5.4 DDL 冒烟：`VACUUM` 后 FTS5 `trigram` 检索、`RETURNING`、部分唯一索引 `ON CONFLICT ... WHERE`、`projects.integration_alert` CHECK、`permission_requests`/`tickets`/`messages.turn_id` 级联删除、以及 `task_stalled`/`task_guardrail` 视图查询。
2. **Worktrunk (`wt`) 隔离配置 + 非默认集成分支全链路〔V54-2〕**：
   * 配置独立 `WORKTRUNK_CONFIG_PATH=~/.nudge/wt-automation.toml`（禁用 `[commit.generation]`、固定 `json-schema = 2`），在测试仓库配 `.worktreeinclude` + `.config/wt.toml`（`[pre-start] copy = "wt step copy-ignored"`），实测指向**非默认 `nudge/demo/integration`** 的全套非交互命令：
     * `wt switch -c task/t1-demo --base nudge/demo/integration --yes` + `wt list --format=json` 解析 `items[].path`；
     * `wt step commit --yes`、`wt step rebase nudge/demo/integration --yes`；
     * `wt merge nudge/demo/integration --branch task/t1-demo --yes --no-remove`（含 `--no-hooks`）；
     * **`wt remove -D task/t1-demo --yes`**（确认 squash 合入非默认分支后分支确实被删）与脏目录 **`wt remove -f -D`**。
3. **首选 1 家主力 CLI 的 ACP 全生命周期〔V54-8、V54-9〕**：
   * 实测 `LocalTransport` 非 PTY stdio 管道下的 ACP 握手、`session/cancel`、进程重启续接（`agentCapabilities.loadSession` 或 `--resume`）及悬空 tool call 行为；
   * 实测原生 `--append-system-prompt` 支持（冻结前缀注入）、ACP `request_permission` 覆盖面，以及**不破坏登录态**前提下的全局 Skill 屏蔽能力（无法屏蔽则走 §7 降级）；
   * （仅针对无 MCP 门禁的 Subagent 按需测 `_session/steering`；大脑 `steer` 已统一走 MCP 门禁拦截，免测。）
4. **MCP Token 零落盘注入〔V54-8〕**：
   * 优先测 `agentCapabilities.mcpCapabilities.http === true` 下通过 ACP `session/new`/`session/load` `mcpServers` 传入 HTTP URL + `Authorization: Bearer <nonce>` Header（含续接换新 nonce）；
   * 若不支持 HTTP 类型，验证 15 行内置 **`stdio→HTTP` 转发脚本**（`mcpServers[0].env` 内存传 Token），确认不落盘、不进 `ps eww`。

## **第一阶段（Phase 1）：基于 `LocalTransport` 的主从闭环（先能 work）**

* Hub 单进程 + 系统服务自启、**`LocalTransport`（~150 行 `spawn` + 独立进程组 `-pid` 清理）**、核心 SQLite 表（含 `turns/brain_inbox_events/outbox_events/mcp_sessions/audit_log`）、**ScopeResolver**、进程级 Token 与吊销。
* 打透 1~2 家 CLI 的 ACP 解析器、插话与逐消息门禁（含 `redirect` 保护与大脑 `steer` 门禁吸收）、全面基于 `wt`（含隔离配置与 `-D`/`-f -D`）的 `nudge-prepare`/`wt merge --no-remove`/`wt remove` 与 6 步启动对账、状态机、Console/MCP 分端口 + 基础登录会话。
* **主从会话树与 Subagent 独立进度视图（§8.4：派发卡片 + 侧边栏状态总览 + 点击进入独立消息流）**、前端设计系统（§8.5：`shadcn/ui` + `vercel/ai-elements` + Hub WS 直投 `UIMessage` + Cumora 外壳布局 + `cmdk`/`vaul`/`sonner`）、基础 Diff 审阅与批注返工（复用钉定版本的 Plannotator `review-editor`，参考 `agent-inbox` 4 动作模型）、移动端轻量推送通知钩子（§8.3）。
* **v5.1/v5.4 瘦身拆分〔N21〕**：
  * **1a（跑通主链路，约 2 周）**：1 家 CLI；`LocalTransport` + 极简 `outbox_events`；插话只做"排队 + 立即打断"两档，门禁仍按 §6.1.3 实现；合并由 `wt merge --no-remove` 接管 + "基线变化即复审"；`promote` 只做"push + 开 PR"；基础登录口令/Cookie（**跳过 Passkey 与沙箱**）；`shadcn/ui` + `ai-elements` + 主从任务树（第 1 周先用极简只读 Diff，第 2 周嵌入 vendor 的 Plannotator `review-editor`）+ Inbox 核心类（审阅/冲突/权限/失败）+ 20 行推送通知钩子。
  * **1b**：第 2 家 CLI、大脑 `steer`（走门禁吸收）与 Subagent 可选 steering、完整 Inbox 类型、`sync_upstream` 自动化、静默卡死（`task_stalled`）+ 活跃死循环（`paused_guardrail`）双护栏、`xterm.js` 黑框调试终端抽屉（`node-pty`/Bun Terminal API）、3 个固定 `shadcn/ui` 结构化交互卡（替代 A2UI）。

## **第二阶段（Phase 2）：SSOT 记忆 + 会话轮换 + 实例级 Skill**

* 记忆引擎（冻结前缀、尾部增量注入、会话轮换、FTS5 + `< 3` 字符 LIKE 兜底、/review、多文件 `changes_json` 16 KiB 归档）、本地 Skill 注册与绑定、`.ade/skills/` 文件只读拷贝、`memory_*`/`skill_read` 工具。

## **第三阶段（Phase 3）：工单 + 其余 CLI + 可选上云（`HcTransport`）/ 加固**

* `request_help/resolve_help`（环检测、超时自动解挂、人工取消解挂、CAS 与双重门控）、其余 CLI 方言适配、Skill 市场 Git SHA 锁定与审核 UI、完整 Decision Inbox 与手机 PWA 优化；按需启用 `brain_pre_review`；**按需多机/云端形态（§2.6，切换 `HcTransport` / `SshTransport` 并先实测 `herdr-core` `hc machine`/`hc stream`/`tar | hc exec -i` 与 Tailscale 私网 IP 回连 MCP）**；按需开启 **§12 安全加固开关**。

## **后续规划（Phase 4+，暂不支持，待版本稳定后开发）：轻量 Bots 群聊与自由多 Bot 协作**

* **当前策略**：Phase 0 ~ Phase 3 **暂不支持 Bots 群聊**（仅在 `channels.type` 保留 `'group'` 枚举预留），跨 Bot 协作先以 Phase 3 的异步点对点工单闭环为主；待核心编码主链路与工单机制稳定后再启动开发。
* **后续演进方向（借鉴 `yetone/cumora` 协调机制，最小增量长在现有 SQLite 底座上）**：
  * 新增 `channel_members` 表复用现有 `channels/messages/read_cursors` 与 `brain_inbox_events` 去抖机制；
  * 新增群聊 MCP 工具（读/发群消息），发消息附带 `expected_last_seq` 乐观并发校验（SQLite 版 `HELD` 新鲜度门禁，防止多 Bot 并发撞车或基于过时上下文发言）；
  * 唤醒路由分阶段演进：先做显式 `@bot` / 规则路由，后续按需引入低成本“小脑”Triage Gate，并强制配置 `max_bot_hops` 防 Bot 互聊死循环护栏；
  * 坚持“讨论与写代码解耦”：群聊仅用于多角色方案会诊与分工，代码实现与合并仍走各 Bot 的 `delegate_task`、项目共享 `integration_branch` 与 Decision Inbox。

---

# **12. 可选：安全加固开关（生产化 / 跑不可信仓库 / 上云前按需开启）**

本章汇总了 v5/v5.1 设计中的重型安全措施。**Phase 1 默认全部关闭**，避免拖慢开发和增加手机操作摩擦；所有表字段与 `spawn(..., wrapper?)` 槽位均已预留，未来随时逐项打开、零返工：

1. **Passkey 按风险分级确认〔R3b、N12〕**：
   * 逐次 Passkey：`promote`、Skill 批准、放行"worktree 外写入 / `git push` / 外网"权限请求、强制解挂/取消工单、修改 USER.md/BOT.md；
   * 会话级 Passkey（登录一次，短 TTL 如 12h）：批准合并到集成分支、/review 批准、退回批注、重试/取消任务。
   * 注意：WebAuthn 要求 HTTPS 与稳定 RP ID，`tailscale serve` 的 `*.ts.net` 证书可满足，**机器改名会导致已注册 Passkey 失效**〔N13〕。
2. **Cloudflare Tunnel + Access（不推荐备选）〔N13〕**：若无法用 Tailscale，可作为前置鉴权备选，但须明确承认其本质是"公网入口 + 应用层鉴权"，不再声称"零公网"。
3. **同 UID 防外部篡改拦截（基于 `integration_tip_sha`）〔N3、V53-13〕**：*注：`projects.integration_tip_sha` 的持续记录与 §6.3 `merging` 崩溃恢复属于 Phase 1 核心必选*；开启本加固开关后，Hub 在每次合并、`promote`、`_brain_ro` 同步前严格比对实际分支 tip 与 `integration_tip_sha` 并校验 `base_sha..head_sha` 提交归属，一旦发现非 Hub 外部修改即拦截并写入 `projects.integration_alert` 进 Inbox。
4. **参数级只读命令拦截〔R3d〕**：主 Agent 的 ACP 权限回调中，对只读 Shell 命令做参数级校验，拒绝 `rg --pre`、`fd -x/--exec`、`git -c ...`、`git diff --output/--ext-diff` 及写入重定向/管道；诚实说明命令级黑名单可被 `python -c`、`node -e` 绕过，仅作显式意图拦截。
5. **OS 级沙箱（macOS `sandbox-exec` / Linux `bwrap`）〔R16、N3、V53-3〕**：给 Hub 启动的 **CLI 子进程**（Worker 及 Brain）套一层命令前缀（填入 `ExecutorTransport.spawn` 的 `wrapper` 参数，无需 Docker），由操作系统内核禁止读写 `~/.ssh` 与 `~/.nudge/`，并**仅对 Brain 子进程只读挂载 `_brain_ro`**（Hub 进程自身正常读写快进）。开启前须实测确认**不破坏 Worker `git commit` 写入 `.git/objects` 与自身分支 ref**。
6. **云端备份客户端加密〔N14〕**：若把 `VACUUM INTO` 换成 Litestream 上传到云对象存储，须先客户端加密（如 `age`），避免对话流水/Diff 裸出本机，并在 §2.2 密级表中登记。

---

# **附录 A：评审意见与修复对照表**

严重度：**P0** 设计跑不通或安全承诺落空；**P1** 设计缺口/一致性问题；**P2** 优化项。

| # | 级别 | v4 位置 | 问题 | v5 修复 | 章节 |
| :---- | :---- | :---- | :---- | :---- | :---- |
| R1 | P0 | §5.2、`bot_instances.base_branch` | `origin/main` 是远程跟踪分支，只能当基线；合并目标、合并者、合并策略、是否 push 均未定义；主工作区已检出 `main` 不能再检出；大脑只读视图"定期同步"过期；缺 `base_sha/head_sha` | 集成分支 + 集成 worktree；默认 squash；冲突退回 rebase；`promote` 由人类触发；事件驱动同步 `_brain_ro`；记录 sha | §5.3、§3.1、§9 |
| R2 | P0 | §6.1 场景 A/B | 水位线取"turn 开始"且推进语义未定义→同回合可能永久被拒；Steer 成功后仍被拒；Follow-up 经 Tool Error 泄漏；无 turn 维度；迟到 cancel 误杀下一轮 | `turns` 表 + `messages.delivery/absorbed_at`；门禁看"未被吸收的改道类消息"，拒绝即置 `absorbed_at` 并丢弃排队副本；`cancel_turn` 带 `turn_id` | §6.1 |
| R3a | P0 | §2.1 | Tailscale Funnel 是公网暴露，与"零公网裸奔"矛盾 | 删除 Funnel | §2.3 S1 |
| R3b | P0 | §2.1–2.2 | 若控制台按 Tailscale 节点/用户身份放行，Subagent（同机、有 shell）可冒充人类自批合并/记忆/Skill | Console 与 MCP 分端口；修改类接口要求 Passkey 二次确认 + Origin/CSRF；读接口需登录会话 | §2.3 S2 |
| R3c | P0 | §2.2 | "短期 Token"与"进程启动时一次性注入环境变量/永久会话"矛盾，无法续期；无 nonce/吊销表；环境变量可被同 UID 读取 | TTL=进程生命周期；`mcp_sessions` 吊销；经 0600 配置/FD 传递；声明威胁模型；取消 Subagent 只读 Token，改 `.ade/context/` | §2.3 S3、§9 |
| R3d | P0 | §2.2 | "物理级只读"名不副实：worktree 可写且共享 `.git`；白名单命令存在 `rg --pre`、`fd -x`、`git --output/--ext-diff` 等绕过；并非所有内置工具都走权限回调 | 三层防线：CLI 原生只读 + 参数级权限拦截 + OS 只读/沙箱；Phase 0 验证覆盖面 | §2.3 S4 |
| R3e | P0 | §1.1、§2.1 | "源码不出本地"与实际数据流不符：云端 Hub 收 ACP 流并落库，工具输出/文件片段/diff 随之落云；脱敏只覆盖记忆 | 默认改为 Local-first；数据密级表；统一前置脱敏；云端形态需显式承认并分级 | §2.2、§4.3、§2.6 |
| R4 | P0 | §1.1、§2.3、Phase 0 | 对 herdr-core 的关键假设（非 PTY 纯管道、可去重事件偏移、`put` 哈希同步、`forward`）未验证；hc 公开定位是 terminal 运行时、版本 0.1.x 预览；Phase 0 只测 CLI 不测 hc | `ExecutorTransport` 抽象；默认 LocalTransport；hc 4 项探针不过不启用；钉版本 + `hc schema` 契约测试 | §2.4、Phase 0 |
| R5 | P0 | §4.2 | 冻结前缀仅会话第 1 轮注入，而会话"永久续接"→新记忆/Skill/专题永远到不了大脑 | `brain_prefix_hash` + 会话轮换（变更/阈值/手动）+ 交接摘要 | §4.2 |
| R6 | P1 | §3.1、§5.2、§8.1 | 大脑"验收"与人类 Inbox 审阅两个环路顺序不明、两次 `wake_brain`；无状态转移表；`tickets.waiting_approval` 未定义；`human_active` 作为待办语义混乱；`tasks.depth` 无用 | 默认"人类先审、合并后一次唤醒"；状态转移表；删 `waiting_approval` 与 `tasks.depth`；`human_active` 仅"待确认完成"入 Inbox | §3.1、§10 |
| R7 | P1 | §4.3、DDL | `memory_docs` 无显式整数主键，VACUUM 可能重排 rowid → FTS5 外部内容索引错位；UPDATE 触发器对任意列变更都重建索引 | 显式 `id INTEGER PRIMARY KEY`；`AFTER UPDATE OF title, content` | §4.3、§9.1 |
| R8 | P1 | DDL | `memory_docs` 无唯一约束；global 行 `project_id` 为 NULL，普通 UNIQUE 对 NULL 失效 | `COALESCE` 表达式唯一索引 | §9.1 |
| R9 | P1 | §3.1、§4.1、DDL | USER.md 在 `memory_docs` 中无落点（`bot_id NOT NULL`），且"本地编辑 + 文件监听"破坏 SSOT；角色设定双源（`role_prompt` vs BOT.md）；无 `projects` 表；BotProfile 默认 Skill 无存储 | `scope='shared'` 存库并在控制台编辑；删 `role_prompt`；新增 `projects`、`bot_profile_skills` | §3.1、§4.1、§9.1 |
| R10 | P1 | DDL `messages` | 仅一个 `content`，无 kind/tool_call 结构，与前端卡片承诺不符；流式 chunk/工具状态更新需 upsert；去重键来源未定 | `acp_events`（原始，去重）+ `messages`（投影，含 `kind/tool_call_id/meta`）；批量落库 | §3.2、§9.1 |
| R11 | P1 | §7、DDL `skills` | 批准后才算 hash → 审核与入库可能不是同一份（TOCTOU）；软链共享缓存可被 Subagent 改脏；`instance_skills` 不校验状态；无 Skill 屏蔽失败的降级路径 | 入库即锁 hash；`.ade/skills/` 只读实拷贝并校验；绑定/读取校验 `approved`；降级路径 | §7、§5.1 |
| R12 | P1 | §8.1 | Inbox 漏掉权限请求、failed、死信、工单超时、机器离线；无 `waiting_since` | `inbox_items` VIEW + `status_changed_at`；新增 `permission_requests` | §8.1、§9.1 |
| R13 | P1 | §4.1、DDL | SQLite 自身无备份策略；`skills_registry` 在磁盘上是第二份真相；无审计日志 | `VACUUM INTO`/Litestream；`audit_log`；registry 内容以 hash 校验 | §2.3 S6、§9.1 |
| R14 | P1 | §5.1、§3.2 | 云端同步发起 5 次 RPC，断线后无法回滚；消费者端幂等未定义；无卡死检测；无 Hub 重启对账 | 幂等 `nudge-prepare` + `prep_step` 断点；watchdog；启动对账 | §5.1、§3.2、§6.3 |
| R15 | P2 | §6.1、§4.3 | 多个 Subagent 同时完工触发多次 wake，重复重放大前缀；/review 的 LLM 执行位置与触发条件未说明 | `coalesce_key` 合并 + 去抖；/review 在本机 CLI 运行，触发条件可配置 | §6.1、§4.3 |
| R16 | P1 | §5.2、§7 | Worker 无权限边界：worktree 非沙箱，所有 worktree 共享 `.git`，可 `branch -D/reset/gc` 波及他人 | S5 权限策略（允许/需确认/拒绝）+ 可选平台沙箱 | §2.3 S5 |
| R17 | P1 | §5.1、DDL `tasks` | `slug` 由模型提供，存在路径穿越与分支冲突；`port_offset` 无唯一约束；分支删除未定义 | `slug` CHECK + 清洗；分支名含 `task_id`；活跃范围唯一索引；`git branch -d` | §5.1、§5.4、§9.1 |
| R18 | P2 | §5.2 | 两段式删除顺序不合理；pipeline 产物（导出 .md）会成为未跟踪文件阻塞 `worktree remove` | 先停进程→remove→回收端口→删分支；产物统一放已 exclude 的 `.nudge/` | §5.4 |
| R19 | P1 | §6.2 | 仅"禁止反向"挡不住 B→A→C→B 多跳环；工单挂起后模型可继续行动 | wait-for 图环检测（同事务）；`blocked_on_ticket` 时写工具一律拒绝 | §6.2、§6.1.3 |
| R20 | P1 | §9.2 | 缺 `list_tasks`（重启后找不到 task_id）与 `cancel_task`；`resolve_help/request_help` 角色校验未写 | 增至 10 个工具；from/to 角色校验 | §9.2 |
| R21 | P2 | §3.1、§9.2 | Subagent 同时有"只读 Token"与"hc put 导出"两条路径 | 仅保留 `.ade/context/` 导出 | §2.3 S3、§4.2 |
| R22 | P2 | DDL | `bot_instances.status='offline'` 与 `machines.status` 重复；并发槽位在 JSON 内无法原子校验 | `offline` 由机器派生；`machines.max_slots` 列 | §10.3、§9.1 |
| R23 | P1 | §8.2 | 对 Plannotator 的复用未加版本/许可证/路径/体积约束；项目迭代快、Inbox 为 preview；许可证随版本变化 | 钉 commit 与存档 LICENSE；逐路径核对；仅 vendor 稳定组件 + adapter；Inbox 列表自写；PWA 体积实测 | §8.2 |
| R24 | P1 | 路线图 | ScopeResolver 在 Phase 2 才上线，但 Phase 1 的 MCP 工具已需身份/归属校验；Phase 0 估时偏乐观且未含 hc/沙箱/权限覆盖探针 | ScopeResolver 提前到 Phase 1；Phase 0 增加探针（v5.4 回归 LocalTransport 后收敛为 1 天 4 项本地探针） | 第 11 章 |
| R25 | P2 | 文首 | 修订说明写"6 项"实列 7 项；术语"离线队列"在单机形态下语义改变 | 已更正；离线感知仅多机启用 | 文首、§6.1 |

---

# **附录 B：对评审追问的结论**

1. **herdr-core 定位修正（v5.4 实证结论）〔V54-1〕**：核实 `herdrdev/herdr-core`（当前 `v0.1.x`）后确认 `hc stream --on <m>` 确实提供非 PTY 纯二进制流，但同时存在 3 处限制：`--on` 为必填项（同机起步需走 `sshd` 多跳）、`hc put <terminal> <file>` 仅支持往已有 PTY 终端旁传单文件、`hc forward` 仅支持正向转发（`-L`）不支持反向回连云端 MCP，且强杀父进程存在孤儿进程隐患（Issue #137）。因此 v5.4 将 `herdr-core` 调整为 **Phase 3 上云可选适配器 + 黑框终端组件**，Phase 1~2 默认回归 150 行 `LocalTransport`；未来上云传目录改用 `tar | hc exec -i`，云端 MCP 监听 Tailscale 私网 IP 直连。
2. **"源码不出本地"**：CLI 在本机读代码这件事本身不出机；v4 的问题是 Hub 在云端，ACP 流（含工具输出、被读取的片段、diff）要经 Hub 落库并推给网页。v5 把 Hub 放回本机即消除；若将来上云，需按 §2.6 做分级。
3. **执行机 99% 常开**：因此默认采用 Local-first，整机离线时系统不可用；这也使"离线感知 Outbox/`paused_offline`/跨 WAN MCP/云端持有本机执行权限"这批复杂度与风险大幅下降。代价是同机信任边界：Hub、Brain、Subagent 同属一个 OS 用户，默认靠 §2.3 的分端口、登录会话、进程级 Token 吊销与权限回调防误操作，生产化/跑不可信仓库时按需开启 §12 的分级 Passkey、防篡改拦截与 OS 级沙箱。

---

# **附录 C：术语速查（保留 v4 并更新）**

| 术语 | 大白话 | 在本系统里的作用 |
| :---- | :---- | :---- |
| **Hub** | 总控大管家 | 自研后端，默认与代码同机，管入口、记忆、权限签发、任务派发与状态机 |
| **Local-first** | 数据与执行都在本机 | 源码、对话、Diff、记忆不出本机；手机经 Tailscale 遥控 |
| **ExecutorTransport** | 执行层抽象插座 | 统一 spawn/send/exec/put/forward 接口，Phase 1~2 默认 `LocalTransport`，Phase 3 上云换 `HcTransport` / `SshTransport` |
| **herdr-core (`hc`)** | Phase 3 上云远端执行底座 | 按需接管远端机器注册与重连（`hc machine`）、非 PTY 纯管道（`hc stream --on <m>`）、远端命令（`hc exec`）、正向预览转发（`hc forward`）与持久化黑框终端（`hc run --bg`）；传目录改 `tar \| hc exec -i`，云端 MCP 走 Tailscale 私网直连 |
| **Worktrunk (`wt`)** | 开源 worktree 管家 | 全面接管 worktree 创建、`.worktreeinclude` CoW、`.config/wt.toml` 钩子、合并（`wt merge --no-remove`）与强制清理（`wt remove -D` / `-f -D`） |
| **ACP** | AI 聊天通用普通话 | 让多家 CLI 输出统一格式，Hub 只需一套解析内核 |
| **集成分支** | 暂存已验收成果的分支 | `wt merge` 的目标分支；人类用 `promote` 再推向真实主分支 |
| **逐消息门禁** | 写操作前的"人类新话没看过"检查 | 防止模型基于过期意图派活；`steer` 拒绝即吸收，`redirect` 拒绝但保留给新回合 |
| **会话轮换** | 换新会话并带交接摘要 | 保证新记忆/新 Skill 到达大脑，并控制上下文膨胀 |
| **SSOT** | 唯一权威总账本 | SQLite 为准，Markdown 仅镜像备份 |
| **ScopeResolver** | 权限守门员 | 验 Token、查 nonce、按 (Bot, 项目) 强制隔离 |
| **队列 / `brain_inbox_events`** | 极简作业队列 / 大脑收件箱 | 常规作业用 §9.1 `outbox_events` + 40 行轮询器；大脑唤醒走精确快照消费的 `brain_inbox_events`，零冲突、不丢新事件 |
| **Decision Inbox** | 统一拍板台 | SQL VIEW 聚合所有需人类决策与异常；默认登录会话，按需开启 §12 Passkey |

---

# **附录 D：v5.1 二次架构评审意见与修复对照表**

**总体评审结论**：v5 相对 v4 已是质的飞跃（Local-first 收敛、传输层抽象、逐消息门禁、三层只读防线、SQLite SSOT 与 DDL 均明显更扎实）。本轮复审聚焦"落地后会真实翻车的逻辑自洽性漏洞、隐含耦合与过度摩擦"，共识别并修复 **21 项（P0: 5 / P1: 11 / P2: 5）**。

严重度：**P0** 会导致数据不一致、合并必败、安全承诺落空或工单协作失效；**P1** 明显的设计缺口、死角或并发隐患；**P2** 摩擦降低与工程优化。

| # | 级别 | v5 位置 | 问题 | v5.1 修复 | 章节 |
| :---- | :---- | :---- | :---- | :---- | :---- |
| N1 | P0 | §3.1、§5.3、DDL | `repo_path` / `base_branch` / `integration_branch` 放在 `bot_instances` 上，而 `UNIQUE(bot_id, project_id)` 允许同项目多 Bot：可能指向不同路径、互相看不到合并成果、`promote` 在 `main` 互撞 | 仓库级属性与 `_brain_ro` 上移至 `projects`（`UNIQUE(machine_id, repo_path)`）；同项目实例共享一条集成分支；补充跨项目工单语义说明；`tasks.machine_id` 注明冗余用途 | §3.1、§5.3、§6.2、§9.1 |
| N2 | P0 | §5.3 | 只定义"集成分支初始化自 `base_branch`"，未定义后续如何跟上游；人工提交或 PR squash 后必然分叉；对已检出的 `main` 直接 `update-ref` 会污染工作区 | 定义 `sync_upstream`、记录 `last_promoted_sha`；禁止对已检出分支 `update-ref`，`promote` 默认 push + 开 PR | §5.3、§9.1 |
| N3 | P0 | §2.3 S2/S5 | 同 UID 无沙箱时，Worker 的 shell 可直接改 SQLite 或 `git update-ref` 篡改集成分支，绕过 Passkey 与命令黑名单；且 Worker 提交需写 `.git`，无法整体禁写 | `projects.integration_tip_sha` 校验 + 合并前校验 `base_sha..head_sha` 归属；诚实写明黑名单与同 UID 边界 | §2.3 S2/S5、§5.3、§9.1 |
| N4 | P0 | §5.3、§6.3 | 同项目并发"批准合并"无串行锁；审阅期间基线已前进时直接 squash 会产生"未审未测的组合代码"；rebase 后未更新 `base_sha` 导致 diff 污染；`merging` 崩溃恢复未定义 | `projects.merge_lock_task_id` 合并锁；基线变化自动 rebase + 核对 patch-id/checks，否则回 `waiting_review` 复审；记录 `merged_sha`；补全 `merging` 启动对账规则 | §5.3、§6.3、§9.1、§10.1 |
| N5 | P0 | §5.4 | 默认 `--squash` 合并后，`git branch -d` 按祖先关系判定必败，分支永远删不掉 | Hub 确认 `merged_sha` 已入集成分支后执行 `git branch -D`（可选先打归档 ref） | §5.4、§9.1 |
| N6 | P1 | §5.4、DDL `tasks` | 端口唯一索引按 `status` 判定，`failed` 任务开发服务未停就已允许端口复用 | 新增 `tasks.resources_released_at`，端口唯一索引改为 `WHERE resources_released_at IS NULL` | §5.4、§9.1、§10.1 |
| N7 | P1 | §4.2 | 任何记忆/Skill 小变更都触发会话轮换，会丢掉对话上下文并清空 Prompt Cache | 优先尾部增量注入（`brain_applied_state` 防重复通告）；仅上下文阈值、`archive_compact`、累计增量超限或手动时轮换，并附客观 DB 状态快照 | §4.2、§9.1 |
| N8 | P1 | §6.1、§6.3 | Outbox 缺 `in_flight` 中间态却在 §6.3 引用超时 in-flight；部分唯一索引 upsert 缺 `WHERE` 与 `keys` 去重；未定义大脑 `busy`/`blocked_on_ticket` 时的 wake 行为；漏了 `failed`/`cancelled` 唤醒大脑 | 增 `in_flight` + `lease_until`；修正 SQLite 双 `ON CONFLICT` + `keys` 去重 SQL（实测通过，并防去抖饥饿）；定义 `busy`/阻塞态投递规则并补全唤醒来源 | §6.1、§6.3、§9.1、§10.2 |
| N9 | P1 | §4.3、DDL | 两个并发记忆提案先后批准，后者静默覆盖前者（lost update） | `memory_proposals.base_version` + `stale` 乐观并发检查 | §4.3、§9.1 |
| N10 | P1 | §3.2、§8.1、DDL | `failed`/死信/超时/离线条目在 `inbox_items` 永久堆积；`machine_offline` 若按 `machine_id` 确认会屏蔽未来新离线；`human_active` 在 Agent 干活时误入待办；watchdog 误判等待权限审批的任务；`ticket_timeout` 挂起方写成了 `to_instance_id`；`集成分支异常` 未进 VIEW | 新增 `inbox_acks`（`task_failed` 带 `#attempt`、`machine_offline` 带 `@last_seen_at`）；`human_confirm` 排除运行中 turn；watchdog 排除权限审批与 `human_active`；`ticket_timeout` 改为 `from_instance_id`；VIEW 增加 `integration_alert` | §3.2、§8.1、§9.1 |
| N11 | P1 | §6.1、§6.2 | 未定义"并发槽位"口径（若待审占槽会卡死）；大脑不占 Worker 槽位，但 §6.2 写"释放并发槽位"自相矛盾；缺 Worker 在 `waiting_review` 的进程生命周期 | 明确占槽状态集合与 `machines.max_brains`；`waiting_review` 默认停 Worker 释资源、退回时续接；修正 §6.2 表述 | §6.1、§6.2、§9.1 |
| N12 | P2 | §2.3 S2 | 高频"批准合并到可回退的集成分支"也要求逐次 Passkey，手机端摩擦过大 | Passkey 按风险分级：高危逐次（`promote`/Skill/越界权限/强制解挂/改 USER·BOT），常规用短 TTL 会话级 | §2.3 S2、§8.1 |
| N13 | P2 | §2.3 S1 | Cloudflare Access 仍属公网入口，与"零公网"表述矛盾；未说明 tailnet 改名会使 Passkey RP ID 失效 | 降级为不推荐备选并明确表述；补充 `*.ts.net` 证书与机器改名提示 | §2.3 S1 |
| N14 | P2 | §2.3 S6 | Litestream 到云对象存储会使对话/Diff 出机，与 §2.2 冲突 | 明确需客户端加密（如 `age`）并在密级表登记 | §2.3 S6 |
| N15 | P1 | §4.2 | 仅限制 MEMORY 16 KiB，PROJECT_MEMORY、专题索引、Skill 摘要无上限，前缀仍会膨胀 | PROJECT_MEMORY 同样 16 KiB 归档；冻结前缀设总预算（如 48 KiB）与截断策略 | §4.2 |
| N16 | P1 | §4.3 | 流式 chunk 逐条正则脱敏会漏掉跨分片密钥；脱敏若改写 diff 会影响代码审阅准确性 | 重组后再脱敏、原始流设短保留期；审阅与合并一律以 Hub 现场 `git diff base_sha..head_sha` 为准 | §4.3 |
| N17 | P1 | §6.1.3 | 门禁拒绝后返回"摘要"却同时丢弃排队副本，模型永远看不到用户原话 | 改为返回完整原文（仅超长时截断并注明）；`queued` 送入时也置 `absorbed_at` 统一语义 | §6.1.3 |
| N18 | P1 | §2.4、Phase 0 | LocalTransport 下子进程管道挂在 Hub 上，Hub 重启/升级会打断所有 running 任务 | 补充排空模式 + 可选精简 per-process shim；Phase 0 增测无 TTY 行为与续接成本 | §2.4、§11 |
| N19 | P2 | §2.4 | `ExecutorTransport.spawn` 缺 `machine` 参数，缺 `stderr` 与 `onExit` 事件 | 接口签名补齐 `machine`、`stream`、`onExit` | §2.4 |
| N20 | P1 | §10.1 | `running ⇄ human_active` 抖动；`end_turn` 但检查失败/空改动未建模；`failed` 被列为终态却又能重试；`merging` 中允许取消危险；缺 `resume_task`/`delegate_task` 守门约束 | `human_active` 单向保持；补齐检查失败自动返工（限 K 次）、空结果；`failed` 明确为半终态并增 `attempt`；禁止取消 `merging`；补 MCP 参数白名单与状态守门 | §9.2、§10.1 |
| N21 | P2 | §11 | Phase 1 清单对单人项目仍偏重，与自身"范围瘦身"原则不符 | 拆分为 Phase 1a（1 家 CLI、两档插话、squash、PR promote、核心 4 类 Inbox）与 Phase 1b | §11 |

> **v5.1 验证说明**：§9.1 修订后的完整 SQLite DDL、§6.1 双 `ON CONFLICT` 合并 SQL（含 `keys` 去重）、`inbox_items`/`inbox_acks`（含 `task_failed#attempt`、`machine_offline@last_seen_at`、`integration_alert`）、`resources_released_at` 端口复用索引及 FTS5 trigram `VACUUM` 后检索均已在 SQLite 3.54.0 上实测通过。

> **v5.2 验证与待办**：以上 DDL 与合并 SQL 均未破坏性变更（§12 加固字段全部保留为可空/按需使用）。

---

# **附录 E：v5.3 三次架构评审与开源组件接管修订对照表**

**总体评审结论**：本轮复审在 v5.2 基础上聚焦**深层并发竞态、SQLite 约束碰撞、Unix/Git 实操语义、启动对账闭环**以及**最大化复用开源组件（`herdr-core`、Worktrunk、SQLite 事务队列、Agent Inbox 模式、`shadcn/ui` + `ai-elements` + A2UI）**，共识别并一次性修复 **18 项（P0: 5 / P1: 9 / P2: 4）**，形成可冻结进入 Phase 0 开发的 **v5.3 冻结开发版**。

| # | 级别 | v5.2 位置 | 问题 / 机会 | v5.3 修复与开源选型 | 章节 |
| :---- | :---- | :---- | :---- | :---- | :---- |
| V53-1 | P0 | §6.1、§9.1 | `outbox_events` 的 `ux_outbox_coalesce` + JSON 合并存在 3 个硬伤：① `in_flight` 退回 `pending` 撞唯一约束崩溃；② 大脑 `busy/blocked` 时空转成死信；③ 被合并事件离开 `pending` 后丢失 `idempotency_key` | 拆分为"常规作业队列"（推荐开源同事务队列 **`kvet/queuert`** 或无合并魔法的极简 `outbox_events` 表）+ 6 列 **`brain_inbox_events`** 唤醒聚合表，一举根治全部 3 个硬伤 | §6.1、§8.1、§9.1 |
| V53-2 | P0 | §6.1.3 | `redirect`（立即打断）在 `cancel_turn` 抵达前若触发 MCP 门禁，会把打断消息置 `absorbed_at` 并丢弃排队副本，随后回合被中止，用户打断指令凭空蒸发 | `redirect` 仅拒绝工具调用，**不置 `absorbed_at`、不丢弃排队消息**；仅 `steer` 通过 Tool Error 吸收；明确门禁与落盘同属 `BEGIN IMMEDIATE` 事务 | §6.1.3、§9.2 |
| V53-3 | P0 | §2.3 S4、§5.1、§5.4 | `_brain_ro` 与 `.ade/skills/` 执行 `chmod -R a-w` 会剥夺目录 `w` 权限，导致 Hub 快进 `_brain_ro` 及清理 worktree 直接报 `Permission denied` | 取消 `_brain_ro` 的 `chmod -R a-w`（改 CLI 只读 + 权限回调 + 同步前 `reset --hard && clean -fd` + §12 OS 沙箱按进程只读）；`.ade/skills/` 仅对文件 `chmod a-w`，清理前 `chmod -R u+w .nudge/ && rm -rf .nudge/` | §2.3 S4、§5.1、§5.4、§7、§12 |
| V53-4 | P0 | §5.1、§5.3、§5.4、§6.3 | v5.2 一边保留自研 `_integration` worktree/rebase/patch-id/两段式删除，一边在中间插入 `wt merge`，导致调用位置、清理顺序与 `task_id` trailer 对账契约全面打架 | **全面委托给 Worktrunk (`wt`)**：去掉 `_integration` worktree 与 `patch-id`；由 `wt switch -c` / `.config/wt.toml` / `wt step commit` / `wt step rebase` / **`wt merge <integration_branch> --branch <task_branch> --yes --no-remove`** / **`wt remove --yes`** / `wt list --format=json` 全链路接管；`merging` 崩溃对账改用独占锁 + 内容树 diff 校验 | §5、§6.3、§10、§11 |
| V53-5 | P0 | §6.3、§8.1 | 启动对账遗漏 `turns='running'`、`permission_requests='pending'`、`bot_instances='busy'`，Hub 重启后大脑永久不收唤醒、Inbox 留僵尸审批且 `human_confirm` 永不出现 | §6.3 补全第 1 步僵尸运行态全清理 + 第 4 步 `brain_inbox_events` 扫描 | §6.3 |
| V53-6 | P1 | §3.2、§6.1、§10.1 | `human_active` 既占满 `max_slots` 又完全豁免 watchdog：忘点确认会饿死全机槽位，且 `human_active` 中 Agent 真正卡死会漏报 | 槽位按 `runtime_id IS NOT NULL` 活跃进程计，空闲 `human_active` 超阈值自动休眠释槽；watchdog 仅排除无 running turn 的 `human_active` | §3.2、§5.2、§6.1、§10.1 |
| V53-7 | P1 | §6.2、§8.1、§10.3 | `tickets.timed_out` 在 §6.2/§8.1 要求人类"强制解挂"，在 §10.3 又写"自动回 `idle`"自相矛盾；缺 `open → in_progress` 触发点与 `resolve_help` 状态校验 | 统一为到期自动解挂回 `idle` 并写 `brain_inbox_events(urgent=1)` 唤醒发起方（Inbox 仅知悉）；补全消费 `ticket_assigned` 置 `in_progress` 及 `resolve_help` 状态守门 | §6.2、§8.1、§9.2、§10.3 |
| V53-8 | P1 | §5.3、§9.1、§10.1 | Subagent `end_turn` 未 `git commit` 会导致 diff 被判空；多入口回退到 `queued` 缺上下文区分；`ux_tasks_active_slug` 会阻塞 `failed → queued` 重试 | 新增 `end_turn` 提交契约（`wt step commit --yes` 或退回自检）；`tasks` 增 `resume_mode` 与 `pending_prompt`；移除冗余的 `ux_tasks_active_slug` | §5.3、§6.1、§9.1、§10.1 |
| V53-9 | P1 | §4.3、§9.1 | `memory_proposals` 单字段装不下 `archive_compact` 复合多文件提案；`memory_docs` 缺 `version` 列 | `memory_docs` 增显式 `version` 列；`memory_proposals` 改用结构化 `changes_json` 数组 | §4.3、§9.1 |
| V53-10 | P1 | §5.3 | PR squash 合并后 `is-ancestor` 必然为假导致 `sync_upstream` 误判；纯本地仓库无 `origin/main`；`patch-id` 易误报/漏报 | `sync_upstream` 改用内容树对比（`git diff --quiet`）或人类显式确认重置，支持纯本地 `main`；移除 `patch-id` | §5.3 |
| V53-11 | P1 | §3.2、§4.3、§9.1 | `acp_events` 逐 chunk 落库引发 WAL 写放大，且与 N16 重组脱敏矛盾（7 天未脱敏分片会进 `VACUUM INTO` 备份） | 取消 `acp_events` 表：流式 delta 内存直推 WSS，逻辑边界重组脱敏落 `messages`；原始排错日志可选写本地轮转 JSONL | §3.2、§4.3、§9.1 |
| V53-12 | P1 | §9.1 | `messages` 按 `tool_call_id` 原地 upsert 不改变 `seq`，导致移动端后台恢复按 `seq` 增量同步漏掉工具结果更新 | `messages` 新增单调 `rev` 列及 `ix_messages_channel_rev` 索引 | §3.2、§9.1 |
| V53-13 | P1 | 文首、§2.3、§4.1、§12、附录 B/C | `integration_tip_sha` 被误归类为可移出 Phase 1 的纯安全项（实际是 §6.3 崩溃恢复锚点）；Token 走临时文件/FD 体验差；多处残留 Passkey/S5 沙箱表述 | 明确 `integration_tip_sha` 持续记录保留在 Phase 1（仅外部篡改拦截留在 §12）；MCP Token 优先走 **ACP 原生 `mcpServers` stdin 注入**；全局清理文本残留 | 文首、§2.3、§4.1、§11、§12、附录 B/C |
| V53-14 | P2 | §4.3 | FTS5 trigram 兜底只写了"2 字中文"，漏了 `DB`/`PR`/`UI`/`Go`/`wt` 等 `< 3` 字符短词；未明示 `memory_search` 是否含 `sleeping` | 兜底规则统一为"存在长度 `< 3` 字符的查询词"；明确检索涵盖 `active` 与 `sleeping` | §4.3 |
| V53-15 | P2 | §4.2 | `brain_applied_state` 更新时机不明（发前更新遇 cancel 会丢通告）；未说明 ACP user turn 载荷展示方式 | 明确在 `end_turn` 后更新 `brain_applied_state`；前端折叠渲染 `[Nudge System Update]` 块 | §4.2 |
| V53-16 | P2 | §3.2、§5.1、§8、§9.1 | 缺项目级配置载体；缺活跃死循环护栏；缺移动端推送通知 | 项目钩子放标准 `.config/wt.toml`，ADE 补充配置放 `projects.config_json`；新增 `tool_call_count` + 最大时长死循环护栏；新增 §8.3 轻量推送钩子（ntfy/Bark/Telegram/Web Push）及 `humanlayer`/`agent-inbox` 交互参考 | §3.2、§5.1、§8.1、§8.3、§9.1 |
| V53-17 | P1 | §1、§2、§8、§9.1、§11、附录 B/C | 未来 Hub 需部署到云端管理远端执行机，v5.2 将 `herdr-core` 降级为可选终端会迫使上层自研机器注册、SSH 连接池、断网重连、远端传文件与端口转发；同时缺类 Orca / T3 的主从会话树与 Subagent 独立进度展示规范 | 正式确立 **`herdr-core` (`hc`) 为核心远端执行与网络底座**（`HcTransport` 默认实现，`machines.transport DEFAULT 'hc'`）：`hc machine` 管节点与重连、**`hc stream` 非 PTY 纯管道承载主/子 Agent 独立会话**、`hc exec`/`hc put`/`hc forward`（含云端 MCP 回连）/`hc run --bg`；新增 **§8.4 主从会话树与 Subagent 独立进度视图**；将 `hc` 全链路验证恢复为 Phase 0 探针 #1 | §1、§2.1、§2.3–2.6、§8.4、§9.1、§11、附录 B/C |
| V53-18 | P2 | §2.5、§8、§11 | 前端缺少明确的设计系统、AI 聊天组件库、生成式 UI（A2UI）边界及桌面/手机端布局参考 | 新增 **§8.5 前端架构、开源组件栈与视觉交互规范**：`shadcn/ui` + Tailwind + **`vercel/ai-elements`**（备选 `assistant-ui`）+ Plannotator + `cmdk`/`vaul`/`sonner` + 可选 `xterm.js`；明确 **Google A2UI**（仅动态交互卡，映射 `shadcn/ui` Catalog）与 **AG-UI** 事件参考；融合 **`yetone/cumora`** 外壳布局/手机悬浮液态玻璃底栏/中文排版，不照搬原生 CSS 与 IM 重功能 | §2.5、§8.5、§11 |

> **v5.3 实测验证说明**：§9.1 修订后的完整 SQLite DDL 均已在 **SQLite 3.54.0** 上建表并冒烟测试通过（详见下方 v5.4 更新）。

---

# **附录 F：v5.4 四次架构实证复审（Freeze Review）修订对照表**

**总体评审结论**：本轮复审以高级审核架构师视角对照上游开源仓库真实文档/源码契约（`herdrdev/herdr-core`、`max-sixty/worktrunk`、`kvet/queuert`、`vercel/ai-elements`、`backnotprop/plannotator`、Node 24 / Bun SQLite、ACP 规范）并做全链路并发推演，共识别并一次性修复 **13 项（P0: 6 / P1: 5 / P2: 2，覆盖原审核清单全部 16 条问题）**，同时砍掉 3 个过度超前的组件，形成可真正冻结并启动 Phase 0 探针的 **v5.4 冻结开发版**。

| # | 级别 | v5.3 位置 | 问题 / 实证 | v5.4 修复 | 章节 |
| :---- | :---- | :---- | :---- | :---- | :---- |
| V54-1 | P0 | 文首、§2.1/2.3/2.4/2.6、§9.1 | `herdr-core` 3 处接口冲突：`hc stream` 强制 `--on <m>`（同机也需 `sshd` 多跳）；`hc put` 仅支持已有 PTY 终端旁单文件，无法传 Skill 目录；`hc forward` 仅为正向 `-L`，不支持反向 `-R` 回连云端 MCP；上游存在孤儿进程 Issue #137 | **Phase 1~2 恢复默认 `LocalTransport`**（`machines.transport DEFAULT 'local'` + 进程组 `-pid` 清理）；`HcTransport` 移回 Phase 3 上云并修正契约（传目录改 `tar \| hc exec -i`，云端 MCP 绑 Tailscale 私网 IP 直连） | §1–§2、§8.4、§9.1、§11、附录 B |
| V54-2 | P0 | §5.1/5.3/5.4、§6.3、§10.1 | `wt remove` 默认仅比对仓库默认分支（`main`）且 `--yes` 不含 `-f`/`-D`（非默认集成分支删不掉、脏目录报错锁死端口）；`.config/wt.toml` 无 `cow_dirs` 字段；宿主机 `[commit.generation]` 会污染非交互调用；双跑测试锁阻塞；`merging` 退回未重刷 SHA | 合并后改 `wt remove -D --yes`（可加 `--reap`），取消/失败回滚改 `wt remove -f -D --yes`；CoW 改 `.worktreeinclude` + `[pre-start] copy = "wt step copy-ignored"`；统一注入 `WORKTRUNK_CONFIG_PATH`；基线未变传 `--no-hooks`；`merging` 退回重刷 `base_sha/head_sha` | §5、§6.3、§10.1 |
| V54-3 | P0 | §6.1、§9.1 | `brain_inbox_events` 在 `end_turn` 按 `instance_id` 批量置 `consumed_at` 会静默吞掉思考期间新到的完工/工单事件 | 新增 `claimed_turn_id`，`end_turn` 仅按本次精确快照 `id IN (...)` 置位，且 `end_turn` 后立即复查新到事件 | §6.1、§6.3、§9.1 |
| V54-4 | P0 | §6.1、§6.2、§10.3 | `request_help(blocking=true)` 置 `blocked_on_ticket` 后会被本轮 `end_turn` 覆盖回 `idle`，且极快结单会重入未结束 ACP 回合 | 常规 `end_turn` 加 `WHERE status = 'busy'` CAS 保护；唤醒投递双重门控（`status='idle'` 且无 `running` turn） | §6.1–6.2、§10.3 |
| V54-5 | P0 | §3.2、§8.1、§9.1、§10.1 | Watchdog 卡死与活跃死循环护栏在 `tasks` 表与 `inbox_items` VIEW 中完全缺失；“超限即暂停”与“保持 `running`”矛盾 | 活跃死循环超限主动 `cancel_turn` 止血并置 **`paused_guardrail`**；`tasks` 增 `stall_alert_at`（恢复活动时清零）；`inbox_items` 补全 `task_stalled` 与 `task_guardrail`；`resume_task` 支持 `paused_guardrail` | §3.2、§8.1、§9.1–9.2、§10.1 |
| V54-6 | P0 | §9.1、§11 | Node 24 官方二进制 `node:sqlite` 默认未编译 FTS5；macOS `bun:sqlite` 默认链接系统 `libsqlite3.dylib` | 锁定 **Bun + `bun:sqlite`（macOS 启动强制 `Database.setCustomSQLite` 指向 Homebrew SQLite）**，备选 Node 24 + `better-sqlite3`，排除 `node:sqlite` | §2.5、§9.1、§11 |
| V54-7 | P1 | §2.5、§6.1、§8.5、§11 | `kvet/queuert`、`@ag-ui/client`、`Google A2UI` 对单人项目过度超前，增加表结构桥接与四重前端协议转换负担 | 砍掉 `kvet/queuert`（直接用 `outbox_events` + 40 行轮询器）；砍掉 `@ag-ui/client`（WS 直投 `UIMessage`）；Phase 1~2 砍掉 `A2UI`（3 个手写 `shadcn/ui` 卡片 + Zod） | §2.5、§6.1、§8.5、§11 |
| V54-8 | P1 | §2.3 S3、§3.2、§4.2 | ACP `session/new` 无标准 `systemPrompt` 字段；HTTP `mcpServers` 与 `session/load` 属可选能力；原降级方案写 `0600` 临时文件易冲突落盘 | HTTP `mcpServers` 降级改用 15 行内置 `stdio→HTTP` 转发脚本（`env` 内存传 Token，彻底零落盘）；冻结前缀优先探针 CLI 原生 `--append-system-prompt`；续接兼容 `session/load` 与 `--resume` | §2.3 S3、§3.2、§4.2、§11 |
| V54-9 | P1 | §6.1.2 | ACP `_session/steering` 在 Adapter 入队即确认成功，若此时置 `absorbed_at` 会导致当前步旧 `delegate_task` 漏过门禁或双重注入 | **主 Agent（大脑）`steer` 统一走排队 + MCP 门禁吸收**（零竞态、全 CLI 通吃）；原生 steering 仅留给无 MCP 门禁的 Subagent | §6.1.2、§11 |
| V54-10 | P1 | §3.2、§4.3、§9.1 | 通用“熵值脱敏”会误伤 40/64 位 Git SHA / UUID；`tool_call_count` 缺首次计数与返工清零口径 | 去掉通用熵值脱敏，仅用高置信密钥前缀正则并白名单放行十六进制 SHA/Hash/UUID；`tool_call_count` 仅新 `tool_call_id` 首次 `INSERT` 时 `+1`，返工/续接清零 | §3.2、§4.3、§9.1 |
| V54-11 | P1 | §5.3、§6.3、§8.4、§10.1 | `human_active` 缺从 `waiting_review/merge_conflict/failed` 直接介入的转移；共享 `_brain_ro` 缺初始化定义与 `index.lock` 竞争处理 | §10.1 补齐多入口进入 `human_active`（含满槽排队按 `human_intervened=1` 恢复）；补齐 `_brain_ro` 初始化/重启自愈与 `index.lock` 退避重试 | §5.3、§6.3、§8.4、§10.1 |
| V54-12 | P1/P2 | §9.1、§8.1 | `permission_requests`/`tickets`/`messages.turn_id` 漏写级联动作；连接级 PRAGMA 未提示；部分唯一索引 Upsert 缺 `WHERE` 提示；`projects` 缺 `integration_alert` CHECK | 补齐 `ON DELETE CASCADE/SET NULL`、`CHECK (integration_alert IS NULL OR integration_alert_at IS NOT NULL)`、连接级 PRAGMA 与 Upsert `WHERE` 注释 | §8.1、§9.1 |
| V54-13 | P2 | §8.2、§8.5.1、§11、附录 A | `vercel/ai-elements` 强依赖 `@ai-sdk/react` 与 `streamdown`；`packages/editor` 与 `@plannotator/markdown-editor` 混用；macOS 误写 `loginctl enable-linger`；Phase 0 耗时表述不一致 | 更正前端依赖与包名说明；Phase 0 精简为 **4 项本地探针（预计 1 天）**，清理全部跨平台与表述残留 | §8.2、§8.5.1、§11、附录 A |

> **v5.4 实测验证说明**：§9.1 修订后的完整 SQLite DDL（含 `machines.transport DEFAULT 'local'`、`projects.integration_alert` CHECK、`messages.turn_id ON DELETE SET NULL`、`tasks.status='paused_guardrail'`、`tasks.stall_alert_at`、`brain_inbox_events.claimed_turn_id`、`tickets`/`permission_requests` 级联删除、13 分支 `inbox_items` VIEW、部分唯一索引 Upsert `WHERE` 与 `VACUUM` 后 FTS5 `trigram` 检索）**均已在本机 SQLite 3.54.0 上实测建表与冒烟测试通过**（退出码 0）。
