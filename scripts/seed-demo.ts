import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
  LocalTransport,
  handleWorkerEndTurn,
  insertMessage,
  nudgePrepare,
  openDatabase,
  upsertToolCallMessage,
} from "../packages/hub/src/index.ts";

const BASE_URL = (process.env.NUDGE_HUB_URL ?? "http://127.0.0.1:4174").replace(/\/$/, "");
const PASSWORD = process.env.NUDGE_UI_PASSWORD ?? "nudge-dev";
const DB_PATH = process.env.NUDGE_DB_PATH ?? join(homedir(), ".nudge", "nudge.db");
const DEMO_REPO = join(homedir(), ".nudge", "demo-repo");
const DEMO_SKILLS_ROOT = join(homedir(), ".nudge", "demo-skills");

const PROJECT_ID = "proj_demo_nebula";
const INTEGRATION_BRANCH = `nudge/${PROJECT_ID}/integration`;

interface ApiClient {
  get<T>(path: string): Promise<T>;
  post<T>(path: string, body?: unknown): Promise<T>;
}

async function createAuthedClient(): Promise<ApiClient> {
  const health = await fetch(`${BASE_URL}/api/health`);
  if (!health.ok) {
    throw new Error(`Hub health check failed: ${health.status} ${await health.text()}`);
  }
  const loginRes = await fetch(`${BASE_URL}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: BASE_URL },
    body: JSON.stringify({ password: PASSWORD }),
  });
  if (!loginRes.ok) {
    throw new Error(`Hub login failed: ${loginRes.status} ${await loginRes.text()}`);
  }
  const setCookie = loginRes.headers.get("set-cookie");
  if (!setCookie) {
    throw new Error("Login succeeded but no set-cookie header was returned");
  }
  const cookie = setCookie.split(";")[0]!;

  async function request<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
    const res = await fetch(`${BASE_URL}${path}`, {
      method,
      headers: {
        cookie,
        origin: BASE_URL,
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    if (!res.ok) {
      throw new Error(`${method} ${path} failed (${res.status}): ${text}`);
    }
    return JSON.parse(text) as T;
  }

  return {
    get: <T>(path: string) => request<T>("GET", path),
    post: <T>(path: string, body?: unknown) => request<T>("POST", path, body),
  };
}

function writeFileEnsureDir(filePath: string, content: string): void {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, content, "utf8");
}

function runGitSync(cwd: string, args: string[]): string {
  const proc = Bun.spawnSync(["git", ...args], {
    cwd,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  if (proc.exitCode !== 0) {
    throw new Error(
      `git ${args.join(" ")} failed (${proc.exitCode}): ${proc.stderr.toString() || proc.stdout.toString()}`
    );
  }
  return proc.stdout.toString().trim();
}

function ensureDemoRepo(): void {
  const gitDir = join(DEMO_REPO, ".git");
  if (existsSync(gitDir)) {
    console.log(`[repo] exists at ${DEMO_REPO}, skipping init`);
    return;
  }
  mkdirSync(DEMO_REPO, { recursive: true });
  runGitSync(DEMO_REPO, ["init", "-b", "main"]);
  runGitSync(DEMO_REPO, ["config", "user.name", "Nudge Demo"]);
  runGitSync(DEMO_REPO, ["config", "user.email", "demo@nudge.local"]);

  writeFileEnsureDir(
    join(DEMO_REPO, "README.md"),
    `# 星云工单系统 (Nebula Ticket System)

面向研发协作的轻量级工单与审批演示仓库，供 Nudge Hub 演示多 Agent 协作、Worktree 隔离开发与 Code Review 合并流。

## 目录结构

- \`src/server.ts\`：HTTP 服务与健康检查入口
- \`src/auth.ts\`：Access / Refresh JWT 会话签发与校验
- \`src/ui/LoginCard.tsx\`：移动端自适应登录卡片（Liquid Glass Tokens）
- \`tests/auth.test.ts\`：鉴权模块基础单测

## 开发与测试

\`\`\`bash
bun test
\`\`\`
`
  );

  writeFileEnsureDir(
    join(DEMO_REPO, "package.json"),
    JSON.stringify(
      {
        name: "nebula-ticket-demo",
        version: "0.1.0",
        private: true,
        type: "module",
        scripts: {
          start: "bun src/server.ts",
          test: "bun test",
        },
      },
      null,
      2
    ) + "\n"
  );

  writeFileEnsureDir(
    join(DEMO_REPO, "src/server.ts"),
    `import { issueSession, verifyAccessToken } from "./auth.ts";

export interface TicketSummary {
  id: string;
  title: string;
  status: "open" | "in_progress" | "resolved";
}

export function createDemoServer(port = 4300) {
  return Bun.serve({
    port,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/health") {
        return Response.json({ ok: true, service: "nebula-ticket" });
      }
      if (url.pathname === "/api/login" && req.method === "POST") {
        const body = (await req.json().catch(() => ({}))) as { userId?: string };
        if (!body.userId) {
          return Response.json({ error: "userId required" }, { status: 400 });
        }
        return Response.json(issueSession(body.userId));
      }
      if (url.pathname === "/api/tickets") {
        const auth = req.headers.get("authorization") ?? "";
        const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
        const payload = verifyAccessToken(token);
        if (!payload) {
          return Response.json({ error: "Unauthorized" }, { status: 401 });
        }
        const tickets: TicketSummary[] = [
          { id: "NEB-101", title: "移动端登录页适配液态玻璃卡片", status: "resolved" },
          { id: "NEB-102", title: "接入 Refresh Token 自动轮换", status: "in_progress" },
        ];
        return Response.json({ userId: payload.sub, tickets });
      }
      return Response.json({ error: "Not Found" }, { status: 404 });
    },
  });
}
`
  );

  writeFileEnsureDir(
    join(DEMO_REPO, "src/auth.ts"),
    `import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export interface TokenPayload {
  sub: string;
  typ: "access" | "refresh";
  exp: number;
}

export interface SessionTokens {
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
}

const DEFAULT_SECRET = process.env.NEBULA_JWT_SECRET ?? "nebula-demo-dev-secret";
const ACCESS_TTL_SEC = 15 * 60;
const REFRESH_TTL_SEC = 7 * 24 * 60 * 60;

function base64UrlEncode(input: string): string {
  return Buffer.from(input, "utf8").toString("base64url");
}

function sign(data: string, secret = DEFAULT_SECRET): string {
  return createHmac("sha256", secret).update(data).digest("base64url");
}

export function createJwt(payload: TokenPayload, secret = DEFAULT_SECRET): string {
  const header = base64UrlEncode(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const body = base64UrlEncode(JSON.stringify(payload));
  const sig = sign(\`\${header}.\${body}\`, secret);
  return \`\${header}.\${body}.\${sig}\`;
}

export function verifyJwt(token: string, secret = DEFAULT_SECRET): TokenPayload | null {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const [header, body, sig] = parts;
  if (!header || !body || !sig) return null;
  const expected = sign(\`\${header}.\${body}\`, secret);
  const a = Buffer.from(sig, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as TokenPayload;
    if (typeof parsed.exp !== "number" || parsed.exp < Math.floor(Date.now() / 1000)) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function issueSession(userId: string, nowSec = Math.floor(Date.now() / 1000)): SessionTokens {
  const accessToken = createJwt({ sub: userId, typ: "access", exp: nowSec + ACCESS_TTL_SEC });
  const refreshToken = createJwt({ sub: userId, typ: "refresh", exp: nowSec + REFRESH_TTL_SEC });
  return { accessToken, refreshToken, expiresIn: ACCESS_TTL_SEC };
}

export function verifyAccessToken(token: string): TokenPayload | null {
  const payload = verifyJwt(token);
  if (!payload || payload.typ !== "access") return null;
  return payload;
}

export function generateOpaqueId(): string {
  return randomBytes(12).toString("hex");
}
`
  );

  writeFileEnsureDir(
    join(DEMO_REPO, "src/ui/LoginCard.tsx"),
    `import React from "react";

export interface LoginCardProps {
  onSubmit?: (email: string) => void;
  loading?: boolean;
  errorMessage?: string | null;
}

export function LoginCard({ onSubmit, loading = false, errorMessage }: LoginCardProps) {
  const [email, setEmail] = React.useState("");

  return (
    <section
      className="mx-auto w-full max-w-sm rounded-3xl border border-white/25 bg-white/70 p-6 shadow-xl backdrop-blur-xl"
      aria-label="星云工单系统登录"
    >
      <header className="mb-5 space-y-1">
        <p className="text-xs font-medium tracking-wide text-slate-500">NEBULA WORKSPACE</p>
        <h1 className="text-xl font-semibold text-slate-900">登录星云工单系统</h1>
      </header>

      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          onSubmit?.(email.trim());
        }}
      >
        <label className="block space-y-1.5">
          <span className="text-xs font-medium text-slate-700">工作邮箱</span>
          <input
            type="email"
            required
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            placeholder="you@nebula.local"
            className="h-11 w-full rounded-2xl border border-slate-200 bg-white/80 px-3.5 text-sm text-slate-900 outline-none focus:border-sky-500 focus:ring-2 focus:ring-sky-500/25"
          />
        </label>

        {errorMessage && (
          <p role="alert" className="rounded-xl bg-rose-50 px-3 py-2 text-xs text-rose-700">
            {errorMessage}
          </p>
        )}

        <button
          type="submit"
          disabled={loading}
          className="h-11 w-full rounded-2xl bg-slate-900 text-sm font-medium text-white transition hover:bg-slate-800 disabled:opacity-60"
        >
          {loading ? "正在验证…" : "继续"}
        </button>
      </form>
    </section>
  );
}
`
  );

  writeFileEnsureDir(
    join(DEMO_REPO, "tests/auth.test.ts"),
    `import { describe, expect, test } from "bun:test";
import { issueSession, verifyAccessToken, verifyJwt } from "../src/auth.ts";

describe("nebula auth baseline", () => {
  test("issues valid access and refresh tokens", () => {
    const tokens = issueSession("u_alice");
    const access = verifyAccessToken(tokens.accessToken);
    const refresh = verifyJwt(tokens.refreshToken);

    expect(access?.sub).toBe("u_alice");
    expect(access?.typ).toBe("access");
    expect(refresh?.typ).toBe("refresh");
  });

  test("rejects refresh token as access token", () => {
    const tokens = issueSession("u_bob");
    expect(verifyAccessToken(tokens.refreshToken)).toBeNull();
  });

  test("rejects expired tokens", () => {
    const expired = issueSession("u_carol", Math.floor(Date.now() / 1000) - 3600);
    expect(verifyAccessToken(expired.accessToken)).toBeNull();
  });
});
`
  );

  runGitSync(DEMO_REPO, ["add", "-A"]);
  runGitSync(DEMO_REPO, ["commit", "-m", "chore: initialize Nebula Ticket System demo repository"]);
  console.log(`[repo] initialized ${DEMO_REPO} on main`);
}

