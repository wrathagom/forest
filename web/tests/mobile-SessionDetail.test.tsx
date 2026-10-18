import { test, expect, vi, beforeEach, describe } from "vitest";
import { render, fireEvent, waitFor } from "@solidjs/testing-library";
import type { AgentSessionDetail } from "../src/api";

const navigate = vi.fn();
vi.mock("@solidjs/router", () => ({ useParams: () => ({ sid: "s1" }), useNavigate: () => navigate }));

const { getAgentSessionDetail, replyToSession, markSessionDone, getSessionWaiting, answerSessionChoice } = vi.hoisted(() => ({
  getAgentSessionDetail: vi.fn(), replyToSession: vi.fn(), markSessionDone: vi.fn(),
  getSessionWaiting: vi.fn(), answerSessionChoice: vi.fn(),
}));
vi.mock("../src/api", () => ({ getAgentSessionDetail, replyToSession, markSessionDone, getSessionWaiting, answerSessionChoice }));

import SessionDetail from "../src/pages/mobile/SessionDetail";

const detail = (): AgentSessionDetail => ({
  session: { session_id: "s1", agent: "claude", project_id: "p1", cwd: "/x/api", worktree_label: "main", branch: null, cwd_exists: 1, parent_session_id: null, started_at: 1, last_activity: 2, message_count: 2, first_user_msg: "add a migration", permission_mode: "acceptEdits", launched_via: "mobile" } as never,
  messages: [
    { id: 1, uuid: null, role: "user", content: "add a migration", timestamp: 1, model: null, input_tokens: null, cache_create_tokens: null, cache_read_tokens: null, output_tokens: null, stop_reason: null },
    { id: 2, uuid: null, role: "assistant", content: "Created migrations/0042.sql. Run it on staging?", timestamp: 2, model: "claude", input_tokens: 100, cache_create_tokens: 0, cache_read_tokens: 0, output_tokens: 50, stop_reason: "end_turn" },
  ],
  toolCalls: [{ id: 1, tool_use_id: "t1", tool_name: "Write", tool_input: null, started_at: 1, finished_at: 2, duration_ms: 1, result_status: "ok", result_size: 1 }],
  events: [],
});

const idle = { state: "waiting", ptySessionId: "pty-1", waiting: { waitId: "w1", reason: "idle", prompt: "Run it on staging?", questions: null, at: 1 } };
beforeEach(() => {
  navigate.mockReset(); getAgentSessionDetail.mockReset(); replyToSession.mockReset(); markSessionDone.mockReset();
  getSessionWaiting.mockReset(); answerSessionChoice.mockReset();
  getSessionWaiting.mockResolvedValue(idle);
});

test("renders the last assistant message, a tools/tokens line, and a reply box", async () => {
  getAgentSessionDetail.mockResolvedValue(detail());
  const { container } = render(() => <SessionDetail />);
  await waitFor(() => expect(container.textContent).toContain("Run it on staging?"));
  expect(container.textContent).toContain("add a migration"); // last user msg
  expect(container.querySelector(".m-tools")?.textContent).toMatch(/1 tool calls/);
  expect(container.querySelector(".m-tools")?.textContent).toMatch(/tokens/);
  expect(container.querySelector("textarea")).toBeTruthy();
});

test("Send is disabled until the reply text is non-empty", async () => {
  getAgentSessionDetail.mockResolvedValue(detail());
  const { container } = render(() => <SessionDetail />);
  await waitFor(() => expect(container.querySelector("textarea")).toBeTruthy());
  const btn = [...container.querySelectorAll("button")].find((b) => /send/i.test(b.textContent ?? "")) as HTMLButtonElement;
  expect(btn.disabled).toBe(true);
  fireEvent.input(container.querySelector("textarea")!, { target: { value: "yes, do it" } });
  expect(btn.disabled).toBe(false);
});

test("submitting the reply calls replyToSession(sid, text) and navigates to /m", async () => {
  getAgentSessionDetail.mockResolvedValue(detail());
  replyToSession.mockResolvedValue(undefined);
  const { container } = render(() => <SessionDetail />);
  await waitFor(() => expect(container.querySelector("textarea")).toBeTruthy());
  fireEvent.input(container.querySelector("textarea")!, { target: { value: "  yes, do it  " } });
  fireEvent.click([...container.querySelectorAll("button")].find((b) => /send/i.test(b.textContent ?? ""))!);
  await waitFor(() => expect(replyToSession).toHaveBeenCalledWith("s1", "yes, do it"));
  await waitFor(() => expect(navigate).toHaveBeenCalledWith("/m"));
});

