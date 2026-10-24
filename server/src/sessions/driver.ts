import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import type { Vault } from "./vault";
import type { LiveAgentSessions, LaunchedVia } from "./live";
import { asLaunchedVia, awaitsInput } from "./live";
import type { WaitingTracker } from "./waiting";
import { classifyCwd } from "./scanner";
import {
  sanitizeReplyText, menuKeySequence, startsWithCommand, typingChunks, COMMAND_PREFIX_ERROR, KEY_ENTER,
  TYPE_CHUNK_CHARS, TYPE_CHUNK_DELAY_MS, type MenuAnswers,
} from "./keys";

export type PermissionMode = "plan" | "acceptEdits" | "bypassPermissions";
export const PERMISSION_MODES: readonly PermissionMode[] = ["plan", "acceptEdits", "bypassPermissions"];

export type DriverErrorCode =
  | "unknown_project" | "unknown_session" | "busy" | "wrong_kind" | "bad_input"
  | "unavailable" | "resume_failed";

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
  waiting: Pick<WaitingTracker, "get" | "isStarting">;
  listProjects: () => Array<{ id: string; path: string }>;
  projectName: (id: string) => string | null;
  /** Copy a transcript so `claude --resume` finds it from `toCwd` (relocateTranscript). */
  relocate: (input: { sessionId: string; fromCwd: string; toCwd: string; profile: string | null }) => void;
  sleep?: (ms: number) => Promise<void>;
  claudeBin?: string;
  /** Pause between PTY writes so the TUI processes each key. */
  keyDelayMs?: number;
};

