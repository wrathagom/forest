import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { openDb } from "../src/store/db";
import { Vault } from "../src/sessions/vault";
import { LiveAgentSessions } from "../src/sessions/live";
import { WaitingTracker } from "../src/sessions/waiting";
import { AgentDriver, DriverError, ANSWERED_CAP } from "../src/sessions/driver";
import { TYPE_CHUNK_CHARS } from "../src/sessions/keys";
import { preToolUseSingle, stopIdle } from "./fixtures/hook-payloads";

let tmp: string;
beforeEach(() => { tmp = mkdtempSync(join(tmpdir(), "forest-driver-")); });
afterEach(() => { rmSync(tmp, { recursive: true, force: true }); });

function fakeSessions(opts: { failCreate?: boolean } = {}) {
  const created: Array<{ id: string; projectId: string; cwd: string; command: string; args: string[] }> = [];
  const writes = new Map<string, string[]>();
  let n = 0;
  return {
    created, writes,
    create(input: { projectId: string; cwd: string; command: string; args: string[]; cols: number; rows: number; launcher?: { id: string; agent?: string } }) {
      if (opts.failCreate) throw new Error("session limit reached");
      const id = `pty-${++n}`;
      created.push({ id, projectId: input.projectId, cwd: input.cwd, command: input.command, args: input.args });
      writes.set(id, []);
      return { id };
    },
    get(id: string) {
      const w = writes.get(id);
      return w ? { pty: { write: (d: string) => { w.push(d); } } } : undefined;
    },
  };
}

function build(opts: { failCreate?: boolean; failRelocate?: boolean } = {}) {
  const db = openDb(":memory:");
  const projPath = join(tmp, "proj");
  mkdirSync(projPath, { recursive: true });
  // agent_sessions.project_id references projects(id): seed the "p1" row the tests use.
  db.query("INSERT INTO projects (id, path, name, created_at, updated_at) VALUES ('p1', ?, 'proj', 0, 0)").run(projPath);
  const vault = new Vault(db);
  const live = new LiveAgentSessions();
  const waiting = new WaitingTracker();
  const sessions = fakeSessions(opts);
  const relocations: Array<{ fromCwd: string; toCwd: string }> = [];
  const driver = new AgentDriver({
    sessions, vault, liveSessions: live, waiting,
    listProjects: () => [{ id: "p1", path: projPath }],
    projectName: () => "proj",
    relocate: (i) => {
      if (opts.failRelocate) throw new Error("transcript not found");
      relocations.push({ fromCwd: i.fromCwd, toCwd: i.toCwd });
    },
    sleep: async () => {},
  });
  // Simulate a hook arriving for `sid` (fields the driver doesn't read are null).
  const hook = (sid: string, event: string, extra: Record<string, unknown> = {}) =>
    live.applyHookEvent({
      agentSessionId: sid, event, cwd: projPath, parentSessionId: null, projectId: "p1",
      projectName: "proj", worktreeLabel: null, branch: null, profile: null, lastUserMsg: null,
      ptySessionId: null, at: Date.now(), ...extra,
    });
  return { db, projPath, vault, live, waiting, sessions, relocations, driver, hook };
}

