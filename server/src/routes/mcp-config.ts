import { json, badRequest } from "../server";
import type { Route } from "../server";
import { getMcpConfig, setMcpLists, rotateMcpToken, clearMcpToken, maskKey } from "../store/config";

const isStringArray = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string");

/** Settings → Integrations → MCP. The token is returned only by POST /api/mcp/token. */
export function mcpConfigRoutes(): Route[] {
  return [
    {
      method: "GET",
      pattern: /^\/api\/mcp\/config$/,
      handler: (ctx) => {
        const c = getMcpConfig(ctx.db);
        return json({ enabled: c.token !== null, tokenHint: maskKey(c.token), callbackHosts: c.callbackHosts, allowedOrigins: c.allowedOrigins });
      },
    },
    {
      method: "PATCH",
      pattern: /^\/api\/mcp\/config$/,
      handler: async (ctx) => {
        const body = (await ctx.request.json().catch(() => null)) as { callbackHosts?: unknown; allowedOrigins?: unknown } | null;
        if (!body) return badRequest("invalid JSON");
        if (body.callbackHosts !== undefined && !isStringArray(body.callbackHosts)) return badRequest("callbackHosts must be a list of strings");
        if (body.allowedOrigins !== undefined && !isStringArray(body.allowedOrigins)) return badRequest("allowedOrigins must be a list of strings");
        setMcpLists(ctx.db, {
          callbackHosts: body.callbackHosts as string[] | undefined,
          allowedOrigins: body.allowedOrigins as string[] | undefined,
        });
        return json({ ok: true });
      },
    },
    {
      method: "POST",
      pattern: /^\/api\/mcp\/token$/,
      handler: (ctx) => json({ token: rotateMcpToken(ctx.db) }),
    },
    {
      method: "DELETE",
      pattern: /^\/api\/mcp\/token$/,
      handler: (ctx) => {
        clearMcpToken(ctx.db);
        return new Response(null, { status: 204 });
      },
    },
  ];
}
