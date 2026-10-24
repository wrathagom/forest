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
  expect(ids(gs[1]!.rows)).toEqual(["b1", "b2"]);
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
  expect(gs[0]!.label).toBe("");
});

test("groupSessions by project: a row with no projectId lands in 'unassigned' even if it carries a name", () => {
  const gs = groupSessions([row({ agentSessionId: "x", projectId: null, projectName: "stray" })], "project");
  expect(gs.map((g) => g.label)).toEqual(["unassigned"]);
});
