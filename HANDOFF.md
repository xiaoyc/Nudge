# HANDOFF — Nudge · Phase 0 启动交接单

> **更新日期**：2026-12-21  
> **当前阶段**：项目已正式更名为 **Nudge**（原设计稿代号 ADE / ybots），设计基线冻结为 **v5.4 冻结开发版**；本地目录 `/Users/yung/Documents/Repros/Nudge`、总计划与任务看板已就绪，**Phase 1a Batch 1（`P1A-01` ~ `P1A-07`）已完成并验证通过**（19/19 tests pass，含 2 个真实 `opencode-go/deepseek-v4.1-flash` 端到端测试）；正在推进 Batch 2（`P1A-08` ~ `P1A-14`）。  
> **主设计文档**：[docs/DESIGN.md](./docs/DESIGN.md)  
> **工程总计划**：[docs/PLAN.md](./docs/PLAN.md)  
> **任务看板**：[TASKS.md](./TASKS.md)

---

## 一、已冻结的核心架构决策（v5.4，勿无故推翻）

1. **传输层与运行时基线（Phase 1~2 极简务实，Phase 3 按需上云）**
   - **默认 `LocalTransport`（`machines.transport DEFAULT 'local'`）**：约 150 行 `child_process.spawn`（`detached: true`，`kill(-pid)` 整树清理），零 `sshd`、零守护进程；主 Agent 与每个 Subagent 各自独占 1 条非 PTY stdio 管道、1 个 `channel_id`、1 个 `cli_session_id`。
   - **上云底座 `herdr-core` (`hc`) 移回 Phase 3**：`hc stream` 强制 `--on <m>`、`hc put` 仅支持往已有 PTY 终端旁传单文件、`hc forward` 仅支持正向 `-L`。未来上云再插拔 `HcTransport`（传目录改 `tar | hc exec -i`，云端 MCP 监听 Tailscale 私网 IP 直连）。
   - **后端运行时锁定**：首选 **Bun + `bun:sqlite`**（macOS 启动强制 `Database.setCustomSQLite` 指向 Homebrew SQLite 动态库 + `fts_probe` 自检）；备选 **Node 24 + `better-sqlite3`**；**排除官方二进制未编译 FTS5 的 Node `node:sqlite`**。
2. **Worktree 与合并生命周期：全面委托 `Worktrunk` (`wt`)**
   - 统一注入隔离配置环境变量 **`WORKTRUNK_CONFIG_PATH=~/.nudge/wt-automation.toml`**（禁用宿主机 `[commit.generation]`、固定 `json-schema = 2` 与路径模板）。
   - CoW 依赖拷贝改用仓库根目录 **`.worktreeinclude` + `.config/wt.toml` 的 `[pre-start] copy = "wt step copy-ignored"`**（无 `cow_dirs` 字段，勿放异步 `[post-start]`）。
   - 主合并与清理链路：`wt switch -c ... --base <integration_branch> --yes` → `wt list --format=json` 解析 `items[].path` → `wt step commit --yes` → `wt step rebase <integration_branch> --yes` → **`wt merge <integration_branch> --branch <task_branch> --yes --no-remove`**（基线未变且已过 `checks` 时加 `--no-hooks`）→ Hub 原子写 `merged_sha` & `integration_tip_sha` → 清 `.nudge/` → **已合入清理 `wt remove -D <task_branch> --yes`**（取消/失败回滚/丢弃现场 **`wt remove -f -D <task_branch> --yes`**，Unix 可加 `--reap`）→ 写 `resources_released_at` 释放端口。
   - §6.3 `merging` 崩溃退回 `waiting_review` 时，必须重算写回 `base_sha`/`head_sha`。
3. **极简队列、大脑收件箱与并发正确性**
   - 常规一次性指令：已砍掉低星项目 `kvet/queuert`，直接使用 §9.1 **极简 `outbox_events` 表 + 40 行 `BEGIN IMMEDIATE` 租约轮询器**。
   - 大脑唤醒聚合：`brain_inbox_events` 增 `claimed_turn_id`，**`end_turn` 仅按本次投递的精确快照 `id IN (...)` 置 `consumed_at`**（严禁按 `instance_id` 全表置位），并在每次 `end_turn` 后复查新到事件。
   - 阻塞工单与双重门控：常规 `end_turn` 回落必须加 CAS 条件 **`WHERE status = 'busy'`**（防冲掉 `blocked_on_ticket`）；唤醒投递必须同时满足 `status = 'idle'` **且该通道无 `turns.status = 'running'`**。
   - 插话门禁（§6.1.3）：**主 Agent（大脑）`steer` 统一走排队 + MCP 门禁吸收**；`redirect` 仅拒绝工具调用，绝不置 `absorbed_at`、绝不丢弃排队消息。
   - 护栏与告警闭环：静默卡死写 `tasks.stall_alert_at`（恢复活动清零）；活跃死循环超限主动 `cancel_turn` 止血并置 **`paused_guardrail`**；`tool_call_count` 仅新 `tool_call_id` 首次 `INSERT` 计数、返工/续接清零；`inbox_items` VIEW 含 `task_stalled` 与 `task_guardrail`。
   - 脱敏与文件权限：高置信密钥前缀正则，白名单放行 40/64 位 Hex SHA 与 UUID；不对 `_brain_ro` 做 `chmod -R a-w`（同步加 `index.lock` 退避重试）；`.nudge/skills/` 仅对文件 `chmod a-w`。
   - MCP Token 零落盘：优先 ACP HTTP `mcpServers` Header（需 `mcpCapabilities.http`），不支持时降级为 15~25 行内置 **`nudge-mcp-bridge.ts`**（`stdio→HTTP`，`mcpServers[0].env` 内存传 Token）。
