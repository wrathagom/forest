import { describe, expect, test } from "bun:test";
import { openDb } from "../src/store/db";
import { mcpConfigRoutes, isCrossSite } from "../src/routes/mcp-config";
import { getMcpConfig } from "../src/store/config";
import { mcpKeyScope } from "../src/store/mcp-keys";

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

  test("PATCH rejects callbackHosts that aren't a bare host[:port]", async () => {
    const db = openDb(":memory:");
    for (const bad of ["http://localhost:3000", "localhost:3000/x", "me@localhost", "local host"]) {
      const res = await find("PATCH", /config/).handler(ctx(db, jreq("http://x/api/mcp/config", "PATCH", { callbackHosts: ["ok:1", bad] })));
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error).toContain(bad);
    }
    expect(getMcpConfig(db).callbackHosts).toEqual([]);
  });

  test("PATCH rejects allowedOrigins that aren't a URL origin", async () => {
    const db = openDb(":memory:");
    for (const bad of ["forest-vm:52810", "http://forest-vm:52810/", "http://a/b", "*"]) {
      const res = await find("PATCH", /config/).handler(ctx(db, jreq("http://x/api/mcp/config", "PATCH", { allowedOrigins: [bad] })));
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error).toContain(bad);
    }
  });

  test("cross-site writes are refused; same-origin and Origin-less are allowed", async () => {
    const db = openDb(":memory:");
    const req = (method: string, path: string, headers: Record<string, string>, body?: object) =>
      new Request(`http://localhost:7777${path}`, { method, headers: { "content-type": "application/json", host: "localhost:7777", ...headers }, body: body ? JSON.stringify(body) : undefined });
    const evil = { origin: "http://evil.example" };
    for (const [method, path, re, body] of [
      ["POST", "/api/mcp/token", /token/, undefined],
      ["DELETE", "/api/mcp/token", /token/, undefined],
      ["PATCH", "/api/mcp/config", /config/, { callbackHosts: ["evil.example"] }],
    ] as const) {
      const res = await find(method, re).handler(ctx(db, req(method, path, evil, body)));
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: "cross-site request refused" });
    }
    expect(getMcpConfig(db)).toMatchObject({ token: null, callbackHosts: [] });
    expect((await find("POST", /token/).handler(ctx(db, req("POST", "/api/mcp/token", { origin: "http://localhost:7777" })))).status).toBe(200);
    expect((await find("POST", /token/).handler(ctx(db, req("POST", "/api/mcp/token", {})))).status).toBe(200);
  });

  test("keys: create shows the key once, list shows scope + hint only, revoke deletes", async () => {
    const db = openDb(":memory:");
    const created = await find("POST", /keys/).handler(ctx(db, jreq("http://x/api/mcp/keys", "POST", { name: " sirdar-reader " })));
    expect(created.status).toBe(201);
    const k = (await created.json()) as { id: string; name: string; scope: string; hint: string; key: string };
    expect(k).toMatchObject({ name: "sirdar-reader", scope: "read", hint: `••••${k.key.slice(-4)}` });
    expect(k.key.length).toBeGreaterThanOrEqual(40);
    expect(mcpKeyScope(db, k.key)).toBe("read");
    // Only a hash is stored.
    const row = db.query<Record<string, unknown>, []>("SELECT * FROM mcp_keys").get()!;
    expect(Object.values(row).some((v) => typeof v === "string" && v.includes(k.key))).toBe(false);

    const { keys } = (await (await find("GET", /keys/).handler(ctx(db, new Request("http://x/api/mcp/keys")))).json()) as { keys: Array<Record<string, unknown>> };
    expect(keys).toEqual([{ id: k.id, name: "sirdar-reader", scope: "read", hint: k.hint, createdAt: expect.any(Number) }]);

    const del = find("DELETE", /keys/);
    const delReq = (id: string) => ({ ...ctx(db, jreq(`http://x/api/mcp/keys/${id}`, "DELETE")), params: { id } });
    expect((await del.handler(delReq(k.id))).status).toBe(204);
    expect(mcpKeyScope(db, k.key)).toBeNull();
    expect((await del.handler(delReq(k.id))).status).toBe(404);
  });

  test("keys: scope must be read or full; name is required", async () => {
    const db = openDb(":memory:");
    const post = (body: object) => find("POST", /keys/).handler(ctx(db, jreq("http://x/api/mcp/keys", "POST", body)));
    expect((await post({ name: "a", scope: "admin" })).status).toBe(400);
    expect((await post({ name: "  " })).status).toBe(400);
    const full = (await (await post({ name: "w", scope: "full" })).json()) as { key: string; scope: string };
    expect(full.scope).toBe("full");
    expect(mcpKeyScope(db, full.key)).toBe("full");
  });

  test("keys: cross-site create and revoke are refused", async () => {
    const db = openDb(":memory:");
    const headers = { "content-type": "application/json", host: "localhost:7777", origin: "http://evil.example" };
    const create = await find("POST", /keys/).handler(ctx(db, new Request("http://localhost:7777/api/mcp/keys", { method: "POST", headers, body: JSON.stringify({ name: "x" }) })));
    expect(create.status).toBe(403);
    const revoke = await find("DELETE", /keys/).handler({ ...ctx(db, new Request("http://localhost:7777/api/mcp/keys/abc", { method: "DELETE", headers })), params: { id: "abc" } });
    expect(revoke.status).toBe(403);
    expect(db.query("SELECT count(*) AS n FROM mcp_keys").get()).toEqual({ n: 0 });
  });

  test("isCrossSite compares Origin's host:port to Host", () => {
    const r = (h: Record<string, string>) => new Request("http://localhost:7777/x", { headers: h });
    expect(isCrossSite(r({}))).toBe(false);
    expect(isCrossSite(r({ host: "localhost:7777", origin: "http://localhost:7777" }))).toBe(false);
    expect(isCrossSite(r({ host: "localhost:7777", origin: "http://localhost:7778" }))).toBe(true);
    expect(isCrossSite(r({ host: "localhost:7777", origin: "null" }))).toBe(true);
  });
});
