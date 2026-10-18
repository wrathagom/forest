import { describe, expect, test } from "bun:test";
import { openDb } from "../src/store/db";
import { setMcpLists } from "../src/store/config";
import { LiveAgentSessions } from "../src/sessions/live";
import { WaitingTracker } from "../src/sessions/waiting";
import { CallbackDispatcher } from "../src/sessions/callbacks";
import { callbackRoutes } from "../src/routes/callbacks";
import { stopIdle, SID } from "./fixtures/hook-payloads";

function build() {
  const db = openDb(":memory:");
  setMcpLists(db, { callbackHosts: ["localhost:3000"] });
  const live = new LiveAgentSessions();
  const waiting = new WaitingTracker();
  const sent: unknown[] = [];
  const callbacks = new CallbackDispatcher({
    db, describeSession: () => ({ projectId: null, projectName: null }),
    fetch: (async (_u: string, init: RequestInit) => { sent.push(JSON.parse(String(init.body))); return new Response(null, { status: 200 }); }) as unknown as typeof fetch,
  });
  const route = callbackRoutes({ callbacks, waiting, liveSessions: live })[0]!;
  const call = (body: object) => route.handler({
    db, log: () => {}, loop: {} as never, params: { sid: SID },
    url: new URL(`http://x/api/agent-sessions/${SID}/callback`),
    request: new Request(`http://x/api/agent-sessions/${SID}/callback`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
  });
  return { db, live, waiting, callbacks, sent, call };
}

describe("POST /api/agent-sessions/:sid/callback", () => {
  test("rejects a non-allowlisted URL with 400", async () => {
    const b = build();
    expect((await b.call({ url: "http://evil.example/x" })).status).toBe(400);
  });

  test("registers; fires immediately if the session is already waiting", async () => {
    const b = build();
    b.live.applyHookEvent({ agentSessionId: SID, event: "stop", cwd: "/p", parentSessionId: null, projectId: null, projectName: null, worktreeLabel: null, branch: null, profile: null, lastUserMsg: null, ptySessionId: null, at: 1 });
    b.waiting.apply("stop", stopIdle, 1);
    expect((await b.call({ url: "http://localhost:3000/forest", context: "t-1" })).status).toBe(204);
    await b.callbacks.tick();
    expect(b.sent).toHaveLength(1);
    expect((b.sent[0] as { context: string }).context).toBe("t-1");
  });

  test("missing url → 400", async () => {
    const b = build();
    expect((await b.call({})).status).toBe(400);
  });
});