/** How many answered waitIds to remember; the oldest are forgotten first. */
export const ANSWERED_CAP = 1000;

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
  /** waitIds already answered: a second answer to one episode would land as garbage in the prompt box. */
  private readonly answered = new Set<string>();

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
    // `--` so a prompt like "--dangerously-skip-permissions" is the prompt, not a flag.
    const pty = this.spawn({
      projectId: project.id,
      cwd: project.path,
      command: this.claudeBin,
      args: ["--session-id", sessionId, "--permission-mode", input.permissionMode, "--", prompt],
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

  /**
   * `allowCommands` lets a reply start with `!`, `/` or `#` (shell, slash, memory
   * commands). Only a human on the phone sets it; the MCP never does.
   */
  async reply(input: { sessionId: string; text: string; allowCommands?: boolean }): Promise<{
    delivered: true; resumed: boolean; ptySessionId: string;
  }> {
    const text = sanitizeReplyText(input.text);
    if (!text) throw new DriverError("bad_input", "text is required");
    if (!input.allowCommands && startsWithCommand(text)) throw new DriverError("bad_input", COMMAND_PREFIX_ERROR);
    const live = this.livePty(input.sessionId);
    if (live) {
      const { entry, pty } = live;
      this.assertNotStarting(input.sessionId);
      const w = this.deps.waiting.get(input.sessionId);
      if (!awaitsInput(entry, w)) throw new DriverError("busy", "session is busy — reply once it's waiting on you");
      if (w?.reason === "menu") throw new DriverError("wrong_kind", "session is showing a menu — use answer_choice");
      if (w?.reason === "permission") {
        throw new DriverError("wrong_kind", "session is asking for permission — approve it in the Forest terminal or on mobile");
      }
      // No WaitInfo (e.g. Forest restarted mid-wait): nothing to dedupe against, just serialize.
      const waitId = w?.waitId ?? null;
      await this.withLock(input.sessionId, async () => {
        if (waitId) this.assertUnanswered(input.sessionId, waitId);
        await this.type(pty.pty, text);
        await this.sleep(this.keyDelayMs);
        pty.pty.write(KEY_ENTER);
        if (waitId) this.markAnswered(waitId);
      });
      return { delivered: true, resumed: false, ptySessionId: entry.ptySessionId! };
    }
    return this.resumeWith(input.sessionId, text);
  }

  async answerChoice(input: { sessionId: string; answers: MenuAnswers }): Promise<{ delivered: true }> {
    const live = this.livePty(input.sessionId);
    if (live) this.assertNotStarting(input.sessionId);
    const w = this.deps.waiting.get(input.sessionId);
    if (!live || !awaitsInput(live.entry, w) || w?.reason !== "menu" || !w.questions) {
      throw new DriverError("wrong_kind", "session isn't showing a menu — use reply_to_session");
    }
    let keys: string[];
    try {
      keys = menuKeySequence(w.questions, input.answers);
    } catch (err) {
      throw new DriverError("bad_input", (err as Error).message);
    }
    const waitId = w.waitId;
    await this.withLock(input.sessionId, async () => {
      this.assertUnanswered(input.sessionId, waitId);
      for (const k of keys) {
        await this.type(live.pty.pty, k);
        await this.sleep(this.keyDelayMs);
      }
      this.markAnswered(waitId);
    });
    return { delivered: true };
  }

  /** Type text in small pieces so Claude Code never mistakes a long reply for a paste (see TYPE_CHUNK_CHARS). */
  private async type(pty: { write(data: string): void }, text: string): Promise<void> {
    const chunks = typingChunks(text, TYPE_CHUNK_CHARS);
    for (let i = 0; i < chunks.length; i++) {
      if (i > 0) await this.sleep(TYPE_CHUNK_DELAY_MS);
      pty.write(chunks[i]!);
    }
  }

  /** The session's live Forest PTY, if it has one that is still running. */
  private livePty(sessionId: string) {
    const entry = this.deps.liveSessions.getEntry(sessionId);
    if (!entry || entry.endedAt !== null || !entry.ptySessionId) return null;
    const pty = this.deps.sessions.get(entry.ptySessionId);
    return pty ? { entry, pty } : null;
  }

  private assertNotStarting(sessionId: string): void {
    if (this.deps.waiting.isStarting(sessionId)) {
      throw new DriverError("busy", "session is starting — try again in a moment");
    }
  }

  /** Under the lock: the episode checked before queueing is still current and nobody answered it yet. */
  private assertUnanswered(sessionId: string, waitId: string): void {
    if (this.deps.waiting.get(sessionId)?.waitId !== waitId || this.answered.has(waitId)) {
      throw new DriverError("busy", "already answered — wait for the session to ask again");
    }
  }

  private markAnswered(waitId: string): void {
    this.answered.add(waitId);
    // A Set iterates in insertion order: the first key is the oldest.
    while (this.answered.size > ANSWERED_CAP) this.answered.delete(this.answered.values().next().value!);
  }

  private spawn(input: Parameters<DriverSessionHost["create"]>[0]): { id: string } {
    try {
      return this.deps.sessions.create(input);
    } catch (err) {
      throw new DriverError("unavailable", `couldn't start claude: ${(err as Error).message}`);
    }
  }

  /** No live PTY: reopen the session in a new PTY with the reply as its first prompt. */
  private resumeWith(sessionId: string, text: string): { delivered: true; resumed: true; ptySessionId: string } {
    const row = this.deps.vault.getSession(sessionId);
    if (!row) throw new DriverError("unknown_session", `unknown session: ${sessionId}`);
    const entry = this.deps.liveSessions.getEntry(sessionId);
    if (entry && entry.endedAt === null) {
      if (entry.state === "working") throw new DriverError("busy", "session is busy — reply once it's waiting on you");
      // Live with no Forest PTY: someone's terminal owns it; a resume would start a second process.
      if (!entry.ptySessionId && entry.state !== "stale") {
        throw new DriverError("busy", "session is running in a terminal outside Forest — reply there");
      }
    }
    if (!row.project_id) throw new DriverError("unknown_project", "session isn't attached to a project");
    const project = this.deps.listProjects().find((p) => p.id === row.project_id);
    let cwd = row.cwd;
    const inTaskWorktree = row.cwd.includes("/.worktrees/");
    if (!existsSync(cwd)) {
      // A Task's work lived in its worktree: reviving it in the main checkout would run it in the wrong tree.
      if (inTaskWorktree) throw new DriverError("resume_failed", "this Task's worktree is gone — start a new session or task");
      if (!project) throw new DriverError("unknown_project", `unknown project: ${row.project_id}`);
      try {
        this.deps.relocate({ sessionId, fromCwd: row.cwd, toCwd: project.path, profile: row.profile });
      } catch (err) {
        throw new DriverError(
          "resume_failed",
          `couldn't resume: the session's folder is gone and its transcript couldn't be moved (${(err as Error).message}) — start a new session instead`,
        );
      }
      cwd = project.path;
    }
    const mode: PermissionMode = (PERMISSION_MODES as readonly string[]).includes(row.permission_mode ?? "")
      ? (row.permission_mode as PermissionMode) : inTaskWorktree ? "bypassPermissions" : "acceptEdits"; // Tasks launch with bypassPermissions
    const pty = this.spawn({
      projectId: row.project_id, cwd,
      command: this.claudeBin,
      args: ["--resume", sessionId, "--permission-mode", mode, "--", text],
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
