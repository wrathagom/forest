import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import { dataDir, dbPath } from "./paths";
import { openDb } from "./store/db";
import { listVisibleProjects } from "./store/projects";
import { upsertSnapshot } from "./store/snapshots";
import {
  getPollIntervalMs,
  getSessionMaxTotal,
  getSessionMaxScrollbackLines,
  getSessionDefaultShell,
  getAgentSessionsInstallHooks,
  getBbsConfig,
  getMcpConfig,
} from "./store/config";
import { BbsClient } from "./bbs/client";
import { BbsPublisher } from "./bbs/publisher";
import { bbsRoutes } from "./routes/bbs";
import { scanProject } from "./scanner";
import { probeGit } from "./scanner/git";
import { defaultDockerProbe, defaultContainerDetailProbe } from "./scanner/docker";
import { defaultProcessProbe, defaultProcessDetailProbe } from "./scanner/processes";
import { discoverRepos } from "./discovery";
import { createLoop } from "./loop";
import { startServer, dispatchRoute, type Route } from "./server";
import { projectRoutes } from "./routes/projects";
import { configRoutes } from "./routes/config";
import { discoverRoutes } from "./routes/discover";
import { healthRoutes } from "./routes/health";
import { sessionRoutes } from "./routes/sessions";
import { projectInfoRoutes } from "./routes/project-info";
import { projectCreateRoutes } from "./routes/projects-create";
import { projectFilesRoutes } from "./routes/files";
import { projectGitRoutes } from "./routes/git";
import { resolveLaunchEnv } from "./sessions/claude-profile-resolver";
import { SessionRegistry } from "./sessions/registry";
import { nodePtyFactory } from "./sessions/pty";
import { makeLogger } from "./log";
import { handleUncaught } from "./crash-guard";
import { Vault } from "./sessions/vault";
import { AgentDetector } from "./sessions/agent-detect";
import { installHooks } from "./sessions/hook-installer";
import { scanClaudeProjects } from "./sessions/scanner";
import { scanCodexSessions } from "./sessions/codex-scanner";
import { discoverClaudeConfigDirs } from "./sessions/config-dirs";
import { LiveAgentSessions } from "./sessions/live";
import { makeDismissalStore } from "./store/dismissals";
import { AgentDriver } from "./sessions/driver";
import { WaitingTracker } from "./sessions/waiting";
import { relocateTranscript } from "./sessions/transcript-relocate";
import { SessionSummarizer } from "./sessions/summarizer";
import { agentSessionsRoutes } from "./routes/agent-sessions";
import { sessionsOverviewRoutes } from "./routes/sessions-overview";
import { worktreeRoutes } from "./routes/worktrees";
import { projectTaskRoutes } from "./routes/tasks";
import { reconcileTasks } from "./store/tasks";
import { defaultRunGit } from "./git";
import { defaultRunGh } from "./gh";
import { mobileRoutes } from "./routes/mobile";
import { createCaffeinate } from "./caffeinate";
import { caffeinateRoutes } from "./routes/caffeinate";
import { PhraseStore } from "./phrases/store";
import { PhraseIndexBuilder } from "./phrases/builder";
import { phrasesRoutes } from "./routes/phrases";
import { LifecycleRegistry } from "./lifecycle/registry";
import { readConfig, readConfigResult } from "./lifecycle/config";
import { runCommand } from "./lifecycle/run";
import { augmentWithLifecycle } from "./lifecycle/augment";
import { PER_PROJECT_TIMEOUT_MS } from "./scanner/types";
import { getProjectByPath } from "./store/projects";
import { lifecycleRoutes } from "./routes/lifecycle";
import { CallbackDispatcher, isAllowedCallback } from "./sessions/callbacks";
import { callbackRoutes } from "./routes/callbacks";
import { mcpConfigRoutes } from "./routes/mcp-config";
import { mcpRoutes } from "./routes/mcp";
import { createApi } from "./mcp/api";