function ensureDemoSkillFiles(): { guideDir: string; a11yDir: string } {
  const guideDir = join(DEMO_SKILLS_ROOT, "nebula-project-guide");
  const a11yDir = join(DEMO_SKILLS_ROOT, "ui-a11y-audit");

  writeFileEnsureDir(
    join(guideDir, "SKILL.md"),
    `---
name: nebula-project-guide
version: 1.0.0
description: 星云工单系统的架构约定、鉴权协议、单测基线与设计 Token
---

# 星云工单系统研发规范 (Project Skill)

## 1. 架构分层
- \`src/server.ts\`：仅负责路由编排、参数校验与响应序列化，不直接操作加密原语。
- \`src/auth.ts\`：集中维护 JWT 签发、验签与 Refresh Token 轮换状态机。
- \`src/ui/\`：无业务副作用的 React 展示组件，统一使用液态玻璃 Token。

## 2. 鉴权协议
- Access Token 有效期为 \`15 分钟\`，Refresh Token 有效期为 \`7 天\`。
- Refresh Token 必须携带 \`jti\` 与 \`fam\`（token family），发生重放时须立即吊销整条家族链。
- 严禁把 Refresh Token 当作 Bearer Access Token 放行。

## 3. 测试基线
- 任何涉及 \`src/auth.ts\` 的改动都必须同步补齐 \`tests/auth.test.ts\` 的正常、过期、伪造与重放用例。
- 合并前通过 \`bun test\`，保持零外部网络依赖。

## 4. UI Token
- 卡片圆角：\`rounded-3xl\`（24px）
- 控件最小触控热区高度：\`44px\`（\`h-11\`）
- 玻璃表面：\`bg-white/70 backdrop-blur-xl border-white/25\`
`
  );

  writeFileEnsureDir(
    join(a11yDir, "SKILL.md"),
    `---
name: ui-a11y-audit
version: 0.9.0
description: 检查对比度、触控热区、键盘导航与移动端底栏可读性
---

# 无障碍与移动端适配审计清单

## 对比度与可读性
- [ ] 正文与背景对比度满足 WCAG AA >= 4.5:1（玻璃浮层叠加暗背景时必须补充半透明遮罩）。
- [ ] 表单错误文案使用 \`role="alert"\`，不能仅依赖边框颜色表达错误态。

## 触控热区与移动底栏
- [ ] 所有主操作按钮、输入框与底栏导航项高度不低于 \`44px\`。
- [ ] 底栏预留 \`env(safe-area-inset-bottom)\`，避免遮挡主列表最后一项。

## 键盘导航
- [ ] 弹窗与审查抽屉支持 \`Escape\` 关闭并恢复焦点。
- [ ] 所有纯图标按钮具备清晰的 \`aria-label\`。
`
  );

  return { guideDir, a11yDir };
}

