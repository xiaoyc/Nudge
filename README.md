# Nudge

> 100% 白盒可控、零遥测、本机极速写代码 + 手机随时遥控的个人多 Bot 编码协作中枢（原设计稿代号 ADE / ybots）。

## 当前状态

- **架构基线**：v5.4 冻结开发版（已完成四轮架构评审与 SQLite 3.54.0 DDL 实测）
- **当前阶段**：**Phase 0（前置探针）** — 本地仓库、总计划与任务看板已就绪
- **本地路径**：`/Users/yung/Documents/Repros/Nudge`
- **GitHub 仓库名**：`Nudge`

## 核心技术栈（v5.4 冻结）

- **后端运行时**：Bun + `bun:sqlite`（macOS 启动强制 `Database.setCustomSQLite` 指向 Homebrew SQLite；备选 Node 24 + `better-sqlite3`；排除无 FTS5 的 `node:sqlite`）
- **传输层**：Phase 1~2 默认 `LocalTransport`（~150 行 `spawn` + 独立进程组 `-pid` 清理）；Phase 3 上云按需插拔 `HcTransport`（`herdr-core`）/ `SshTransport`
- **Worktree 与合并**：`Worktrunk` (`wt`) + 隔离配置 `WORKTRUNK_CONFIG_PATH=~/.nudge/wt-automation.toml` + `.worktreeinclude` CoW + `wt merge --no-remove` + `wt remove -D` / `-f -D`
- **调度与收件箱**：极简 `outbox_events`（40 行 `BEGIN IMMEDIATE` 轮询器，不引入 `kvet/queuert`）+ 精确快照消费 `brain_inbox_events` + 13 分支 `inbox_items` SQL VIEW
- **前端**：React + TypeScript + Vite + Tailwind CSS + `shadcn/ui` + `vercel/ai-elements`（Hub WS 直投 `UIMessage`，不引入 `@ag-ui/client` / Phase 1~2 `A2UI`）+ Plannotator `review-editor`（钉 commit）

## 目录结构

```text
Nudge/
├── README.md
├── HANDOFF.md          # Phase 0 探针状态与跨会话交接单
├── TASKS.md            # 可执行任务看板（带 DoD 与依赖）
├── docs/
│   ├── DESIGN.md       # Nudge v5.4 冻结开发版总体设计方案
│   └── PLAN.md         # 分阶段工程实施总计划（M0 → P0 → P1a/1b → P2 → P3 → P4+）
└── scripts/
    └── phase0/         # 4 项纯本地前置探针脚本（可复跑）
```

## 文档入口

- 总体设计：[docs/DESIGN.md](./docs/DESIGN.md)
- 实施总计划：[docs/PLAN.md](./docs/PLAN.md)
- 任务看板：[TASKS.md](./TASKS.md)
- 交接与探针回填：[HANDOFF.md](./HANDOFF.md)

## 本机依赖准备（macOS）

```bash
# 安装运行时、Homebrew SQLite（FTS5 trigram）与 Worktrunk
brew install oven-sh/bun/bun sqlite worktrunk

# 登录 GitHub 并创建/推送同名私有仓库
gh auth login
gh repo create Nudge --private --description "Nudge — Personal white-box multi-bot coding hub" --source=. --remote=origin --push
```
