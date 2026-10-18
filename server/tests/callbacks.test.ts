import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { openDb } from "../src/store/db";
import { CallbackDispatcher, isAllowedCallback, BACKOFF_MS } from "../src/sessions/callbacks";
import type { WaitInfo } from "../src/sessions/waiting";

let tmp: string;
beforeEach(() => { tmp = mkdtempSync(join(tmpdir(), "forest-cb-")); });
afterEach(() => { rmSync(tmp, { recursive: true, force: true }); });

const info = (over: Partial<WaitInfo> = {}): WaitInfo => ({
  waitId: "s1:p1:idle", reason: "idle", prompt: "Proceed?", questions: null, at: 1, ...over,
});

function build(dbPath = ":memory:", statuses: number[] = [200]) {
  const db = openDb(dbPath);
  let clock = 1_000_000;
  const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
  const fetchFn = (async (url: string, init: RequestInit) => {
    calls.push({ url, body: JSON.parse(String(init.body)) });
    const status = statuses.length > 1 ? statuses.shift()! : statuses[0]!;
    return new Response(null, { status });
  }) as unknown as typeof fetch;
  const d = new CallbackDispatcher({
    db, fetch: fetchFn, now: () => clock,
    describeSession: () => ({ projectId: "p1", projectName: "proj" }),
  });
  return { db, d, calls, advance: (ms: number) => { clock += ms; } };
}

describe("isAllowedCallback", () => {
  test("matches host:port exactly, http(s) only", () => {
    expect(isAllowedCallback("http://localhost:3000/api/forest", ["localhost:3000"])).toBe(true);
    expect(isAllowedCallback("http://LOCALHOST:3000/x", ["localhost:3000"])).toBe(true);
    expect(isAllowedCallback("http://localhost:3001/x", ["localhost:3000"])).toBe(false);
    expect(isAllowedCallback("file:///etc/passwd", ["localhost:3000"])).toBe(false);
    expect(isAllowedCallback("not a url", ["localhost:3000"])).toBe(false);
    expect(isAllowedCallback("http://localhost:3000/x", [])).toBe(false);
  });

  test("compares the effective port (80/443 when omitted)", () => {
    expect(isAllowedCallback("http://localhost/x", ["localhost:80"])).toBe(true);
    expect(isAllowedCallback("http://localhost:80/x", ["localhost"])).toBe(true);
    expect(isAllowedCallback("https://hooks.example/x", ["hooks.example:443"])).toBe(true);
    expect(isAllowedCallback("https://hooks.example/x", ["hooks.example"])).toBe(true);
    expect(isAllowedCallback("http://hooks.example/x", ["hooks.example:443"])).toBe(false);
    expect(isAllowedCallback("http://localhost:3000/x", ["localhost"])).toBe(false);
  });

  test("userinfo can't smuggle an allowlisted host", () => {
    expect(isAllowedCallback("http://localhost:3000@evil.com/", ["localhost:3000"])).toBe(false);
  });
});

