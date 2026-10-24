import { json, notFound, badRequest } from "../server";
import type { Route } from "../server";
import { Vault } from "../sessions/vault";
import { scanClaudeProjects, classifyCwd } from "../sessions/scanner";
import { relocateTranscript } from "../sessions/transcript-relocate";
import type { LiveAgentSessions } from "../sessions/live";
import { asLaunchedVia, awaitsInput } from "../sessions/live";
import type { WaitingTracker, HookPayload } from "../sessions/waiting";
import type { ClaudeConfigDir } from "../sessions/config-dirs";
import type { SessionSummarizer } from "../sessions/summarizer";

export type RouteDeps = {
  vault: Vault;
  listProjects: () => Array<{ id: string; path: string }>;
  claudeConfigDirs: () => ClaudeConfigDir[];
  liveSessions?: LiveAgentSessions;
  /** Optional: derives the waiting reason from hook payloads. */
  waiting?: WaitingTracker;
  projectName?: (id: string) => string | null;
  /** Optional. Supplies both the summary endpoints and the cwd whose own runs
   *  the ingest scan must skip — one dependency, so it cannot be half-wired.
   *  (These were two independent optional fields; setting `summarizer` and
   *  omitting the cwd silently disabled the exclusion and Forest began
   *  ingesting its own summarizer runs with no error anywhere.) */
  summarizer?: SessionSummarizer;
};

/** `?limit=` for the live list: default 10, clamped to 1..50. */
function liveLimit(raw: string | null): number {
  const n = Number.parseInt(raw ?? "", 10);
  return Number.isFinite(n) ? Math.min(50, Math.max(1, n)) : 10;
}

