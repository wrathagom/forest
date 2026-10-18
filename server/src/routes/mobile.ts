import { json, badRequest } from "../server";
import type { Route } from "../server";
import { DriverError, PERMISSION_MODES, type AgentDriver, type PermissionMode } from "../sessions/driver";
import type { Vault, SessionRow } from "../sessions/vault";
import type { LiveAgentSessions, LiveEntry, LaunchedVia } from "../sessions/live";
import { asLaunchedVia, awaitsInput } from "../sessions/live";
import type { WaitingTracker, WaitInfo } from "../sessions/waiting";

export type MobileRoutesDeps = {
  driver: Pick<AgentDriver, "launch" | "reply" | "answerChoice">;
  waiting: Pick<WaitingTracker, "get" | "isStarting">;
  vault: Vault;
  liveSessions: LiveAgentSessions;
  listProjects: () => Array<{ id: string; path: string }>;
  projectName: (id: string) => string | null;
};

export type MobileListItem = {
  sessionId: string;
  projectId: string | null;
  projectName: string | null;
  label: string;
  snippet: string | null;
  state: "working" | "waiting" | "done";
  lastActivity: number;
  launchedVia: LaunchedVia | null;
  forestActionable: boolean;
  /** why it is waiting, for live waiting sessions; null otherwise */
  waiting: WaitInfo | null;
};

const NEEDS_YOU_MOBILE_WINDOW_MS = 6 * 3600_000;
const isMobile = (v: unknown): v is "mobile" => v === "mobile";

/** Map a driver failure onto HTTP: 404 unknown, 409 not-now, 503 can't spawn, 422 can't resume, 400 bad input. */
export function driverErrorResponse(err: unknown): Response {
  if (err instanceof DriverError) {
    const status = err.code === "unknown_project" || err.code === "unknown_session" ? 404
      : err.code === "busy" || err.code === "wrong_kind" ? 409
      : err.code === "unavailable" ? 503
      : err.code === "resume_failed" ? 422 : 400;
    return json({ error: err.message, code: err.code }, { status });
  }
  return badRequest((err as Error).message);
}

export function mobileRoutes(deps: MobileRoutesDeps): Route[] {
  const fromLive = (e: LiveEntry, state: "working" | "waiting"): MobileListItem => ({
    sessionId: e.agentSessionId,
    projectId: e.projectId,
    projectName: e.projectName,
    label: e.lastUserMsg ?? e.agentSessionId.slice(0, 8),
    snippet: deps.vault.lastAssistantText(e.agentSessionId),
    state,
    lastActivity: e.lastEventAt,
    launchedVia: e.launchedVia,
    forestActionable: !!e.ptySessionId || isMobile(e.launchedVia),
    waiting: state === "waiting" ? deps.waiting.get(e.agentSessionId) : null,
  });
  const fromVault = (s: SessionRow & { project_name: string | null }, state: "waiting" | "done"): MobileListItem => ({
    sessionId: s.session_id,
    projectId: s.project_id,
    projectName: s.project_name,
    label: s.first_user_msg ?? s.session_id.slice(0, 8),
    snippet: deps.vault.lastAssistantText(s.session_id),
    state,
    lastActivity: s.last_activity,
    launchedVia: asLaunchedVia(s.launched_via),
    forestActionable: true,
    waiting: null,
  });

  return [
    {
      method: "POST",
      pattern: /^\/api\/agent-runs$/,
      handler: async (ctx) => {
        const body = (await ctx.request.json().catch(() => null)) as
          | { projectId?: string; prompt?: string; permissionMode?: string; launchedVia?: string } | null;
        if (!body || typeof body.projectId !== "string" || typeof body.prompt !== "string" || !body.prompt.trim()) {
          return badRequest("projectId and a non-empty prompt are required");
        }
        if (body.permissionMode === undefined) return badRequest("permissionMode is required");
        const mode = body.permissionMode;
        if (typeof mode !== "string" || !(PERMISSION_MODES as readonly string[]).includes(mode)) {
          return badRequest(`permissionMode must be one of: ${PERMISSION_MODES.join(", ")}`);
        }
        try {
          return json(deps.driver.launch({
            projectId: body.projectId, prompt: body.prompt, permissionMode: mode as PermissionMode,
            launchedVia: body.launchedVia === "mcp" ? "mcp" : "mobile",
          }));
        } catch (err) {
          return driverErrorResponse(err);
        }
      },
    },
    {
      method: "POST",
      pattern: /^\/api\/agent-sessions\/([^/]+)\/reply$/,
      paramNames: ["sid"],
      handler: async (ctx) => {
        const body = (await ctx.request.json().catch(() => null)) as { text?: string; allowCommands?: unknown } | null;
        if (!body || typeof body.text !== "string" || !body.text.trim()) return badRequest("text is required");
        try {
          // Only a literal `true` lets the reply run `!`/`/`/`#` commands.
          return json(await deps.driver.reply({ sessionId: ctx.params.sid!, text: body.text, allowCommands: body.allowCommands === true }));
        } catch (err) {
          return driverErrorResponse(err);
        }
      },
    },
    {
      method: "POST",
      pattern: /^\/api\/agent-sessions\/([^/]+)\/answer$/,
      paramNames: ["sid"],
      handler: async (ctx) => {
        const body = (await ctx.request.json().catch(() => null)) as { answers?: unknown } | null;
        const answers = body?.answers;
        if (!answers || typeof answers !== "object" || Array.isArray(answers)) return badRequest("answers is required");
        try {
          return json(await deps.driver.answerChoice({ sessionId: ctx.params.sid!, answers: answers as Record<string, string | string[]> }));
        } catch (err) {
          return driverErrorResponse(err);
        }
      },
    },
    {
      method: "POST",
      pattern: /^\/api\/agent-sessions\/([^/]+)\/done$/,
      paramNames: ["sid"],
      handler: (ctx) => {
        deps.liveSessions.dismiss(ctx.params.sid!);
        return new Response(null, { status: 204 });
      },
    },
    {
      method: "GET",
      pattern: /^\/api\/m\/sessions$/,
      handler: () => {
        const dismissed = (sid: string) => deps.liveSessions.isDismissed(sid);
        const live = deps.liveSessions.list(20).filter((e) => !dismissed(e.agentSessionId));
        const working = live.filter((e) => e.state === "working").map((e) => fromLive(e, "working"));
        const needsYouLive = live
          .filter((e) => awaitsInput(e, deps.waiting.get(e.agentSessionId)) && (!!e.ptySessionId || isMobile(e.launchedVia)))
          .map((e) => fromLive(e, "waiting"));
        const seen = new Set<string>([...working, ...needsYouLive].map((i) => i.sessionId));
        const recentRows = deps.vault.recentSessions(20);
        const cutoff = Date.now() - NEEDS_YOU_MOBILE_WINDOW_MS;
        const needsYouMobile = recentRows
          .filter((s) => isMobile(s.launched_via) && s.last_activity > cutoff && !seen.has(s.session_id) && !dismissed(s.session_id))
          .slice(0, 10)
          .map((s) => fromVault(s, "waiting"));
        for (const i of needsYouMobile) seen.add(i.sessionId);
        const needsYou = [...needsYouLive, ...needsYouMobile];
        const recent = recentRows
          .filter((s) => !seen.has(s.session_id))
          .map((s) => fromVault(s, "done"))
          .sort((a, b) => (isMobile(b.launchedVia) ? 1 : 0) - (isMobile(a.launchedVia) ? 1 : 0) || b.lastActivity - a.lastActivity)
          .slice(0, 15);
        return json({ needsYou, working, recent });
      },
    },
  ];
}