mkdirSync(dataDir(), { recursive: true });
mkdirSync(join(dataDir(), "logs"), { recursive: true });
const db = openDb(dbPath());
const caffeinate = createCaffeinate({ db });
caffeinate.init();
const log = makeLogger();

const probes = { git: probeGit, docker: defaultDockerProbe, processes: defaultProcessProbe };

let bbsPublisher: BbsPublisher | undefined;
// Sirdar callbacks: POST when a launched session starts waiting or ends.
// describeSession is called lazily (after liveSessions / vault exist).
const callbacks = new CallbackDispatcher({
  db,
  log,
  describeSession: (sid) => {
    const pid = liveSessions.getEntry(sid)?.projectId ?? vault.getSession(sid)?.project_id ?? null;
    return { projectId: pid, projectName: pid ? projectNameById(pid) : null };
  },
});
const waiting = new WaitingTracker({ onWait: (sid, info) => callbacks.onWaiting(sid, info) });
const liveSessions = new LiveAgentSessions({
  dismissals: makeDismissalStore(db),
  onChange: (c) => {
    bbsPublisher?.notifyChange(c);
    if (c.event === "sessionend" && c.agentSessionId) {
      waiting.clear(c.agentSessionId);
      callbacks.onEnded(c.agentSessionId, liveSessions.getEntry(c.agentSessionId)?.ptySessionId ?? null);
    }
  },
});

const sessions = new SessionRegistry({
  pty: nodePtyFactory,
  maxTotal: getSessionMaxTotal(db),
  maxScrollbackBytes: getSessionMaxScrollbackLines(db) * 200, // ~200 bytes per line
  defaultShell: getSessionDefaultShell(db),
  liveSessions,
  resolveLaunchEnv: (input) => resolveLaunchEnv(
    { vault, configDirs, log },
    { agent: input.launcher?.agent, cwd: input.cwd, args: input.args },
  ),
});

const lifecycleRegistry = new LifecycleRegistry();

async function scanProjectWithLifecycle(path: string) {
  const snap = await scanProject(path, probes);
  const project = getProjectByPath(db, path);
  const { config, parseError } = readConfigResult(path);
  return augmentWithLifecycle(snap, {
    enabled: project?.lifecycleEnabled ?? false,
    config,
    parseError,
    startedAt: project ? lifecycleRegistry.startedAt(project.id) : null,
    runHealth: async () => {
      const r = await runCommand(config!.health!, path, { timeoutMs: PER_PROJECT_TIMEOUT_MS });
      return { exitCode: r.exitCode };
    },
  });
}

const loop = createLoop({
  intervalMs: getPollIntervalMs(db),
  listVisible: () => listVisibleProjects(db).map((p) => ({ id: p.id, path: p.path })),
  scanProject: (path) => scanProjectWithLifecycle(path),
  onSnapshot: (id, snap) => upsertSnapshot(db, id, snap),
  log,
});

const detector = new AgentDetector();
// Process names the detector matches against a terminal's children (priority =
// order). One of 3 spots to edit when adding an agent (launcher default + icon
// map); see docs/coding-agent-launchers.md.
const agentNames = ["claude", "codex", "opencode", "aider"];

setInterval(() => {
  const allPids: number[] = [];
  for (const p of listVisibleProjects(db)) {
    allPids.push(...sessions.livePidsByProject(p.id));
  }
  if (allPids.length === 0) return;
  void detector.refresh({ ptyPids: allPids, agentNames });
}, 3_000);

setInterval(() => liveSessions.prune(), 60_000);

// Mirror each running/review Task's status onto its agent's live state.
setInterval(() => {
  try {
    reconcileTasks(db, (sid) => liveSessions.getEntry(sid)?.state);
  } catch (err) {
    log("warn", "tasks: reconcile failed", { error: (err as Error).message });
  }
}, 3_000);