4. **前端架构（§8.4 & §8.5）**
   - `shadcn/ui` + Tailwind + **`vercel/ai-elements`**（依赖 `@ai-sdk/react` `UIMessage` + `streamdown`）+ **`Plannotator`**（钉 commit，第 2 周嵌入 `review-editor`）+ `cmdk` / `vaul` / `sonner` + 按需 **`xterm.js`**。
   - 砍掉 `@ag-ui/client` 与 Phase 1~2 `Google A2UI`；Hub WS 直投极简 JSON，前端 30 行投影为 `UIMessage`；3 类固定卡片用 `shadcn/ui` + Zod。
   - **Bots 群聊与自由多 Bot 协作当前暂不支持，已标记为 Phase 4+（待版本稳定后开发）**。
5. **可选加固后置（§12）**
   - 分级 Passkey、防外部篡改拦截、`sandbox-exec`/`bwrap` OS 沙箱、参数级命令黑名单、Litestream + `age` 加密备份，均延后按需开启。

---

## 二、Phase 0 前置探针执行清单（4 项纯本地必测，预计 1 天）

| 状态 | # | 探针项 | 脚本 | 通过标准 | 实测结论 / 版本 |
| :---: | :-: | :--- | :--- | :--- | :--- |
| `[x]` | **1** | **运行时 SQLite FTS5 `trigram` + v5.4 DDL 冒烟** | `scripts/phase0/01-sqlite-ddl.ts` | Bun `setCustomSQLite`（Homebrew SQLite）或 Node 24 + `better-sqlite3` 下零报错通过 `fts_probe`、全量 DDL、CHECK、级联删除与 `VACUUM` 后检索 | **PASS**：`bun 1.5.0` + `/opt/homebrew/opt/sqlite/lib/libsqlite3.dylib`（**SQLite 3.55.0**），全量 DDL/CHECK/Upsert `WHERE`/级联/FTS5 `trigram` 零报错通过 |
| `[x]` | **2** | **`Worktrunk` (`wt`) 隔离配置 + 非默认集成分支全链路** | `scripts/phase0/02-worktrunk.sh` | 隔离配置无 LLM 触发、`wt merge --no-remove`/`--no-hooks` 正确 fast-forward、`wt remove -D` 删除非默认集成分支任务分支、`-f -D` 清理脏目录 | **PASS（`wt v0.85.1`）**，实测捕获 **4 条必守自动化参数**：① `wt switch` 必加 `--no-cd`（防弹安装 shell integration）；② JSON Schema 2 路径字段为 **`items[].worktree.path`**（非 `items[].path`）；③ `wt remove` 必加 **`--foreground`**（默认后台删除）；④ Hub 调 `wt` 必关 stdin（`</dev/null` / `stdin: 'ignore'`，防 `step commit`/`merge` 弹 LLM 配置询问） |
| `[x]` | **3** | **首选 1 家主力 CLI 的 ACP 全生命周期** | `scripts/phase0/03-cli-acp.ts` | 非 PTY stdio 管道 JSON 完整、`session/cancel`、`kill(-pid)` 整树清理、续接、`--append-system-prompt`、`request_permission`、Skill 屏蔽矩阵明确 | **PASS（`bun 1.5.0` 实测）**：<br>• `opencode v2.6.0`：`protocolVersion=1`、`loadSession=true`、`mcpCapabilities.http=true`、`steering.supported=true`、`resume/fork/close/delete`、`kill(-pid)` 正常<br>• `agy 1.6.1`：`protocolVersion=1`、`loadSession=true`、`mcpCapabilities.http=true`、`antigravity.systemPrompt.append=true`、`turnUsage=true`、`--mode plan`、`--settings`、`--disable-slash-commands`、`kill(-pid)` 正常<br>（注：Phase 1a 实现 Adapter 时继续补验 `session/new` / `session/cancel` / `request_permission` 回调覆盖面） |
| `[x]` | **4** | **MCP Token 零落盘注入** | `scripts/phase0/04-mcp-token.ts` + `nudge-mcp-bridge.ts` | 本地 Mock MCP Server 收到新 Bearer Token（ACP HTTP `mcpServers` 或 `stdio→HTTP` 桥接），全程不落盘、不进 `ps eww` | **PASS（`bun 1.5.0`）**：`nudge-mcp-bridge.ts` 端到端携带 `Authorization: Bearer <nonce>` 调通 Mock HTTP MCP Server；且 `opencode v2.6.0` 与 `agy 1.6.1` 均原生声明 `mcpCapabilities.http = true` |

---

## 三、已就绪环境与 GitHub 仓库

- **GitHub 仓库**：https://github.com/xiaoyc/Nudge（私有，`origin/main` 已绑定）
- **本机工具链**：`bun 1.5.0` · Homebrew `sqlite 3.55.0` · `wt v0.85.1` · `opencode v2.6.0` · `agy 1.6.1`
- **下一步**：新开会话打开 `/Users/yung/Documents/Repros/Nudge`，直接按 `TASKS.md` 启动 **Phase 1a（`P1A-01` → `P1A-14`）**！
