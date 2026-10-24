# Sessions Side Pane Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let the live-session list live in a docked, collapsible left pane (with group/sort controls and an origin badge) as an alternative to the bottom session bar.

**Architecture:** Lift the bar's polling / remove / navigate logic into a `useLiveSessions(limit)` hook and its pure helpers into `lib/session-list.ts`; both `SessionBar` and the new `SessionsPane` consume them. A persisted client pref picks which one `App.tsx` renders. The server's live endpoint gains a `?limit=` param so the pane can show up to 50.

**Tech Stack:** SolidJS + @solidjs/router, vitest + @solidjs/testing-library (web), Bun + bun:test (server).

Spec: `docs/superpowers/specs/2026-10-23-sessions-side-pane-design.md`

---

## File map

- Modify `server/src/routes/agent-sessions.ts` — `?limit=` on `GET /api/agent-sessions/live`.
- Modify `server/tests/routes-agent-sessions.test.ts` — limit test.
- Modify `web/src/api.ts` — `launchedVia` on `LiveSessionRow`; `fetchLiveSessions(limit?)`.
- Create `web/src/lib/session-list.ts` — pure helpers (predicates, tooltip, origin, status, sort, group).
- Create `web/tests/session-list.test.ts`.
- Create `web/src/lib/useLiveSessions.ts` — poll + optimistic remove + navigation.
- Modify `web/src/components/SessionBar.tsx` — use the hook and helpers.
- Modify `web/src/lib/preferences.ts` — four new prefs.
- Modify `web/src/components/settings/AppearanceSection.tsx` — location toggle.
- Create `web/src/components/SessionsPane.tsx`.
- Create `web/tests/SessionsPane.test.tsx`.
- Modify `web/src/App.tsx` — layout wiring.
- Modify `web/src/styles.css` — `.app-body`, pane, rail, rows, origin badge.

Commands (run from the worktree root):
- Server tests: `cd server && bun test tests/routes-agent-sessions.test.ts`
- Web tests: `cd web && bunx vitest run <file>`; all: `bun run test:web`

---

### Task 1: Server — `?limit=` on the live endpoint

**Files:**
- Modify: `server/src/routes/agent-sessions.ts` (live route, ~line 100-116)
- Test: `server/tests/routes-agent-sessions.test.ts`

- [ ] **Step 1: Write the failing test** — add inside the `describe("agent-sessions routes", …)` block, after the over-fetch test:

```ts
  test("GET /api/agent-sessions/live honors ?limit= (default 10, clamped to 1..50)", async () => {
    const db = openDb(":memory:");
    const live = new LiveAgentSessions();
    for (let i = 1; i <= 15; i++) {
      live.applyHookEvent({
        agentSessionId: `s-${i}`, event: "stop", cwd: "/proj", parentSessionId: null,
        projectId: "pid", projectName: "proj", worktreeLabel: null, branch: null,
        profile: null, lastUserMsg: null, ptySessionId: null, at: 1000 + i,
      });
    }
    const routes = agentSessionsRoutes({
      vault: new Vault(db), listProjects: () => [], claudeConfigDirs: () => [], liveSessions: live,
    });
    const liveRoute = routes.find((r) => r.method === "GET" && r.pattern.test("/api/agent-sessions/live"))!;
    const count = async (qs: string) => {
      const res = await liveRoute.handler(ctx(db, new Request(`http://x/api/agent-sessions/live${qs}`), {}));
      return ((await res.json()) as { sessions: unknown[] }).sessions.length;
    };
    expect(await count("")).toBe(10);
    expect(await count("?limit=12")).toBe(12);
    expect(await count("?limit=999")).toBe(15); // clamped to 50, only 15 exist
    expect(await count("?limit=0")).toBe(1);
    expect(await count("?limit=abc")).toBe(10);
  });
```

- [ ] **Step 2: Run it — expect FAIL** (`?limit=12` returns 10).

Run: `cd server && bun test tests/routes-agent-sessions.test.ts`

- [ ] **Step 3: Implement.** Replace the live route's comment + handler with:

```ts
      // the session bar surfaces ~10 live sessions; the side pane asks for more
      // via ?limit= (clamped to 1..50). Filter dismissed ones out (the user
      // removed them from the bar) — mirrors the mobile list route, which is the
      // only other place dismissals were honored. Over-fetch then slice so a
      // dismissed entry doesn't cost a visible slot.
      handler: (ctx) => {
        const live = deps.liveSessions;
        if (!live) return json({ sessions: [] });
        const limit = liveLimit(ctx.url.searchParams.get("limit"));
        return json({
          sessions: live.list(limit * 2).filter((e) => !live.isDismissed(e.agentSessionId)).slice(0, limit),
        });
      },
