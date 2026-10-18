/**
 * Why a Claude session is waiting on a human, derived from hook payloads.
 *
 * Forest's live state only knows `waiting`; this adds the reason — an idle
 * prompt, an open AskUserQuestion menu (with its options), or a permission
 * prompt — so mobile and the MCP can offer the right kind of answer.
 *
 * Each waiting episode has a `waitId` built from the hook's `prompt_id` (or the
 * menu's `tool_use_id`) plus the reason, so it is stable across Forest restarts.
 */

export type WaitReason = "idle" | "menu" | "permission" | "other";

export type MenuQuestion = {
  question: string;
  header: string | null;
  options: string[];
  multiSelect: boolean;
};

export type WaitInfo = {
  waitId: string;
  reason: WaitReason;
  prompt: string | null;
  questions: MenuQuestion[] | null;
  at: number;
};

/** The hook-body fields this module reads. Everything is optional: payloads vary by event. */
export type HookPayload = {
  session_id?: string;
  prompt_id?: string;
  tool_name?: string;
  tool_use_id?: string;
  tool_input?: unknown;
  notification_type?: string;
  message?: string;
  last_assistant_message?: string;
};

// Notification types that mean "blocked on you". Others (auth_success,
// agent_completed, quota_*, elicitation_complete, …) are ignored.
const NOTIFICATION_REASONS: Record<string, WaitReason> = {
  idle_prompt: "idle",
  permission_prompt: "permission",
  elicitation_dialog: "other",
  elicitation_url_dialog: "other",
  agent_needs_input: "other",
};

export function parseQuestions(toolInput: unknown): MenuQuestion[] {
  const raw = (toolInput as { questions?: unknown } | null | undefined)?.questions;
  if (!Array.isArray(raw)) return [];
  const out: MenuQuestion[] = [];
  for (const q of raw) {
    if (!q || typeof q !== "object") continue;
    const { question, header, options, multiSelect } = q as Record<string, unknown>;
    if (typeof question !== "string" || !Array.isArray(options)) continue;
    const labels = options
      .map((o) => (o && typeof o === "object" ? (o as { label?: unknown }).label : o))
      .filter((l): l is string => typeof l === "string");
    out.push({
      question,
      header: typeof header === "string" ? header : null,
      options: labels,
      multiSelect: multiSelect === true,
    });
  }
  return out;
}

export type WaitingDeps = {
  /** Called once per new waiting episode. Must not throw into ingest. */
  onWait?: (sessionId: string, info: WaitInfo) => void;
};

export class WaitingTracker {
  private readonly current = new Map<string, WaitInfo>();

  constructor(private readonly deps: WaitingDeps = {}) {}

  get(sessionId: string): WaitInfo | null {
    return this.current.get(sessionId) ?? null;
  }

  clear(sessionId: string): void {
    this.current.delete(sessionId);
  }

  /** `event` is the lowercased hook name the shim sends (stop, notification, pretooluse, …). */
  apply(event: string, p: HookPayload, at: number = Date.now()): void {
    const sid = p.session_id;
    if (!sid) return;
    switch (event) {
      case "pretooluse":
        if (p.tool_name === "AskUserQuestion") {
          this.set(sid, { reason: "menu", key: p.tool_use_id, prompt: null, questions: parseQuestions(p.tool_input) }, at);
        } else {
          this.clear(sid); // a Task subagent etc. — the agent is working
        }
        return;
      case "notification": {
        const reason = NOTIFICATION_REASONS[p.notification_type ?? ""];
        if (!reason) return;
        // An open AskUserQuestion menu fires `permission_prompt` after ~10s. It is still a menu.
        if (this.current.get(sid)?.reason === "menu") return;
        this.set(sid, { reason, key: p.prompt_id, prompt: p.message ?? null, questions: null }, at);
        return;
      }
      case "stop":
        this.set(sid, { reason: "idle", key: p.prompt_id, prompt: p.last_assistant_message ?? null, questions: null }, at);
        return;
      case "posttooluse":
      case "userpromptsubmit":
      case "sessionstart":
      case "sessionend":
        this.clear(sid);
        return;
      default:
        return;
    }
  }

  private set(
    sid: string,
    next: { reason: WaitReason; key: string | undefined; prompt: string | null; questions: MenuQuestion[] | null },
    at: number,
  ): void {
    const waitId = `${sid}:${next.key ?? at}:${next.reason}`;
    const prev = this.current.get(sid);
    if (prev?.waitId === waitId) {
      // Same episode re-reported (Stop, then Notification idle_prompt): keep the richer prompt.
      this.current.set(sid, { ...prev, prompt: prev.prompt ?? next.prompt });
      return;
    }
    const info: WaitInfo = { waitId, reason: next.reason, prompt: next.prompt, questions: next.questions, at };
    this.current.set(sid, info);
    try {
      this.deps.onWait?.(sid, info);
    } catch {
      /* an observer must never break hook ingest */
    }
  }
}
