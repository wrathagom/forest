import { timingSafeEqual } from "node:crypto";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { json } from "../server";
import type { Route, RouteCtx } from "../server";
import { getMcpConfig } from "../store/config";
import { buildMcpServer, type ToolDeps } from "../mcp/tools";

function tokenMatches(header: string | null, token: string): boolean {
  const m = header?.match(/^Bearer\s+(.+)$/i);
  if (!m) return false;
  const a = Buffer.from(m[1]!.trim());
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * The MCP endpoint. Stateless streamable HTTP: a fresh server + transport per
 * request (Spike 1). Unlike the rest of Forest it requires a bearer token, and
 * it rejects browser Origins that aren't allowlisted (DNS-rebinding defense).
 * GET and DELETE are registered so they get the same auth checks, then 405.
 */
export function mcpRoutes(deps: ToolDeps): Route[] {
  const handler = async (ctx: RouteCtx): Promise<Response> => {
    const cfg = getMcpConfig(ctx.db);
    if (!cfg.token) {
      return json({ error: "MCP is disabled — generate a token in Settings → Integrations" }, { status: 503 });
    }
    const origin = ctx.request.headers.get("origin");
    if (origin && !cfg.allowedOrigins.includes(origin)) return json({ error: "origin not allowed" }, { status: 403 });
    if (!tokenMatches(ctx.request.headers.get("authorization"), cfg.token)) {
      return json({ error: "unauthorized" }, { status: 401 });
    }
    // Stateless: there is no standalone SSE stream (a GET would hold a
    // connection open that a per-request server never writes to) and no
    // session to DELETE. The SDK client treats 405 on either as "not offered".
    if (ctx.request.method !== "POST") {
      return json(
        { jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed." }, id: null },
        { status: 405, headers: { allow: "POST" } },
      );
    }
    const server = buildMcpServer(deps);
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    await server.connect(transport);
    try {
      // JSON response mode: the body is fully built by the time this resolves.
      return await transport.handleRequest(ctx.request);
    } finally {
      await transport.close().catch(() => {});
      await server.close().catch(() => {});
    }
  };
  return (["POST", "GET", "DELETE"] as const).map((method) => ({ method, pattern: /^\/mcp$/, handler }));
}