```

and add at module scope (above `agentSessionsRoutes`):

```ts
/** `?limit=` for the live list: default 10, clamped to 1..50. */
function liveLimit(raw: string | null): number {
  const n = Number.parseInt(raw ?? "", 10);
  return Number.isFinite(n) ? Math.min(50, Math.max(1, n)) : 10;
}
```

- [ ] **Step 4: Run — expect PASS** (whole file, so the over-fetch test still passes).

- [ ] **Step 5: Commit**

```bash
git add server/src/routes/agent-sessions.ts server/tests/routes-agent-sessions.test.ts
git commit -m "feat(server): ?limit= on the live sessions endpoint"
```

---

### Task 2: Web API — `launchedVia` + limit param

**Files:** Modify `web/src/api.ts` (~line 684-704)

- [ ] **Step 1:** Add to `LiveSessionRow` after `lastUserMsg`:

```ts
  /** how Forest launched it (mobile / MCP); null for Forest terminals and external sessions */
  launchedVia: "mobile" | "mcp" | null;
```

- [ ] **Step 2:** Replace `fetchLiveSessions`:

```ts
export async function fetchLiveSessions(limit?: number): Promise<{ sessions: LiveSessionRow[] }> {
  const qs = limit ? `?limit=${limit}` : "";
  return unwrap(await fetch(`/api/agent-sessions/live${qs}`), "live sessions");
}
```

- [ ] **Step 3:** Add `launchedVia: null,` to the `liveRow` factory in `web/tests/SessionBar.test.tsx` (after `lastUserMsg`). Run `cd web && bunx vitest run tests/SessionBar.test.tsx` — expect PASS.

- [ ] **Step 4: Commit**

```bash
git add web/src/api.ts web/tests/SessionBar.test.tsx
git commit -m "feat(web): expose launchedVia and limit on live sessions"
```

---

### Task 3: Pure helpers — `lib/session-list.ts`

**Files:**
- Create: `web/src/lib/session-list.ts`
- Test: `web/tests/session-list.test.ts`

- [ ] **Step 1: Write the failing test** `web/tests/session-list.test.ts`:

```ts
import { test, expect } from "vitest";
import type { LiveSessionRow } from "../src/api";
import { originOf, originBadge, statusOf, sortSessions, groupSessions } from "../src/lib/session-list";

const row = (over: Partial<LiveSessionRow> = {}): LiveSessionRow => ({
  agent: "claude", agentSessionId: "s", parentSessionId: null, projectId: "p1", projectName: "alpha",
  cwd: "/p1", worktreeLabel: null, branch: null, profile: null, ptySessionId: "pty", state: "working",
  endedAt: null, startedAt: 0, lastEventAt: 100, lastUserMsg: null, launchedVia: null, ...over,
});
const ids = (rs: LiveSessionRow[]) => rs.map((r) => r.agentSessionId);

test("originOf: launchedVia wins, then pty → forest, else external", () => {
  expect(originOf(row({ launchedVia: "mcp" }))).toBe("mcp");
  expect(originOf(row({ launchedVia: "mobile" }))).toBe("mobile");
  expect(originOf(row())).toBe("forest");
  expect(originOf(row({ ptySessionId: null }))).toBe("external");
});

test("originBadge: none for forest terminals", () => {
  expect(originBadge(row())).toBeNull();
  expect(originBadge(row({ launchedVia: "mcp" }))).toBe("mcp");
  expect(originBadge(row({ ptySessionId: null }))).toBe("ext");
});

test("statusOf: closed overrides state", () => {
  expect(statusOf(row({ state: "waiting" }))).toBe("waiting");
  expect(statusOf(row({ state: "stale", endedAt: 5 }))).toBe("closed");
});

test("sortSessions by status ranks waiting > working > stale > closed, recent breaks ties", () => {
  const rs = [
    row({ agentSessionId: "closed", endedAt: 1, state: "stale", lastEventAt: 999 }),
    row({ agentSessionId: "work-old", state: "working", lastEventAt: 1 }),
    row({ agentSessionId: "stale", state: "stale" }),
    row({ agentSessionId: "work-new", state: "working", lastEventAt: 50 }),
    row({ agentSessionId: "wait", state: "waiting" }),
  ];
  expect(ids(sortSessions(rs, "status"))).toEqual(["wait", "work-new", "work-old", "stale", "closed"]);
});

test("sortSessions by project is alphabetical with unassigned last", () => {
  const rs = [
    row({ agentSessionId: "none", projectId: null, projectName: null }),
    row({ agentSessionId: "b", projectName: "beta" }),
    row({ agentSessionId: "a", projectName: "Alpha" }),
  ];
  expect(ids(sortSessions(rs, "project"))).toEqual(["a", "b", "none"]);
});

test("sortSessions by recent is lastEventAt desc and does not mutate input", () => {
  const rs = [row({ agentSessionId: "old", lastEventAt: 1 }), row({ agentSessionId: "new", lastEventAt: 9 })];
  expect(ids(sortSessions(rs, "recent"))).toEqual(["new", "old"]);
  expect(ids(rs)).toEqual(["old", "new"]);
});

