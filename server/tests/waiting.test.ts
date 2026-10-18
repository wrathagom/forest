import { describe, expect, test } from "bun:test";
import { WaitingTracker, parseQuestions, type WaitInfo } from "../src/sessions/waiting";
import {
  SID, preToolUseSingle, preToolUseTwoQuestions, postToolUseAnswered,
  notificationMenuOpen, stopIdle, notificationIdle,
} from "./fixtures/hook-payloads";

function tracker() {
  const fired: Array<{ sid: string; info: WaitInfo }> = [];
  const t = new WaitingTracker({ onWait: (sid, info) => fired.push({ sid, info }) });
  return { t, fired };
}

describe("parseQuestions", () => {
  test("extracts question, header, option labels, multiSelect", () => {
    expect(parseQuestions(preToolUseTwoQuestions.tool_input)).toEqual([
      { question: "Pick a color", header: "Color", options: ["Red", "Blue"], multiSelect: false },
      { question: "Pick a size", header: "Size", options: ["Small", "Large"], multiSelect: false },
    ]);
  });

  test("tolerates junk", () => {
    expect(parseQuestions(null)).toEqual([]);
    expect(parseQuestions({ questions: [{ nope: 1 }, "x"] })).toEqual([]);
  });
});

describe("WaitingTracker", () => {
  test("Stop → idle with last_assistant_message as the prompt", () => {
    const { t, fired } = tracker();
    t.apply("stop", stopIdle, 100);
    const w = t.get(SID)!;
    expect(w.reason).toBe("idle");
    expect(w.prompt).toBe("Should I migrate the existing rows or start fresh?");
    expect(w.waitId).toBe(`${SID}:${stopIdle.prompt_id}:idle`);
    expect(fired).toHaveLength(1);
  });

  test("Notification idle_prompt for the same turn is the same episode and keeps the Stop prompt", () => {
    const { t, fired } = tracker();
    t.apply("stop", stopIdle, 100);
    t.apply("notification", notificationIdle, 200);
    expect(fired).toHaveLength(1);
    expect(t.get(SID)!.prompt).toBe("Should I migrate the existing rows or start fresh?");
  });

  test("Notification idle_prompt then Stop for the same turn is still one episode", () => {
    const { t, fired } = tracker();
    t.apply("notification", notificationIdle, 100);
    t.apply("stop", stopIdle, 200);
    expect(fired).toHaveLength(1);
    expect(t.get(SID)!.prompt).toBe("Should I migrate the existing rows or start fresh?");
  });

  test("PreToolUse AskUserQuestion → menu with questions", () => {
    const { t, fired } = tracker();
    t.apply("pretooluse", preToolUseSingle, 100);
    const w = t.get(SID)!;
    expect(w.reason).toBe("menu");
    expect(w.questions).toEqual([{ question: "Pick a color", header: "Color", options: ["Red", "Blue"], multiSelect: false }]);
    expect(w.waitId).toBe(`${SID}:${preToolUseSingle.tool_use_id}:menu`);
    expect(fired).toHaveLength(1);
  });

  test("the delayed permission_prompt Notification does not downgrade an open menu", () => {
    const { t, fired } = tracker();
    t.apply("pretooluse", preToolUseSingle, 100);
    t.apply("notification", notificationMenuOpen, 10_100);
    expect(t.get(SID)!.reason).toBe("menu");
    expect(fired).toHaveLength(1);
  });

  test("permission_prompt with no menu open → permission", () => {
    const { t } = tracker();
    t.apply("notification", notificationMenuOpen, 100);
    expect(t.get(SID)!.reason).toBe("permission");
    expect(t.get(SID)!.prompt).toBe("Claude needs your permission");
  });

  test("PostToolUse / UserPromptSubmit / SessionStart / SessionEnd clear", () => {
    for (const ev of ["posttooluse", "userpromptsubmit", "sessionstart", "sessionend"]) {
      const { t } = tracker();
      t.apply("pretooluse", preToolUseSingle, 100);
      t.apply(ev, postToolUseAnswered, 200);
      expect(t.get(SID)).toBeNull();
    }
  });

  test("a non-AskUserQuestion PreToolUse (Task) clears", () => {
    const { t } = tracker();
    t.apply("stop", stopIdle, 100);
    t.apply("pretooluse", { ...preToolUseSingle, tool_name: "Task" }, 200);
    expect(t.get(SID)).toBeNull();
  });

  test("notification types that aren't waiting-on-you are ignored", () => {
    const { t, fired } = tracker();
    t.apply("notification", { ...notificationIdle, notification_type: "auth_success" }, 100);
    expect(t.get(SID)).toBeNull();
    expect(fired).toHaveLength(0);
  });

  test("a new turn after an answered menu is a new episode", () => {
    const { t, fired } = tracker();
    t.apply("pretooluse", preToolUseSingle, 100);
    t.apply("posttooluse", postToolUseAnswered, 200);
    t.apply("stop", { ...stopIdle, prompt_id: preToolUseSingle.prompt_id }, 300);
    expect(fired.map((f) => f.info.reason)).toEqual(["menu", "idle"]);
  });

  test("a second permission prompt in the same turn is a new episode with a new waitId", () => {
    const { t, fired } = tracker();
    t.apply("notification", notificationMenuOpen, 100);
    t.apply("posttooluse", postToolUseAnswered, 200);
    t.apply("notification", notificationMenuOpen, 300);
    expect(fired).toHaveLength(2);
    expect(fired[0]!.info.waitId).not.toBe(fired[1]!.info.waitId);
  });

  test("a permission prompt re-reported within the same episode still dedupes", () => {
    const { t, fired } = tracker();
    t.apply("notification", notificationMenuOpen, 100);
    t.apply("notification", notificationMenuOpen, 200);
    expect(fired).toHaveLength(1);
  });

  test("SessionStart marks the session starting until any other event", () => {
    const t = new WaitingTracker({ now: () => 150 });
    expect(t.isStarting(SID)).toBe(false);
    t.apply("sessionstart", { session_id: SID }, 100);
    expect(t.isStarting(SID)).toBe(true);
    expect(t.get(SID)).toBeNull();
    t.apply("userpromptsubmit", { session_id: SID }, 200);
    expect(t.isStarting(SID)).toBe(false);
  });

  test("starting expires 10s after SessionStart: a bare claude tab waits on a human with no further hooks", () => {
    let now = 1_000;
    const t = new WaitingTracker({ now: () => now });
    t.apply("sessionstart", { session_id: SID }, 1_000);
    now = 1_000 + 9_999;
    expect(t.isStarting(SID)).toBe(true);
    now = 1_000 + 10_000;
    expect(t.isStarting(SID)).toBe(false);
  });

  test("payload without session_id is ignored; an observer that throws doesn't break apply", () => {
    const t = new WaitingTracker({ onWait: () => { throw new Error("boom"); } });
    t.apply("stop", { ...stopIdle, session_id: undefined }, 1);
    expect(t.get(SID)).toBeNull();
    expect(() => t.apply("stop", stopIdle, 2)).not.toThrow();
    expect(t.get(SID)!.reason).toBe("idle");
  });
});
