import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { openDb } from "../src/store/db";
import { Vault } from "../src/sessions/vault";
import { LiveAgentSessions } from "../src/sessions/live";
import { WaitingTracker } from "../src/sessions/waiting";
import { AgentDriver, DriverError } from "../src/sessions/driver";
import { preToolUseSingle, stopIdle } from "./fixtures/hook-payloads";

let tmp: string;
beforeEach(() => { tmp = mkdtempSync(join(tmpdir(), "forest-driver-")); });
afterEach(() => { rmSync(tmp, { recursive: true, force: true }); });

function fakeSessions() {
  const created: Array<{ id: string; projectId: string; cwd: string; command: string; args: string[] }> = [];
  const writes = new Map<string, string[]>();
  let n = 0;
  return {
    created, writes,
    create(input: { projectId: string; cwd: string; command: string; args: string[]; cols: number; rows: number; launcher?: { id: string; agent?: string } }) {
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

function build() {
  const db = openDb(":memory:");
  const projPath = join(tmp, "proj");
  mkdirSync(projPath, { recursive: true });
  // agent_sessions.project_id references projects(id): seed the "p1" row the tests use.
  db.query("INSERT INTO projects (id, path, name, created_at, updated_at) VALUES ('p1', ?, 'proj', 0, 0)").run(projPath);
  const vault = new Vault(db);
  const live = new LiveAgentSessions();
  const waiting = new WaitingTracker();
  const sessions = fakeSessions();
  const relocations: Array<{ fromCwd: string; toCwd: string }> = [];
  const driver = new AgentDriver({
    sessions, vault, liveSessions: live, waiting,
    listProjects: () => [{ id: "p1", path: projPath }],
    projectName: () => "proj",
    relocate: (i) => { relocations.push({ fromCwd: i.fromCwd, toCwd: i.toCwd }); },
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
    expect(c.args).toEqual(["--session-id", out.sessionId, "--permission-mode", "plan", "fix CI"]);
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
    expect(b.sessions.created[0]!.args).toEqual(["--resume", "old-1", "--permission-mode", "plan", "carry on"]);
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

  test("unknown session and empty text", async () => {
    const b = build();
    await expect(b.driver.reply({ sessionId: "ghost", text: "hi" })).rejects.toMatchObject({ code: "unknown_session" });
    await expect(b.driver.reply({ sessionId: "ghost", text: " \x1b " })).rejects.toMatchObject({ code: "bad_input" });
  });

  test("concurrent replies to one session are serialized, not interleaved", async () => {
    const b = build();
    const { sessionId } = b.driver.launch({ projectId: "p1", prompt: "go", permissionMode: "plan", launchedVia: "mcp" });
    b.hook(sessionId, "stop");
    await Promise.all([b.driver.reply({ sessionId, text: "one" }), b.driver.reply({ sessionId, text: "two" })]);
    expect(b.sessions.writes.get("pty-1")).toEqual(["one", "\r", "two", "\r"]);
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