// Re-discover Claude config dirs (e.g. a new multi-claude profile dir appeared),
// re-install hooks into any new ones, and re-scan. Cheap: one readdir of $HOME
// plus mtime-guarded transcript scans.
setInterval(() => {
  installHooksIfEnabled();
  void scanAllProfiles("periodic scan");
}, 30_000);

const port = parseInt(process.env.FOREST_PORT ?? "52810", 10);
const hostname = process.env.FOREST_HOST ?? "127.0.0.1";
const staticDir = process.env.FOREST_STATIC_DIR ?? join(dirname(new URL(import.meta.url).pathname), "../../web/dist");

const vault = new Vault(db);
const phraseStore = new PhraseStore(db);
const phraseBuilder = new PhraseIndexBuilder(db);

const bbsClient = new BbsClient({ baseUrl: getBbsConfig(db).baseUrl });
bbsPublisher = new BbsPublisher({
  client: bbsClient,
  getConfig: () => getBbsConfig(db),
  list: () => liveSessions.list(50),
  now: () => Date.now(),
  log,
});
bbsPublisher.startHeartbeat();
callbacks.start();

const projectNameById = (id: string) => listVisibleProjects(db).find((p) => p.id === id)?.name ?? null;
const projectsForRunner = () => listVisibleProjects(db).map((p) => ({ id: p.id, path: p.path }));

// Codex has no hooks: poll its rollout logs and feed recent/live sessions into
// the same live-session store the session bar reads. Mirrors the AgentDetector
// cadence. Additive — never touches the Claude hook path or the vault.
const codexSessionsRoot = join(homedir(), ".codex", "sessions");
function liveCodexTerminals() {
  const out: { ptySessionId: string; cwd: string; startedAt: number }[] = [];
  for (const s of sessions.list()) {
    const agent = s.launcher?.agent ?? detector.get(s.pty.pid) ?? null;
    if (agent === "codex") out.push({ ptySessionId: s.id, cwd: s.cwd, startedAt: s.createdAt });
  }
  return out;
}
setInterval(() => {
  try {
    scanCodexSessions({
      sessionsRoot: codexSessionsRoot,
      now: Date.now(),
      liveWindowMs: 30 * 60_000,
      projects: listVisibleProjects(db).map((p) => ({ id: p.id, path: p.path })),
      projectName: projectNameById,
      liveCodexTerminals: liveCodexTerminals(),
      apply: (e) => liveSessions.applyCodexScan(e),
    });
  } catch (err) {
    log("warn", "codex-scan: failed", { error: (err as Error).message });
  }
}, 3_000);

const driver = new AgentDriver({
  sessions,
  vault,
  liveSessions,
  waiting,
  listProjects: projectsForRunner,
  projectName: projectNameById,
  relocate: (input) => { relocateTranscript({ configDirs: configDirs() }, input); },
});

const summarizer = new SessionSummarizer({
  vault,
  dataDir: dataDir(),
  claudeConfigDirs: configDirs,
  log,
});
// Best effort, like installHooksIfEnabled() below: an optional feature failing
// to create its scratch dir must not stop the server from starting. Runs
// without it fail at spawn (a missing cwd), which is now a non-cached error.
try {
  mkdirSync(summarizer.summarizerCwd(), { recursive: true });
} catch (err) {
  log("warn", "summarizer: could not create its run dir", {
    dir: summarizer.summarizerCwd(), error: (err as Error).message,
  });
}

function shutdown(): void {
  try { summarizer.shutdown(); } catch { /* ignore */ }
  try { callbacks.stop(); } catch { /* ignore */ }
}
process.on("SIGINT", () => { shutdown(); process.exit(0); });
process.on("SIGTERM", () => { shutdown(); process.exit(0); });
process.on("exit", shutdown);
const crashDeps = { log, fatal: () => process.exit(1) };
process.on("uncaughtException", (err) => handleUncaught(err, "exception", crashDeps));
process.on("unhandledRejection", (err) => handleUncaught(err, "rejection", crashDeps));