test("groupSessions by project: ordered groups, unassigned last, rows keep order", () => {
  const rs = [
    row({ agentSessionId: "x", projectId: null, projectName: null }),
    row({ agentSessionId: "b1", projectId: "pb", projectName: "beta" }),
    row({ agentSessionId: "a1", projectId: "pa", projectName: "alpha" }),
    row({ agentSessionId: "b2", projectId: "pb", projectName: "beta" }),
  ];
  const gs = groupSessions(rs, "project");
  expect(gs.map((g) => g.label)).toEqual(["alpha", "beta", "unassigned"]);
  expect(ids(gs[1].rows)).toEqual(["b1", "b2"]);
});

test("groupSessions by status and origin use fixed orders", () => {
  const rs = [
    row({ agentSessionId: "ext", ptySessionId: null, state: "waiting" }),
    row({ agentSessionId: "mcp", launchedVia: "mcp", endedAt: 3 }),
    row({ agentSessionId: "term", state: "working" }),
  ];
  expect(groupSessions(rs, "status").map((g) => g.key)).toEqual(["waiting", "working", "closed"]);
  expect(groupSessions(rs, "origin").map((g) => g.label)).toEqual(["forest terminal", "mcp", "external"]);
});

test("groupSessions none: one unlabeled group", () => {
  const gs = groupSessions([row()], "none");
  expect(gs).toHaveLength(1);
  expect(gs[0].label).toBe("");
});
```

- [ ] **Step 2: Run — expect FAIL** (module not found): `cd web && bunx vitest run tests/session-list.test.ts`

- [ ] **Step 3: Implement** `web/src/lib/session-list.ts`:

```ts
import type { LiveSessionRow } from "../api";

// A chip is clickable only if its session belongs to a known project — the session
// reader lives under the project route, so a session whose cwd maps to no project
// has nowhere to open and stays inert.
export const hasProject = (s: LiveSessionRow): boolean => !!s.projectId;
// A Forest-launched session whose terminal is still open — clicking re-joins that terminal.
export const isLiveForestSession = (s: LiveSessionRow): boolean => !!s.ptySessionId && s.endedAt === null;
// A closed session — its Forest PTY has exited (SessionEnd). External sessions have no endedAt.
export const isClosed = (s: LiveSessionRow): boolean => s.endedAt !== null;
// A Codex chip is actionable only while its terminal is live in Forest — Codex
// sessions are never written to the vault, so there is no transcript to open once
// the terminal closes. Claude chips stay openable (their transcript persists).
export const canOpen = (s: LiveSessionRow): boolean =>
  hasProject(s) && (s.agent !== "codex" || isLiveForestSession(s));

export function chipTitle(s: LiveSessionRow): string {
  const parts = [`${s.agent}: ${s.lastUserMsg ?? s.agentSessionId}`];
  if (s.branch) parts.push(`branch: ${s.branch}`);
  if (s.worktreeLabel && s.worktreeLabel !== "main") parts.push(`worktree: ${s.worktreeLabel}`);
  if (!canOpen(s)) {
    parts.push(s.agent === "codex" ? "(codex — closed, not clickable)" : "(no project — not clickable)");
  } else if (!s.ptySessionId) {
    parts.push("(running outside Forest — click to view)");
  } else if (isClosed(s)) {
    parts.push("(closed — click to view)");
  }
  return parts.join("\n");
}

export type SessionOrigin = "forest" | "mcp" | "mobile" | "external";
export type SessionStatus = "waiting" | "working" | "stale" | "closed";
export type SessionGroupBy = "project" | "status" | "origin" | "none";
export type SessionSortBy = "project" | "status" | "recent";
export type SessionGroup = { key: string; label: string; rows: LiveSessionRow[] };

// launchedVia is checked first: MCP/mobile runs also have a ptySessionId.
export function originOf(s: LiveSessionRow): SessionOrigin {
  if (s.launchedVia === "mcp") return "mcp";
  if (s.launchedVia === "mobile") return "mobile";
  return s.ptySessionId ? "forest" : "external";
}

// Forest terminals are the common case, so they carry no badge.
const ORIGIN_BADGE: Record<SessionOrigin, string | null> = { forest: null, mcp: "mcp", mobile: "mobile", external: "ext" };
export const originBadge = (s: LiveSessionRow): string | null => ORIGIN_BADGE[originOf(s)];

export const statusOf = (s: LiveSessionRow): SessionStatus => (isClosed(s) ? "closed" : s.state);

const STATUS_RANK: Record<SessionStatus, number> = { waiting: 0, working: 1, stale: 2, closed: 3 };
const STATUS_LABEL: Record<SessionStatus, string> = { waiting: "waiting", working: "working", stale: "idle", closed: "closed" };
const ORIGIN_ORDER: SessionOrigin[] = ["forest", "mcp", "mobile", "external"];
const ORIGIN_LABEL: Record<SessionOrigin, string> = { forest: "forest terminal", mcp: "mcp", mobile: "mobile", external: "external" };

// alphabetical, case-insensitive, unassigned (null) last
function compareNames(a: string | null, b: string | null): number {
  if (a === b) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return a.localeCompare(b, undefined, { sensitivity: "base" });
}

