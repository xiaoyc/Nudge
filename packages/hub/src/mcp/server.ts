import type { Database } from "bun:sqlite";
import { McpAuthError, type ScopeResolver } from "./auth.ts";
import { callPhase1Tool, getToolDefinitionsForScope } from "./tools.ts";

export interface McpServerOptions {
  db: Database;
  scopeResolver: ScopeResolver;
  hostname?: string;
  port?: number;
  allowedWorkerProviders?: string[];
  onSteerAbsorbed?: (absorbedIds: number[]) => void;
}

export function startMcpServer(opts: McpServerOptions) {
  const hostname = opts.hostname ?? "127.0.0.1";
  const port = opts.port ?? 0;

  return Bun.serve({
    hostname,
    port,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/health") {
        return Response.json({ ok: true });
      }
      if (url.pathname !== "/mcp") {
        return new Response("Not Found", { status: 404 });
      }
      if (req.method !== "POST") {
        return new Response("Method Not Allowed", { status: 405 });
      }

      let scope;
      try {
        scope = opts.scopeResolver.resolveFromHeader(req.headers.get("authorization"));
      } catch (err) {
        const msg = err instanceof McpAuthError ? err.message : "Unauthorized";
        return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32001, message: msg } }, { status: 401 });
      }

      let body: Record<string, unknown>;
      try {
        body = (await req.json()) as Record<string, unknown>;
      } catch {
        return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, { status: 400 });
      }

      const id = body.id ?? null;
      const method = String(body.method ?? "");
      const params = (body.params ?? {}) as Record<string, unknown>;

      if (method === "notifications/initialized") {
        return new Response(null, { status: 202 });
      }

      if (method === "initialize") {
        return Response.json({
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: "2025-03-26",
            capabilities: { tools: {} },
            serverInfo: { name: "nudge-mcp", version: "0.1.0" },
          },
        });
      }

      if (method === "tools/list") {
        return Response.json({
          jsonrpc: "2.0",
          id,
          result: { tools: getToolDefinitionsForScope(scope) },
        });
      }

      if (method === "tools/call") {
        const toolName = String(params.name ?? "");
        const result = callPhase1Tool(
          {
            db: opts.db,
            allowedWorkerProviders: opts.allowedWorkerProviders,
            onSteerAbsorbed: opts.onSteerAbsorbed,
          },
          scope,
          toolName,
          params.arguments
        );
        return Response.json({ jsonrpc: "2.0", id, result });
      }

      return Response.json({
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
      });
    },
  });
}