describe("CallbackDispatcher", () => {
  test("no callback registered → nothing sent", async () => {
    const b = build();
    b.d.onWaiting("s1", info());
    await b.d.tick();
    expect(b.calls).toHaveLength(0);
  });

  test("delivers session.waiting with context, once per waitId", async () => {
    const b = build();
    b.d.register("s1", "http://localhost:3000/hook", "thread-42");
    b.d.onWaiting("s1", info({ reason: "menu", questions: [{ question: "Q?", header: "Q", options: ["A", "B"], multiSelect: false }] }));
    b.d.onWaiting("s1", info({ reason: "menu" })); // same waitId — ignored
    await b.d.tick();
    expect(b.calls).toHaveLength(1);
    expect(b.calls[0]!.url).toBe("http://localhost:3000/hook");
    expect(b.calls[0]!.body).toEqual({
      event: "session.waiting", waitId: "s1:p1:idle", sessionId: "s1", projectId: "p1", projectName: "proj",
      reason: "menu", prompt: "Proceed?",
      questions: [{ question: "Q?", options: ["A", "B"], multiSelect: false }],
      context: "thread-42",
    });
    await b.d.tick();
    expect(b.calls).toHaveLength(1); // delivered rows are never re-sent
  });

  test("retries on the backoff schedule, then gives up", async () => {
    const b = build(":memory:", [500]);
    b.d.register("s1", "http://localhost:3000/hook", null);
    b.d.onWaiting("s1", info());
    await b.d.tick(); // attempt 1
    for (const ms of BACKOFF_MS) {
      await b.d.tick(); // not due yet
      b.advance(ms);
      await b.d.tick(); // retry
    }
    expect(b.calls).toHaveLength(1 + BACKOFF_MS.length);
    const row = b.db.query<{ status: string }, []>("SELECT status FROM callback_deliveries").get();
    expect(row!.status).toBe("failed");
    b.advance(10 * 60_000);
    await b.d.tick();
    expect(b.calls).toHaveLength(1 + BACKOFF_MS.length);
  });

  test("a network error counts as a failed attempt", async () => {
    const db = openDb(":memory:");
    let n = 0;
    const d = new CallbackDispatcher({
      db, now: () => 0, describeSession: () => ({ projectId: null, projectName: null }),
      fetch: (async () => { n++; throw new Error("ECONNREFUSED"); }) as unknown as typeof fetch,
    });
    d.register("s1", "http://localhost:3000/hook", null);
    d.onWaiting("s1", info());
    await d.tick();
    expect(n).toBe(1);
    expect(db.query<{ attempts: number }, []>("SELECT attempts FROM callback_deliveries").get()!.attempts).toBe(1);
  });

  test("restart: a delivered waitId is not re-sent; a pending one resumes", async () => {
    const path = join(tmp, "f.db");
    const a = build(path);
    a.d.register("s1", "http://localhost:3000/hook", null);
    a.d.onWaiting("s1", info({ waitId: "s1:p1:idle" }));
    await a.d.tick();
    a.d.onWaiting("s1", info({ waitId: "s1:p2:idle" })); // enqueued, not yet sent
    a.db.close();

    const b = build(path);
    b.d.onWaiting("s1", info({ waitId: "s1:p1:idle" })); // replayed episode
    await b.d.tick();
    expect(b.calls.map((c) => c.body.waitId)).toEqual(["s1:p2:idle"]);
  });

  test("session.ended", async () => {
    const b = build();
    b.d.register("s1", "http://localhost:3000/hook", "ctx");
    b.d.onEnded("s1", "pty1");
    await b.d.tick();
    expect(b.calls[0]!.body).toEqual({ event: "session.ended", waitId: "s1:ended:pty1", sessionId: "s1", projectId: "p1", projectName: "proj", context: "ctx" });
  });

  test("a duplicate sessionend for the same PTY run delivers once", async () => {
    const b = build();
    b.d.register("s1", "http://localhost:3000/hook", null);
    b.d.onEnded("s1", "pty1");
    await b.d.tick();
    b.advance(60_000);
    b.d.onEnded("s1", "pty1");
    await b.d.tick();
    expect(b.calls.map((c) => c.body.event)).toEqual(["session.ended"]);
  });

  test("a resumed session that ends again (new PTY run) sends a second session.ended", async () => {
    const b = build();
    b.d.register("s1", "http://localhost:3000/hook", null);
    b.d.onEnded("s1", "pty1");
    await b.d.tick();
    b.advance(60_000);
    b.d.onEnded("s1", "pty2");
    await b.d.tick();
    expect(b.calls.map((c) => c.body.waitId)).toEqual(["s1:ended:pty1", "s1:ended:pty2"]);
  });

  test("callbacks are sent with redirect: error", async () => {
    const db = openDb(":memory:");
    let init: RequestInit | undefined;
    const d = new CallbackDispatcher({
      db, now: () => 0, describeSession: () => ({ projectId: null, projectName: null }),
      fetch: (async (_u: string, i: RequestInit) => { init = i; return new Response(null, { status: 200 }); }) as unknown as typeof fetch,
    });
    d.register("s1", "http://localhost:3000/hook", null);
    d.onWaiting("s1", info());
    await d.tick();
    expect(init?.redirect).toBe("error");
  });

  test("prune drops old finished deliveries and old idle registrations, keeps the rest", () => {
    const b = build();
    const DAY = 86_400_000;
    const now = 100 * DAY;
    const del = b.db.query(
      `INSERT INTO callback_deliveries (wait_id, session_id, url, payload, status, attempts, next_attempt_at, updated_at)
       VALUES (?, ?, 'http://x', '{}', ?, 1, 0, ?)`,
    );
    del.run("old-delivered", "s-old", "delivered", now - 8 * DAY);
    del.run("old-failed", "s-old", "failed", now - 8 * DAY);
    del.run("new-delivered", "s-new", "delivered", now - 6 * DAY);
    del.run("old-pending", "s-pending", "pending", now - 40 * DAY);
    const reg = b.db.query("INSERT INTO session_callbacks (session_id, url, context, created_at) VALUES (?, 'http://x', NULL, ?)");
    reg.run("s-old", now - 31 * DAY);
    reg.run("s-pending", now - 31 * DAY);
    reg.run("s-new", now - 29 * DAY);
    b.d.prune(now);
    const ids = (sql: string) => b.db.query<{ id: string }, []>(sql).all().map((r) => r.id).sort();
    expect(ids("SELECT wait_id AS id FROM callback_deliveries")).toEqual(["new-delivered", "old-pending"]);
    expect(ids("SELECT session_id AS id FROM session_callbacks")).toEqual(["s-new", "s-pending"]);
  });
});