export function sortSessions(rows: LiveSessionRow[], by: SessionSortBy): LiveSessionRow[] {
  const primary = (a: LiveSessionRow, b: LiveSessionRow): number => {
    if (by === "project") return compareNames(a.projectName, b.projectName);
    if (by === "status") return STATUS_RANK[statusOf(a)] - STATUS_RANK[statusOf(b)];
    return 0;
  };
  return [...rows].sort((a, b) => primary(a, b) || b.lastEventAt - a.lastEventAt);
}

export function groupSessions(rows: LiveSessionRow[], by: SessionGroupBy): SessionGroup[] {
  if (by === "none") return [{ key: "all", label: "", rows }];
  const groups = new Map<string, SessionGroup>();
  for (const s of rows) {
    const [key, label] =
      by === "project" ? [s.projectId ?? "", s.projectName ?? "unassigned"]
      : by === "status" ? [statusOf(s), STATUS_LABEL[statusOf(s)]]
      : [originOf(s), ORIGIN_LABEL[originOf(s)]];
    const g = groups.get(key) ?? { key, label, rows: [] };
    g.rows.push(s);
    groups.set(key, g);
  }
  const order = (g: SessionGroup): number =>
    by === "status" ? STATUS_RANK[g.key as SessionStatus] : ORIGIN_ORDER.indexOf(g.key as SessionOrigin);
  return [...groups.values()].sort((a, b) =>
    by === "project"
      ? compareNames(a.key === "" ? null : a.label, b.key === "" ? null : b.label)
      : order(a) - order(b),
  );
}
```

- [ ] **Step 4: Run — expect PASS.**

- [ ] **Step 5: Commit**

```bash
git add web/src/lib/session-list.ts web/tests/session-list.test.ts
git commit -m "feat(web): session list helpers (origin, status, sort, group)"
```

---

### Task 4: `useLiveSessions` hook + SessionBar refactor

**Files:**
- Create: `web/src/lib/useLiveSessions.ts`
- Modify: `web/src/components/SessionBar.tsx`
- Regression: `web/tests/SessionBar.test.tsx` (unchanged behavior)

- [ ] **Step 1: Create** `web/src/lib/useLiveSessions.ts` (logic moved verbatim from SessionBar):

```ts
import { createResource, createSignal, onCleanup } from "solid-js";
import { useNavigate } from "@solidjs/router";
import { fetchLiveSessions, markSessionDone, type LiveSessionRow } from "../api";
import { canOpen, isClosed, isLiveForestSession } from "./session-list";

/** Polls the live sessions list every 3s and owns remove/open for any view of it. */
export function useLiveSessions(limit?: number) {
  const navigate = useNavigate();
  const [sessions, { refetch }] = createResource(async () => (await fetchLiveSessions(limit)).sessions);

  const interval = setInterval(() => {
    if (!document.hidden) void refetch();
  }, 3000);
  onCleanup(() => clearInterval(interval));

  // Sessions the user just removed, hidden immediately so the row vanishes before
  // the next 3s poll. The server also filters dismissed sessions, so once the poll
  // lands the row stays gone; this set is belt-and-suspenders against the poll lag.
  const [removed, setRemoved] = createSignal<Set<string>>(new Set());
  const rows = () =>
    (sessions.error ? [] : sessions() ?? []).filter(
      // suppress only while still closed — if the session is resumed (server
      // un-dismisses it), it comes back not-closed and reappears on its own.
      (s) => !(removed().has(s.agentSessionId) && isClosed(s)),
    );

  const remove = (s: LiveSessionRow) => {
    setRemoved((prev) => new Set(prev).add(s.agentSessionId));
    void markSessionDone(s.agentSessionId)
      .then(() => refetch())
      .catch(() => {
        // dismissal failed — restore the row so the user can try again
        setRemoved((prev) => {
          const next = new Set(prev);
          next.delete(s.agentSessionId);
          return next;
        });
      });
  };

  const open = (s: LiveSessionRow) => {
    if (!canOpen(s)) return; // inert — nothing to open (esp. a closed Codex chip)
    if (isLiveForestSession(s)) {
      // its terminal is still open — focus it
      navigate(`/projects/${encodeURIComponent(s.projectId!)}?term=${encodeURIComponent(s.ptySessionId!)}`);
      return;
    }
    // closed, or running outside Forest — open it in the session reader so you can
    // inspect the transcript (and confirm it isn't running elsewhere) before resuming.
    navigate(`/projects/${encodeURIComponent(s.projectId!)}?session=${encodeURIComponent(s.agentSessionId)}`);
  };

  return { rows, remove, open };
}
```

- [ ] **Step 2: Rewrite** `web/src/components/SessionBar.tsx`:

```tsx
import { For, Show } from "solid-js";
import RelativeTime from "./RelativeTime";
import { agentIcon } from "../lib/agents";
import { canOpen, chipTitle, isClosed } from "../lib/session-list";
import { useLiveSessions } from "../lib/useLiveSessions";

