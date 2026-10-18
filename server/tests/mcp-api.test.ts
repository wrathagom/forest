import { describe, expect, test } from "bun:test";
import { openDb } from "../src/store/db";
import { dispatchRoute, json, type Route } from "../src/server";
import { createApi, apiError } from "../src/mcp/api";

const routes: Route[] = [
  { method: "GET", pattern: /^\/api\/echo\/([^/]+)$/, paramNames: ["v"], handler: (c) => json({ v: c.params.v, q: c.url.searchParams.get("q") }) },
  { method: "POST", pattern: /^\/api\/body$/, handler: async (c) => json(await c.request.json(), { status: 201 }) },
  { method: "POST", pattern: /^\/api\/empty$/, handler: () => new Response(null, { status: 204 }) },
  { method: "GET", pattern: /^\/api\/bad$/, handler: () => json({ error: "nope" }, { status: 422 }) },
];
const base = { db: openDb(":memory:"), loop: {} as never, log: () => {} };
const api = createApi((req) => dispatchRoute(routes, req, base));

describe("createApi", () => {
  test("GET with params and query", async () => {
    expect(await api("GET", "/api/echo/a%20b?q=1")).toEqual({ status: 200, body: { v: "a b", q: "1" } });
  });
  test("POST JSON body", async () => {
    expect(await api("POST", "/api/body", { x: 1 })).toEqual({ status: 201, body: { x: 1 } });
  });
  test("204 → null body", async () => {
    expect(await api("POST", "/api/empty")).toEqual({ status: 204, body: null });
  });
  test("unmatched → 404", async () => {
    expect((await api("GET", "/api/missing")).status).toBe(404);
  });
  test("apiError reads {error}", async () => {
    expect(apiError(await api("GET", "/api/bad"))).toBe("nope");
    expect(apiError({ status: 500, body: null })).toBe("request failed (HTTP 500)");
  });
});
