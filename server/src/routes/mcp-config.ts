import { json, badRequest } from "../server";
import type { Route } from "../server";
import { getMcpConfig, setMcpLists, rotateMcpToken, clearMcpToken, maskKey } from "../store/config";

const isStringArray = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string");

/**
 * True when a browser sent this from another site: an Origin is present and its
 * host:port differs from the request's Host. Forest's API is otherwise open to
 * simple cross-site requests, so the MCP settings and callback writes check this.
 * Requests without Origin (server-to-server, curl) are not cross-site.
 */
export function isCrossSite(request: Request): boolean {
  const origin = request.headers.get("origin");
  if (origin === null) return false;
  const host = (request.headers.get("host") ?? new URL(request.url).host).toLowerCase();
  try {
    return new URL(origin).host !== host;
  } catch {
    return true; // "null" or garbage: an opaque origin is never same-site
  }
}

export const crossSiteRefused = () => json({ error: "cross-site request refused" }, { status: 403 });

/** A callbackHosts entry is a bare `host[:port]`, never a URL, path, or userinfo. */
const badCallbackHost = (list: string[]) => list.find((h) => /:\/\/|[/@\s]/.test(h.trim()));
/** An allowedOrigins entry is exactly a URL origin, e.g. `http://forest-vm:52810`. */
const badOrigin = (list: string[]) =>
  list.find((o) => {
    const t = o.trim();
    if (!t) return false;
    try {
      return new URL(t).origin !== t;
    } catch {
      return true;
    }
  });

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
        if (isCrossSite(ctx.request)) return crossSiteRefused();
        const body = (await ctx.request.json().catch(() => null)) as { callbackHosts?: unknown; allowedOrigins?: unknown } | null;
        if (!body) return badRequest("invalid JSON");
        if (body.callbackHosts !== undefined && !isStringArray(body.callbackHosts)) return badRequest("callbackHosts must be a list of strings");
        if (body.allowedOrigins !== undefined && !isStringArray(body.allowedOrigins)) return badRequest("allowedOrigins must be a list of strings");
        const host = body.callbackHosts && badCallbackHost(body.callbackHosts);
        if (host !== undefined) return badRequest(`callbackHosts entry must be host[:port], got: ${host}`);
        const origin = body.allowedOrigins && badOrigin(body.allowedOrigins);
        if (origin !== undefined) return badRequest(`allowedOrigins entry must be an origin like http://host:port, got: ${origin}`);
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
      handler: (ctx) => (isCrossSite(ctx.request) ? crossSiteRefused() : json({ token: rotateMcpToken(ctx.db) })),
    },
    {
      method: "DELETE",
      pattern: /^\/api\/mcp\/token$/,
      handler: (ctx) => {
        if (isCrossSite(ctx.request)) return crossSiteRefused();
        clearMcpToken(ctx.db);
        return new Response(null, { status: 204 });
      },
    },
  ];
}
