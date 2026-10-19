import { timingSafeEqual } from "node:crypto";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { json } from "../server";
import type { Route, RouteCtx } from "../server";
import { getMcpConfig } from "../store/config";
import { buildMcpServer, type ToolDeps } from "../mcp/tools";
import { hasMcpKeys, mcpKeyScope, type McpScope } from "../store/mcp-keys";

function tokenMatches(presented: string, token: string): boolean {
  const a = Buffer.from(presented);
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** The scope a bearer header grants: the legacy Settings token is `full`; a named key carries its own. */
function bearerScope(db: RouteCtx["db"], header: string | null, legacyToken: string | null): McpScope | null {
  const presented = header?.match(/^Bearer\s+(.+)$/i)?.[1]?.trim();
  if (!presented) return null;
  if (legacyToken && tokenMatches(presented, legacyToken)) return "full";
  return mcpKeyScope(db, presented);
}

/**
 * The MCP endpoint. Stateless streamable HTTP: a fresh server + transport per
 * request (Spike 1), built for the caller's scope. Unlike the rest of Forest it
 * requires a bearer token (the Settings token, or a named key from /api/mcp/keys), and
 * it rejects browser Origins that aren't allowlisted (DNS-rebinding defense).
 * GET and DELETE are registered so they get the same auth checks, then 405.
 */
export function mcpRoutes(deps: ToolDeps): Route[] {
  const handler = async (ctx: RouteCtx): Promise<Response> => {
    const cfg = getMcpConfig(ctx.db);
    if (!cfg.token && !hasMcpKeys(ctx.db)) {
      return json({ error: "MCP is disabled — generate a token or API key in Settings → Integrations" }, { status: 503 });
    }
    const origin = ctx.request.headers.get("origin");
    if (origin && !cfg.allowedOrigins.includes(origin)) return json({ error: "origin not allowed" }, { status: 403 });
    const scope = bearerScope(ctx.db, ctx.request.headers.get("authorization"), cfg.token);
    if (!scope) return json({ error: "unauthorized" }, { status: 401 });
    // Stateless: there is no standalone SSE stream (a GET would hold a
    // connection open that a per-request server never writes to) and no
    // session to DELETE. The SDK client treats 405 on either as "not offered".
    if (ctx.request.method !== "POST") {
      return json(
        { jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed." }, id: null },
        { status: 405, headers: { allow: "POST" } },
      );
    }
    const server = buildMcpServer(deps, scope);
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
