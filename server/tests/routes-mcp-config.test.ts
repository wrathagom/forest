import { describe, expect, test } from "bun:test";
import { openDb } from "../src/store/db";
import { mcpConfigRoutes } from "../src/routes/mcp-config";
import { getMcpConfig } from "../src/store/config";

function ctx(db: ReturnType<typeof openDb>, request: Request) {
  return { db, log: () => {}, loop: { start() {}, stop() {} } as never, url: new URL(request.url), params: {}, request };
}
const routes = mcpConfigRoutes();
const find = (method: string, re: RegExp) => routes.find((r) => r.method === method && re.test(r.pattern.source))!;
const jreq = (url: string, method: string, body?: object) =>
  new Request(url, { method, headers: { "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });

describe("MCP config", () => {
  test("disabled by default; empty allowlists", async () => {
    const db = openDb(":memory:");
    const body = await (await find("GET", /config/).handler(ctx(db, new Request("http://x/api/mcp/config")))).json();
    expect(body).toEqual({ enabled: false, tokenHint: null, callbackHosts: [], allowedOrigins: [] });
  });

  test("rotate returns the token once; GET only shows a hint; DELETE disables", async () => {
    const db = openDb(":memory:");
    const { token } = await (await find("POST", /token/).handler(ctx(db, jreq("http://x/api/mcp/token", "POST")))).json() as { token: string };
    expect(token.length).toBeGreaterThanOrEqual(32);
    expect(getMcpConfig(db).token).toBe(token);
    const view = await (await find("GET", /config/).handler(ctx(db, new Request("http://x/api/mcp/config")))).json() as { enabled: boolean; tokenHint: string };
    expect(view.enabled).toBe(true);
    expect(view.tokenHint).toBe(`••••${token.slice(-4)}`);
    await find("DELETE", /token/).handler(ctx(db, jreq("http://x/api/mcp/token", "DELETE")));
    expect(getMcpConfig(db).token).toBeNull();
  });

  test("PATCH saves trimmed, de-duplicated allowlists", async () => {
    const db = openDb(":memory:");
    const res = await find("PATCH", /config/).handler(ctx(db, jreq("http://x/api/mcp/config", "PATCH", {
      callbackHosts: [" localhost:3000 ", "localhost:3000", ""], allowedOrigins: ["http://forest-vm:52810"],
    })));
    expect(res.status).toBe(200);
    expect(getMcpConfig(db)).toMatchObject({ callbackHosts: ["localhost:3000"], allowedOrigins: ["http://forest-vm:52810"] });
  });

  test("PATCH rejects non-array lists", async () => {
    const db = openDb(":memory:");
    expect((await find("PATCH", /config/).handler(ctx(db, jreq("http://x/api/mcp/config", "PATCH", { callbackHosts: "x" })))).status).toBe(400);
  });
});
