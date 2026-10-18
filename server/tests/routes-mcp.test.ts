import { describe, expect, spyOn, test } from "bun:test";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { openDb } from "../src/store/db";
import { rotateMcpToken, setMcpLists } from "../src/store/config";
import { mcpRoutes } from "../src/routes/mcp";

function build() {
  const db = openDb(":memory:");
  const routes = mcpRoutes({ api: async () => ({ status: 200, body: { projects: [] } }), isCallbackAllowed: () => false });
  const handle = (req: Request) => {
    const r = routes.find((x) => x.method === req.method)!;
    return r.handler({ db, log: () => {}, loop: {} as never, url: new URL(req.url), params: {}, request: req });
  };
  const fetchFn = async (url: string | URL, init?: RequestInit) => handle(new Request(url, init));
  const client = (headers: Record<string, string>) => {
    const c = new Client({ name: "sirdar", version: "1" });
    return { c, connect: () => c.connect(new StreamableHTTPClientTransport(new URL("http://forest.test/mcp"), { requestInit: { headers }, fetch: fetchFn })) };
  };
  return { db, handle, client };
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
