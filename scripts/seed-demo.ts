import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
  insertMessage,
  openDatabase,
  seedDefaultProviders,
  upsertToolCallMessage,
} from "../packages/hub/src/index.ts";

const BASE_URL = (process.env.NUDGE_HUB_URL ?? "http://127.0.0.1:4174").replace(/\/$/, "");
const PASSWORD = process.env.NUDGE_UI_PASSWORD ?? "nudge-dev";
const DB_PATH = process.env.NUDGE_DB_PATH ?? join(homedir(), ".nudge", "nudge.db");
const DEMO_DIR = join(homedir(), ".nudge", "demo-v6");
const NEBULA_REPO = join(DEMO_DIR, "nebula-ticket");
const AURORA_REPO = join(DEMO_DIR, "aurora-gateway");
const SKILLS_DIR = join(DEMO_DIR, "skills");

const NEBULA_ID = "proj_demo_nebula";
const AURORA_ID = "proj_demo_aurora";

interface ApiClient {
  get<T>(path: string): Promise<T>;
  post<T>(path: string, body?: unknown): Promise<T>;
}

async function createAuthedClient(): Promise<ApiClient> {
  const health = await fetch(`${BASE_URL}/api/health`);
  if (!health.ok) throw new Error(`Hub health failed: ${health.status}`);
  const loginRes = await fetch(`${BASE_URL}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: BASE_URL },
    body: JSON.stringify({ password: PASSWORD }),
  });
  if (!loginRes.ok) throw new Error(`Hub login failed: ${loginRes.status}`);
  const cookie = loginRes.headers.get("set-cookie")?.split(";")[0];
  if (!cookie) throw new Error("No set-cookie returned from login");

  const request = async <T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> => {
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
    if (!res.ok) throw new Error(`${method} ${path} (${res.status}): ${text}`);
    return JSON.parse(text) as T;
  };

  return {
    get: <T>(p: string) => request<T>("GET", p),
    post: <T>(p: string, b?: unknown) => request<T>("POST", p, b),
  };
}

function writeEnsure(filePath: string, content: string) {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, content, "utf8");
}

function git(cwd: string, args: string[]): string {
  const proc = Bun.spawnSync(["git", ...args], {
    cwd,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  if (proc.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${proc.stderr.toString() || proc.stdout.toString()}`);
  }
  return proc.stdout.toString().trim();
}

function findWorktreeForBranch(repoDir: string, branchName: string): string | null {
  const res = git(repoDir, ["worktree", "list", "--porcelain"]);
  let currentPath: string | null = null;
  const targetRef = `refs/heads/${branchName}`;
  for (const rawLine of res.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.startsWith("worktree ")) {
      currentPath = line.slice("worktree ".length);
    } else if (line.startsWith("branch ") && line.slice("branch ".length) === targetRef) {
      return currentPath;
    } else if (line === "") {
      currentPath = null;
    }
  }
  return null;
}

function ensureDemoWorktree(
  repoDir: string,
  branchName: string,
  wtPath: string,
  baseRef: string,
  writeFiles: (worktreeDir: string) => void,
  commitMsg: string
): { worktreePath: string; baseSha: string; headSha: string; diffStat: string } {
  git(repoDir, ["worktree", "prune"]);
  const baseSha = git(repoDir, ["rev-parse", baseRef]);
  const hasBranch =
    Bun.spawnSync(["git", "show-ref", "--verify", "--quiet", `refs/heads/${branchName}`], {
      cwd: repoDir,
      stdin: "ignore",
    }).exitCode === 0;

  let worktreePath = wtPath;
  if (!hasBranch) {
    git(repoDir, ["worktree", "add", "-b", branchName, wtPath, baseRef]);
    writeFiles(wtPath);
    git(wtPath, ["add", "-A"]);
    git(wtPath, ["commit", "-m", commitMsg]);
  } else if (!existsSync(wtPath)) {
    const existingWt = findWorktreeForBranch(repoDir, branchName);
    if (existingWt && existsSync(existingWt)) {
      worktreePath = existingWt;
    } else {
      git(repoDir, ["worktree", "add", wtPath, branchName]);
    }
  }

  const headSha = git(repoDir, ["rev-parse", branchName]);
  const diffStat = git(repoDir, ["diff", "--stat", `${baseSha}..${headSha}`]);
  return { worktreePath, baseSha, headSha, diffStat };
}

