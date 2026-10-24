import { describe, expect, test } from "bun:test";
import { sanitizeReplyText, menuKeySequence, typingChunks, KEY_ENTER, KEY_RIGHT } from "../src/sessions/keys";
import { parseQuestions } from "../src/sessions/waiting";
import { preToolUseSingle, preToolUseMulti, preToolUseTwoQuestions } from "./fixtures/hook-payloads";

const single = parseQuestions(preToolUseSingle.tool_input);
const multi = parseQuestions(preToolUseMulti.tool_input);
const two = parseQuestions(preToolUseTwoQuestions.tool_input);

describe("sanitizeReplyText", () => {
  test("strips escape sequences and control chars, keeps newlines as LF", () => {
    expect(sanitizeReplyText("yes\x1b[A please\x03")).toBe("yes please");
    expect(sanitizeReplyText("a\r\nb\rc")).toBe("a\nb\nc");
    expect(sanitizeReplyText("\tx\x7f\x9b")).toBe("x");
    expect(sanitizeReplyText("  hi  ")).toBe("hi");
  });
});

describe("menuKeySequence (keys verified against Claude Code v2.1.302)", () => {
  test("single question, single-select: one digit, no review step", () => {
    expect(menuKeySequence(single, { "Pick a color": "Blue" })).toEqual(["2"]);
  });

  test("label match is case-insensitive", () => {
    expect(menuKeySequence(single, { "Pick a color": "red" })).toEqual(["1"]);
  });

  test("single question free text: 'Type something' digit, text, Enter", () => {
    expect(menuKeySequence(single, { "Pick a color": "Purple" })).toEqual(["3", "Purple", KEY_ENTER]);
  });

  test("multi-select: a digit per option, Right to review, Enter to submit", () => {
    expect(menuKeySequence(multi, { "Pick toppings": ["Cheese", "Olives"] })).toEqual(["1", "3", KEY_RIGHT, KEY_ENTER]);
  });

  test("two questions: digit, free text + Enter, then Enter on the review tab", () => {
    expect(menuKeySequence(two, { "Pick a color": "Blue", "Pick a size": "Huge" }))
      .toEqual(["2", "3", "Huge", KEY_ENTER, KEY_ENTER]);
  });

  test("errors", () => {
    expect(() => menuKeySequence([], {})).toThrow(/no menu/);
    expect(() => menuKeySequence(single, {})).toThrow(/missing an answer/);
    expect(() => menuKeySequence(single, { "Pick a color": ["Red", "Blue"] })).toThrow(/exactly one/);
    expect(() => menuKeySequence(multi, { "Pick toppings": ["Anchovy"] })).toThrow(/not an option/);
    expect(() => menuKeySequence(multi, { "Pick toppings": [] })).toThrow(/at least one/);
    for (const t of ["!ls", "/compact", "#note", "  /model"]) {
      expect(() => menuKeySequence(single, { "Pick a color": t })).toThrow(/can't start with/);
    }
  });
});

describe("typingChunks", () => {
  test("cuts text into pieces of at most the given size, in order", () => {
    expect(typingChunks("yes please", 4)).toEqual(["yes ", "plea", "se"]);
    expect(typingChunks("hi", 4)).toEqual(["hi"]);
  });

  test("splits on code points, so an emoji is never cut in half", () => {
    const chunks = typingChunks("ab😀cd", 3);
    expect(chunks).toEqual(["ab😀", "cd"]);
    expect(chunks.join("")).toBe("ab😀cd");
  });
});