export function agentSessionsRoutes(deps: RouteDeps): Route[] {
  return [
    {
      method: "POST",
      pattern: /^\/api\/agent-sessions\/ingest$/,
      handler: async (ctx) => {
        const event = (ctx.request.headers.get("x-forest-event") ?? "unknown").toLowerCase();
        const ptyHint = ctx.request.headers.get("x-forest-pty") || null;
        const body = (await ctx.request.json().catch(() => null)) as
          | ({ session_id?: string; cwd?: string; transcript_path?: string; prompt?: string } & HookPayload)
          | null;
        if (!body?.session_id || !body.transcript_path) {
          return badRequest("session_id and transcript_path are required");
        }
        const source =
          event === "precompact" ? "hook:precompact" : event === "sessionend" ? "hook:sessionend" : "scan";
        const projects = deps.listProjects();
        let sessionsTouched = 0;
        try {
          const scan = await scanClaudeProjects({
            db: ctx.db,
            vault: deps.vault,
            configDirs: deps.claudeConfigDirs(),
            projects,
            onlySessionIds: new Set([body.session_id]),
            source,
            excludeCwd: deps.summarizer?.summarizerCwd(),
          });
          sessionsTouched = scan.sessionsTouched;
        } catch (err) {
          ctx.log("warn", "agent-sessions: ingest scan failed", { error: (err as Error).message });
        }
        // Enrich from the vault (it now holds this session's latest row, when the
        // transcript had parseable lines); fall back to the hook body + cwd classification.
        const sess = deps.vault.getSession(body.session_id);
        const cwd = body.cwd ?? sess?.cwd ?? "";
        const byCwd = classifyCwd(cwd, projects);
        const projectId = sess?.project_id ?? byCwd.projectId;
        deps.liveSessions?.applyHookEvent({
          agentSessionId: body.session_id,
          event,
          cwd,
          parentSessionId: sess?.parent_session_id ?? null,
          projectId,
          projectName: projectId ? deps.projectName?.(projectId) ?? null : null,
          worktreeLabel: sess?.worktree_label ?? byCwd.worktreeLabel,
          branch: sess?.branch ?? null,
          profile: sess?.profile ?? null,
          lastUserMsg: (event === "userpromptsubmit" ? body.prompt ?? null : null) ?? sess?.first_user_msg ?? null,
          ptySessionId: ptyHint,
          at: Date.now(),
          launchedVia: asLaunchedVia(sess?.launched_via),
          toolName: body.tool_name ?? null,
        });
        deps.waiting?.apply(event, body);
        return json({ ok: true, sessions: sessionsTouched });
      },
    },
    {
      method: "GET",
      pattern: /^\/api\/projects\/([^/]+)\/agent-sessions$/,
      paramNames: ["id"],
      handler: (ctx) => {
        const limit = Math.min(parseInt(ctx.url.searchParams.get("limit") ?? "25", 10), 200);
        const offset = Math.max(parseInt(ctx.url.searchParams.get("offset") ?? "0", 10), 0);
        const q = ctx.url.searchParams.get("q");
        const sessions = q
          ? deps.vault.searchByProject(ctx.params.id!, q, limit)
          : deps.vault.listByProject(ctx.params.id!, limit, offset);
        return json({ sessions });
      },
    },
    {
      // IMPORTANT: must be registered before the /api/agent-sessions/:sid route
      // below — `live` would otherwise match `([^/]+)`.
      method: "GET",
      pattern: /^\/api\/agent-sessions\/live$/,
      // the session bar surfaces ~10 live sessions; the side pane asks for more
      // via ?limit= (clamped to 1..50). Filter dismissed ones out (the user
      // removed them from the bar) — mirrors the mobile list route, which is the
      // only other place dismissals were honored. Over-fetch then slice so a
      // dismissed entry doesn't cost a visible slot.
      handler: (ctx) => {
        const live = deps.liveSessions;
        if (!live) return json({ sessions: [] });
        const limit = liveLimit(ctx.url.searchParams.get("limit"));
        return json({
          sessions: live.list(limit * 2).filter((e) => !live.isDismissed(e.agentSessionId)).slice(0, limit),
        });
      },
    },
    {
      // Make a session resumable from `cwd`. Claude scopes `--resume <id>` to the
      // slug dir of the *current* cwd, so a session recorded in a (now deleted)
      // worktree cannot be resumed from the main checkout until its transcript is
      // copied across. Idempotent; safe to call when nothing needs moving.
      method: "POST",
      pattern: /^\/api\/agent-sessions\/([^/]+)\/prepare-resume$/,
      paramNames: ["sid"],
      handler: async (ctx) => {
        const body = (await ctx.request.json().catch(() => null)) as { cwd?: string } | null;
        if (!body?.cwd) return badRequest("cwd is required");
        const session = deps.vault.getSession(ctx.params.sid!);
        if (!session) return notFound();
        try {
          return json(
            relocateTranscript(
              { configDirs: deps.claudeConfigDirs() },
              {
                sessionId: session.session_id,
                fromCwd: session.cwd,
                toCwd: body.cwd,
                profile: session.profile,
              },
            ),
          );
        } catch (err) {
          return badRequest((err as Error).message);
        }
      },
    },
    {
      // Order-independent, unlike /live above: `([^/]+)` excludes `/`, so the
      // :sid catch-all below cannot match `.../<sid>/summary` no matter where
      // it sits. Grouped here with the other :sid routes for readability only.
      method: "GET",
      pattern: /^\/api\/agent-sessions\/([^/]+)\/summary$/,
      paramNames: ["sid"],
      handler: (ctx) =>
        json(deps.summarizer ? deps.summarizer.status(ctx.params.sid!) : { status: "absent" }),
    },
    {
      method: "POST",
      pattern: /^\/api\/agent-sessions\/([^/]+)\/summary$/,
      paramNames: ["sid"],
      handler: async (ctx) => {
        if (!deps.summarizer) return json({ status: "absent" });
        const body = (await ctx.request.json().catch(() => null)) as { force?: boolean } | null;
        return json(await deps.summarizer.request(ctx.params.sid!, { force: body?.force === true }));
      },
    },
    {
      method: "GET",
      pattern: /^\/api\/agent-sessions\/([^/]+)\/waiting$/,
      paramNames: ["sid"],
      handler: (ctx) => {
        const sid = ctx.params.sid!;
        const entry = deps.liveSessions?.getEntry(sid);
        const waiting = deps.waiting?.get(sid) ?? null;
        return json({
          // stale from the idle prune but still blocked on a person is waiting
          state: awaitsInput(entry, waiting) ? "waiting" : entry?.state ?? null,
          ptySessionId: entry && entry.endedAt === null ? entry.ptySessionId : null,
          waiting,
        });
      },
    },
    {
      method: "GET",
      pattern: /^\/api\/agent-sessions\/([^/]+)$/,
      paramNames: ["sid"],
      handler: (ctx) => {
        const detail = deps.vault.getSessionDetail(ctx.params.sid!);
        if (!detail) return notFound();
        return json(detail);
      },
    },
  ];
}