function ensureNebulaRepo(): {
  jwt: { worktreePath: string; baseSha: string; headSha: string; diffStat: string };
  loginUi: { worktreePath: string; baseSha: string; headSha: string; diffStat: string };
} {
  const jwtBranch = "task/t_demo_jwt_rot-jwt-refresh-rotation";
  const loginUiBranch = "task/t_demo_login_ui-mobile-login-polish";
  if (!existsSync(join(NEBULA_REPO, ".git"))) {
    mkdirSync(NEBULA_REPO, { recursive: true });
    git(NEBULA_REPO, ["init", "-b", "main"]);
    git(NEBULA_REPO, ["config", "user.name", "Nudge Demo"]);
    git(NEBULA_REPO, ["config", "user.email", "demo@nudge.local"]);

    writeEnsure(
      join(NEBULA_REPO, "README.md"),
      "# 星云工单系统 (Nebula Ticket)\n\n用于演示 Nudge v6 多会话、多 Provider 与 Diff 审阅的本地示例仓库。\n"
    );
    writeEnsure(
      join(NEBULA_REPO, "src/auth.ts"),
      `import { createHmac, timingSafeEqual } from "node:crypto";

export interface TokenPayload {
  sub: string;
  typ: "access" | "refresh";
  exp: number;
}

const SECRET = process.env.NEBULA_JWT_SECRET ?? "nebula-demo-dev-secret";

export function signToken(payload: TokenPayload): string {
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const sig = createHmac("sha256", SECRET).update(\`\${header}.\${body}\`).digest("base64url");
  return \`\${header}.\${body}.\${sig}\`;
}

export function verifyToken(token: string): TokenPayload | null {
  const [header, body, sig] = token.split(".");
  if (!header || !body || !sig) return null;
  const expected = createHmac("sha256", SECRET).update(\`\${header}.\${body}\`).digest("base64url");
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  return JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as TokenPayload;
}
`
    );
    writeEnsure(
      join(NEBULA_REPO, "tests/auth.test.ts"),
      `import { describe, expect, test } from "bun:test";
import { signToken, verifyToken } from "../src/auth.ts";

describe("auth baseline", () => {
  test("verifies valid token", () => {
    const t = signToken({ sub: "u_1", typ: "access", exp: Math.floor(Date.now() / 1000) + 900 });
    expect(verifyToken(t)?.sub).toBe("u_1");
  });
});
`
    );
    git(NEBULA_REPO, ["add", "-A"]);
    git(NEBULA_REPO, ["commit", "-m", "chore: init nebula demo repo"]);
  }

  const jwt = ensureDemoWorktree(
    NEBULA_REPO,
    jwtBranch,
    join(DEMO_DIR, "nebula-wt-jwt"),
    "main",
    (wtPath) => {
      writeEnsure(
        join(wtPath, "src/auth.ts"),
        `import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";

export interface TokenPayload {
  sub: string;
  typ: "access" | "refresh";
  exp: number;
  jti?: string;
  fam?: string;
}

const SECRET = process.env.NEBULA_JWT_SECRET ?? "nebula-demo-dev-secret";
const usedRefreshJtis = new Set<string>();
const revokedFamilies = new Set<string>();

export function signToken(payload: TokenPayload): string {
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const sig = createHmac("sha256", SECRET).update(\`\${header}.\${body}\`).digest("base64url");
  return \`\${header}.\${body}.\${sig}\`;
}

export function verifyToken(token: string): TokenPayload | null {
  const [header, body, sig] = token.split(".");
  if (!header || !body || !sig) return null;
  const expected = createHmac("sha256", SECRET).update(\`\${header}.\${body}\`).digest("base64url");
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  return JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as TokenPayload;
}

export function rotateRefreshToken(refreshToken: string, nowSec = Math.floor(Date.now() / 1000)) {
  const payload = verifyToken(refreshToken);
  if (!payload || payload.typ !== "refresh" || !payload.jti || !payload.fam) return null;
  if (payload.exp < nowSec || revokedFamilies.has(payload.fam)) return null;
  if (usedRefreshJtis.has(payload.jti)) {
    revokedFamilies.add(payload.fam);
    return null;
  }
  usedRefreshJtis.add(payload.jti);
  return {
    accessToken: signToken({ sub: payload.sub, typ: "access", exp: nowSec + 900 }),
    refreshToken: signToken({
      sub: payload.sub,
      typ: "refresh",
      exp: nowSec + 7 * 86400,
      jti: randomUUID(),
      fam: payload.fam,
    }),
  };
}
`
      );
      writeEnsure(
        join(wtPath, "tests/auth.test.ts"),
        `import { describe, expect, test } from "bun:test";
import { rotateRefreshToken, signToken, verifyToken } from "../src/auth.ts";

describe("auth baseline & refresh rotation", () => {
  test("verifies valid token", () => {
    const t = signToken({ sub: "u_1", typ: "access", exp: Math.floor(Date.now() / 1000) + 900 });
    expect(verifyToken(t)?.sub).toBe("u_1");
  });

  test("revokes whole token family on replay", () => {
    const now = Math.floor(Date.now() / 1000);
    const r1 = signToken({ sub: "u_1", typ: "refresh", exp: now + 3600, jti: "j1", fam: "f1" });
    const next = rotateRefreshToken(r1, now);
    expect(next).not.toBeNull();
    // Replay r1 -> revokes family f1
    expect(rotateRefreshToken(r1, now)).toBeNull();
    expect(rotateRefreshToken(next!.refreshToken, now)).toBeNull();
  });
});
`
      );
    },
    "feat(auth): add refresh token rotation and replay detection"
  );

  const loginUi = ensureDemoWorktree(
    NEBULA_REPO,
    loginUiBranch,
    join(DEMO_DIR, "nebula-wt-login-ui"),
    "main",
    (wtPath) => {
      writeEnsure(
        join(wtPath, "src/login-card.ts"),
        `export interface LoginCardStyle {
  borderRadiusPx: number;
  minTouchTargetPx: number;
  horizontalPaddingPx: number;
  maxWidthPx: number;
}

export function getLoginCardStyle(viewportWidthPx: number): LoginCardStyle {
  const isCompact = viewportWidthPx <= 430;
  return {
    borderRadiusPx: isCompact ? 16 : 20,
    minTouchTargetPx: 44,
    horizontalPaddingPx: isCompact ? 16 : 24,
    maxWidthPx: isCompact ? 358 : 420,
  };
}
`
      );
      writeEnsure(
        join(wtPath, "tests/login-card.test.ts"),
        `import { describe, expect, test } from "bun:test";
import { getLoginCardStyle } from "../src/login-card.ts";

describe("mobile login card layout", () => {
  test("keeps >=44px touch target on 390px viewport", () => {
    const style = getLoginCardStyle(390);
    expect(style.minTouchTargetPx).toBeGreaterThanOrEqual(44);
    expect(style.maxWidthPx).toBeLessThanOrEqual(390);
    expect(style.borderRadiusPx).toBe(16);
  });
});
`
      );
    },
    "feat(ui): polish mobile login card radius and touch targets"
  );

  return { jwt, loginUi };
}

