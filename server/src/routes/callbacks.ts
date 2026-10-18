import { json, badRequest } from "../server";
import type { Route } from "../server";
import { getMcpConfig } from "../store/config";
import { isCrossSite, crossSiteRefused } from "./mcp-config";
import { isAllowedCallback, type CallbackDispatcher } from "../sessions/callbacks";
import type { WaitingTracker } from "../sessions/waiting";
import { awaitsInput, type LiveAgentSessions } from "../sessions/live";

export type CallbackRouteDeps = {
  callbacks: Pick<CallbackDispatcher, "register" | "onWaiting">;
  waiting: Pick<WaitingTracker, "get">;
  liveSessions: Pick<LiveAgentSessions, "getEntry">;
};

export function callbackRoutes(deps: CallbackRouteDeps): Route[] {
  return [
    {
      method: "POST",
      pattern: /^\/api\/agent-sessions\/([^/]+)\/callback$/,
      paramNames: ["sid"],
      handler: async (ctx) => {
        const sid = ctx.params.sid!;
        if (isCrossSite(ctx.request)) return crossSiteRefused();
        // JSON only: a cross-site form/text POST can't send this without a CORS preflight.
        if (!ctx.request.headers.get("content-type")?.includes("application/json")) {
          return json({ error: "content-type must be application/json" }, { status: 415 });
        }
        const body = (await ctx.request.json().catch(() => null)) as { url?: unknown; context?: unknown } | null;
        if (!body || typeof body.url !== "string") return badRequest("url is required");
        if (!isAllowedCallback(body.url, getMcpConfig(ctx.db).callbackHosts)) {
          return badRequest("callback host is not allowlisted — add it under Settings → Integrations → MCP");
        }
        const context = typeof body.context === "string" ? body.context : null;
        deps.callbacks.register(sid, body.url, context);
        // Already waiting (e.g. a fast first turn)? Deliver the current episode now.
        const w = deps.waiting.get(sid);
        if (w && awaitsInput(deps.liveSessions.getEntry(sid), w)) deps.callbacks.onWaiting(sid, w);
        return new Response(null, { status: 204 });
      },
    },
  ];
}
