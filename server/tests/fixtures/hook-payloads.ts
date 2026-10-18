// Real Claude Code v2.1.302 hook payloads captured from a PTY on 2026-10-17
// (see the MCP plan's "Spike results"), trimmed to the fields Forest reads.
// Paths are scrubbed; ids are as captured.

export const SID = "5ea06b89-14be-4d89-a6e1-eac5674aae89";
const base = { session_id: SID, cwd: "/tmp/proj", transcript_path: `/tmp/${SID}.jsonl` };

export const preToolUseSingle = {
  ...base,
  prompt_id: "cee4d313-3468-4445-b882-a6c2344739d1",
  hook_event_name: "PreToolUse",
  tool_name: "AskUserQuestion",
  tool_use_id: "toolu_01RDwgwuwk8Kv3XM6hGBx3k2",
  tool_input: {
    questions: [{
      question: "Pick a color", header: "Color",
      options: [{ label: "Red", description: "Red" }, { label: "Blue", description: "Blue" }],
      multiSelect: false,
    }],
  },
};

export const preToolUseMulti = {
  ...base,
  prompt_id: "7a1f0c2e-0d4e-4b51-9c55-0f3c1a9e2b10",
  hook_event_name: "PreToolUse",
  tool_name: "AskUserQuestion",
  tool_use_id: "toolu_multi_toppings",
  tool_input: {
    questions: [{
      question: "Pick toppings", header: "Toppings",
      options: [
        { label: "Cheese", description: "Cheese" },
        { label: "Ham", description: "Ham" },
        { label: "Olives", description: "Olives" },
      ],
      multiSelect: true,
    }],
  },
};

export const preToolUseTwoQuestions = {
  ...base,
  prompt_id: "fecc80ce-70a7-4eb6-81bc-f49800c2d547",
  hook_event_name: "PreToolUse",
  tool_name: "AskUserQuestion",
  tool_use_id: "toolu_two_questions",
  tool_input: {
    questions: [
      { question: "Pick a color", header: "Color", options: [{ label: "Red", description: "Red" }, { label: "Blue", description: "Blue" }], multiSelect: false },
      { question: "Pick a size", header: "Size", options: [{ label: "Small", description: "Small" }, { label: "Large", description: "Large" }], multiSelect: false },
    ],
  },
};

export const postToolUseAnswered = {
  ...base,
  prompt_id: preToolUseSingle.prompt_id,
  hook_event_name: "PostToolUse",
  tool_name: "AskUserQuestion",
  tool_use_id: preToolUseSingle.tool_use_id,
  tool_response: { answers: { "Pick a color": "Blue" } },
};

/** Fires ~10s after a menu opens and is left unanswered. It is NOT a permission prompt. */
export const notificationMenuOpen = {
  ...base,
  prompt_id: preToolUseSingle.prompt_id,
  hook_event_name: "Notification",
  message: "Claude needs your permission",
  notification_type: "permission_prompt",
};

export const stopIdle = {
  ...base,
  prompt_id: "90d30502-ba3c-4bff-94e0-e7bb3cb5ed43",
  hook_event_name: "Stop",
  stop_hook_active: false,
  last_assistant_message: "Should I migrate the existing rows or start fresh?",
};

export const notificationIdle = {
  ...base,
  prompt_id: stopIdle.prompt_id,
  hook_event_name: "Notification",
  message: "Claude is waiting for your input",
  notification_type: "idle_prompt",
};