export default function SessionBar() {
  const { rows, remove, open } = useLiveSessions();

  return (
    <Show when={rows().length > 0}>
      <div class="session-bar">
        <For each={rows()}>
          {(s) => (
            <div class="session-chip-wrap">
              <button
                type="button"
                class={`session-chip session-chip-${s.state}${canOpen(s) ? "" : " session-chip-inert"}`}
                title={chipTitle(s)}
                aria-disabled={!canOpen(s)}
                onClick={() => open(s)}
              >
                <span class={`session-chip-dot session-chip-dot-${isClosed(s) ? "closed" : s.state}`} />
                <span class="session-chip-agent" aria-hidden="true">{agentIcon(s.agent)}</span>
                <Show when={s.profile && s.profile !== "default"}>
                  <span class="session-profile-badge">{s.profile}</span>
                </Show>
                <span class="session-chip-project">{s.projectName ?? "unassigned"}</span>
                <span class="session-chip-time"><RelativeTime ms={s.lastEventAt} /></span>
              </button>
              <Show when={isClosed(s)}>
                <button
                  type="button"
                  class="session-chip-remove"
                  title="Remove session from bar"
                  aria-label="Remove session from bar"
                  onClick={() => remove(s)}
                >
                  ×
                </button>
              </Show>
            </div>
          )}
        </For>
      </div>
    </Show>
  );
}
```

- [ ] **Step 3: Run** `cd web && bunx vitest run tests/SessionBar.test.tsx` — expect PASS (pure refactor).

- [ ] **Step 4: Commit**

```bash
git add web/src/lib/useLiveSessions.ts web/src/components/SessionBar.tsx
git commit -m "refactor(web): lift session bar data logic into useLiveSessions"
```

---

### Task 5: Preferences + Appearance setting

**Files:**
- Modify: `web/src/lib/preferences.ts`
- Modify: `web/src/components/settings/AppearanceSection.tsx`

- [ ] **Step 1: Append** to `web/src/lib/preferences.ts` (and add the type import at the top: `import type { SessionGroupBy, SessionSortBy } from "./session-list";`):

```ts
// Where the live-session list lives: the bottom bar, or a docked left pane.
export const [sessionsLocation, setSessionsLocation] = persistedSignal<"bottom" | "left">(
  "sessions.location",
  "bottom",
);

export const [sessionsPaneOpen, setSessionsPaneOpen] = persistedSignal("sessions.paneOpen", true);

export const [sessionsGroupBy, setSessionsGroupBy] = persistedSignal<SessionGroupBy>(
  "sessions.groupBy",
  "project",
);

export const [sessionsSortBy, setSessionsSortBy] = persistedSignal<SessionSortBy>(
  "sessions.sortBy",
  "status",
);
```

- [ ] **Step 2: Add the toggle** to `AppearanceSection.tsx`. Import `sessionsLocation, setSessionsLocation` from `"../../lib/preferences"`, and add after the closing `</For>` of the theme groups, before `</section>`:

```tsx
      <div class="theme-family">
        <div class="theme-family-name">session list</div>
        <div class="preset-group" role="group" aria-label="session list location">
          <For each={[["bottom", "bottom bar"], ["left", "left pane"]] as const}>
            {([loc, label]) => (
              <button
                type="button"
                class={`preset-btn${sessionsLocation() === loc ? " active" : ""}`}
                aria-pressed={sessionsLocation() === loc}
                onclick={() => setSessionsLocation(loc)}
              >
                {label}
              </button>
            )}
          </For>
        </div>
      </div>
```

- [ ] **Step 3: Run** `cd web && bunx vitest run tests/Settings.sections.test.tsx` — expect PASS.

- [ ] **Step 4: Commit**

```bash
git add web/src/lib/preferences.ts web/src/components/settings/AppearanceSection.tsx
git commit -m "feat(web): session list location preference"
```

---

### Task 6: `SessionsPane` component

**Files:**
- Create: `web/src/components/SessionsPane.tsx`
- Test: `web/tests/SessionsPane.test.tsx`

- [ ] **Step 1: Write the failing test** `web/tests/SessionsPane.test.tsx`:

```tsx
import { test, expect, vi, beforeEach } from "vitest";
import { render, fireEvent, waitFor } from "@solidjs/testing-library";
import type { LiveSessionRow } from "../src/api";

const navigate = vi.fn();
vi.mock("@solidjs/router", () => ({ useNavigate: () => navigate }));

const { fetchLiveSessions, markSessionDone } = vi.hoisted(() => ({
  fetchLiveSessions: vi.fn(),
  markSessionDone: vi.fn(),
}));
vi.mock("../src/api", () => ({ fetchLiveSessions, markSessionDone }));

import SessionsPane from "../src/components/SessionsPane";
import { setSessionsGroupBy, setSessionsPaneOpen, setSessionsSortBy } from "../src/lib/preferences";

const row = (over: Partial<LiveSessionRow> = {}): LiveSessionRow => ({
  agent: "claude", agentSessionId: "s1", parentSessionId: null, projectId: "p1", projectName: "alpha",
  cwd: "/p1", worktreeLabel: null, branch: "feat/x", profile: null, ptySessionId: "pty-1", state: "working",
  endedAt: null, startedAt: 0, lastEventAt: Date.now() - 5_000, lastUserMsg: "build it", launchedVia: null, ...over,
});

