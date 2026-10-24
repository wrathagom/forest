import { describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { buildMcpServer } from "../src/mcp/tools";

const BRIEF_HINT_PROBE = "not step-by-step commands";
import type { Api, ApiResult } from "../src/mcp/api";

type Call = { method: string; path: string; body?: unknown };

function fakeApi(responses: Record<string, ApiResult>) {
  const calls: Call[] = [];
  const api: Api = async (method, path, body) => {
    calls.push({ method, path, body });
    return responses[`${method} ${path}`] ?? { status: 404, body: { error: `no fake for ${method} ${path}` } };
  };
  return { api, calls };
}

async function connect(responses: Record<string, ApiResult>, allowed = (u: string) => u.startsWith("http://localhost:3000")) {
  const { api, calls } = fakeApi(responses);
  const server = buildMcpServer({ api, isCallbackAllowed: allowed }, "full");
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const client = new Client({ name: "test", version: "1" });
  await client.connect(b);
  const call = async (name: string, args: Record<string, unknown> = {}) =>
    (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: Array<{ text: string }>; structuredContent?: any };
  return { client, call, calls };
}

describe("tools/list", () => {
  test("names and annotations are exactly as designed", async () => {
    const { client } = await connect({});
    const { tools } = await client.listTools();
    const byName = Object.fromEntries(tools.map((t) => [t.name, t.annotations]));
    const read = ["list_projects", "get_project", "git_log", "git_show_commit", "list_sessions", "get_session", "list_tasks", "get_task"];
    const write = ["start_session", "start_task", "reply_to_session", "answer_choice", "mark_session_done", "complete_task", "lifecycle_start", "lifecycle_stop"];
    expect(Object.keys(byName).sort()).toEqual([...read, ...write].sort());
    for (const n of read) expect(byName[n]?.readOnlyHint).toBe(true);
    for (const n of write) expect(byName[n]?.readOnlyHint).toBe(false);
    expect(byName.complete_task?.destructiveHint).toBe(true);
    expect(byName.lifecycle_stop?.destructiveHint).toBe(true);
    expect(byName.lifecycle_start?.idempotentHint).toBe(true);
    expect(byName.lifecycle_stop?.idempotentHint).toBe(true);
    expect(byName.start_session?.destructiveHint).toBe(false);
  });
});

describe("guidance", () => {
  test("the server tells callers to brief sessions on outcomes, not steps", async () => {
    const { client } = await connect({});
    const guide = client.getInstructions() ?? "";
    expect(guide).toMatch(/outcome/i);
    expect(guide).toMatch(/don't dictate/i);
    const { tools } = await client.listTools();
    const desc = Object.fromEntries(tools.map((t) => [t.name, t.description ?? ""]));
    for (const n of ["start_task", "start_session", "reply_to_session"]) expect(desc[n]).toContain(BRIEF_HINT_PROBE);
  });
});

describe("tools/call", () => {
  test("list_projects filters by name and shapes rows", async () => {
    const { call } = await connect({
      "GET /api/projects": { status: 200, body: { projects: [
        { id: "p1", name: "forest", path: "/f", group: "personal", liveAgents: [], snapshot: { git: { branch: "main", dirty: true, changed: 2, ahead: 0, behind: 0 }, services: { docker: [], processes: [{ pid: 1, command: "vite", cwd: "/f", ports: [5173] }] }, lifecycle: { status: "running" } } },
        { id: "p2", name: "sirdar", path: "/s", group: null, liveAgents: [], snapshot: null },
      ] } },
    });
    const r = await call("list_projects", { name: "for" });
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent.projects).toEqual([
      { id: "p1", name: "forest", group: "personal", path: "/f", branch: "main", dirty: true, changed: 2, ahead: 0, behind: 0, ports: [5173], lifecycle: "running", liveAgents: [] },
    ]);
  });

  test("start_session launches via agent-runs (plan by default) and registers the callback", async () => {
    const { call, calls } = await connect({
      "POST /api/agent-runs": { status: 200, body: { sessionId: "s1", ptySessionId: "pty-1" } },
      "POST /api/agent-sessions/s1/callback": { status: 204, body: null },
    });
    const r = await call("start_session", { projectId: "p1", prompt: "what does X do?", callbackUrl: "http://localhost:3000/cb", context: "t1" });
    expect(r.structuredContent).toEqual({ sessionId: "s1", ptySessionId: "pty-1", projectId: "p1" });
    expect(calls[0]).toEqual({ method: "POST", path: "/api/agent-runs", body: { projectId: "p1", prompt: "what does X do?", permissionMode: "plan", launchedVia: "mcp" } });
    expect(calls[1]).toEqual({ method: "POST", path: "/api/agent-sessions/s1/callback", body: { url: "http://localhost:3000/cb", context: "t1" } });
  });

  test("a non-allowlisted callback fails before launching anything", async () => {
    const { call, calls } = await connect({});
    const r = await call("start_session", { projectId: "p1", prompt: "x", callbackUrl: "http://evil.example/" });
    expect(r.isError).toBe(true);
    expect(r.content[0]!.text).toMatch(/allowlist/);
    expect(calls).toHaveLength(0);
  });

  test("start_task creates a running task", async () => {
    const { call, calls } = await connect({
      "POST /api/projects/p1/tasks": { status: 201, body: { task: { id: "t1", sessionId: "s9", ptySessionId: "pty-9", branch: "task/x", status: "running" } } },
    });
    const r = await call("start_task", { projectId: "p1", intent: "add a health route" });
    expect(r.structuredContent).toMatchObject({ taskId: "t1", sessionId: "s9", ptySessionId: "pty-9", branch: "task/x" });
    expect(calls[0]!.body).toEqual({ intent: "add a health route", status: "running" });
  });

  test("reply_to_session surfaces driver errors as isError", async () => {
    const { call } = await connect({
      "POST /api/agent-sessions/s1/reply": { status: 409, body: { error: "session is showing a menu — use answer_choice", code: "wrong_kind" } },
    });
    const r = await call("reply_to_session", { sessionId: "s1", text: "yes" });
    expect(r.isError).toBe(true);
    expect(r.content[0]!.text).toMatch(/answer_choice/);
  });

  test("answer_choice posts answers", async () => {
    const { call, calls } = await connect({ "POST /api/agent-sessions/s1/answer": { status: 200, body: { delivered: true } } });
    const r = await call("answer_choice", { sessionId: "s1", answers: { "Pick a color": "Blue", "Pick toppings": ["Ham"] } });
    expect(r.isError).toBeFalsy();
    expect(calls[0]!.body).toEqual({ answers: { "Pick a color": "Blue", "Pick toppings": ["Ham"] } });
  });

  test("complete_task maps actions to task transitions", async () => {
    const { call, calls } = await connect({ "PATCH /api/tasks/t1": { status: 200, body: { task: { id: "t1", status: "abandoned" } } } });
    await call("complete_task", { taskId: "t1", action: "discard" });
    expect(calls[0]!.body).toEqual({ status: "abandoned", result: "discarded" });
  });

  test("lifecycle_start with a section", async () => {
    const { call, calls } = await connect({ "POST /api/projects/p1/lifecycle/sections/web/start": { status: 200, body: { ok: true } } });
    await call("lifecycle_start", { projectId: "p1", section: "web" });
    expect(calls[0]!.path).toBe("/api/projects/p1/lifecycle/sections/web/start");
  });

  test("get_session merges detail + waiting, keeps the last N user/assistant messages", async () => {
    const msg = (id: number, role: string, text: string) => ({ id, role, content: JSON.stringify({ message: { content: text } }), timestamp: id });
    const { call } = await connect({
      "GET /api/agent-sessions/s1": { status: 200, body: { session: { session_id: "s1", project_id: "p1", permission_mode: "plan", launched_via: "mcp" }, messages: [msg(1, "user", "q"), msg(2, "attachment", "x"), msg(3, "assistant", "a1"), msg(4, "assistant", "a2")] } },
      "GET /api/agent-sessions/s1/waiting": { status: 200, body: { state: "waiting", ptySessionId: "pty-1", waiting: { reason: "idle", prompt: "a2" } } },
    });
    const r = await call("get_session", { sessionId: "s1", limit: 2 });
    expect(r.structuredContent).toMatchObject({
      sessionId: "s1", projectId: "p1", state: "waiting", waiting: { reason: "idle" },
      messages: [{ role: "assistant", text: "a1", at: 3 }, { role: "assistant", text: "a2", at: 4 }],
    });
  });

  test("unknown session → isError", async () => {
    const { call } = await connect({});
    expect((await call("get_session", { sessionId: "nope" })).isError).toBe(true);
  });

  test("lifecycle_start reports a non-zero exit as isError with the output tail", async () => {
    const output = "x".repeat(10_000) + "\nboom: port in use";
    const { call } = await connect({ "POST /api/projects/p1/lifecycle/start": { status: 200, body: { exitCode: 2, output, timedOut: false, failed: true } } });
    const r = await call("lifecycle_start", { projectId: "p1" });
    expect(r.isError).toBe(true);
    expect(r.content[0]!.text).toMatch(/exit(ed| code) 2/);
    expect(r.content[0]!.text).toContain("boom: port in use");
    expect(r.content[0]!.text.length).toBeLessThan(5_000);
  });

  test("lifecycle_stop reports a timeout as isError", async () => {
    const { call } = await connect({ "POST /api/projects/p1/lifecycle/stop": { status: 200, body: { exitCode: -1, output: "hung", timedOut: true, failed: true } } });
    const r = await call("lifecycle_stop", { projectId: "p1" });
    expect(r.isError).toBe(true);
    expect(r.content[0]!.text).toContain("hung");
  });

  test("lifecycle success caps output", async () => {
    const { call } = await connect({ "POST /api/projects/p1/lifecycle/start": { status: 200, body: { exitCode: 0, output: "y".repeat(10_000), timedOut: false, failed: false } } });
    const r = await call("lifecycle_start", { projectId: "p1" });
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent.output.length).toBeLessThan(5_000);
  });

  test("path-segment arguments can't be '.', '..' or contain '/'", async () => {
    const { call, calls } = await connect({});
    for (const [name, args] of [
      ["lifecycle_stop", { projectId: "p1", section: ".." }],
      ["lifecycle_start", { projectId: "p1", section: "." }],
      ["get_task", { taskId: "../projects" }],
      ["get_session", { sessionId: ".." }],
      ["list_tasks", { projectId: "a/b" }],
      ["complete_task", { taskId: "..", action: "discard" }],
    ] as const) {
      const r = await call(name, args);
      expect(r.isError).toBe(true);
      expect(r.content[0]!.text).toMatch(/^invalid /);
    }
    expect(calls).toHaveLength(0);
  });

  test("404s name what wasn't found", async () => {
    const nf = { status: 404, body: { error: "not found" } };
    const { call } = await connect({
      "GET /api/tasks/t9": nf, "GET /api/projects/p9/tasks": nf,
      "POST /api/agent-sessions/s9/done": nf, "GET /api/projects/p1/git/commit?sha=abc": nf,
    });
    expect((await call("get_task", { taskId: "t9" })).content[0]!.text).toBe("unknown task: t9");
    expect((await call("list_tasks", { projectId: "p9" })).content[0]!.text).toBe("unknown project: p9");
    expect((await call("mark_session_done", { sessionId: "s9" })).content[0]!.text).toBe("unknown session: s9");
    expect((await call("git_show_commit", { projectId: "p1", sha: "abc" })).content[0]!.text).toMatch(/unknown commit: abc/);
  });

  test("a 404 with a specific error keeps it", async () => {
    const { call } = await connect({ "GET /api/projects/p1/git/log?limit=20": { status: 404, body: { error: "not a git repo" } } });
    expect((await call("git_log", { projectId: "p1" })).content[0]!.text).toBe("not a git repo");
  });

  test("get_project uses the list row (liveAgents) and adds branches", async () => {
    const { call } = await connect({
      "GET /api/projects?view=all": { status: 200, body: { projects: [
        { id: "p1", name: "forest", path: "/f", group: null, liveAgents: [{ agent: "claude", count: 1 }], snapshot: null },
      ] } },
      "GET /api/projects/p1/lifecycle": { status: 200, body: { hasConfig: false } },
      "GET /api/projects/p1/processes": { status: 200, body: { processes: [] } },
      "GET /api/projects/p1/containers": { status: 200, body: { containers: [] } },
      "GET /api/projects/p1/git/branches": { status: 200, body: { current: "main", branches: ["main"] } },
    });
    const r = await call("get_project", { projectId: "p1" });
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent.project.liveAgents).toEqual([{ agent: "claude", count: 1 }]);
    expect(r.structuredContent.branches).toEqual({ current: "main", branches: ["main"] });
    expect(r.structuredContent.lifecycle).toEqual({ hasConfig: false });
  });

  test("get_project: unknown id, and branches null on failure", async () => {
    const { call } = await connect({ "GET /api/projects?view=all": { status: 200, body: { projects: [
      { id: "p1", name: "forest", path: "/f", group: null, liveAgents: [], snapshot: null },
    ] } } });
    expect((await call("get_project", { projectId: "p9" })).content[0]!.text).toBe("unknown project: p9");
    const r = await call("get_project", { projectId: "p1" });
    expect(r.structuredContent.branches).toBeNull();
  });

  test("get_session includes a ready summary, else null", async () => {
    const detail = { status: 200, body: { session: { session_id: "s1", project_id: "p1", permission_mode: null, launched_via: null }, messages: [] } };
    const waiting = { status: 200, body: { state: "done", ptySessionId: null, waiting: null } };
    const ready = await connect({
      "GET /api/agent-sessions/s1": detail, "GET /api/agent-sessions/s1/waiting": waiting,
      "GET /api/agent-sessions/s1/summary": { status: 200, body: { status: "ready", summary: "Did X.", moments: [], stale: false } },
    });
    expect((await ready.call("get_session", { sessionId: "s1" })).structuredContent.summary).toMatchObject({ summary: "Did X." });
    const absent = await connect({
      "GET /api/agent-sessions/s1": detail, "GET /api/agent-sessions/s1/waiting": waiting,
      "GET /api/agent-sessions/s1/summary": { status: 200, body: { status: "absent" } },
    });
    expect((await absent.call("get_session", { sessionId: "s1" })).structuredContent.summary).toBeNull();
  });

  test("descriptions steer toward current reply rules", async () => {
    const { client } = await connect({});
    const { tools } = await client.listTools();
    const d = Object.fromEntries(tools.map((t) => [t.name, t.description ?? ""]));
    expect(d.reply_to_session).toMatch(/start_session/);
    expect(d.reply_to_session).toMatch(/already answered/);
    expect(d.answer_choice).toMatch(/once/);
    expect(d.list_sessions).toMatch(/list_tasks/);
  });
});
