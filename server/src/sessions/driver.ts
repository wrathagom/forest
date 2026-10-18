import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import type { Vault } from "./vault";
import type { LiveAgentSessions, LaunchedVia } from "./live";
import { asLaunchedVia } from "./live";
import type { WaitingTracker } from "./waiting";
import { classifyCwd } from "./scanner";
import { sanitizeReplyText, menuKeySequence, KEY_ENTER, type MenuAnswers } from "./keys";

export type PermissionMode = "plan" | "acceptEdits" | "bypassPermissions";
export const PERMISSION_MODES: readonly PermissionMode[] = ["plan", "acceptEdits", "bypassPermissions"];

export type DriverErrorCode = "unknown_project" | "unknown_session" | "busy" | "wrong_kind" | "bad_input";

export class DriverError extends Error {
  constructor(readonly code: DriverErrorCode, message: string) {
    super(message);
    this.name = "DriverError";
  }
}

/** The slice of SessionRegistry the driver needs. SessionRegistry satisfies it. */
export type DriverSessionHost = {
  create(input: {
    projectId: string; cwd: string; command: string; args: string[];
    cols: number; rows: number; launcher?: { id: string; agent?: string };
  }): { id: string };
  get(id: string): { pty: { write(data: string): void } } | undefined;
};

export type DriverDeps = {
  sessions: DriverSessionHost;
  vault: Pick<Vault, "upsertSession" | "getSession">;
  liveSessions: Pick<LiveAgentSessions, "getEntry" | "noteLaunched">;
  waiting: Pick<WaitingTracker, "get">;
  listProjects: () => Array<{ id: string; path: string }>;
  projectName: (id: string) => string | null;
  /** Copy a transcript so `claude --resume` finds it from `toCwd` (relocateTranscript). */
  relocate: (input: { sessionId: string; fromCwd: string; toCwd: string; profile: string | null }) => void;
  sleep?: (ms: number) => Promise<void>;
  claudeBin?: string;
  /** Pause between PTY writes so the TUI processes each key. */
  keyDelayMs?: number;
};

const COLS = 120;
const ROWS = 32;

/**
 * The single way Forest starts agent sessions and talks to them: every session
 * is an interactive `claude` in a Forest PTY, so a person can always open the
 * tab and take over. Used by mobile and by the MCP.
 */
export class AgentDriver {
  private readonly claudeBin: string;
  private readonly keyDelayMs: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly locks = new Map<string, Promise<unknown>>();