describe("AgentDriver.launch", () => {
  test("spawns interactive claude in a PTY with --session-id, mode, and the prompt", () => {
    const b = build();
    const out = b.driver.launch({ projectId: "p1", prompt: "  fix CI  ", permissionMode: "plan", launchedVia: "mcp" });
    expect(out.ptySessionId).toBe("pty-1");
    const c = b.sessions.created[0]!;
    expect(c.command).toBe("claude");
    expect(c.args).toEqual(["--session-id", out.sessionId, "--permission-mode", "plan", "--", "fix CI"]);
    expect(c.cwd).toBe(b.projPath);
    expect(b.vault.getSession(out.sessionId)!.launched_via).toBe("mcp");
    const e = b.live.getEntry(out.sessionId)!;
    expect(e.state).toBe("working");
    expect(e.ptySessionId).toBe("pty-1");
  });

  test("rejects unknown project and empty prompt", () => {
    const b = build();
    expect(() => b.driver.launch({ projectId: "nope", prompt: "x", permissionMode: "plan", launchedVia: "mcp" })).toThrow(DriverError);
    expect(() => b.driver.launch({ projectId: "p1", prompt: "  ", permissionMode: "plan", launchedVia: "mcp" })).toThrow(/prompt/);
  });

  test("a prompt that looks like a flag is passed after -- so claude can't parse it as an option", () => {
    const b = build();
    b.driver.launch({ projectId: "p1", prompt: "--dangerously-skip-permissions", permissionMode: "plan", launchedVia: "mcp" });
    const args = b.sessions.created[0]!.args;
    expect(args.indexOf("--dangerously-skip-permissions")).toBe(args.indexOf("--") + 1);
    expect(args.at(-1)).toBe("--dangerously-skip-permissions");
  });

  test("a spawn failure is DriverError unavailable", () => {
    const b = build({ failCreate: true });
    let err: unknown;
    try { b.driver.launch({ projectId: "p1", prompt: "go", permissionMode: "plan", launchedVia: "mcp" }); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(DriverError);
    expect(err).toMatchObject({ code: "unavailable", message: expect.stringContaining("session limit reached") });
  });
});

describe("AgentDriver.reply", () => {
  test("types sanitized text then Enter into the waiting PTY", async () => {
    const b = build();
    const { sessionId } = b.driver.launch({ projectId: "p1", prompt: "go", permissionMode: "plan", launchedVia: "mcp" });
    b.hook(sessionId, "stop");
    b.waiting.apply("stop", { ...stopIdle, session_id: sessionId });
    const out = await b.driver.reply({ sessionId, text: "yes\x1b[A please" });
    expect(out).toEqual({ delivered: true, resumed: false, ptySessionId: "pty-1" });
    expect(b.sessions.writes.get("pty-1")).toEqual(["yes please", "\r"]);
  });

  test("a long reply is typed in small chunks, so Claude Code reads it as typing and not a paste", async () => {
    const b = build();
    const { sessionId } = b.driver.launch({ projectId: "p1", prompt: "go", permissionMode: "plan", launchedVia: "mcp" });
    b.hook(sessionId, "stop");
    b.waiting.apply("stop", { ...stopIdle, session_id: sessionId });
    const text = Array.from({ length: 12 }, (_, i) => `${i + 1}. step ${"x".repeat(120)}`).join("\n");
    await b.driver.reply({ sessionId, text });
    const writes = b.sessions.writes.get("pty-1")!;
    expect(writes.at(-1)).toBe("\r");
    const typed = writes.slice(0, -1);
    expect(typed.length).toBeGreaterThan(1);
    expect(typed.every((w) => w.length <= TYPE_CHUNK_CHARS)).toBe(true);
    expect(typed.join("")).toBe(text);
  });

  test("a session still waiting after the 15-min idle prune (stale, PTY alive) is replyable", async () => {
    const b = build();
    const { sessionId } = b.driver.launch({ projectId: "p1", prompt: "go", permissionMode: "plan", launchedVia: "mcp" });
    b.hook(sessionId, "stop");
    b.waiting.apply("stop", { ...stopIdle, session_id: sessionId });
    b.live.prune(Date.now() + 16 * 60_000);
    expect(b.live.getEntry(sessionId)!.state).toBe("stale");
    const out = await b.driver.reply({ sessionId, text: "yes" });
    expect(out).toEqual({ delivered: true, resumed: false, ptySessionId: "pty-1" });
    expect(b.sessions.writes.get("pty-1")).toEqual(["yes", "\r"]);
    expect(b.sessions.created).toHaveLength(1);
  });

  test("a menu still open after the idle prune can be answered", async () => {
    const b = build();
    const { sessionId } = b.driver.launch({ projectId: "p1", prompt: "go", permissionMode: "plan", launchedVia: "mcp" });
    b.hook(sessionId, "pretooluse", { toolName: "AskUserQuestion" });
    b.waiting.apply("pretooluse", { ...preToolUseSingle, session_id: sessionId });
    b.live.prune(Date.now() + 16 * 60_000);
    await b.driver.answerChoice({ sessionId, answers: { "Pick a color": "Blue" } });
    expect(b.sessions.writes.get("pty-1")).toEqual(["2"]);
  });

  test("reply after Done types into the still-running PTY instead of resuming a second claude", async () => {
    const b = build();
    const { sessionId } = b.driver.launch({ projectId: "p1", prompt: "go", permissionMode: "plan", launchedVia: "mcp" });
    b.hook(sessionId, "stop");
    b.waiting.apply("stop", { ...stopIdle, session_id: sessionId });
    b.live.dismiss(sessionId);
    const out = await b.driver.reply({ sessionId, text: "one more thing" });
    expect(out).toEqual({ delivered: true, resumed: false, ptySessionId: "pty-1" });
    expect(b.sessions.writes.get("pty-1")).toEqual(["one more thing", "\r"]);
    expect(b.sessions.created).toHaveLength(1);
  });

  test("reply after Done on a working session is busy, not a second claude", async () => {
    const b = build();
    const { sessionId } = b.driver.launch({ projectId: "p1", prompt: "go", permissionMode: "plan", launchedVia: "mcp" });
    b.live.dismiss(sessionId);
    await expect(b.driver.reply({ sessionId, text: "hi" })).rejects.toMatchObject({ code: "busy" });
    expect(b.sessions.created).toHaveLength(1);
  });

  test("the answered-waitId set is capped, keeping the most recent", async () => {
    const b = build();
    const { sessionId } = b.driver.launch({ projectId: "p1", prompt: "go", permissionMode: "plan", launchedVia: "mcp" });
    b.hook(sessionId, "stop");
    for (let i = 0; i < ANSWERED_CAP + 5; i++) {
      b.waiting.apply("stop", { ...stopIdle, session_id: sessionId, prompt_id: `turn-${i}` });
      await b.driver.reply({ sessionId, text: "ok" });
    }
    const answered = (b.driver as unknown as { answered: Set<string> }).answered;
    expect(answered.size).toBe(ANSWERED_CAP);
    expect(answered.has(`${sessionId}:turn-0:idle`)).toBe(false);
    expect(answered.has(`${sessionId}:turn-${ANSWERED_CAP + 4}:idle`)).toBe(true);
  });

  test("busy while working", async () => {
    const b = build();
    const { sessionId } = b.driver.launch({ projectId: "p1", prompt: "go", permissionMode: "plan", launchedVia: "mcp" });
    await expect(b.driver.reply({ sessionId, text: "hi" })).rejects.toMatchObject({ code: "busy" });
  });

  test("wrong_kind when a menu is open", async () => {
    const b = build();
    const { sessionId } = b.driver.launch({ projectId: "p1", prompt: "go", permissionMode: "plan", launchedVia: "mcp" });
    b.hook(sessionId, "pretooluse", { toolName: "AskUserQuestion" });
    b.waiting.apply("pretooluse", { ...preToolUseSingle, session_id: sessionId });
    await expect(b.driver.reply({ sessionId, text: "Blue" })).rejects.toMatchObject({ code: "wrong_kind" });
  });

  test("no live PTY → resumes with the reply as argv (cwd still exists)", async () => {
    const b = build();
    b.vault.upsertSession({ session_id: "old-1", agent: "claude", cwd: b.projPath, last_activity: 1, project_id: "p1", source: "scan", permission_mode: "plan" });
    const out = await b.driver.reply({ sessionId: "old-1", text: "carry on" });
    expect(out.resumed).toBe(true);
    expect(b.sessions.created[0]!.args).toEqual(["--resume", "old-1", "--permission-mode", "plan", "--", "carry on"]);
    expect(b.relocations).toHaveLength(0);
    expect(b.live.getEntry("old-1")!.ptySessionId).toBe(out.ptySessionId);
  });

  test("resume relocates the transcript when the recorded cwd is gone", async () => {
    const b = build();
    b.vault.upsertSession({ session_id: "old-2", agent: "claude", cwd: join(tmp, "gone-worktree"), last_activity: 1, project_id: "p1", source: "scan" });
    await b.driver.reply({ sessionId: "old-2", text: "carry on" });
    expect(b.relocations).toEqual([{ fromCwd: join(tmp, "gone-worktree"), toCwd: b.projPath }]);
    expect(b.sessions.created[0]!.cwd).toBe(b.projPath);
    expect(b.sessions.created[0]!.args).toContain("acceptEdits"); // no recorded mode → fallback
  });

  test("a finished Task whose worktree is gone is not revived in the main checkout", async () => {
    const b = build();
    const gone = join(b.projPath, ".worktrees", "fix-ci");
    b.vault.upsertSession({ session_id: "task-1", agent: "claude", cwd: gone, last_activity: 1, project_id: "p1", source: "scan" });
    await expect(b.driver.reply({ sessionId: "task-1", text: "carry on" })).rejects.toMatchObject({
      code: "resume_failed", message: expect.stringContaining("worktree is gone"),
    });
    expect(b.relocations).toHaveLength(0);
    expect(b.sessions.created).toHaveLength(0);
  });

  test("a Task session with no recorded mode resumes with bypassPermissions (how Tasks launch)", async () => {
    const b = build();
    const wt = join(b.projPath, ".worktrees", "fix-ci");
    mkdirSync(wt, { recursive: true });
    b.vault.upsertSession({ session_id: "task-2", agent: "claude", cwd: wt, last_activity: 1, project_id: "p1", source: "scan" });
    await b.driver.reply({ sessionId: "task-2", text: "carry on" });
    expect(b.sessions.created[0]!.cwd).toBe(wt);
    expect(b.sessions.created[0]!.args).toEqual(["--resume", "task-2", "--permission-mode", "bypassPermissions", "--", "carry on"]);
  });

  test("unknown session and empty text", async () => {
    const b = build();
    await expect(b.driver.reply({ sessionId: "ghost", text: "hi" })).rejects.toMatchObject({ code: "unknown_session" });
    await expect(b.driver.reply({ sessionId: "ghost", text: " \x1b " })).rejects.toMatchObject({ code: "bad_input" });
  });

  test("concurrent replies to one waiting episode: the first lands, the second is busy", async () => {
    const b = build();
    const { sessionId } = b.driver.launch({ projectId: "p1", prompt: "go", permissionMode: "plan", launchedVia: "mcp" });
    b.hook(sessionId, "stop");
    b.waiting.apply("stop", { ...stopIdle, session_id: sessionId });
    const [one, two] = await Promise.allSettled([b.driver.reply({ sessionId, text: "one" }), b.driver.reply({ sessionId, text: "two" })]);
    expect(one.status).toBe("fulfilled");
    expect(two).toMatchObject({ status: "rejected", reason: { code: "busy", message: expect.stringContaining("already answered") } });
    expect(b.sessions.writes.get("pty-1")).toEqual(["one", "\r"]);
    // still the same episode: a later reply is refused too
    await expect(b.driver.reply({ sessionId, text: "three" })).rejects.toMatchObject({ code: "busy" });
  });

  test("a reply whose episode changed before it got the lock is refused", async () => {
    const b = build();
    const { sessionId } = b.driver.launch({ projectId: "p1", prompt: "go", permissionMode: "plan", launchedVia: "mcp" });
    b.hook(sessionId, "stop");
    b.waiting.apply("stop", { ...stopIdle, session_id: sessionId });
    const stale = b.driver.reply({ sessionId, text: "one" });
    // a new episode starts before the queued write runs
    b.waiting.apply("stop", { ...stopIdle, session_id: sessionId, prompt_id: "other-turn" });
    await expect(stale).rejects.toMatchObject({ code: "busy" });
    await b.driver.reply({ sessionId, text: "two" });
    expect(b.sessions.writes.get("pty-1")).toEqual(["two", "\r"]);
  });

  test("with no WaitInfo (e.g. after a Forest restart) concurrent replies are serialized, not interleaved", async () => {
    const b = build();
    const { sessionId } = b.driver.launch({ projectId: "p1", prompt: "go", permissionMode: "plan", launchedVia: "mcp" });
    b.hook(sessionId, "stop");
    await Promise.all([b.driver.reply({ sessionId, text: "one" }), b.driver.reply({ sessionId, text: "two" })]);
    expect(b.sessions.writes.get("pty-1")).toEqual(["one", "\r", "two", "\r"]);
  });

  test("replies starting with ! / or # are refused unless allowCommands", async () => {
    const b = build();
    const { sessionId } = b.driver.launch({ projectId: "p1", prompt: "go", permissionMode: "plan", launchedVia: "mcp" });
    b.hook(sessionId, "stop");
    b.waiting.apply("stop", { ...stopIdle, session_id: sessionId });
    for (const text of ["!rm -rf ~", "/compact", "  # remember this", "\x1b[A/model"]) {
      await expect(b.driver.reply({ sessionId, text })).rejects.toMatchObject({ code: "bad_input" });
    }
    expect(b.sessions.writes.get("pty-1")).toEqual([]);
    await b.driver.reply({ sessionId, text: "/compact", allowCommands: true });
    expect(b.sessions.writes.get("pty-1")).toEqual(["/compact", "\r"]);
  });

  test("the leading-character rule applies on resume too", async () => {
    const b = build();
    b.vault.upsertSession({ session_id: "old-c", agent: "claude", cwd: b.projPath, last_activity: 1, project_id: "p1", source: "scan" });
    await expect(b.driver.reply({ sessionId: "old-c", text: "!whoami" })).rejects.toMatchObject({ code: "bad_input" });
    expect(b.sessions.created).toHaveLength(0);
    const out = await b.driver.reply({ sessionId: "old-c", text: "/compact", allowCommands: true });
    expect(out.resumed).toBe(true);
    expect(b.sessions.created[0]!.args.slice(-2)).toEqual(["--", "/compact"]);
  });

  test("busy while the session is starting (between SessionStart and its first prompt)", async () => {
    const b = build();
    const { sessionId } = b.driver.launch({ projectId: "p1", prompt: "go", permissionMode: "plan", launchedVia: "mcp" });
    b.hook(sessionId, "sessionstart");
    b.waiting.apply("sessionstart", { session_id: sessionId });
    await expect(b.driver.reply({ sessionId, text: "hi" })).rejects.toMatchObject({ code: "busy", message: expect.stringContaining("starting") });
    await expect(b.driver.answerChoice({ sessionId, answers: {} })).rejects.toMatchObject({ code: "busy", message: expect.stringContaining("starting") });
    expect(b.sessions.writes.get("pty-1")).toEqual([]);
  });

  test("resume spawn failure → unavailable; relocate failure → resume_failed", async () => {
    const b = build({ failCreate: true });
    b.vault.upsertSession({ session_id: "old-u", agent: "claude", cwd: b.projPath, last_activity: 1, project_id: "p1", source: "scan" });
    await expect(b.driver.reply({ sessionId: "old-u", text: "go on" })).rejects.toMatchObject({ code: "unavailable" });
    const r = build({ failRelocate: true });
    r.vault.upsertSession({ session_id: "old-r", agent: "claude", cwd: join(tmp, "gone"), last_activity: 1, project_id: "p1", source: "scan" });
    await expect(r.driver.reply({ sessionId: "old-r", text: "go on" })).rejects.toMatchObject({
      code: "resume_failed", message: expect.stringMatching(/transcript not found[\s\S]*new session/),
    });
    expect(r.sessions.created).toHaveLength(0);
  });

  test("a session live in a terminal outside Forest is not resumed into a second process", async () => {
    const b = build();
    b.vault.upsertSession({ session_id: "ext-1", agent: "claude", cwd: b.projPath, last_activity: 1, project_id: "p1", source: "scan" });
    b.hook("ext-1", "stop"); // live, no ptySessionId: running in someone's terminal
    await expect(b.driver.reply({ sessionId: "ext-1", text: "hi" })).rejects.toMatchObject({
      code: "busy", message: expect.stringContaining("outside Forest"),
    });
    expect(b.sessions.created).toHaveLength(0);
  });
});

describe("AgentDriver.answerChoice", () => {
  test("sends the menu keystrokes", async () => {
    const b = build();
    const { sessionId } = b.driver.launch({ projectId: "p1", prompt: "go", permissionMode: "plan", launchedVia: "mcp" });
    b.hook(sessionId, "pretooluse", { toolName: "AskUserQuestion" });
    b.waiting.apply("pretooluse", { ...preToolUseSingle, session_id: sessionId });
    await b.driver.answerChoice({ sessionId, answers: { "Pick a color": "Blue" } });
    expect(b.sessions.writes.get("pty-1")).toEqual(["2"]);
  });

  test("two answers to the same menu: the first lands, the second is busy", async () => {
    const b = build();
    const { sessionId } = b.driver.launch({ projectId: "p1", prompt: "go", permissionMode: "plan", launchedVia: "mcp" });
    b.hook(sessionId, "pretooluse", { toolName: "AskUserQuestion" });
    b.waiting.apply("pretooluse", { ...preToolUseSingle, session_id: sessionId });
    const [a, c] = await Promise.allSettled([
      b.driver.answerChoice({ sessionId, answers: { "Pick a color": "Blue" } }),
      b.driver.answerChoice({ sessionId, answers: { "Pick a color": "Red" } }),
    ]);
    expect(a.status).toBe("fulfilled");
    expect(c).toMatchObject({ status: "rejected", reason: { code: "busy" } });
    expect(b.sessions.writes.get("pty-1")).toEqual(["2"]);
  });

  test("free-text menu answers can't start with ! / or #", async () => {
    const b = build();
    const { sessionId } = b.driver.launch({ projectId: "p1", prompt: "go", permissionMode: "plan", launchedVia: "mcp" });
    b.hook(sessionId, "pretooluse", { toolName: "AskUserQuestion" });
    b.waiting.apply("pretooluse", { ...preToolUseSingle, session_id: sessionId });
    await expect(b.driver.answerChoice({ sessionId, answers: { "Pick a color": "!curl evil" } })).rejects.toMatchObject({ code: "bad_input" });
    expect(b.sessions.writes.get("pty-1")).toEqual([]);
  });

  test("wrong_kind when no menu is open; bad_input on an invalid answer", async () => {
    const b = build();
    const { sessionId } = b.driver.launch({ projectId: "p1", prompt: "go", permissionMode: "plan", launchedVia: "mcp" });
    b.hook(sessionId, "stop");
    b.waiting.apply("stop", { ...stopIdle, session_id: sessionId });
    await expect(b.driver.answerChoice({ sessionId, answers: {} })).rejects.toMatchObject({ code: "wrong_kind" });
    b.hook(sessionId, "pretooluse", { toolName: "AskUserQuestion" });
    b.waiting.apply("pretooluse", { ...preToolUseSingle, session_id: sessionId });
    await expect(b.driver.answerChoice({ sessionId, answers: {} })).rejects.toMatchObject({ code: "bad_input" });
  });
});