beforeEach(() => {
  navigate.mockReset();
  fetchLiveSessions.mockReset();
  markSessionDone.mockReset();
  markSessionDone.mockResolvedValue(undefined);
  setSessionsPaneOpen(true);
  setSessionsGroupBy("project");
  setSessionsSortBy("status");
});

test("asks the server for up to 50 sessions", async () => {
  fetchLiveSessions.mockResolvedValue({ sessions: [] });
  render(() => <SessionsPane />);
  await waitFor(() => expect(fetchLiveSessions).toHaveBeenCalledWith(50));
});

test("groups by project with counts and shows the prompt snippet", async () => {
  fetchLiveSessions.mockResolvedValue({
    sessions: [
      row(),
      row({ agentSessionId: "s2", ptySessionId: "pty-2", state: "waiting" }),
      row({ agentSessionId: "s3", projectId: "p2", projectName: "beta" }),
    ],
  });
  const { container } = render(() => <SessionsPane />);
  await waitFor(() => expect(container.querySelectorAll(".sessions-row")).toHaveLength(3));
  const heads = [...container.querySelectorAll(".sessions-group-head")].map((h) => h.textContent);
  expect(heads).toEqual(["alpha2", "beta1"]);
  expect(container.textContent).toContain("build it");
});

test("origin grouping and badges", async () => {
  setSessionsGroupBy("origin");
  fetchLiveSessions.mockResolvedValue({
    sessions: [row(), row({ agentSessionId: "m", launchedVia: "mcp" })],
  });
  const { container } = render(() => <SessionsPane />);
  await waitFor(() => expect(container.querySelectorAll(".sessions-row")).toHaveLength(2));
  const heads = [...container.querySelectorAll(".sessions-group-head")].map((h) => h.textContent);
  expect(heads).toEqual(["forest terminal1", "mcp1"]);
  expect(container.querySelectorAll(".session-origin-badge")).toHaveLength(1);
});

test("hide collapses to a rail with a count; the rail re-opens it", async () => {
  fetchLiveSessions.mockResolvedValue({ sessions: [row(), row({ agentSessionId: "s2" })] });
  const { container, getByText } = render(() => <SessionsPane />);
  await waitFor(() => expect(container.querySelectorAll(".sessions-row")).toHaveLength(2));
  fireEvent.click(getByText("‹ hide"));
  expect(container.querySelector(".sessions-pane")).toBeNull();
  expect(container.querySelector(".sessions-count")?.textContent).toBe("2");
  fireEvent.click(container.querySelector(".sessions-rail-toggle")!);
  expect(container.querySelector(".sessions-pane")).toBeTruthy();
});

test("clicking a row navigates like the bar", async () => {
  fetchLiveSessions.mockResolvedValue({ sessions: [row({ ptySessionId: "pty-9" })] });
  const { container } = render(() => <SessionsPane />);
  await waitFor(() => expect(container.querySelector(".sessions-row")).toBeTruthy());
  fireEvent.click(container.querySelector(".sessions-row")!);
  expect(navigate).toHaveBeenCalledWith("/projects/p1?term=pty-9");
});

test("shows an empty state with no sessions", async () => {
  fetchLiveSessions.mockResolvedValue({ sessions: [] });
  const { findByText } = render(() => <SessionsPane />);
  expect(await findByText("no live sessions")).toBeTruthy();
});
```

- [ ] **Step 2: Run — expect FAIL** (module not found): `cd web && bunx vitest run tests/SessionsPane.test.tsx`

- [ ] **Step 3: Implement** `web/src/components/SessionsPane.tsx`:

```tsx
import { For, Show } from "solid-js";
import type { LiveSessionRow } from "../api";
import RelativeTime from "./RelativeTime";
import { agentIcon } from "../lib/agents";
import {
  canOpen, chipTitle, groupSessions, isClosed, originBadge, originOf, sortSessions, statusOf,
  type SessionGroupBy, type SessionSortBy,
} from "../lib/session-list";
import { useLiveSessions } from "../lib/useLiveSessions";
import {
  sessionsGroupBy, setSessionsGroupBy, sessionsPaneOpen, setSessionsPaneOpen,
  sessionsSortBy, setSessionsSortBy,
} from "../lib/preferences";