async function seedViaApi(api: ApiClient) {
  // 3. Project
  const { projects } = await api.get<{ projects: Array<{ project_id: string }> }>("/api/projects");
  if (!projects.some((p) => p.project_id === PROJECT_ID)) {
    await api.post("/api/projects", {
      project_id: PROJECT_ID,
      display_name: "星云工单系统 (Nebula Demo)",
      repo_path: DEMO_REPO,
      base_branch: "main",
      integration_branch: INTEGRATION_BRANCH,
    });
    console.log(`[project] created ${PROJECT_ID}`);
  } else {
    console.log(`[project] ${PROJECT_ID} already exists`);
  }

  // 4. Bots & Instances
  const botDefs = [
    { bot_id: "bot_pm", display_name: "产品经理 PM" },
    { bot_id: "bot_dev", display_name: "全栈开发 Dev" },
    { bot_id: "bot_qa", display_name: "质量测试 QA" },
    { bot_id: "bot_design", display_name: "交互设计 Design" },
  ];
  const instDefs = [
    { instance_id: "inst_demo_pm", bot_id: "bot_pm", display_name: "PM · 星云工单" },
    { instance_id: "inst_demo_dev", bot_id: "bot_dev", display_name: "开发 · 星云工单" },
    { instance_id: "inst_demo_qa", bot_id: "bot_qa", display_name: "测试 · 星云工单" },
    { instance_id: "inst_demo_design", bot_id: "bot_design", display_name: "设计 · 星云工单" },
  ];

  const { bots } = await api.get<{ bots: Array<{ bot_id: string }> }>("/api/bots");
  const botIds = new Set(bots.map((b) => b.bot_id));
  for (const b of botDefs) {
    if (!botIds.has(b.bot_id)) {
      await api.post("/api/bots", b);
      console.log(`[bot] created ${b.bot_id}`);
    }
  }

  const { instances } = await api.get<{ instances: Array<{ instance_id: string }> }>(
    "/api/instances"
  );
  const instIds = new Set(instances.map((i) => i.instance_id));
  for (const inst of instDefs) {
    if (!instIds.has(inst.instance_id)) {
      await api.post("/api/instances", {
        ...inst,
        project_id: PROJECT_ID,
      });
      console.log(`[instance] created ${inst.instance_id}`);
    }
  }

  // 5. Skills
  const { guideDir, a11yDir } = ensureDemoSkillFiles();
  const skillState = await api.get<{
    skills: Array<{ skill_id: string; version: string; status: string }>;
    bindings: Array<{ instance_id: string; skill_id: string; skill_version: string }>;
  }>("/api/skills");

  let guideSkill = skillState.skills.find(
    (s) => s.skill_id === "nebula-project-guide" && s.version === "1.0.0"
  );
  if (!guideSkill) {
    const imported = await api.post<{ skill: { skill_id: string; version: string; status: string } }>(
      "/api/skills/import",
      {
        sourceType: "local",
        skillId: "nebula-project-guide",
        version: "1.0.0",
        name: "星云项目研发规范 (Project Skill)",
        description: "星云工单系统的架构约定、鉴权协议、单测基线与设计 Token",
        sourceDir: guideDir,
      }
    );
    guideSkill = imported.skill;
    console.log("[skill] imported nebula-project-guide@1.0.0");
  }
  if (guideSkill.status !== "approved") {
    await api.post("/api/skills/status", {
      skillId: "nebula-project-guide",
      version: "1.0.0",
      status: "approved",
    });
    console.log("[skill] approved nebula-project-guide@1.0.0");
  }

  for (const inst of instDefs) {
    const alreadyBound = skillState.bindings.some(
      (b) =>
        b.instance_id === inst.instance_id &&
        b.skill_id === "nebula-project-guide" &&
        b.skill_version === "1.0.0"
    );
    if (!alreadyBound) {
      await api.post("/api/skills/bind", {
        instanceId: inst.instance_id,
        skillId: "nebula-project-guide",
        skillVersion: "1.0.0",
        scope: "both",
      });
      console.log(`[skill] bound nebula-project-guide@1.0.0 -> ${inst.instance_id}`);
    }
  }

  const hasA11y = skillState.skills.some(
    (s) => s.skill_id === "ui-a11y-audit" && s.version === "0.9.0"
  );
  if (!hasA11y) {
    await api.post("/api/skills/import", {
      sourceType: "local",
      skillId: "ui-a11y-audit",
      version: "0.9.0",
      name: "无障碍与移动端适配审计",
      description: "检查对比度、触控热区、键盘导航与移动端底栏可读性",
      sourceDir: a11yDir,
    });
    console.log("[skill] imported ui-a11y-audit@0.9.0 (pending_review)");
  }

  // 6. Memory SSOT & Pending Proposal
  const { docs: existingDocs } = await api.get<{
    docs: Array<{
      doc_id: string;
      scope: "shared" | "global" | "project";
      bot_id: string | null;
      project_id: string | null;
      rel_path: string;
      version: number;
      content: string;
    }>;
  }>("/api/memory/docs");

  async function ensureMemoryDoc(input: {
    scope: "shared" | "global" | "project";
    botId?: string | null;
    projectId?: string | null;
    kind: "user_profile" | "bot_card" | "memory" | "topic" | "history";
    relPath: string;
    title: string;
    summary: string;
    content: string;
  }) {
    const botId = input.scope === "shared" ? null : (input.botId ?? null);
    const projectId = input.scope === "project" ? (input.projectId ?? null) : null;
    const found = existingDocs.find(
      (d) =>
        d.scope === input.scope &&
        (d.bot_id ?? null) === botId &&
        (d.project_id ?? null) === projectId &&
        d.rel_path === input.relPath
    );
    if (found) return found;
    const res = await api.post<{
      doc: {
        doc_id: string;
        scope: "shared" | "global" | "project";
        bot_id: string | null;
        project_id: string | null;
        rel_path: string;
        version: number;
        content: string;
      };
    }>("/api/memory/docs", input);
    console.log(`[memory] created ${input.scope}:${botId ?? "-"}:${projectId ?? "-"}:${input.relPath} (v${res.doc.version})`);
    return res.doc;
  }

  await ensureMemoryDoc({
    scope: "shared",
    kind: "user_profile",
    relPath: "USER.md",
    title: "用户协作偏好",
    summary: "评审偏好、语言习惯与风险红线",
    content: `# 用户协作偏好

- **沟通语言**：默认使用简洁清晰的中文汇报，关键标识符与路径保留英文原文。
- **审查偏好**：涉及鉴权、数据库迁移、合并锁的改动，必须先展示真实 Diff 与测试结果再合并。
- **发布策略**：所有子任务先合入集成分支 \`${INTEGRATION_BRANCH}\`，确认回归通过后再由人类统一 Promote 到 \`main\`。
- **移动端体验**：关注 390px 窄屏可读性、44px 触控热区与 Liquid Glass 浮层对比度。
`,
  });

  const botCards = [
    {
      botId: "bot_pm",
      title: "产品经理 PM · 角色卡",
      summary: "需求拆解、验收标准与跨角色排期协调",
      content: `# 产品经理 PM (Role Card)

- **核心职责**：把业务目标拆解为可独立合并的垂直切片（Vertical Slice），维护验收标准与风险清单。
- **协作方式**：通过跨 Bot 工单与设计、开发、测试对齐依赖，避免阻塞主链路。
- **输出规范**：每项需求包含背景、非目标、验收条件与回滚方案。
`,
    },
    {
      botId: "bot_dev",
      title: "全栈开发 Dev · 角色卡",
      summary: "架构实现、Worktree 隔离开发与单元测试",
      content: `# 全栈开发 Dev (Role Card)

- **核心职责**：在独立 Worktree 分支实现功能与修复，提交可审查的最小 Diff 与单测覆盖。
- **工程纪律**：遵守 \`nebula-project-guide\` Skill；禁止绕过类型校验或删除失败断言。
- **记忆维护**：发现跨任务复用的架构约束时，通过 \`/review\` 提案申请写入 \`MEMORY.md\`。
`,
    },
    {
      botId: "bot_qa",
      title: "质量测试 QA · 角色卡",
      summary: "回归矩阵、边界用例与风险签核",
      content: `# 质量测试 QA (Role Card)

- **核心职责**：设计端到端与边界用例矩阵，重点验证鉴权失效、重放攻击、并发与弱网重试。
- **验收原则**：所有 Bug 报告须附带可复现步骤、实际/预期差异与影响范围。
`,
    },
    {
      botId: "bot_design",
      title: "交互设计 Design · 角色卡",
      summary: "视觉 Token、液态玻璃规范与无障碍体验",
      content: `# 交互设计 Design (Role Card)

- **核心职责**：维护移动端液态玻璃视觉 Token、圆角与间距体系，把关对比度与键盘导航体验。
- **交付标准**：规范必须可直接映射到 Tailwind 原子类与响应式断点。
`,
    },
  ];

  for (const card of botCards) {
    await ensureMemoryDoc({
      scope: "global",
      botId: card.botId,
      kind: "bot_card",
      relPath: "BOT_CARD.md",
      title: card.title,
      summary: card.summary,
      content: card.content,
    });
  }

  const devMemoryDoc = await ensureMemoryDoc({
    scope: "project",
    botId: "bot_dev",
    projectId: PROJECT_ID,
    kind: "memory",
    relPath: "MEMORY.md",
    title: "项目开发记忆 · 星云工单",
    summary: "当前集成分支约定、鉴权基线与待沉淀决策",
    content: `# 星云工单系统 · 开发记忆

## 仓库与分支
- 主分支：\`main\`
- 集成分支：\`${INTEGRATION_BRANCH}\`
- 测试基线：\`bun test\`（当前覆盖 JWT 签发与基础验签）

## 已知约束
- \`src/auth.ts\` 目前仅提供无状态 Access/Refresh JWT，尚未记录 token family 与吊销状态。
- \`src/ui/LoginCard.tsx\` 已采用液态玻璃 Token，后续新增表单需沿用 \`h-11\` 触控高度。
`,
  });

  await ensureMemoryDoc({
    scope: "project",
    botId: "bot_dev",
    projectId: PROJECT_ID,
    kind: "topic",
    relPath: "topics/auth-architecture.md",
    title: "鉴权架构与令牌轮换",
    summary: "JWT Access/Refresh 双令牌设计、防重放与吊销策略",
    content: `# 鉴权架构与令牌轮换 (Topic)

## 双令牌模型
1. **Access Token**：短生命周期（15 分钟），仅用于业务 API 鉴权。
2. **Refresh Token**：长生命周期（7 天），携带 \`jti\` 与 \`fam\` 字段，每次刷新必须签发新对并作废旧 \`jti\`。

## 重放检测
若已作废的 \`jti\` 再次提交刷新请求，视为凭据泄露，立即把整个 \`fam\` 家族标记为 revoked，迫使用户重新登录。

## 演进路线
- Phase 1（当前 Demo）：进程内 \`RefreshStore\` 验证状态机与单测边界。
- Phase 2（生产化）：切换至持久化 KV / SQLite，并记录设备指纹与审计日志。
`,
  });

  const { proposals } = await api.get<{
    proposals: Array<{
      proposal_id: string;
      instance_id: string;
      action_type: string;
      status: string;
      changes_json: string;
    }>;
  }>("/api/memory/proposals");

  const hasPendingDevProposal = proposals.some(
    (p) =>
      p.instance_id === "inst_demo_dev" &&
      p.action_type === "update_memory" &&
      p.status === "pending" &&
      p.changes_json.includes('"MEMORY.md"')
  );

  if (!hasPendingDevProposal) {
    const proposedBody = `${devMemoryDoc.content.trim()}

## JWT Refresh Rotation 决策（待确认）
- 在 \`src/auth.ts\` 中新增 \`jti\` 与 \`fam\` 声明，由 \`rotateRefreshToken()\` 执行一次性轮换。
- 检测到旧 Refresh Token 重放时，自动吊销整条 token family，返回 \`null\` 并由上层触发 401。
- 回归测试需覆盖：正常轮换、重复使用触发家族吊销、跨用户伪造签名拦截。
`;
    const diffPreview = [
      "--- a/MEMORY.md",
      "+++ b/MEMORY.md",
      "@@ -10,3 +10,8 @@",
      " ## 已知约束",
      " - `src/auth.ts` 目前仅提供无状态 Access/Refresh JWT，尚未记录 token family 与吊销状态。",
      " - `src/ui/LoginCard.tsx` 已采用液态玻璃 Token，后续新增表单需沿用 `h-11` 触控高度。",
      "+",
      "+## JWT Refresh Rotation 决策（待确认）",
      "+- 在 `src/auth.ts` 中新增 `jti` 与 `fam` 声明，由 `rotateRefreshToken()` 执行一次性轮换。",
      "+- 检测到旧 Refresh Token 重放时，自动吊销整条 token family，返回 `null` 并由上层触发 401。",
      "+- 回归测试需覆盖：正常轮换、重复使用触发家族吊销、跨用户伪造签名拦截。",
    ].join("\n");

    const { proposal } = await api.post<{ proposal: { proposal_id: string } }>(
      "/api/memory/proposals",
      {
        instanceId: "inst_demo_dev",
        actionType: "update_memory",
        diffPreview,
        changes: [
          {
            target_scope: "project",
            target_path: "MEMORY.md",
            kind: "memory",
            title: "项目开发记忆 · 星云工单",
            summary: "沉淀 JWT Refresh Rotation 轮换与重放吊销决策",
            base_version: devMemoryDoc.version,
            proposed_body: proposedBody,
          },
        ],
      }
    );
    console.log(`[memory] created pending proposal ${proposal.proposal_id} (base_version=${devMemoryDoc.version})`);
  } else {
    console.log("[memory] pending update_memory proposal for MEMORY.md already exists");
  }
}

