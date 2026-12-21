# HANDOFF — Nudge · 开发完成交接单（v5.4）

> **更新日期**：2026-12-21  
> **当前状态**：**M0（5/5）、Phase 0（4/4）、Phase 1a（14/14）、Phase 1b（6/6）、Phase 2（6/6）、Phase 3（5/5）全部开发完成并验证通过！**  
> （Phase 4+「轻量 Bots 群聊」按设计决定暂不支持，留待版本稳定后开发。）  
> **GitHub 仓库**：https://github.com/xiaoyc/Nudge（私有）  
> **主设计文档**：[docs/DESIGN.md](./docs/DESIGN.md) · **计划**：[docs/PLAN.md](./docs/PLAN.md) · **任务看板**：[TASKS.md](./TASKS.md)

---

## 一、快速启动 Nudge（本地 + Tailscale 手机遥控）

```bash
cd /Users/yung/Documents/Repros/Nudge

# 1. 构建前端 PWA（产物位于 packages/web/dist，由 Hub 同端口托管）
bun --cwd packages/web run build

# 2. 启动单进程 Nudge Hub（Console: 4174，MCP: 4175）
NUDGE_UI_PASSWORD="your-password" bun packages/hub/src/main.ts
```

- 电脑浏览器打开：`http://127.0.0.1:4174`（若未设 `NUDGE_UI_PASSWORD`，默认开发口令为 `nudge-dev`）
- 默认主力 CLI：`opencode acp`，默认模型：`opencode-go/deepseek-v4.1-flash`（DeepSeek V4.1 Flash 1214），同时支持 `agy acp` 与通用 ACP CLI
- 手机私网访问（禁用 Funnel）：`tailscale serve --https=443 http://127.0.0.1:4174`
- 可选推送通知：配置环境变量 `NUDGE_NTFY_URL` / `NUDGE_BARK_URL` / `NUDGE_TELEGRAM_BOT_TOKEN` + `NUDGE_TELEGRAM_CHAT_ID`

## 二、验证命令与实测结果

```bash
cd /Users/yung/Documents/Repros/Nudge
bun run typecheck                 # shared + hub + web 三包零报错
bun --cwd packages/web run build  # Vite 8 生产构建通过
bun test                          # 34 pass / 0 fail / 184 expect calls
```

覆盖范围：
- **SQLite SSOT（Homebrew 3.55.0 + `bun 1.5.0`）**：FTS5 `trigram` + `VACUUM`、`<3` 字符 `LIKE` 兜底、`CHECK`、级联删除、部分唯一索引 `ON CONFLICT ... WHERE`、13 分支 `inbox_items` 视图
- **真实 CLI 端到端**：`opencode v2.6.0`（`opencode-go/deepseek-v4.1-flash`）真实对话 + HTTP MCP Bearer 调通 `nudge.list_tasks`；`agy 1.6.1` 真实 `acp initialize`
- **真实 Worktrunk（`wt v0.85.1`）**：隔离 `WORKTRUNK_CONFIG_PATH`、`.worktreeinclude` CoW、`wt step commit`、基线漂移 rebase 复审、`wt merge --no-remove`/`--no-hooks`、`_brain_ro` 快进、`wt remove -D`/`-f -D --foreground`、6 步启动对账、`sync_upstream` 冲突告警
- **调度、记忆、Skill、工单与安全加固**：极简 `outbox_events` 租约/重试/离线暂停、`brain_inbox_events` 精确快照防吞新事件、`end_turn` CAS + 双重门控、`redirect` 门禁保护、`steer` 门禁吸收、watchdog 与 `paused_guardrail`、多文件 `archive_compact` + `stale` 并发保护、Skill hash 锁定与文件级只读挂载、跨 Bot DFS 多跳环检测 + 超时自动解挂、`HcTransport` 适配器与 §12 可选安全加固模块
- **单进程实跑冒烟**：`/api/health` 200、静态首页 `/` 200、登录 Cookie + `/api/tree` 200、独立 MCP 端口无 Token 401、`SIGTERM` 优雅退出码 0

## 三、开发模式（可选）

```bash
# 终端 1：Hub 热重载
bun run dev:hub

# 终端 2：Web Vite 热更新（自动代理 /api 和 /ws 到 4174）
bun run dev:web
```