function ensureAuroraRepo() {
  if (existsSync(join(AURORA_REPO, ".git"))) return;
  mkdirSync(AURORA_REPO, { recursive: true });
  git(AURORA_REPO, ["init", "-b", "main"]);
  git(AURORA_REPO, ["config", "user.name", "Nudge Demo"]);
  git(AURORA_REPO, ["config", "user.email", "demo@nudge.local"]);
  writeEnsure(join(AURORA_REPO, "README.md"), "# 极光网关 (Aurora Gateway)\n\nAPI 网关限流与健康探针示例项目。\n");
  writeEnsure(join(AURORA_REPO, "src/index.ts"), 'export const gatewayVersion = "0.1.0";\n');
  git(AURORA_REPO, ["add", "-A"]);
  git(AURORA_REPO, ["commit", "-m", "chore: init aurora gateway demo repo"]);
}

function ensureSkills() {
  const guideDir = join(SKILLS_DIR, "nebula-guide");
  const a11yDir = join(SKILLS_DIR, "ui-a11y-audit");
  writeEnsure(
    join(guideDir, "SKILL.md"),
    "---\nname: nebula-guide\nversion: 1.0.0\n---\n# 星云工单研发规范\n- Access Token 15m，Refresh Token 7d + 家族重放吊销。\n- 所有改动须通过 `bun test`。\n"
  );
  writeEnsure(
    join(a11yDir, "SKILL.md"),
    "---\nname: ui-a11y-audit\nversion: 0.9.0\n---\n# 移动端与无障碍检查清单\n- 触控热区 >= 44px。\n- 对比度 WCAG AA >= 4.5:1。\n"
  );
  return { guideDir, a11yDir };
}