async function seedViaDatabase() {
  const db = openDatabase(DB_PATH);
  const transport = new LocalTransport();
  const now = Date.now();

  const countMessages = (channelId: string): number =>
    (db.query("SELECT COUNT(*) AS c FROM messages WHERE channel_id = ?").get(channelId) as { c: number }).c;

  const ensureChannel = (channelId: string, type: "task_chat" | "ticket", title: string, createdAt = now) => {
    db.query(
      "INSERT OR IGNORE INTO channels (channel_id, type, title, status, created_at) VALUES (?, ?, ?, 'open', ?)"
    ).run(channelId, type, title, createdAt);
  };

  try {
    // Task 1: waiting_review with REAL git diff
    const t1Id = "t_demo_jwt_refresh";
    const t1Slug = "jwt-refresh-rotation";
    const t1Branch = `task/${t1Id}-${t1Slug}`;
    const t1Ch = `ch_task_${t1Id}`;
    const t1Exists = db.query("SELECT task_id FROM tasks WHERE task_id = ?").get(t1Id);

    if (!t1Exists) {
      ensureChannel(t1Ch, "task_chat", t1Slug, now - 45 * 60_000);
      // IMPORTANT: insert as 'preparing' (NEVER 'queued') so the live daemon does not claim it
      db.query(
        `INSERT INTO tasks (
          task_id, instance_id, channel_id, machine_id, slug, branch_name,
          status, prep_step, brief, status_changed_at, created_at, updated_at
        ) VALUES (?, 'inst_demo_dev', ?, 'local', ?, ?, 'preparing', 0, ?, ?, ?, ?)`
      ).run(
        t1Id,
        t1Ch,
        t1Slug,
        t1Branch,
        "实现 JWT Refresh Token 一次性轮换与重放检测（fam + jti），并在 tests/auth.test.ts 补充轮换与家族吊销单测。",
        now - 45 * 60_000,
        now - 45 * 60_000,
        now - 45 * 60_000
      );

      const prep1 = await nudgePrepare(db, transport, t1Id);
      console.log(`[task] prepared ${t1Id} at ${prep1.worktreePath}`);

      writeFileEnsureDir(
        join(prep1.worktreePath, "src/auth.ts"),
        `import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export interface TokenPayload {
  sub: string;
  typ: "access" | "refresh";
  exp: number;
  jti?: string;
  fam?: string;
}

export interface SessionTokens {
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
  familyId: string;
}

const DEFAULT_SECRET = process.env.NEBULA_JWT_SECRET ?? "nebula-demo-dev-secret";
const ACCESS_TTL_SEC = 15 * 60;
const REFRESH_TTL_SEC = 7 * 24 * 60 * 60;

/**
 * In-memory refresh rotation ledger for demo & unit tests.
 * Tracks active jti per family and immediately revokes the whole family on replay.
 */
const activeRefreshByFamily = new Map<string, string>();
const consumedRefreshJtis = new Set<string>();
const revokedFamilies = new Set<string>();

function base64UrlEncode(input: string): string {
  return Buffer.from(input, "utf8").toString("base64url");
}

function sign(data: string, secret = DEFAULT_SECRET): string {
  return createHmac("sha256", secret).update(data).digest("base64url");
}

export function createJwt(payload: TokenPayload, secret = DEFAULT_SECRET): string {
  const header = base64UrlEncode(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const body = base64UrlEncode(JSON.stringify(payload));
  const sig = sign(\`\${header}.\${body}\`, secret);
  return \`\${header}.\${body}.\${sig}\`;
}

export function verifyJwt(token: string, secret = DEFAULT_SECRET): TokenPayload | null {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const [header, body, sig] = parts;
  if (!header || !body || !sig) return null;
  const expected = sign(\`\${header}.\${body}\`, secret);
  const a = Buffer.from(sig, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as TokenPayload;
    if (typeof parsed.exp !== "number" || parsed.exp < Math.floor(Date.now() / 1000)) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function issueSession(
  userId: string,
  nowSec = Math.floor(Date.now() / 1000),
  familyId = generateOpaqueId()
): SessionTokens {
  const jti = generateOpaqueId();
  const accessToken = createJwt({ sub: userId, typ: "access", exp: nowSec + ACCESS_TTL_SEC });
  const refreshToken = createJwt({
    sub: userId,
    typ: "refresh",
    exp: nowSec + REFRESH_TTL_SEC,
    jti,
    fam: familyId,
  });
  activeRefreshByFamily.set(familyId, jti);
  return { accessToken, refreshToken, expiresIn: ACCESS_TTL_SEC, familyId };
}

export function rotateRefreshToken(
  refreshToken: string,
  nowSec = Math.floor(Date.now() / 1000)
): SessionTokens | null {
  const payload = verifyJwt(refreshToken);
  if (!payload || payload.typ !== "refresh" || !payload.jti || !payload.fam) {
    return null;
  }
  if (revokedFamilies.has(payload.fam)) {
    return null;
  }
  if (consumedRefreshJtis.has(payload.jti) || activeRefreshByFamily.get(payload.fam) !== payload.jti) {
    // Replay detected: revoke the entire token family immediately.
    revokeFamily(payload.fam);
    return null;
  }
  consumedRefreshJtis.add(payload.jti);
  return issueSession(payload.sub, nowSec, payload.fam);
}

export function revokeFamily(familyId: string): void {
  revokedFamilies.add(familyId);
  activeRefreshByFamily.delete(familyId);
}

export function isFamilyRevoked(familyId: string): boolean {
  return revokedFamilies.has(familyId);
}

export function verifyAccessToken(token: string): TokenPayload | null {
  const payload = verifyJwt(token);
  if (!payload || payload.typ !== "access") return null;
  return payload;
}

export function generateOpaqueId(): string {
  return randomBytes(12).toString("hex");
}
`
      );

      writeFileEnsureDir(
        join(prep1.worktreePath, "tests/auth.test.ts"),
        `import { describe, expect, test } from "bun:test";
import {
  isFamilyRevoked,
  issueSession,
  revokeFamily,
  rotateRefreshToken,
  verifyAccessToken,
  verifyJwt,
} from "../src/auth.ts";

describe("nebula auth baseline", () => {
  test("issues valid access and refresh tokens with family metadata", () => {
    const tokens = issueSession("u_alice");
    const access = verifyAccessToken(tokens.accessToken);
    const refresh = verifyJwt(tokens.refreshToken);

    expect(access?.sub).toBe("u_alice");
    expect(access?.typ).toBe("access");
    expect(refresh?.typ).toBe("refresh");
    expect(refresh?.fam).toBe(tokens.familyId);
    expect(typeof refresh?.jti).toBe("string");
  });

  test("rejects refresh token as access token", () => {
    const tokens = issueSession("u_bob");
    expect(verifyAccessToken(tokens.refreshToken)).toBeNull();
  });

  test("rejects expired tokens", () => {
    const expired = issueSession("u_carol", Math.floor(Date.now() / 1000) - 3600);
    expect(verifyAccessToken(expired.accessToken)).toBeNull();
  });

  test("rotates refresh token once and revokes family on replay", () => {
    const initial = issueSession("u_dave");
    const rotated = rotateRefreshToken(initial.refreshToken);
    expect(rotated).not.toBeNull();
    expect(rotated?.familyId).toBe(initial.familyId);
    expect(rotated?.refreshToken).not.toBe(initial.refreshToken);

    // Replaying the consumed refresh token must fail and revoke the family.
    expect(rotateRefreshToken(initial.refreshToken)).toBeNull();
    expect(isFamilyRevoked(initial.familyId)).toBe(true);
    expect(rotateRefreshToken(rotated!.refreshToken)).toBeNull();
  });

  test("explicit revokeFamily blocks subsequent rotations", () => {
    const session = issueSession("u_eve");
    revokeFamily(session.familyId);
    expect(rotateRefreshToken(session.refreshToken)).toBeNull();
  });
});
`
      );

      const endTurn = await handleWorkerEndTurn(db, transport, t1Id);
      console.log(`[task] ${t1Id} -> ${endTurn.status} (${endTurn.headSha.slice(0, 7)})`);
    } else {
      console.log(`[task] ${t1Id} already exists`);
    }

    if (countMessages(t1Ch) === 0) {
      const t0 = now - 42 * 60_000;
      insertMessage(db, {
        channelId: t1Ch,
        kind: "system",
        senderRole: "system",
        senderId: "hub",
        content: `已创建隔离 Worktree 分支 \`${t1Branch}\`，并只读挂载技能 \`nebula-project-guide@1.0.0\`。`,
        createdAt: t0,
      });
      insertMessage(db, {
        channelId: t1Ch,
        kind: "thought",
        senderRole: "worker",
        senderId: t1Id,
        content: "先查阅 .nudge/skills/nebula-project-guide/SKILL.md 中关于 Refresh Token fam 与 jti 的约定，再改造 src/auth.ts 并补齐重放与显式吊销单测。",
        createdAt: t0 + 10_000,
      });
      upsertToolCallMessage(db, {
        channelId: t1Ch,
        toolCallId: "tc_demo_t1_read_skill",
        senderRole: "worker",
        senderId: t1Id,
        content: "read_file .nudge/skills/nebula-project-guide/SKILL.md",
        meta: { status: "completed", tool: "read_file", path: ".nudge/skills/nebula-project-guide/SKILL.md" },
        taskId: t1Id,
        createdAt: t0 + 20_000,
      });
      upsertToolCallMessage(db, {
        channelId: t1Ch,
        toolCallId: "tc_demo_t1_edit_auth",
        senderRole: "worker",
        senderId: t1Id,
        content: "edit_file src/auth.ts",
        meta: { status: "completed", tool: "edit_file", path: "src/auth.ts", added: 48, removed: 4 },
        taskId: t1Id,
        createdAt: t0 + 60_000,
      });
      upsertToolCallMessage(db, {
        channelId: t1Ch,
        toolCallId: "tc_demo_t1_edit_tests",
        senderRole: "worker",
        senderId: t1Id,
        content: "edit_file tests/auth.test.ts",
        meta: { status: "completed", tool: "edit_file", path: "tests/auth.test.ts", added: 31, removed: 2 },
        taskId: t1Id,
        createdAt: t0 + 90_000,
      });
      upsertToolCallMessage(db, {
        channelId: t1Ch,
        toolCallId: "tc_demo_t1_run_tests",
        senderRole: "worker",
        senderId: t1Id,
        content: "bun test",
        meta: { status: "completed", tool: "shell", exitCode: 0, summary: "5 pass, 0 fail" },
        taskId: t1Id,
        createdAt: t0 + 120_000,
      });
      insertMessage(db, {
        channelId: t1Ch,
        kind: "text",
        senderRole: "worker",
        senderId: t1Id,
        content: `已完成 **JWT Refresh Token Rotation** 实现并自动提交到隔离分支 \`${t1Branch}\`：

### 改动要点
1. 在 \`TokenPayload\` 新增 \`jti\` 与 \`fam\`（token family）字段。
2. 实现 \`rotateRefreshToken()\`：旧 \`jti\` 仅允许消费一次；一旦检测到重放立即调用 \`revokeFamily()\` 吊销整条家族链。
3. 在 \`tests/auth.test.ts\` 补充正常轮换、重放吊销、显式吊销 3 组关键用例。

> 可直接在左侧 **待办 Inbox** 点击审阅真实 Git Diff，确认无误后批准合入 \`${INTEGRATION_BRANCH}\`。`,
        createdAt: t0 + 150_000,
      });
      console.log(`[messages] seeded ${t1Ch}`);
    }

    // Task 2: human_active with REAL worktree (appears in Inbox as 待确认完成)
    const t2Id = "t_demo_e2e_login";
    const t2Slug = "e2e-login-matrix";
    const t2Branch = `task/${t2Id}-${t2Slug}`;
    const t2Ch = `ch_task_${t2Id}`;
    const t2Exists = db.query("SELECT task_id FROM tasks WHERE task_id = ?").get(t2Id);

    if (!t2Exists) {
      ensureChannel(t2Ch, "task_chat", t2Slug, now - 25 * 60_000);
      db.query(
        `INSERT INTO tasks (
          task_id, instance_id, channel_id, machine_id, slug, branch_name,
          status, prep_step, brief, status_changed_at, created_at, updated_at
        ) VALUES (?, 'inst_demo_qa', ?, 'local', ?, ?, 'preparing', 0, ?, ?, ?, ?)`
      ).run(
        t2Id,
        t2Ch,
        t2Slug,
        t2Branch,
        "编写登录接口边界用例矩阵 tests/login-matrix.test.ts，覆盖空账号、非法 Token、刷新重放提示与 401 状态码校验。",
        now - 25 * 60_000,
        now - 25 * 60_000,
        now - 25 * 60_000
      );

      const prep2 = await nudgePrepare(db, transport, t2Id);
      writeFileEnsureDir(
        join(prep2.worktreePath, "tests/login-matrix.test.ts"),
        `import { describe, expect, test } from "bun:test";
import { issueSession, verifyAccessToken } from "../src/auth.ts";

describe("login boundary matrix", () => {
  const cases = [
    { name: "empty token", token: "", expectedValid: false },
    { name: "malformed token", token: "not.a.jwt", expectedValid: false },
    { name: "tampered signature", token: issueSession("u_qa").accessToken + "x", expectedValid: false },
    { name: "valid access token", token: issueSession("u_qa").accessToken, expectedValid: true },
  ];

  for (const c of cases) {
    test(c.name, () => {
      const parsed = verifyAccessToken(c.token);
      expect(Boolean(parsed)).toBe(c.expectedValid);
    });
  }
});
`
      );
      db.query(
        `UPDATE tasks SET
          status = 'human_active',
          human_intervened = 1,
          runtime_id = NULL,
          last_activity_at = ?,
          status_changed_at = ?,
          updated_at = ?
         WHERE task_id = ?`
      ).run(now - 10 * 60_000, now - 10 * 60_000, now - 10 * 60_000, t2Id);
      console.log(`[task] prepared ${t2Id} -> human_active at ${prep2.worktreePath}`);
    } else {
      console.log(`[task] ${t2Id} already exists`);
    }

    if (countMessages(t2Ch) === 0) {
      const t0 = now - 22 * 60_000;
      insertMessage(db, {
        channelId: t2Ch,
        kind: "thought",
        senderRole: "worker",
        senderId: t2Id,
        content: "先构造参数化测试矩阵覆盖空值、格式错误、签名篡改与正常访问令牌四类场景。",
        createdAt: t0,
      });
      upsertToolCallMessage(db, {
        channelId: t2Ch,
        toolCallId: "tc_demo_t2_write_matrix",
        senderRole: "worker",
        senderId: t2Id,
        content: "write_file tests/login-matrix.test.ts",
        meta: { status: "completed", tool: "write_file", path: "tests/login-matrix.test.ts" },
        taskId: t2Id,
        createdAt: t0 + 30_000,
      });
      insertMessage(db, {
        channelId: t2Ch,
        kind: "text",
        senderRole: "human",
        senderId: "human:console",
        content: "先保留当前 Worktree 给我人工确认一下，稍后我会补充一组多端并发登录的断言。",
        delivery: "queued",
        createdAt: t0 + 90_000,
      });
      insertMessage(db, {
        channelId: t2Ch,
        kind: "system",
        senderRole: "system",
        senderId: "hub",
        content: "已进入人类接管状态（human_active）。可在决策收件箱点击「确认完成」自动提交改动并转入待审查队列。",
        createdAt: t0 + 95_000,
      });
      console.log(`[messages] seeded ${t2Ch}`);
    }

    // Task 3: merged historical task
    const t3Id = "t_demo_glass_tokens";
    const t3Slug = "liquid-glass-tokens";
    const t3Branch = `task/${t3Id}-${t3Slug}`;
    const t3Ch = `ch_task_${t3Id}`;
    const t3Exists = db.query("SELECT task_id FROM tasks WHERE task_id = ?").get(t3Id);

    if (!t3Exists) {
      ensureChannel(t3Ch, "task_chat", t3Slug, now - 6 * 60 * 60_000);
      db.query(
        `INSERT INTO tasks (
          task_id, instance_id, channel_id, machine_id, slug, branch_name,
          status, prep_step, brief, diff_summary, resources_released_at,
          status_changed_at, created_at, updated_at
        ) VALUES (?, 'inst_demo_design', ?, 'local', ?, ?, 'merged', 4, ?, ?, ?, ?, ?, ?)`
      ).run(
        t3Id,
        t3Ch,
        t3Slug,
        t3Branch,
        "统一登录卡片的移动端液态玻璃视觉 Token（圆角 24px、backdrop-blur-xl、44px 触控热区）。",
        "src/ui/LoginCard.tsx | 28 +++++++++++++++++++---------",
        now - 5 * 60 * 60_000,
        now - 5 * 60 * 60_000,
        now - 6 * 60 * 60_000,
        now - 5 * 60 * 60_000
      );
      console.log(`[task] created historical merged task ${t3Id}`);
    } else {
      console.log(`[task] ${t3Id} already exists`);
    }

    if (countMessages(t3Ch) === 0) {
      const t0 = now - 5.5 * 60 * 60_000;
      upsertToolCallMessage(db, {
        channelId: t3Ch,
        toolCallId: "tc_demo_t3_update_card",
        senderRole: "worker",
        senderId: t3Id,
        content: "edit_file src/ui/LoginCard.tsx",
        meta: { status: "completed", tool: "edit_file", path: "src/ui/LoginCard.tsx", added: 19, removed: 9 },
        taskId: t3Id,
        createdAt: t0,
      });
      insertMessage(db, {
        channelId: t3Ch,
        kind: "text",
        senderRole: "worker",
        senderId: t3Id,
        content: `已统一 \`src/ui/LoginCard.tsx\` 的液态玻璃表面参数：
- 圆角升级为 \`rounded-3xl\`，背景采用 \`bg-white/70 backdrop-blur-xl border-white/25\`。
- 输入框与主按钮高度统一为 \`h-11\`（44px），错误提示补充 \`role="alert"\`。

该任务已通过审阅并合入集成分支，Worktree 资源已释放。`,
        createdAt: t0 + 30_000,
      });
      console.log(`[messages] seeded ${t3Ch}`);
    }

    // Brain Chat Histories (only if empty)
    const brainChats: Array<{ channelId: string; botLabel: string; seedFn: () => void }> = [
      {
        channelId: "ch_inst_demo_pm",
        botLabel: "inst_demo_pm",
        seedFn: () => {
          const t0 = now - 90 * 60_000;
          insertMessage(db, {
            channelId: "ch_inst_demo_pm",
            kind: "text",
            senderRole: "human",
            senderId: "human:console",
            content: "帮我拆解一下星云工单系统本周登录与鉴权模块的上线节奏。",
            delivery: "n/a",
            createdAt: t0,
          });
          insertMessage(db, {
            channelId: "ch_inst_demo_pm",
            kind: "thought",
            senderRole: "brain",
            senderId: "inst_demo_pm",
            content: "需要结合设计规范确认、开发实现 Refresh Token 轮换以及 QA 边界用例回归三条线来排期。",
            createdAt: t0 + 8_000,
          });
          upsertToolCallMessage(db, {
            channelId: "ch_inst_demo_pm",
            toolCallId: "tc_demo_pm_ticket",
            senderRole: "brain",
            senderId: "inst_demo_pm",
            content: "request_help -> inst_demo_design (登录卡片移动端液态玻璃规范确认)",
            meta: { status: "completed", tool: "request_help", ticketId: "tk_demo_design_spec" },
            createdAt: t0 + 18_000,
          });
          insertMessage(db, {
            channelId: "ch_inst_demo_pm",
            kind: "text",
            senderRole: "brain",
            senderId: "inst_demo_pm",
            content: `本周迭代拆分为 **3 个可独立合并的切片**：

| 阶段 | 负责角色 | 产出物 | 当前状态 |
| :--- | :--- | :--- | :--- |
| 1. 视觉规范 | 设计 Design | \`liquid-glass-tokens\` | 已合入集成分支 |
| 2. 鉴权改造 | 开发 Dev | \`jwt-refresh-rotation\` | 待审阅合并 |
| 3. 边界测试 | 测试 QA | \`e2e-login-matrix\` | 人类接管待确认 |

设计与产品之间的 \`tk_demo_design_spec\` 工单已闭环；开发侧合并后即可推进 QA 回归。`,
            createdAt: t0 + 35_000,
          });
        },
      },
      {
        channelId: "ch_inst_demo_dev",
        botLabel: "inst_demo_dev",
        seedFn: () => {
          const t0 = now - 55 * 60_000;
          insertMessage(db, {
            channelId: "ch_inst_demo_dev",
            kind: "text",
            senderRole: "human",
            senderId: "human:console",
            content: "把 JWT Refresh Token Rotation 做起来，先遵守项目研发规范，改完给我审 Diff。",
            delivery: "n/a",
            createdAt: t0,
          });
          upsertToolCallMessage(db, {
            channelId: "ch_inst_demo_dev",
            toolCallId: "tc_demo_dev_skill",
            senderRole: "brain",
            senderId: "inst_demo_dev",
            content: "skill_read nebula-project-guide@1.0.0",
            meta: { status: "completed", tool: "skill_read", skillId: "nebula-project-guide" },
            createdAt: t0 + 10_000,
          });
          upsertToolCallMessage(db, {
            channelId: "ch_inst_demo_dev",
            toolCallId: "tc_demo_dev_delegate",
            senderRole: "brain",
            senderId: "inst_demo_dev",
            content: "delegate_task jwt-refresh-rotation",
            meta: { status: "completed", tool: "delegate_task", taskId: "t_demo_jwt_refresh" },
            createdAt: t0 + 25_000,
          });
          insertMessage(db, {
            channelId: "ch_inst_demo_dev",
            kind: "text",
            senderRole: "brain",
            senderId: "inst_demo_dev",
            content: `收到，已按 \`nebula-project-guide\` 完成委派并跑通测试：

- **子任务**：\`t_demo_jwt_refresh\`（分支 \`${t1Branch}\`）
- **变更文件**：\`src/auth.ts\`、\`tests/auth.test.ts\`
- **记忆提案**：已提交一份更新 \`MEMORY.md\` 的 \`/review\` 提案，等待你在收件箱批准写入。
- **跨 Bot 协同**：已向测试同学发起非阻塞回归工单 \`tk_demo_qa_regress\`。`,
            createdAt: t0 + 45_000,
          });
        },
      },
      {
        channelId: "ch_inst_demo_qa",
        botLabel: "inst_demo_qa",
        seedFn: () => {
          const t0 = now - 35 * 60_000;
          insertMessage(db, {
            channelId: "ch_inst_demo_qa",
            kind: "text",
            senderRole: "human",
            senderId: "human:console",
            content: "请提前准备登录接口和 Token 校验的回归用例矩阵。",
            delivery: "n/a",
            createdAt: t0,
          });
          upsertToolCallMessage(db, {
            channelId: "ch_inst_demo_qa",
            toolCallId: "tc_demo_qa_delegate",
            senderRole: "brain",
            senderId: "inst_demo_qa",
            content: "delegate_task e2e-login-matrix",
            meta: { status: "completed", tool: "delegate_task", taskId: "t_demo_e2e_login" },
            createdAt: t0 + 15_000,
          });
          insertMessage(db, {
            channelId: "ch_inst_demo_qa",
            kind: "text",
            senderRole: "brain",
            senderId: "inst_demo_qa",
            content: `已创建隔离测试任务 \`t_demo_e2e_login\`，初版 \`tests/login-matrix.test.ts\` 覆盖：
1. 空 Token 拒绝
2. 非法格式（\`not.a.jwt\`）拒绝
3. 签名篡改拦截
4. 合法 Access Token 放行

当前任务处于 \`human_active\`，等你确认补充用例后即可提交审查。`,
            createdAt: t0 + 30_000,
          });
        },
      },
      {
        channelId: "ch_inst_demo_design",
        botLabel: "inst_demo_design",
        seedFn: () => {
          const t0 = now - 6 * 60 * 60_000;
          insertMessage(db, {
            channelId: "ch_inst_demo_design",
            kind: "text",
            senderRole: "human",
            senderId: "human:console",
            content: "登录卡片的移动端液态玻璃规范确认好了吗？",
            delivery: "n/a",
            createdAt: t0,
          });
          insertMessage(db, {
            channelId: "ch_inst_demo_design",
            kind: "thought",
            senderRole: "brain",
            senderId: "inst_demo_design",
            content: "对照星云项目 UI Token，同时预留无障碍对比度和 44px 热区标准。",
            createdAt: t0 + 10_000,
          });
          insertMessage(db, {
            channelId: "ch_inst_demo_design",
            kind: "text",
            senderRole: "brain",
            senderId: "inst_demo_design",
            content: `已确认并落地 \`t_demo_glass_tokens\`（已合并）：
- 容器圆角：\`rounded-3xl\`
- 玻璃层：\`bg-white/70 backdrop-blur-xl border border-white/25\`
- 触控热区：输入框与按钮均固定 \`h-11\`（44px）

另外建议审批新导入的 **无障碍与移动端适配审计** Skill（\`ui-a11y-audit@0.9.0\`），以便后续 UI 改版自动做对比度与底栏可读性自检。`,
            createdAt: t0 + 25_000,
          });
        },
      },
    ];

    for (const chat of brainChats) {
      if (countMessages(chat.channelId) === 0) {
        chat.seedFn();
        console.log(`[messages] seeded brain chat ${chat.channelId}`);
      }
    }

    // 2 Cross-Bot Tickets
    const ensureTicket = (tk: {
      ticket_id: string;
      from_instance_id: string;
      to_instance_id: string;
      blocking: number;
      title: string;
      details: string;
      result: string | null;
      status: "open" | "resolved";
      created_at: number;
      updated_at: number;
      messages: Array<{ senderRole: "brain" | "system"; senderId: string; content: string }>;
    }) => {
      const chId = `ch_ticket_${tk.ticket_id}`;
      const existing = db.query("SELECT ticket_id FROM tickets WHERE ticket_id = ?").get(tk.ticket_id);
      if (!existing) {
        ensureChannel(chId, "ticket", tk.title, tk.created_at);
        db.query(
          `INSERT INTO tickets (
            ticket_id, channel_id, from_instance_id, to_instance_id, blocking,
            title, details, result, status, timeout_at, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`
        ).run(
          tk.ticket_id,
          chId,
          tk.from_instance_id,
          tk.to_instance_id,
          tk.blocking,
          tk.title,
          tk.details,
          tk.result,
          tk.status,
          tk.created_at,
          tk.updated_at
        );
        console.log(`[ticket] created ${tk.ticket_id} (${tk.status})`);
      } else {
        console.log(`[ticket] ${tk.ticket_id} already exists`);
      }

      if (countMessages(chId) === 0) {
        tk.messages.forEach((m, idx) => {
          insertMessage(db, {
            channelId: chId,
            kind: m.senderRole === "system" ? "system" : "text",
            senderRole: m.senderRole,
            senderId: m.senderId,
            content: m.content,
            createdAt: tk.created_at + idx * 15_000,
          });
        });
      }
    };

    ensureTicket({
      ticket_id: "tk_demo_design_spec",
      from_instance_id: "inst_demo_pm",
      to_instance_id: "inst_demo_design",
      blocking: 1,
      title: "登录卡片移动端液态玻璃规范确认",
      details: "请确认 LoginCard 在 390px 宽度下的圆角、模糊度、错误提示样式及最小按钮高度。",
      result: "已统一为 rounded-3xl + bg-white/70 backdrop-blur-xl + h-11 触控高度，并通过 t_demo_glass_tokens 合并。",
      status: "resolved",
      created_at: now - 6 * 60 * 60_000,
      updated_at: now - 5 * 60 * 60_000,
      messages: [
        {
          senderRole: "brain",
          senderId: "inst_demo_pm",
          content: "发起协同工单：请确认登录卡片移动端液态玻璃视觉 Token。",
        },
        {
          senderRole: "brain",
          senderId: "inst_demo_design",
          content: "已确认并完成实现，错误提示补充 role=\"alert\"，改动已合入集成分支。",
        },
      ],
    });

    ensureTicket({
      ticket_id: "tk_demo_qa_regress",
      from_instance_id: "inst_demo_dev",
      to_instance_id: "inst_demo_qa",
      blocking: 0, // Non-blocking so inst_demo_dev stays idle & chattable
      title: "JWT Refresh Rotation 边界用例回归验证",
      details: "t_demo_jwt_refresh 合入前，请重点评估重放攻击吊销整个 family 与过期 refresh token 的回归用例覆盖面。",
      result: null,
      status: "open",
      created_at: now - 20 * 60_000,
      updated_at: now - 20 * 60_000,
      messages: [
        {
          senderRole: "brain",
          senderId: "inst_demo_dev",
          content: "已提交 JWT Refresh Rotation 实现（t_demo_jwt_refresh），请帮忙跟进边界回归用例评估（非阻塞）。",
        },
        {
          senderRole: "system",
          senderId: "hub",
          content: "工单状态：open（非阻塞，发送方开发实例保持 idle 可随时对话）。",
        },
      ],
    });
  } finally {
    db.close();
  }
}