// Docked left alternative to the bottom SessionBar, for when there are too many
// parallel sessions to scroll through sideways. Collapses to a narrow rail.
export default function SessionsPane() {
  const { rows, remove, open } = useLiveSessions(50);
  const groups = () => groupSessions(sortSessions(rows(), sessionsSortBy()), sessionsGroupBy());
  const anyWaiting = () => rows().some((s) => statusOf(s) === "waiting");

  // the worktree says more than the branch when it isn't the main checkout
  const where = (s: LiveSessionRow) =>
    s.worktreeLabel && s.worktreeLabel !== "main" ? s.worktreeLabel : s.branch;

  return (
    <Show
      when={sessionsPaneOpen()}
      fallback={
        <aside class="sessions-rail">
          <button
            type="button"
            class={`sessions-rail-toggle${anyWaiting() ? " has-waiting" : ""}`}
            title="show sessions"
            onclick={() => setSessionsPaneOpen(true)}
          >
            <span class="sessions-rail-label">sessions ›</span>
            <span class="sessions-count">{rows().length}</span>
          </button>
        </aside>
      }
    >
      <aside class="sessions-pane">
        <div class="sessions-pane-head">
          <span class="sessions-pane-title">sessions</span>
          <button type="button" class="info-toggle" title="hide sessions" onclick={() => setSessionsPaneOpen(false)}>
            ‹ hide
          </button>
        </div>
        <div class="sessions-pane-controls">
          <select
            aria-label="group by"
            value={sessionsGroupBy()}
            onchange={(e) => setSessionsGroupBy(e.currentTarget.value as SessionGroupBy)}
          >
            <option value="project">group: project</option>
            <option value="status">group: status</option>
            <option value="origin">group: origin</option>
            <option value="none">group: none</option>
          </select>
          <select
            aria-label="sort by"
            value={sessionsSortBy()}
            onchange={(e) => setSessionsSortBy(e.currentTarget.value as SessionSortBy)}
          >
            <option value="status">sort: status</option>
            <option value="project">sort: project</option>
            <option value="recent">sort: recent</option>
          </select>
        </div>
        <div class="sessions-pane-list">
          <Show when={rows().length > 0} fallback={<div class="sessions-pane-empty">no live sessions</div>}>
            <For each={groups()}>
              {(g) => (
                <div class="sessions-group">
                  <Show when={g.label}>
                    <div class="sessions-group-head">
                      {g.label}
                      <span class="sessions-group-count">{g.rows.length}</span>
                    </div>
                  </Show>
                  <For each={g.rows}>
                    {(s) => (
                      <div class="sessions-row-wrap">
                        <button
                          type="button"
                          class={`sessions-row sessions-row-${statusOf(s)}${canOpen(s) ? "" : " sessions-row-inert"}`}
                          title={chipTitle(s)}
                          aria-disabled={!canOpen(s)}
                          onClick={() => open(s)}
                        >
                          <span class="sessions-row-top">
                            <span class={`session-chip-dot session-chip-dot-${isClosed(s) ? "closed" : s.state}`} />
                            <span class="session-chip-agent" aria-hidden="true">{agentIcon(s.agent)}</span>
                            <Show when={s.profile && s.profile !== "default"}>
                              <span class="session-profile-badge">{s.profile}</span>
                            </Show>
                            <Show when={originBadge(s)}>
                              {(badge) => (
                                <span class={`session-origin-badge session-origin-${originOf(s)}`}>{badge()}</span>
                              )}
                            </Show>
                            <Show when={sessionsGroupBy() !== "project"}>
                              <span class="session-chip-project">{s.projectName ?? "unassigned"}</span>
                            </Show>
                            <span class="sessions-row-where">{where(s)}</span>
                            <span class="session-chip-time"><RelativeTime ms={s.lastEventAt} /></span>
                          </span>
                          <Show when={s.lastUserMsg}>
                            <span class="sessions-row-msg">{s.lastUserMsg}</span>
                          </Show>
                        </button>
                        <Show when={isClosed(s)}>
                          <button
                            type="button"
                            class="sessions-row-remove"
                            title="Remove session"
                            aria-label="Remove session"
                            onClick={() => remove(s)}
                          >
                            ×
                          </button>
                        </Show>
                      </div>
                    )}
                  </For>
                </div>
              )}
            </For>
          </Show>
        </div>
      </aside>
    </Show>
  );
}
```

- [ ] **Step 4: Run — expect PASS.** If the group-head assertion fails on whitespace, compare against `textContent` exactly as rendered (label immediately followed by count, no space) and adjust the test, not the markup.

- [ ] **Step 5: Commit**

```bash
git add web/src/components/SessionsPane.tsx web/tests/SessionsPane.test.tsx
git commit -m "feat(web): sessions side pane with group/sort and origin badges"
```

---

### Task 7: Layout wiring + styles

**Files:**
- Modify: `web/src/App.tsx`
- Modify: `web/src/styles.css` (near line 48 and after the session bar block ~line 1172)

- [ ] **Step 1: App.tsx.** Import `SessionsPane from "./components/SessionsPane"` and `sessionsLocation` from `"./lib/preferences"` (extend the existing `autoRefresh` import). Replace the `<main>…</main>` + `<SessionBar />` lines with:

```tsx
          <div class="app-body">
            <Show when={sessionsLocation() === "left"}>
              <SessionsPane />
            </Show>
            <main class="app-main">
              {props.children}
            </main>
          </div>
          <Show when={sessionsLocation() === "bottom"}>
            <SessionBar />
          </Show>