async function main() {
  const nebulaDiff = ensureNebulaRepo();
  ensureAuroraRepo();
  const { guideDir, a11yDir } = ensureSkills();

  const api = await createAuthedClient();

  // 1. Projects (auto-creates bot_default + default instance + home session!)
  const { projects } = await api.get<{ projects: Array<{ project_id: string }> }>("/api/projects");
  const projIds = new Set(projects.map((p) => p.project_id));
  if (!projIds.has(NEBULA_ID)) {
    await api.post("/api/projects", {
      project_id: NEBULA_ID,
      display_name: "星云工单系统",
      repo_path: NEBULA_REPO,
      base_branch: "main",
      integration_branch: `nudge/${NEBULA_ID}/integration`,
    });
    console.log("[project] created", NEBULA_ID);
  }
  if (!projIds.has(AURORA_ID)) {
    await api.post("/api/projects", {
      project_id: AURORA_ID,
      display_name: "极光网关",
      repo_path: AURORA_REPO,
      base_branch: "main",
      integration_branch: `nudge/${AURORA_ID}/integration`,
    });
    console.log("[project] created", AURORA_ID);
  }

  // 2. Bots & Instances
  const { bots } = await api.get<{ bots: Array<{ bot_id: string }> }>("/api/bots");
  const botIds = new Set(bots.map((b) => b.bot_id));
  const botDefs = [
    {
      bot_id: "bot_dev",
      display_name: "全栈开发 Dev",
      role_title: "Engineer",
      bio: "专注最小可审查 Diff、跨模块架构重构与单测闭环。",
      avatar_color: "#1d4ed8",
      default_provider_id: "opencode",
      bot_card: "# 全栈开发 Dev\n\n- 专注最小可审查 Diff 与完整单测覆盖。\n- 遵循零兼容层原则，从根因彻底修复。\n",
    },
    {
      bot_id: "bot_qa",
      display_name: "质量测试 QA",
      role_title: "QA",
      bio: "负责边界回归、安全审计与端到端用例设计。",
      avatar_color: "#0f766e",
      default_provider_id: "codex",
      bot_card: "# 质量测试 QA\n\n- 优先复现风险路径，再补齐可自动化验证的回归测试。\n",
    },
    {
      bot_id: "bot_pm",
      display_name: "产品经理 PM",
      role_title: "Product Manager",
      bio: "跨项目整理路线图、优先级与里程碑决策。",
      avatar_color: "#6d28d9",
      default_provider_id: "claude",
      bot_card: "# 产品经理 PM\n\n- 在全局视角统筹多个项目的范围、节奏与风险。\n",
    },
  ];
  for (const b of botDefs) {
    if (!botIds.has(b.bot_id)) {
      await api.post("/api/bots", b);
      console.log("[bot] created", b.bot_id);
    }
  }

  const { instances } = await api.get<{ instances: Array<{ instance_id: string }> }>("/api/instances");
  const instIds = new Set(instances.map((i) => i.instance_id));
  const instDefs = [
    {
      instance_id: "inst_nebula_dev",
      bot_id: "bot_dev",
      project_id: NEBULA_ID,
      display_name: "Dev · 星云",
      provider_id: "opencode",
    },
    {
      instance_id: "inst_nebula_qa",
      bot_id: "bot_qa",
      project_id: NEBULA_ID,
      display_name: "QA · 星云",
      provider_id: "codex",
    },
    {
      instance_id: "inst_aurora_dev",
      bot_id: "bot_dev",
      project_id: AURORA_ID,
      display_name: "Dev · 极光",
      provider_id: "claude",
    },
  ];
  for (const inst of instDefs) {
    if (!instIds.has(inst.instance_id)) {
      await api.post("/api/instances", inst);
      console.log("[instance] created", inst.instance_id);
    }
  }

  // 3. Skills (1 approved + bound, 1 pending_review -> surfaces in Needs you)
  const skillState = await api.get<{
    skills: Array<{ skill_id: string; version: string; status: string }>;
    bindings: Array<{ instance_id: string; skill_id: string }>;
  }>("/api/skills");
  if (!skillState.skills.some((s) => s.skill_id === "nebula-guide")) {
    await api.post("/api/skills/import", {
      sourceType: "local",
      skillId: "nebula-guide",
      version: "1.0.0",
      name: "星云研发规范",
      description: "鉴权协议约定、Refresh Token 家族吊销与测试基线",
      sourceDir: guideDir,
    });
    await api.post("/api/skills/status", {
      skillId: "nebula-guide",
      version: "1.0.0",
      status: "approved",
    });
    await api.post("/api/skills/bind-bot", {
      botId: "bot_dev",
      skillId: "nebula-guide",
      skillVersion: "1.0.0",
      scope: "both",
    });
    console.log("[skill] imported, approved & bound nebula-guide to bot_dev");
  }
  if (!skillState.skills.some((s) => s.skill_id === "ui-a11y-audit")) {
    await api.post("/api/skills/import", {
      sourceType: "local",
      skillId: "ui-a11y-audit",
      version: "0.9.0",
      name: "移动端与无障碍审计",
      description: "检查 44px 触控热区、对比度与键盘导航",
      sourceDir: a11yDir,
    });
    console.log("[skill] imported ui-a11y-audit (pending_review)");
  }

  // 4. Memory SSOT docs & pending proposal
  const { docs } = await api.get<{ docs: Array<{ scope: string; bot_id: string | null; project_id: string | null; rel_path: string; version: number }> }>("/api/memory/docs");
  const hasDoc = (scope: string, botId: string | null, projectId: string | null, relPath: string) =>
    docs.some((d) => d.scope === scope && d.bot_id === botId && d.project_id === projectId && d.rel_path === relPath);

  if (!hasDoc("shared", null, null, "USER.md")) {
    await api.post("/api/memory/docs", {
      scope: "shared",
      kind: "user_profile",
      relPath: "USER.md",
      title: "用户协作偏好",
      content: "# 用户协作偏好\n\n- 沟通默认使用简洁中文。\n- 涉及鉴权与数据库变更须先展示真实 Diff 与测试结果再合并。\n- 优先在 Linux 常驻 Hub 上运行，Windows/macOS/iPhone 作为瘦客户端连接。\n",
    });
  }
  if (!hasDoc("global", "bot_dev", null, "BOT_CARD.md")) {
    await api.post("/api/memory/docs", {
      scope: "global",
      botId: "bot_dev",
      kind: "bot_card",
      relPath: "BOT_CARD.md",
      title: "全栈开发 Dev · 角色卡",
      content: "# 全栈开发 Dev\n\n- 专注最小可审查 Diff 与完整单测覆盖。\n- 遵循零兼容层原则，从根因彻底修复。\n",
    });
  }
  if (!hasDoc("global", "bot_dev", null, "MEMORY.md")) {
    await api.post("/api/memory/docs", {
      scope: "global",
      botId: "bot_dev",
      kind: "memory",
      relPath: "MEMORY.md",
      title: "Dev 全局记忆",
      content: "# Dev 全局工程原则\n\n- 跨项目统一使用 TypeScript 严格模式与 Bun 测试。\n- 禁止引入兼容包装层，修改契约须全链路同步。\n",
    });
  }
  if (!hasDoc("global", "bot_pm", null, "MEMORY.md")) {
    await api.post("/api/memory/docs", {
      scope: "global",
      botId: "bot_pm",
      kind: "memory",
      relPath: "MEMORY.md",
      title: "PM 跨项目记忆",
      content: "# 跨项目里程碑\n\n- 星云工单系统：优先上线 Refresh Token 轮换与移动端登录优化。\n- 极光网关：下个迭代推进限流与健康探针。\n",
    });
  }
  if (!hasDoc("project", "bot_dev", NEBULA_ID, "MEMORY.md")) {
    await api.post("/api/memory/docs", {
      scope: "project",
      botId: "bot_dev",
      projectId: NEBULA_ID,
      kind: "memory",
      relPath: "MEMORY.md",
      title: "星云工单开发记忆",
      content: "# 星云工单系统 · MEMORY\n\n- 主分支：`main`\n- 鉴权文件：`src/auth.ts`\n- 基线单测：`bun test`\n",
    });
  }

  const { proposals } = await api.get<{ proposals: Array<{ instance_id: string; status: string }> }>("/api/memory/proposals");
  if (!proposals.some((p) => p.instance_id === "inst_nebula_dev" && p.status === "pending")) {
    await api.post("/api/memory/proposals", {
      instanceId: "inst_nebula_dev",
      actionType: "update_memory",
      diffPreview: "+ ## Refresh Token 轮换\n+ - 检测到旧 jti 重放时立即吊销整个 fam 家族",
      changes: [
        {
          target_scope: "project",
          target_path: "MEMORY.md",
          kind: "memory",
          title: "星云工单开发记忆",
          base_version: 1,
          proposed_body:
            "# 星云工单系统 · MEMORY\n\n- 主分支：`main`\n- 鉴权文件：`src/auth.ts`\n- 基线单测：`bun test`\n\n## Refresh Token 轮换\n- 检测到旧 `jti` 重放时立即吊销整个 `fam` 家族。\n",
        },
      ],
    });
    console.log("[memory] created pending proposal");
  }

  // 5. Direct DB seed for rich Multi-Chat conversations, Tasks (real diff), and Tickets
  const db = openDatabase(DB_PATH);
  try {
    const now = Date.now();
    seedDefaultProviders(db, now);

    const ensureSession = (
      sessionId: string,
      botId: string,
      projectId: string | null,
      instanceId: string | null,
      title: string,
      providerId: string,
      model: string | null,
      createdAt: number
    ) => {
      const exists = db.query("SELECT session_id FROM sessions WHERE session_id = ?").get(sessionId);
      if (exists) return;
      const channelId = `ch_${sessionId}`;
      db.query(
        "INSERT OR IGNORE INTO channels (channel_id, type, title, status, created_at) VALUES (?, 'brain_chat', ?, 'open', ?)"
      ).run(channelId, title, createdAt);
      db.query(
        `INSERT INTO sessions (session_id, bot_id, project_id, instance_id, channel_id, kind, title, provider_id, model, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'chat', ?, ?, ?, 'idle', ?, ?)`
      ).run(sessionId, botId, projectId, instanceId, channelId, title, providerId, model, createdAt, createdAt);
    };

    const devHome = db
      .query("SELECT session_id, channel_id FROM sessions WHERE instance_id = 'inst_nebula_dev' AND kind = 'home'")
      .get() as { session_id: string; channel_id: string };

    // Extra concurrent chats on the SAME bot/project with different providers, plus a global chat!
    ensureSession("sess_demo_codex", "bot_dev", NEBULA_ID, "inst_nebula_dev", "鉴权安全审查", "codex", "gpt-5.3", now - 20 * 60_000);
    ensureSession("sess_demo_claude", "bot_dev", NEBULA_ID, "inst_nebula_dev", "重构讨论", "claude", "claude-sonnet-4", now - 10 * 60_000);
    ensureSession("sess_demo_pm_global", "bot_pm", null, null, "跨项目路线图讨论", "claude", "claude-sonnet-4", now - 12 * 60_000);

    const msgCount = (ch: string) =>
      (db.query("SELECT COUNT(*) AS c FROM messages WHERE channel_id = ?").get(ch) as { c: number }).c;

    if (msgCount(devHome.channel_id) === 0) {
      insertMessage(db, {
        channelId: devHome.channel_id,
        senderRole: "human",
        senderId: "human:console",
        content: "帮我给星云工单系统加上 Refresh Token 轮换和重放检测，并补齐单测。",
        createdAt: now - 40 * 60_000,
      });
      insertMessage(db, {
        channelId: devHome.channel_id,
        kind: "thought",
        senderRole: "brain",
        senderId: devHome.session_id,
        content: "先查阅 src/auth.ts 的现状，然后派发一个 codex Worker 在隔离分支实现 jti + fam 轮换。",
        createdAt: now - 39 * 60_000,
      });
      upsertToolCallMessage(db, {
        channelId: devHome.channel_id,
        toolCallId: "tc_demo_delegate_1",
        senderRole: "brain",
        senderId: devHome.session_id,
        content: "delegate_task (jwt-refresh-rotation)",
        meta: { status: "completed", provider_id: "codex" },
        createdAt: now - 38 * 60_000,
      });
      insertMessage(db, {
        channelId: devHome.channel_id,
        kind: "system",
        senderRole: "system",
        senderId: "hub",
        content: "已从 opencode 切换至 codex (gpt-5.3)",
        meta: { event: "provider_switched", fromProviderId: "opencode", toProviderId: "codex" },
        createdAt: now - 35 * 60_000,
      });
      insertMessage(db, {
        channelId: devHome.channel_id,
        senderRole: "brain",
        senderId: devHome.session_id,
        content:
          "已派发 `jwt-refresh-rotation` 子任务（**waiting_review**），改动包含：\n\n1. 在 `src/auth.ts` 新增 `rotateRefreshToken()` 与 `fam` 家族重放吊销；\n2. 在 `tests/auth.test.ts` 新增重放攻击单测。\n\n请直接在右侧 **Diff** Tab 审查并点击「合并并清理」。",
        createdAt: now - 34 * 60_000,
      });
    }

    if (msgCount("ch_sess_demo_codex") === 0) {
      insertMessage(db, {
        channelId: "ch_sess_demo_codex",
        senderRole: "human",
        senderId: "human:console",
        content: "用 Codex 独立会话帮我审查一下 JWT 签名校验有没有时序攻击风险。",
        createdAt: now - 19 * 60_000,
      });
      insertMessage(db, {
        channelId: "ch_sess_demo_codex",
        senderRole: "brain",
        senderId: "sess_demo_codex",
        content: "已检查 `verifyToken()`：目前使用了 `timingSafeEqual`，长度不相等时提前返回。建议补充 base64url 解码异常处理。",
        createdAt: now - 18 * 60_000,
      });
    }

    if (msgCount("ch_sess_demo_pm_global") === 0) {
      insertMessage(db, {
        channelId: "ch_sess_demo_pm_global",
        senderRole: "human",
        senderId: "human:console",
        content: "帮我对比一下星云工单系统和极光网关本周的优先级。",
        createdAt: now - 12 * 60_000,
      });
      insertMessage(db, {
        channelId: "ch_sess_demo_pm_global",
        senderRole: "brain",
        senderId: "sess_demo_pm_global",
        content:
          "当前为**全局会话**（不绑定特定仓库，仅加载共享与全局记忆）：\n\n1. **星云工单系统**：优先完成 `jwt-refresh-rotation` 审阅与合并；\n2. **极光网关**：等鉴权收尾后，再新开绑定极光仓库的会话推进限流与健康探针。",
        createdAt: now - 11 * 60_000,
      });
    }

    // Tasks across diverse statuses (never insert as 'queued' so live daemon doesn't try to spawn them)
    const ensureTask = (row: {
      task_id: string;
      instance_id: string;
      origin_session_id: string;
      provider_id: string;
      model: string;
      slug: string;
      branch_name: string;
      worktree_path?: string | null;
      status: string;
      brief: string;
      base_sha?: string | null;
      head_sha?: string | null;
      diff_summary?: string | null;
      error_message?: string | null;
      tool_call_count?: number;
      human_intervened?: number;
      updated_at: number;
    }) => {
      const existing = db
        .query("SELECT status, worktree_path FROM tasks WHERE task_id = ?")
        .get(row.task_id) as { status: string; worktree_path: string | null } | null;
      if (existing) {
        if (
          existing.status !== "merged" &&
          existing.status !== "cancelled" &&
          row.worktree_path &&
          (!existing.worktree_path || !existsSync(existing.worktree_path))
        ) {
          db.query(
            `UPDATE tasks SET
              worktree_path = ?,
              base_sha = COALESCE(base_sha, ?),
              head_sha = COALESCE(head_sha, ?),
              diff_summary = COALESCE(diff_summary, ?),
              updated_at = ?
             WHERE task_id = ?`
          ).run(
            row.worktree_path,
            row.base_sha ?? null,
            row.head_sha ?? null,
            row.diff_summary ?? null,
            Date.now(),
            row.task_id
          );
          console.log("[seed] repaired worktree_path for", row.task_id, "->", row.worktree_path);
        }
        return;
      }
      const chId = `ch_task_${row.task_id}`;
      db.query(
        "INSERT OR IGNORE INTO channels (channel_id, type, title, status, created_at) VALUES (?, 'task_chat', ?, 'open', ?)"
      ).run(chId, row.slug, row.updated_at);
      db.query(
        `INSERT INTO tasks (
          task_id, instance_id, origin_session_id, channel_id, machine_id,
          provider_id, model, slug, branch_name, worktree_path, base_sha, head_sha,
          status, brief, diff_summary, error_message, tool_call_count, human_intervened,
          status_changed_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, 'local', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        row.task_id,
        row.instance_id,
        row.origin_session_id,
        chId,
        row.provider_id,
        row.model,
        row.slug,
        row.branch_name,
        row.worktree_path ?? null,
        row.base_sha ?? null,
        row.head_sha ?? null,
        row.status,
        row.brief,
        row.diff_summary ?? null,
        row.error_message ?? null,
        row.tool_call_count ?? 0,
        row.human_intervened ?? 0,
        row.updated_at,
        row.updated_at,
        row.updated_at
      );
    };

    ensureTask({
      task_id: "t_demo_jwt_rot",
      instance_id: "inst_nebula_dev",
      origin_session_id: devHome.session_id,
      provider_id: "codex",
      model: "gpt-5.3",
      slug: "jwt-refresh-rotation",
      branch_name: "task/t_demo_jwt_rot-jwt-refresh-rotation",
      worktree_path: nebulaDiff.jwt.worktreePath,
      status: "waiting_review",
      brief: "实现 JWT Refresh Token 一次性轮换与重放家族吊销，并补齐单测。",
      base_sha: nebulaDiff.jwt.baseSha,
      head_sha: nebulaDiff.jwt.headSha,
      diff_summary: nebulaDiff.jwt.diffStat,
      tool_call_count: 14,
      updated_at: now - 15 * 60_000,
    });

    ensureTask({
      task_id: "t_demo_login_ui",
      instance_id: "inst_nebula_dev",
      origin_session_id: "sess_demo_codex",
      provider_id: "claude",
      model: "claude-sonnet-4",
      slug: "mobile-login-polish",
      branch_name: "task/t_demo_login_ui-mobile-login-polish",
      worktree_path: nebulaDiff.loginUi.worktreePath,
      status: "human_active",
      brief: "优化 iPhone 390px 窄屏登录卡片圆角与触控热区。",
      base_sha: nebulaDiff.loginUi.baseSha,
      head_sha: nebulaDiff.loginUi.headSha,
      diff_summary: nebulaDiff.loginUi.diffStat,
      tool_call_count: 7,
      human_intervened: 1,
      updated_at: now - 8 * 60_000,
    });

    ensureTask({
      task_id: "t_demo_e2e_guard",
      instance_id: "inst_nebula_qa",
      origin_session_id: (
        db.query("SELECT session_id FROM sessions WHERE instance_id = 'inst_nebula_qa' AND kind = 'home'").get() as {
          session_id: string;
        }
      ).session_id,
      provider_id: "opencode",
      model: "opencode-go/deepseek-v4.1-flash",
      slug: "replay-e2e-suite",
      branch_name: "task/t_demo_e2e_guard-replay-e2e-suite",
      status: "paused_guardrail",
      brief: "补充重放攻击 E2E 回归测试。",
      error_message: "触发活跃死循环护栏：工具调用次数 81 超过上限 80",
      tool_call_count: 81,
      updated_at: now - 5 * 60_000,
    });

    // Seed worker chat messages for t_demo_jwt_rot
    if (msgCount("ch_task_t_demo_jwt_rot") === 0) {
      upsertToolCallMessage(db, {
        channelId: "ch_task_t_demo_jwt_rot",
        toolCallId: "tc_w1",
        senderRole: "worker",
        senderId: "t_demo_jwt_rot",
        content: "Edit src/auth.ts",
        meta: { status: "completed" },
        createdAt: now - 18 * 60_000,
      });
      upsertToolCallMessage(db, {
        channelId: "ch_task_t_demo_jwt_rot",
        toolCallId: "tc_w2",
        senderRole: "worker",
        senderId: "t_demo_jwt_rot",
        content: "Run bun test",
        meta: { status: "completed", exitCode: 0 },
        createdAt: now - 16 * 60_000,
      });
      insertMessage(db, {
        channelId: "ch_task_t_demo_jwt_rot",
        senderRole: "worker",
        senderId: "t_demo_jwt_rot",
        content: "已完成 `rotateRefreshToken` 实现并新增家族重放吊销单测，`bun test` 2/2 通过，已进入待审阅。",
        createdAt: now - 15 * 60_000,
      });
    }

    // Seed a cross-bot ticket
    if (!db.query("SELECT ticket_id FROM tickets WHERE ticket_id = 'tk_demo_1'").get()) {
      db.query(
        "INSERT OR IGNORE INTO channels (channel_id, type, title, status, created_at) VALUES ('ch_tk_demo_1', 'ticket', '确认 Refresh Token 过期时间', 'open', ?)"
      ).run(now - 12 * 60_000);
      db.query(
        `INSERT INTO tickets (ticket_id, channel_id, from_instance_id, to_instance_id, blocking, title, details, status, timeout_at, created_at, updated_at)
         VALUES ('tk_demo_1', 'ch_tk_demo_1', 'inst_nebula_qa', 'inst_nebula_dev', 0, '确认 Refresh Token 过期时间与重放日志字段', 'QA 编写回归用例前需确认是否返回 error_code=TOKEN_FAMILY_REVOKED。', 'open', ?, ?, ?)`
      ).run(now + 30 * 60_000, now - 12 * 60_000, now - 12 * 60_000);
    }

    // Seed a pending permission request (shows in Needs you)
    if (!db.query("SELECT request_id FROM permission_requests WHERE request_id = 'perm_demo_1'").get()) {
      db.query(
        `INSERT INTO permission_requests (request_id, channel_id, task_id, instance_id, tool_name, detail, status, created_at)
         VALUES ('perm_demo_1', 'ch_task_t_demo_login_ui', 't_demo_login_ui', 'inst_nebula_dev', 'bash: git push origin task/mobile-login-polish', '{}', 'pending', ?)`
      ).run(now - 4 * 60_000);
    }

    console.log("[seed] v6 demo data ready!");
  } finally {
    db.close();
  }
}

await main();