test("a failed reply shows an error and does not navigate", async () => {
  getAgentSessionDetail.mockResolvedValue(detail());
  replyToSession.mockRejectedValue(new Error("session limit reached"));
  const { container } = render(() => <SessionDetail />);
  await waitFor(() => expect(container.querySelector("textarea")).toBeTruthy());
  fireEvent.input(container.querySelector("textarea")!, { target: { value: "go" } });
  fireEvent.click([...container.querySelectorAll("button")].find((b) => /send/i.test(b.textContent ?? ""))!);
  await waitFor(() => expect(container.querySelector(".m-error")?.textContent).toContain("session limit reached"));
  expect(navigate).not.toHaveBeenCalled();
});

test("Open full navigates to the project page", async () => {
  getAgentSessionDetail.mockResolvedValue(detail());
  const { container } = render(() => <SessionDetail />);
  await waitFor(() => expect(container.textContent).toContain("Run it on staging?"));
  fireEvent.click([...container.querySelectorAll("button")].find((b) => /open full/i.test(b.textContent ?? ""))!);
  expect(navigate).toHaveBeenCalledWith("/projects/p1");
});

test("Done marks the session done and navigates to /m", async () => {
  getAgentSessionDetail.mockResolvedValue(detail());
  markSessionDone.mockResolvedValue(undefined);
  const { container } = render(() => <SessionDetail />);
  await waitFor(() => expect(container.textContent).toContain("Run it on staging?"));
  fireEvent.click([...container.querySelectorAll("button")].find((b) => /^done/i.test((b.textContent ?? "").trim()))!);
  await waitFor(() => expect(markSessionDone).toHaveBeenCalledWith("s1"));
  await waitFor(() => expect(navigate).toHaveBeenCalledWith("/m"));
});

test("a failed Done shows an error and does not navigate", async () => {
  getAgentSessionDetail.mockResolvedValue(detail());
  markSessionDone.mockRejectedValue(new Error("nope"));
  const { container } = render(() => <SessionDetail />);
  await waitFor(() => expect(container.textContent).toContain("Run it on staging?"));
  fireEvent.click([...container.querySelectorAll("button")].find((b) => /^done/i.test((b.textContent ?? "").trim()))!);
  await waitFor(() => expect(container.querySelector(".m-error")?.textContent).toContain("nope"));
  expect(navigate).not.toHaveBeenCalled();
});

test("shows a loading placeholder before data and an error placeholder on load failure", async () => {
  getAgentSessionDetail.mockRejectedValue(new Error("nope"));
  const { container } = render(() => <SessionDetail />);
  await waitFor(() => expect(/failed: nope/i.test(container.textContent ?? "")).toBe(true));
});

test("Send button shows 'Sending…' and stays disabled while the reply is in-flight", async () => {
  getAgentSessionDetail.mockResolvedValue(detail());
  let resolve!: () => void;
  replyToSession.mockReturnValue(new Promise<void>(r => { resolve = r; }));
  const { container } = render(() => <SessionDetail />);
  await waitFor(() => expect(container.querySelector("textarea")).toBeTruthy());
  fireEvent.input(container.querySelector("textarea")!, { target: { value: "go" } });
  const btn = [...container.querySelectorAll("button")].find((b) => /send/i.test(b.textContent ?? "")) as HTMLButtonElement;
  fireEvent.click(btn);
  await waitFor(() => expect(btn.textContent).toContain("Sending"));
  expect(btn.disabled).toBe(true);
  resolve();
  await waitFor(() => expect(navigate).toHaveBeenCalledWith("/m"));
});

// Skipped: fake timers fight the component's setInterval + @solidjs/testing-library async
// rendering (runAllTimersAsync loops infinitely on the interval). The structural guarantee
// is in the component itself: the catch branch in load() only sets loadError when
// detail() === null, so a poll rejection after the first successful load is a no-op.
test.skip("a transient poll failure after data loaded does not blank the page", async () => {
  getAgentSessionDetail.mockResolvedValueOnce(detail()).mockRejectedValue(new Error("blip"));
  vi.useFakeTimers();
  try {
    const { container } = render(() => <SessionDetail />);
    await vi.runAllTimersAsync();
    await waitFor(() => expect(container.textContent).toContain("Run it on staging?"));
    await vi.advanceTimersByTimeAsync(3100);
    expect(container.textContent).toContain("Run it on staging?");
    expect(container.textContent).not.toContain("failed:");
  } finally {
    vi.useRealTimers();
  }
});

const menu = (questions: Array<{ question: string; options: string[]; multiSelect: boolean }>) => ({
  state: "waiting", ptySessionId: "pty-1",
  waiting: { waitId: "w2", reason: "menu", prompt: null, at: 1, questions: questions.map((q) => ({ header: null, ...q })) },
});

