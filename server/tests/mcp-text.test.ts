import { describe, expect, test } from "bun:test";
import { messageText, capText, fitMessages } from "../src/mcp/text";

describe("messageText", () => {
  test("full JSONL record with string content", () => {
    expect(messageText(JSON.stringify({ type: "user", message: { role: "user", content: "hi" } }))).toBe("hi");
  });
  test("record with blocks: text joined, tool_use summarized, tool_result dropped", () => {
    const rec = { message: { content: [
      { type: "text", text: "Looking." },
      { type: "tool_use", name: "Bash", input: { command: "ls" } },
      { type: "tool_result", content: "secret" },
      { type: "text", text: "Done." },
    ] } };
    expect(messageText(JSON.stringify(rec))).toBe("Looking.\n[tool: Bash]\nDone.");
  });
  test("plain text and junk", () => {
    expect(messageText("just text")).toBe("just text");
    expect(messageText("")).toBe("");
  });
});

describe("caps", () => {
  test("capText truncates with a note", () => {
    expect(capText("abcdef", 3)).toBe("abc\n…[truncated 3 chars]");
    expect(capText("abc", 3)).toBe("abc");
  });
  test("fitMessages drops oldest until under the budget", () => {
    const msgs = [{ text: "a".repeat(10) }, { text: "b".repeat(10) }, { text: "c".repeat(10) }];
    expect(fitMessages(msgs, 25).map((m) => m.text[0])).toEqual(["b", "c"]);
  });
});
