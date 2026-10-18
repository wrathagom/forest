import { describe, expect, spyOn, test } from "bun:test";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { openDb } from "../src/store/db";
import { rotateMcpToken, setMcpLists } from "../src/store/config";
import { mcpRoutes } from "../src/routes/mcp";
import { createMcpKey, revokeMcpKey } from "../src/store/mcp-keys";
import type { ApiResult } from "../src/mcp/api";

const READ_TOOLS = ["list_projects", "get_project", "git_log", "git_show_commit", "list_sessions", "get_session", "list_tasks", "get_task"];
// Valid arguments for each, so a rejection can't be blamed on input validation.
const WRITE_CALLS: Record<string, Record<string, unknown>> = {
  start_session: { projectId: "p1", prompt: "hi" },
  start_task: { projectId: "p1", intent: "do it" },
  reply_to_session: { sessionId: "s1", text: "yes" },
  answer_choice: { sessionId: "s1", answers: { Q: "A" } },
  mark_session_done: { sessionId: "s1" },
  complete_task: { taskId: "t1", action: "merge" },
  lifecycle_start: { projectId: "p1" },
  lifecycle_stop: { projectId: "p1" },
};

/** Answers every read route a read tool needs with an empty-but-valid body. */
function fakeApiBody(path: string): unknown {
  if (path.startsWith("/api/projects?")) return { projects: [] };
  if (path === "/api/projects") return { projects: [] };
  if (path.includes("/git/log")) return { commits: [], hasMore: false };
  if (path.endsWith("/tasks")) return { tasks: [] };
  if (path === "/api/m/sessions") return { needsYou: [], working: [], recent: [] };
  return { ok: true };
}

function build() {
  const db = openDb(":memory:");
  const apiCalls: string[] = [];
  const api = async (method: string, path: string): Promise<ApiResult> => {
    apiCalls.push(`${method} ${path}`);
    return { status: 200, body: fakeApiBody(path) };
  };
  const routes = mcpRoutes({ api, isCallbackAllowed: () => false });
  const handle = (req: Request) => {
    const r = routes.find((x) => x.method === req.method)!;
    return r.handler({ db, log: () => {}, loop: {} as never, url: new URL(req.url), params: {}, request: req });
  };
  const fetchFn = async (url: string | URL, init?: RequestInit) => handle(new Request(url, init));
  const client = (headers: Record<string, string>) => {
    const c = new Client({ name: "sirdar", version: "1" });
    return { c, connect: () => c.connect(new StreamableHTTPClientTransport(new URL("http://forest.test/mcp"), { requestInit: { headers }, fetch: fetchFn })) };
  };
  return { db, handle, client, apiCalls };
}

const initBody = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } });
const post = (headers: Record<string, string>) =>
  new Request("http://forest.test/mcp", { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers }, body: initBody });