```

- [ ] **Step 2: CSS.** Change line 48 to `.app-main { flex: 1; min-height: 0; min-width: 0; overflow: auto; }` and add above it `.app-body { flex: 1; min-height: 0; display: flex; }`. Append after the session bar block:

```css
/* sessions side pane (docked left alternative to the session bar) */
.sessions-pane { flex: 0 0 260px; display: flex; flex-direction: column; min-height: 0; border-right: 1px solid var(--border); background: var(--bg); }
.sessions-pane-head { display: flex; align-items: center; justify-content: space-between; padding: 0.4rem 0.6rem; border-bottom: 1px solid var(--border); }
.sessions-pane-title { font-size: 0.75rem; color: var(--fg-dim); text-transform: lowercase; letter-spacing: 0.05em; }
.sessions-pane-controls { display: flex; gap: 0.3rem; padding: 0.4rem 0.6rem; border-bottom: 1px solid var(--border); }
.sessions-pane-controls select { flex: 1; min-width: 0; background: var(--bg-2); border: 1px solid var(--border); border-radius: 4px; color: var(--fg); padding: 0.2rem 0.3rem; font: inherit; font-size: 0.72rem; }
.sessions-pane-list { flex: 1; min-height: 0; overflow-y: auto; padding: 0.3rem 0; }
.sessions-pane-empty { padding: 0.8rem 0.6rem; color: var(--fg-dim); font-size: 0.75rem; }
.sessions-group + .sessions-group { margin-top: 0.4rem; }
.sessions-group-head { display: flex; justify-content: space-between; padding: 0.2rem 0.6rem; color: var(--fg-dim); font-size: 0.66rem; text-transform: uppercase; letter-spacing: 0.07em; }
.sessions-group-count { opacity: 0.7; }
.sessions-row-wrap { position: relative; }
.sessions-row { display: flex; flex-direction: column; gap: 0.1rem; width: 100%; padding: 0.3rem 1.4rem 0.3rem 0.6rem; border: 0; background: none; color: var(--fg-dim); font: inherit; font-size: 0.75rem; text-align: left; cursor: pointer; }
.sessions-row:hover { background: var(--bg-2); color: var(--fg); }
.sessions-row-inert { cursor: default; opacity: 0.6; }
.sessions-row-inert:hover { background: none; color: var(--fg-dim); }
.sessions-row-top { display: flex; align-items: center; gap: 0.35rem; min-width: 0; white-space: nowrap; }
.sessions-row-where { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; opacity: 0.8; }
.sessions-row-msg { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; padding-left: calc(7px + 0.35rem); opacity: 0.8; }
.sessions-row-stale .session-chip-project, .sessions-row-closed .session-chip-project { color: var(--fg-dim); font-weight: 400; }
.sessions-row-remove { position: absolute; right: 0.4rem; top: 0.3rem; display: none; padding: 0; border: 0; background: none; color: var(--fg-dim); font: inherit; font-size: 0.85rem; line-height: 1; cursor: pointer; }
.sessions-row-wrap:hover .sessions-row-remove, .sessions-row-wrap:focus-within .sessions-row-remove { display: block; }
.sessions-row-remove:hover { color: var(--error); }
.session-origin-badge { font-size: 0.7em; padding: 0 0.3em; border-radius: 3px; border: 1px solid var(--border); color: var(--fg-dim); text-transform: uppercase; letter-spacing: 0.03em; }
.session-origin-mcp { border-color: color-mix(in srgb, var(--accent) 60%, transparent); color: var(--accent); }
.sessions-rail { flex: 0 0 auto; display: flex; border-right: 1px solid var(--border); background: var(--bg); }
.sessions-rail-toggle { display: flex; flex-direction: column; align-items: center; gap: 0.5rem; padding: 0.6rem 0.3rem; border: 0; background: none; color: var(--fg-dim); font: inherit; font-size: 0.75rem; cursor: pointer; }
.sessions-rail-toggle:hover { color: var(--fg); background: var(--bg-2); }
.sessions-rail-label { writing-mode: vertical-rl; transform: rotate(180deg); }
.sessions-count { min-width: 1.2rem; padding: 0 0.25rem; border-radius: 999px; background: var(--bg-2); border: 1px solid var(--border); text-align: center; font-size: 0.7rem; }
.sessions-rail-toggle.has-waiting .sessions-count { border-color: var(--warn); color: var(--warn); }
```

Note: `rotate(180deg)` on vertical-rl makes the label read bottom-to-top; if "sessions ›" looks wrong in the browser, drop the transform — verify in Task 8.

- [ ] **Step 3: Run all web tests** `bun run test:web` — expect PASS.

- [ ] **Step 4: Commit**

```bash
git add web/src/App.tsx web/src/styles.css
git commit -m "feat(web): wire sessions pane into the app layout"
```

---

### Task 8: Verify in the running app

- [ ] **Step 1:** `bun run test:server` and `bun run test:web` — both pass.
- [ ] **Step 2:** Run the app (use the `run` skill; isolate per memory: temp `HOME` + `XDG_DATA_HOME` so hooks don't touch real settings). In Settings → Appearance switch "session list" to *left pane*.
- [ ] **Step 3:** Check: pane renders left of content on dashboard and a project page; `‹ hide` collapses to the rail, rail reopens; state survives reload; each group (project/status/origin/none) and sort (status/project/recent) works; click opens like the bar; switching back to *bottom bar* restores the bar. Screenshot both states.
- [ ] **Step 4:** Fix anything found, commit.