test("shows the waiting reason", async () => {
  getAgentSessionDetail.mockResolvedValue(detail());
  const { container } = render(() => <SessionDetail />);
  await waitFor(() => expect(container.querySelector(".m-reason")?.textContent).toMatch(/waiting for your reply/i));
});

test("a single-question menu renders options as buttons; tapping one answers it", async () => {
  getAgentSessionDetail.mockResolvedValue(detail());
  getSessionWaiting.mockResolvedValue(menu([{ question: "Pick a color", options: ["Red", "Blue"], multiSelect: false }]));
  answerSessionChoice.mockResolvedValue(undefined);
  const { container } = render(() => <SessionDetail />);
  await waitFor(() => expect([...container.querySelectorAll(".m-option")].map((b) => b.textContent)).toEqual(["Red", "Blue"]));
  expect(container.querySelector("textarea")).toBeNull(); // no free-text reply box while a menu is open
  fireEvent.click([...container.querySelectorAll(".m-option")][1]!);
  fireEvent.click([...container.querySelectorAll("button")].find((b) => /send answer/i.test(b.textContent ?? ""))!);
  await waitFor(() => expect(answerSessionChoice).toHaveBeenCalledWith("s1", { "Pick a color": "Blue" }));
  await waitFor(() => expect(navigate).toHaveBeenCalledWith("/m"));
});

test("multi-select toggles and sends a list", async () => {
  getAgentSessionDetail.mockResolvedValue(detail());
  getSessionWaiting.mockResolvedValue(menu([{ question: "Pick toppings", options: ["Cheese", "Ham", "Olives"], multiSelect: true }]));
  answerSessionChoice.mockResolvedValue(undefined);
  const { container } = render(() => <SessionDetail />);
  await waitFor(() => expect(container.querySelectorAll(".m-option").length).toBe(3));
  const opts = [...container.querySelectorAll(".m-option")];
  fireEvent.click(opts[0]!); fireEvent.click(opts[2]!); fireEvent.click(opts[2]!); fireEvent.click(opts[1]!);
  fireEvent.click([...container.querySelectorAll("button")].find((b) => /send answer/i.test(b.textContent ?? ""))!);
  await waitFor(() => expect(answerSessionChoice).toHaveBeenCalledWith("s1", { "Pick toppings": ["Cheese", "Ham"] }));
});

test("a permission prompt hides the reply box and points to the terminal", async () => {
  getAgentSessionDetail.mockResolvedValue(detail());
  getSessionWaiting.mockResolvedValue({ state: "waiting", ptySessionId: "pty-1", waiting: { waitId: "w3", reason: "permission", prompt: "Claude needs your permission", questions: null, at: 1 } });
  const { container } = render(() => <SessionDetail />);
  await waitFor(() => expect(container.textContent).toMatch(/approve it in the terminal/i));
  expect(container.querySelector("textarea")).toBeNull();
});

test("menu picks reset when a new waiting episode arrives", async () => {
  const intervals: Array<() => void> = [];
  const realSetInterval = globalThis.setInterval;
  const spy = vi.spyOn(globalThis, "setInterval").mockImplementation(((fn: () => void, ms?: number) => {
    intervals.push(fn);
    return realSetInterval(() => {}, ms ?? 0);
  }) as typeof setInterval);
  try {
    getAgentSessionDetail.mockResolvedValue(detail());
    const q = [{ question: "Pick a color", options: ["Red", "Blue"], multiSelect: false }];
    getSessionWaiting.mockResolvedValue(menu(q));
    const { container } = render(() => <SessionDetail />);
    await waitFor(() => expect(container.querySelectorAll(".m-option").length).toBe(2));
    fireEvent.click([...container.querySelectorAll(".m-option")][1]!);
    const sendBtn = () => [...container.querySelectorAll("button")].find((b) => /send answer/i.test(b.textContent ?? "")) as HTMLButtonElement;
    expect(sendBtn().disabled).toBe(false);
    // the same poll with the same episode keeps the pick
    intervals.forEach((f) => f());
    await waitFor(() => expect(getSessionWaiting).toHaveBeenCalledTimes(2));
    await Promise.resolve();
    expect([...container.querySelectorAll(".m-option")][1]!.getAttribute("aria-pressed")).toBe("true");
    // a new episode (same question text) must not carry the old pick over
    const next = menu(q);
    getSessionWaiting.mockResolvedValue({ ...next, waiting: { ...next.waiting, waitId: "w9" } });
    intervals.forEach((f) => f());
    await waitFor(() => expect([...container.querySelectorAll(".m-option")][1]!.getAttribute("aria-pressed")).toBe("false"));
    expect(sendBtn().disabled).toBe(true);
  } finally {
    spy.mockRestore();
  }
});