describe("/mcp", () => {
  test("503 until a token exists", async () => {
    const b = build();
    expect((await b.handle(post({}))).status).toBe(503);
  });

  test("401 without / with a wrong bearer token", async () => {
    const b = build();
    rotateMcpToken(b.db);
    expect((await b.handle(post({}))).status).toBe(401);
    expect((await b.handle(post({ authorization: "Bearer nope" }))).status).toBe(401);
  });

  test("403 for a browser Origin that isn't allowlisted, even with the token", async () => {
    const b = build();
    const token = rotateMcpToken(b.db);
    expect((await b.handle(post({ authorization: `Bearer ${token}`, origin: "http://evil.example" }))).status).toBe(403);
    setMcpLists(b.db, { allowedOrigins: ["http://evil.example"] });
    expect((await b.handle(post({ authorization: `Bearer ${token}`, origin: "http://evil.example" }))).status).toBe(200);
  });

  test("GET/DELETE are authed, then 405 (stateless: no standalone SSE stream, no session to delete)", async () => {
    const b = build();
    const token = rotateMcpToken(b.db);
    for (const method of ["GET", "DELETE"]) {
      expect((await b.handle(new Request("http://forest.test/mcp", { method }))).status).toBe(401);
      const r = await b.handle(new Request("http://forest.test/mcp", { method, headers: { authorization: `Bearer ${token}`, accept: "text/event-stream" } }));
      expect(r.status).toBe(405);
      expect(r.headers.get("allow")).toBe("POST");
    }
  });

  test("an SDK client with the token lists tools and calls one", async () => {
    const b = build();
    const token = rotateMcpToken(b.db);
    const { c, connect } = b.client({ authorization: `Bearer ${token}` });
    await connect();
    const { tools } = await c.listTools();
    expect(tools.length).toBe(16);
    const r = await c.callTool({ name: "list_projects", arguments: {} });
    expect((r as { isError?: boolean }).isError).toBeFalsy();
    await c.close();
  });

  test("a read key lists only read tools and can call them", async () => {
    const b = build();
    const { key } = createMcpKey(b.db, "reader", "read");
    const { c, connect } = b.client({ authorization: `Bearer ${key}` });
    await connect();
    const { tools } = await c.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([...READ_TOOLS].sort());
    for (const [name, args] of [
      ["list_projects", {}], ["git_log", { projectId: "p1" }], ["list_sessions", {}],
      ["list_tasks", { projectId: "p1" }], ["get_task", { taskId: "t1" }],
    ] as const) {
      const r = (await c.callTool({ name, arguments: args })) as { isError?: boolean; content: Array<{ text: string }> };
      expect({ name, isError: r.isError ?? false }).toEqual({ name, isError: false });
    }
    await c.close();
  });

  test("a read key is refused every write tool server-side; the handler never runs", async () => {
    const b = build();
    const { key } = createMcpKey(b.db, "reader", "read");
    const { c, connect } = b.client({ authorization: `Bearer ${key}` });
    await connect();
    for (const [name, args] of Object.entries(WRITE_CALLS)) {
      const r = (await c.callTool({ name, arguments: args })) as { isError?: boolean; content: Array<{ text: string }> };
      expect(r.isError).toBe(true);
      expect(r.content[0]!.text).toContain(`Tool ${name} not found`);
    }
    expect(b.apiCalls).toEqual([]);
    await c.close();
  });

  test("a read key's write call is refused even as a raw JSON-RPC request", async () => {
    const b = build();
    const { key } = createMcpKey(b.db, "reader", "read");
    const r = await b.handle(new Request("http://forest.test/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${key}`, "mcp-protocol-version": "2025-06-18" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "start_task", arguments: WRITE_CALLS.start_task } }),
    }));
    const body = (await r.json()) as { result: { isError?: boolean; content: Array<{ text: string }> } };
    expect(body.result.isError).toBe(true);
    expect(body.result.content[0]!.text).toContain("Tool start_task not found");
    expect(b.apiCalls).toEqual([]);
  });

  test("a full key and the legacy Settings token both get every tool, even when read keys exist", async () => {
    const b = build();
    const legacy = rotateMcpToken(b.db);
    createMcpKey(b.db, "reader", "read");
    const { key: full } = createMcpKey(b.db, "writer", "full");
    for (const token of [legacy, full]) {
      const { c, connect } = b.client({ authorization: `Bearer ${token}` });
      await connect();
      expect((await c.listTools()).tools.length).toBe(16);
      const r = (await c.callTool({ name: "mark_session_done", arguments: WRITE_CALLS.mark_session_done })) as { isError?: boolean };
      expect(r.isError).toBeFalsy();
      await c.close();
    }
    expect(b.apiCalls).toEqual(["POST /api/agent-sessions/s1/done", "POST /api/agent-sessions/s1/done"]);
  });

  test("a named key enables /mcp on its own; a revoked key is rejected", async () => {
    const b = build();
    const { id, key } = createMcpKey(b.db, "reader", "read");
    const { key: other } = createMcpKey(b.db, "other", "read");
    expect((await b.handle(post({ authorization: `Bearer ${key}` }))).status).toBe(200);
    revokeMcpKey(b.db, id);
    expect((await b.handle(post({ authorization: `Bearer ${key}` }))).status).toBe(401);
    expect((await b.handle(post({ authorization: `Bearer ${other}` }))).status).toBe(200);
  });

  test("each request's server is closed once its response is built", async () => {
    const b = build();
    const token = rotateMcpToken(b.db);
    const close = spyOn(McpServer.prototype, "close");
    try {
      const r = await b.handle(post({ authorization: `Bearer ${token}` }));
      expect(r.status).toBe(200);
      expect((await r.json()).result.serverInfo.name).toBe("forest");
      expect(close).toHaveBeenCalledTimes(1);
    } finally {
      close.mockRestore();
    }
  });
});