async function verifyViaApi(api: ApiClient) {
  const [projects, bots, tree, inbox, diff, skills, memoryDocs, memoryProposals, tickets] =
    await Promise.all([
      api.get<{ projects: unknown[] }>("/api/projects"),
      api.get<{ bots: unknown[] }>("/api/bots"),
      api.get<{ tree: Array<{ instance_id: string; status: string; tasks: unknown[] }>; inboxCount: number }>("/api/tree"),
      api.get<{ items: Array<{ item_type: string; ref_id: string; priority: number }> }>("/api/inbox"),
      api.get<{ baseSha: string; headSha: string; stat: string; diff: string }>("/api/tasks/t_demo_jwt_refresh/diff"),
      api.get<{ skills: unknown[]; bindings: unknown[] }>("/api/skills"),
      api.get<{ docs: unknown[] }>("/api/memory/docs"),
      api.get<{ proposals: unknown[] }>("/api/memory/proposals"),
      api.get<{ tickets: unknown[] }>("/api/tickets"),
    ]);

  console.log("\n=== Live Hub Verification ===");
  console.log(`projects: ${projects.projects.length}`);
  console.log(`bots: ${bots.bots.length}`);
  console.log(
    `instances: ${tree.tree.length} (${tree.tree.map((i) => `${i.instance_id}:${i.status}:${i.tasks.length}t`).join(", ")})`
  );
  console.log(`skills: ${skills.skills.length} (bindings: ${skills.bindings.length})`);
  console.log(`memory_docs: ${memoryDocs.docs.length}, memory_proposals: ${memoryProposals.proposals.length}`);
  console.log(`tickets: ${tickets.tickets.length}`);
  console.log(`inbox (${tree.inboxCount}):`);
  for (const item of inbox.items) {
    console.log(`  - [p${item.priority}] ${item.item_type} :: ${item.ref_id}`);
  }
  console.log(`diff t_demo_jwt_refresh (${diff.baseSha.slice(0, 7)}..${diff.headSha.slice(0, 7)}):`);
  console.log(`  stat:\n${diff.stat.trim().split("\n").map((l) => `    ${l}`).join("\n")}`);
  console.log(`  diff bytes: ${diff.diff.length}`);
}

async function main() {
  ensureDemoRepo();
  const api = await createAuthedClient();
  await seedViaApi(api);
  await seedViaDatabase();
  await verifyViaApi(api);
}

main().catch((err) => {
  console.error("[seed-demo] failed:", err);
  process.exit(1);
});
