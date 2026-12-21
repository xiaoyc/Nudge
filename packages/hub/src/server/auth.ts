import { randomBytes, timingSafeEqual } from "node:crypto";

const COOKIE_NAME = "nudge_session";

export class ConsoleAuth {
  private sessions = new Set<string>();
  public readonly password: string;

  constructor(password?: string) {
    this.password = password ?? process.env.NUDGE_UI_PASSWORD ?? "nudge-dev";
  }

  verifyPassword(candidate: string): boolean {
    const a = Buffer.from(candidate, "utf8");
    const b = Buffer.from(this.password, "utf8");
    return a.length === b.length && timingSafeEqual(a, b);
  }

  createSession(): { token: string; cookieHeader: string } {
    const token = randomBytes(24).toString("hex");
    this.sessions.add(token);
    return {
      token,
      cookieHeader: `${COOKIE_NAME}=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=604800`,
    };
  }

  clearCookieHeader(): string {
    return `${COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`;
  }

  deleteSession(req: Request): void {
    const token = this.extractToken(req);
    if (token) this.sessions.delete(token);
  }

  isAuthenticated(req: Request): boolean {
    const token = this.extractToken(req);
    return Boolean(token && this.sessions.has(token));
  }

  extractToken(req: Request): string | null {
    const cookie = req.headers.get("cookie") ?? "";
    for (const part of cookie.split(";")) {
      const [k, ...v] = part.trim().split("=");
      if (k === COOKIE_NAME) return v.join("=");
    }
    const auth = req.headers.get("authorization");
    if (auth?.startsWith("Bearer ")) return auth.slice(7).trim();
    return null;
  }

  checkOrigin(req: Request, allowedOrigins?: string[]): boolean {
    const method = req.method.toUpperCase();
    if (method === "GET" || method === "HEAD" || method === "OPTIONS") return true;
    const origin = req.headers.get("origin");
    if (!origin) return true; // curl / same-origin non-browser clients
    const reqUrl = new URL(req.url);
    if (origin === reqUrl.origin) return true;
    if (origin.startsWith("http://127.0.0.1:") || origin.startsWith("http://localhost:")) return true;
    return Boolean(allowedOrigins?.includes(origin));
  }
}