function configDirs() {
  return discoverClaudeConfigDirs(homedir());
}

function installHooksIfEnabled() {
  if (!getAgentSessionsInstallHooks(db)) return;
  try {
    const r = installHooks({ dataDir: dataDir(), configDirs: configDirs(), port });
    log("info", "agent-sessions: hooks installed", { profiles: r.settings.map((s) => s.profile) });
  } catch (err) {
    log("warn", "agent-sessions: hook install failed", { error: (err as Error).message });
  }
}

function scanAllProfiles(reason: string) {
  return scanClaudeProjects({
    db,
    vault,
    configDirs: configDirs(),
    projects: listVisibleProjects(db).map((p) => ({ id: p.id, path: p.path })),
    excludeCwd: summarizer.summarizerCwd(),
  })
    .then((r) => log("info", `agent-sessions: ${reason}`, r))
    .catch((err) => log("warn", `agent-sessions: ${reason} failed`, { error: (err as Error).message }));
}

installHooksIfEnabled();

// Initial scan (fire and forget) — backfills existing history.
void scanAllProfiles("initial scan");

const routes: Route[] = [
  ...projectRoutes(sessions, detector),
  ...configRoutes({ claudeConfigDirs: configDirs }),
  ...discoverRoutes({ runDiscover: (root) => discoverRepos(root) }),
  ...healthRoutes({ dockerReachable: async () => true }),
  ...caffeinateRoutes(caffeinate),
  ...sessionRoutes(sessions, detector),
  ...projectInfoRoutes({
    processes: (path) => defaultProcessDetailProbe(path),
    containers: (path) => defaultContainerDetailProbe(path),
  }),
  ...lifecycleRoutes({ registry: lifecycleRegistry, readConfig, readConfigResult, runCommand }),
  ...projectCreateRoutes(),
  ...projectFilesRoutes(),
  ...projectGitRoutes(),
  ...agentSessionsRoutes({
    vault,
    listProjects: () => listVisibleProjects(db).map((p) => ({ id: p.id, path: p.path })),
    claudeConfigDirs: configDirs,
    liveSessions,
    projectName: (id) => listVisibleProjects(db).find((p) => p.id === id)?.name ?? null,
    summarizer,
    waiting,
  }),
  ...sessionsOverviewRoutes({ vault }),
  ...phrasesRoutes({ store: phraseStore, builder: phraseBuilder }),
  ...worktreeRoutes(),
  ...projectTaskRoutes({ sessions, runGit: defaultRunGit, runGh: defaultRunGh }),
  ...mobileRoutes({ driver, waiting, vault, liveSessions, listProjects: projectsForRunner, projectName: projectNameById }),
  ...bbsRoutes({ client: bbsClient, publisher: bbsPublisher! }),
  ...callbackRoutes({ callbacks, waiting, liveSessions }),
  ...mcpConfigRoutes(),
];
// The MCP tools call Forest's own routes in-process (see mcp/api.ts).
routes.push(...mcpRoutes({
  api: createApi((req) => dispatchRoute(routes, req, { db, loop, log })),
  isCallbackAllowed: (url) => isAllowedCallback(url, getMcpConfig(db).callbackHosts),
}));

startServer({ port, hostname, db, loop, log, staticDir, sessions, routes });

loop.start();
log("info", "forest started", { hostname, port, staticDir });

// Build the phrase index on startup when it is stale (never built, too old, or
// enough new messages have arrived). Cooperative + fire-and-forget: it yields to
// the event loop between batches, so the server serves requests while it runs.
try {
  if (phraseBuilder.isStale()) {
    void phraseBuilder
      .rebuild()
      .then(() => log("info", "phrases: index built", phraseBuilder.status()))
      .catch((err) => log("warn", "phrases: initial build failed", { error: (err as Error).message }));
  }
} catch (err) {
  log("warn", "phrases: stale check failed", { error: (err as Error).message });
}
