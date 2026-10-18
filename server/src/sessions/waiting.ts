/**
 * Why a Claude session is waiting on a human, derived from hook payloads.
 *
 * Forest's live state only knows `waiting`; this adds the reason — an idle
 * prompt, an open AskUserQuestion menu (with its options), or a permission
 * prompt — so mobile and the MCP can offer the right kind of answer.
 *
 * Each waiting episode has a `waitId` built from the hook's `prompt_id` (or the
 * menu's `tool_use_id`) plus the reason, so it is stable across Forest restarts.
 * `prompt_id` is constant for a whole user turn, so Notification episodes also
 * carry a per-turn counter: two permission prompts in one turn get two waitIds.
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
  /** Clock for the starting window; defaults to Date.now. */
  now?: () => number;
};

/** How long after SessionStart a session counts as starting. A bare `claude` tab
 *  sends SessionStart then nothing until someone types, so this must expire. */
export const STARTING_WINDOW_MS = 10_000;

export class WaitingTracker {
  private readonly current = new Map<string, WaitInfo>();
  /** The prompt_id the current episode came from, to tell a re-report from a new episode. */
  private readonly currentPromptId = new Map<string, string | undefined>();
  /** Notification episodes seen per session per prompt_id. Dropped on SessionEnd. */
  private readonly notificationCounts = new Map<string, Map<string, number>>();
  /** SessionStart time for sessions that haven't sent another event yet. */
  private readonly starting = new Map<string, number>();

  constructor(private readonly deps: WaitingDeps = {}) {}

  get(sessionId: string): WaitInfo | null {
    return this.current.get(sessionId) ?? null;
  }

  /** True between SessionStart and the session's next hook (at most STARTING_WINDOW_MS): typing now would race startup. */
  isStarting(sessionId: string): boolean {
    const at = this.starting.get(sessionId);
    return at !== undefined && (this.deps.now ?? Date.now)() - at < STARTING_WINDOW_MS;
  }

  clear(sessionId: string): void {
    this.current.delete(sessionId);
    this.currentPromptId.delete(sessionId);
  }

  /** `event` is the lowercased hook name the shim sends (stop, notification, pretooluse, …). */
  apply(event: string, p: HookPayload, at: number = Date.now()): void {
    const sid = p.session_id;
    if (!sid) return;
    if (event !== "sessionstart") this.starting.delete(sid);
    switch (event) {
      case "pretooluse":
        if (p.tool_name === "AskUserQuestion") {
          this.set(sid, { reason: "menu", key: p.tool_use_id, promptId: p.prompt_id, prompt: null, questions: parseQuestions(p.tool_input) }, at);
        } else {
          this.clear(sid); // a Task subagent etc. — the agent is working
        }
        return;
      case "notification": {
        const reason = NOTIFICATION_REASONS[p.notification_type ?? ""];
        if (!reason) return;
        // An open AskUserQuestion menu fires `permission_prompt` after ~10s. It is still a menu.
        const prev = this.current.get(sid);
        if (prev?.reason === "menu") return;
        const pid = p.prompt_id;
        if (pid && prev?.reason === reason && this.currentPromptId.get(sid) === pid) {
          // Same episode re-reported (Stop, then Notification idle_prompt): keep the richer prompt.
          this.current.set(sid, { ...prev, prompt: prev.prompt ?? p.message ?? null });
          return;
        }
        let key: string | undefined;
        if (pid) {
          const counts = this.notificationCounts.get(sid) ?? new Map<string, number>();
          const n = (counts.get(pid) ?? 0) + 1;
          counts.set(pid, n);
          this.notificationCounts.set(sid, counts);
          key = `${pid}:${n}`;
        }
        this.set(sid, { reason, key, promptId: pid, prompt: p.message ?? null, questions: null }, at);
        return;
      }
      case "stop": {
        const prev = this.current.get(sid);
        if (p.prompt_id && prev?.reason === "idle" && this.currentPromptId.get(sid) === p.prompt_id) {
          // idle_prompt arrived first for this turn: same episode, take Stop's richer prompt.
          this.current.set(sid, { ...prev, prompt: p.last_assistant_message ?? prev.prompt });
          return;
        }
        this.set(sid, { reason: "idle", key: p.prompt_id, promptId: p.prompt_id, prompt: p.last_assistant_message ?? null, questions: null }, at);
        return;
      }
      case "sessionstart":
        this.clear(sid);
        this.starting.set(sid, at);
        return;
      case "sessionend":
        this.clear(sid);
        this.notificationCounts.delete(sid);
        return;
      case "posttooluse":
      case "userpromptsubmit":
        this.clear(sid);
        return;
      default:
        return;
    }
  }

  private set(
    sid: string,
    next: {
      reason: WaitReason; key: string | undefined; promptId: string | undefined;
      prompt: string | null; questions: MenuQuestion[] | null;
    },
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
    this.currentPromptId.set(sid, next.promptId);
    try {
      this.deps.onWait?.(sid, info);
    } catch {
      /* an observer must never break hook ingest */
    }
  }
}