  constructor(private readonly deps: DriverDeps) {
    this.claudeBin = deps.claudeBin ?? "claude";
    this.keyDelayMs = deps.keyDelayMs ?? 400;
    this.sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  launch(input: { projectId: string; prompt: string; permissionMode: PermissionMode; launchedVia: LaunchedVia }): {
    sessionId: string; ptySessionId: string;
  } {
    const prompt = input.prompt.trim();
    if (!prompt) throw new DriverError("bad_input", "prompt is required");
    const project = this.deps.listProjects().find((p) => p.id === input.projectId);
    if (!project) throw new DriverError("unknown_project", `unknown project: ${input.projectId}`);
    const sessionId = randomUUID();
    // Spawn first: if the PTY can't start (session limit), nothing is recorded.
    const pty = this.deps.sessions.create({
      projectId: project.id,
      cwd: project.path,
      command: this.claudeBin,
      args: ["--session-id", sessionId, "--permission-mode", input.permissionMode, prompt],
      cols: COLS, rows: ROWS,
      launcher: { id: input.launchedVia, agent: "claude" },
    });
    const { worktreeLabel } = classifyCwd(project.path, [project]);
    const now = Date.now();
    this.deps.vault.upsertSession({
      session_id: sessionId, agent: "claude", cwd: project.path,
      started_at: now, last_activity: now, first_user_msg: prompt,
      project_id: project.id, worktree_label: worktreeLabel, cwd_exists: true,
      source: input.launchedVia, launched_via: input.launchedVia, permission_mode: input.permissionMode,
    });
    this.deps.liveSessions.noteLaunched({
      agentSessionId: sessionId, projectId: project.id, projectName: this.deps.projectName(project.id),
      cwd: project.path, worktreeLabel, branch: null, prompt,
      ptySessionId: pty.id, launchedVia: input.launchedVia,
    });
    return { sessionId, ptySessionId: pty.id };
  }

  async reply(input: { sessionId: string; text: string }): Promise<{ delivered: true; resumed: boolean; ptySessionId: string }> {
    const text = sanitizeReplyText(input.text);
    if (!text) throw new DriverError("bad_input", "text is required");
    const live = this.livePty(input.sessionId);
    if (live) {
      const { entry, pty } = live;
      if (entry.state !== "waiting") throw new DriverError("busy", "session is busy — reply once it's waiting on you");
      const w = this.deps.waiting.get(input.sessionId);
      if (w?.reason === "menu") throw new DriverError("wrong_kind", "session is showing a menu — use answer_choice");
      if (w?.reason === "permission") {
        throw new DriverError("wrong_kind", "session is asking for permission — approve it in the Forest terminal or on mobile");
      }
      await this.withLock(input.sessionId, async () => {
        pty.pty.write(text);
        await this.sleep(this.keyDelayMs);
        pty.pty.write(KEY_ENTER);
      });
      return { delivered: true, resumed: false, ptySessionId: entry.ptySessionId! };
    }
    return this.resumeWith(input.sessionId, text);
  }

  async answerChoice(input: { sessionId: string; answers: MenuAnswers }): Promise<{ delivered: true }> {
    const live = this.livePty(input.sessionId);
    const w = this.deps.waiting.get(input.sessionId);
    if (!live || live.entry.state !== "waiting" || w?.reason !== "menu" || !w.questions) {
      throw new DriverError("wrong_kind", "session isn't showing a menu — use reply_to_session");
    }
    let keys: string[];
    try {
      keys = menuKeySequence(w.questions, input.answers);
    } catch (err) {
      throw new DriverError("bad_input", (err as Error).message);
    }
    await this.withLock(input.sessionId, async () => {
      for (const k of keys) {
        live.pty.pty.write(k);
        await this.sleep(this.keyDelayMs);
      }
    });
    return { delivered: true };
  }

  /** The session's live Forest PTY, if it has one that is still running. */
  private livePty(sessionId: string) {
    const entry = this.deps.liveSessions.getEntry(sessionId);
    if (!entry || entry.endedAt !== null || !entry.ptySessionId) return null;
    const pty = this.deps.sessions.get(entry.ptySessionId);
    return pty ? { entry, pty } : null;
  }

  /** No live PTY: reopen the session in a new PTY with the reply as its first prompt. */
  private resumeWith(sessionId: string, text: string): { delivered: true; resumed: true; ptySessionId: string } {
    const row = this.deps.vault.getSession(sessionId);
    if (!row) throw new DriverError("unknown_session", `unknown session: ${sessionId}`);
    const entry = this.deps.liveSessions.getEntry(sessionId);
    if (entry && entry.endedAt === null && entry.state === "working") {
      throw new DriverError("busy", "session is busy — reply once it's waiting on you");
    }
    if (!row.project_id) throw new DriverError("unknown_project", "session isn't attached to a project");
    const project = this.deps.listProjects().find((p) => p.id === row.project_id);
    let cwd = row.cwd;
    if (!existsSync(cwd)) {
      if (!project) throw new DriverError("unknown_project", `unknown project: ${row.project_id}`);
      this.deps.relocate({ sessionId, fromCwd: row.cwd, toCwd: project.path, profile: row.profile });
      cwd = project.path;
    }
    const mode: PermissionMode = (PERMISSION_MODES as readonly string[]).includes(row.permission_mode ?? "")
      ? (row.permission_mode as PermissionMode) : "acceptEdits";
    const pty = this.deps.sessions.create({
      projectId: row.project_id, cwd,
      command: this.claudeBin,
      args: ["--resume", sessionId, "--permission-mode", mode, text],
      cols: COLS, rows: ROWS,
      launcher: { id: "resume", agent: "claude" },
    });
    this.deps.liveSessions.noteLaunched({
      agentSessionId: sessionId, projectId: row.project_id, projectName: this.deps.projectName(row.project_id),
      cwd, worktreeLabel: row.worktree_label, branch: row.branch, prompt: text,
      ptySessionId: pty.id, launchedVia: asLaunchedVia(row.launched_via),
    });
    return { delivered: true, resumed: true, ptySessionId: pty.id };
  }

  /** Serialize writes per session so a phone and Sirdar never interleave keystrokes. */
  private async withLock<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(sessionId) ?? Promise.resolve();
    const run = prev.catch(() => {}).then(fn);
    this.locks.set(sessionId, run);
    try {
      return await run;
    } finally {
      if (this.locks.get(sessionId) === run) this.locks.delete(sessionId);
    }
  }
}
