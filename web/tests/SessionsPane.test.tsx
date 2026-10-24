import { test, expect, vi, beforeEach, afterEach } from "vitest";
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

afterEach(() => vi.useRealTimers());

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
  await waitFor(() => expect(container.querySelectorAll(".sessions-item")).toHaveLength(3));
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
  await waitFor(() => expect(container.querySelectorAll(".sessions-item")).toHaveLength(2));
  const heads = [...container.querySelectorAll(".sessions-group-head")].map((h) => h.textContent);
  expect(heads).toEqual(["forest terminal1", "mcp1"]);
  expect(container.querySelectorAll(".session-origin-badge")).toHaveLength(1);
});

test("hide collapses to a rail with a count; the rail re-opens it", async () => {
  fetchLiveSessions.mockResolvedValue({ sessions: [row(), row({ agentSessionId: "s2" })] });
  const { container, getByText } = render(() => <SessionsPane />);
  await waitFor(() => expect(container.querySelectorAll(".sessions-item")).toHaveLength(2));
  fireEvent.click(getByText("‹ hide"));
  expect(container.querySelector(".sessions-pane")).toBeNull();
  expect(container.querySelector(".sessions-count")?.textContent).toBe("2");
  fireEvent.click(container.querySelector(".sessions-rail-toggle")!);
  expect(container.querySelector(".sessions-pane")).toBeTruthy();
});

test("clicking a row navigates like the bar", async () => {
  fetchLiveSessions.mockResolvedValue({ sessions: [row({ ptySessionId: "pty-9" })] });
  const { container } = render(() => <SessionsPane />);
  await waitFor(() => expect(container.querySelector(".sessions-item")).toBeTruthy());
  fireEvent.click(container.querySelector(".sessions-item")!);
  expect(navigate).toHaveBeenCalledWith("/projects/p1?term=pty-9");
});

test("shows an empty state with no sessions", async () => {
  fetchLiveSessions.mockResolvedValue({ sessions: [] });
  const { findByText } = render(() => <SessionsPane />);
  expect(await findByText("no live sessions")).toBeTruthy();
});

test("clicking x on a closed row dismisses it and removes the row", async () => {
  fetchLiveSessions.mockResolvedValue({
    sessions: [row({ agentSessionId: "closed-1", endedAt: Date.now() - 1_000, state: "stale" })],
  });
  const { container } = render(() => <SessionsPane />);
  await waitFor(() => expect(container.querySelector(".sessions-item-remove")).toBeTruthy());
  fireEvent.click(container.querySelector(".sessions-item-remove")!);
  await waitFor(() => expect(container.querySelector(".sessions-item")).toBeNull());
  expect(markSessionDone).toHaveBeenCalledWith("closed-1");
});

// A poll hands back brand-new row objects; rebuilding the row DOM under a click
// swallows it (mousedown and mouseup land on different elements).
test("a poll updates rows in place instead of rebuilding them", async () => {
  vi.useFakeTimers({ toFake: ["setInterval"] });
  fetchLiveSessions.mockImplementation(async () => ({ sessions: [row(), row({ agentSessionId: "s2", projectName: "beta", projectId: "p2" })] }));
  const { container } = render(() => <SessionsPane />);
  await waitFor(() => expect(container.querySelectorAll(".sessions-item")).toHaveLength(2));
  const before = container.querySelector(".sessions-item")!;
  vi.advanceTimersByTime(3000);
  await waitFor(() => expect(fetchLiveSessions).toHaveBeenCalledTimes(2));
  await new Promise((r) => setTimeout(r, 0));
  expect(before.isConnected).toBe(true);
  expect(container.querySelector(".sessions-item")).toBe(before);
});
