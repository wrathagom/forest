import { For, Show, createResource, createMemo, createSignal, onCleanup } from "solid-js";
import { getAgentSessionDetail, type AgentSessionDetail } from "../api";
import MessageBlocks from "./MessageBlocks";
import SessionSummary from "./SessionSummary";
import { parseMessageContent } from "../lib/transcript";

export type ResumeKind = "default" | "in-main" | "recreate-worktree";

type Compaction = {
  timestamp: number;
  trigger: string | null;
  preTokens: number | null;
  postTokens: number | null;
  summary: string | null;
};

function parsePayload(payload: string | null): Record<string, unknown> {
  if (!payload) return {};
  try {
    const v = JSON.parse(payload);
    return v && typeof v === "object" ? v : {};
  } catch {
    return {};
  }
}

/**
 * Pair each `compacted` event with the `compact_summary` that follows it (Claude
 * Code writes the boundary marker, then the summary line, back to back).
 */
export function compactionsFrom(events: AgentSessionDetail["events"]): Compaction[] {
  const out: Compaction[] = [];
  for (const e of events) {
    const p = parsePayload(e.payload);
    if (e.kind === "compacted") {
      out.push({
        timestamp: e.timestamp,
        trigger: typeof p.trigger === "string" ? p.trigger : null,
        preTokens: typeof p.preTokens === "number" ? p.preTokens : null,
        postTokens: typeof p.postTokens === "number" ? p.postTokens : null,
        summary: null,
      });
    } else if (e.kind === "compact_summary" && typeof p.summary === "string") {
      const last = out[out.length - 1];
      if (last && last.summary === null) last.summary = p.summary;
      else out.push({ timestamp: e.timestamp, trigger: null, preTokens: null, postTokens: null, summary: p.summary });
    }
  }
  return out;
}

function kTokens(n: number): string {
  return n >= 1000 ? `${Math.round(n / 1000)}k` : String(n);
}

function compactionLabel(c: Compaction): string {
  const parts = ["context compacted"];
  if (c.trigger) parts.push(c.trigger);
  if (c.preTokens !== null && c.postTokens !== null) {
    parts.push(`${kTokens(c.preTokens)} → ${kTokens(c.postTokens)} tokens`);
  }
  return parts.join(" · ");
}

/** Must stay in step with the msg-flash animation duration in styles.css. */
const FLASH_MS = 1200;

function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

export default function SessionTranscript(props: {
  sessionId: string;
  onResume: (kind: ResumeKind, detail: AgentSessionDetail) => void;
}) {
  const [data] = createResource(() => props.sessionId, getAgentSessionDetail);

  const [resumeOpen, setResumeOpen] = createSignal(false);

  let bodyRef: HTMLOListElement | undefined;
  let flashEl: HTMLElement | undefined;
  let flashTimer: ReturnType<typeof setTimeout> | undefined;

  // The digest only ever includes messages that render, so a miss here means the
  // message was filtered out after the summary was made — do nothing rather than
  // scroll somewhere arbitrary.
  function jumpTo(uuid: string): void {
    // uuids are hex + dashes, so a plain attribute selector is safe here — and
    // CSS.escape is not guaranteed present under jsdom in the test environment.
    if (!/^[A-Za-z0-9-]+$/.test(uuid)) return;
    const el = bodyRef?.querySelector<HTMLElement>(`[data-msg-uuid="${uuid}"]`);
    if (!el) return;

    el.scrollIntoView({ behavior: prefersReducedMotion() ? "auto" : "smooth", block: "center" });

    // Send focus to the destination as well, so keyboard and screen-reader users
    // land there too and Tab continues from the message, not from the chip.
    el.setAttribute("tabindex", "-1");
    el.focus({ preventScroll: true });

    // Re-adding a class the element already carries animates nothing, so restart
    // the flash explicitly — and give this click its own removal deadline rather
    // than letting an earlier one cut it short.
    if (flashTimer !== undefined) clearTimeout(flashTimer);
    if (flashEl && flashEl !== el) flashEl.classList.remove("msg-flash");
    el.classList.remove("msg-flash");
    void el.offsetWidth; // force reflow so the animation replays
    el.classList.add("msg-flash");
    flashEl = el;
    flashTimer = setTimeout(() => {
      el.classList.remove("msg-flash");
      flashEl = undefined;
      flashTimer = undefined;
    }, FLASH_MS);
  }

  onCleanup(() => {
    if (flashTimer !== undefined) clearTimeout(flashTimer);
  });

  const totals = createMemo(() => {
    const d = data();
    if (!d) return { tokens: 0, toolCalls: 0, models: [] as string[] };
    const tokens = d.messages.reduce(
      (acc, m) => acc + (m.input_tokens ?? 0) + (m.output_tokens ?? 0),
      0,
    );
    const models = Array.from(new Set(d.messages.map((m) => m.model).filter((m): m is string => !!m)));
    return { tokens, toolCalls: d.toolCalls.length, models };
  });

  // Drop messages that parse to zero displayable blocks (housekeeping lines like
  // permission-mode / file-history-snapshot, or summary/compact records).
  const visibleMessages = createMemo(() => {
    const d = data();
    if (!d) return [];
    return d.messages
      .map((m) => ({ msg: m, blocks: parseMessageContent(m.content) }))
      .filter(({ blocks }) => blocks.length > 0);
  });

  // Messages with compaction dividers spliced in at their timestamps.
  const timeline = createMemo(() => {
    const d = data();
    if (!d) return [];
    const pending = compactionsFrom(d.events);
    const items: Array<
      | { kind: "msg"; msg: AgentSessionDetail["messages"][number]; blocks: ReturnType<typeof parseMessageContent> }
      | { kind: "compaction"; compaction: Compaction }
    > = [];
    for (const v of visibleMessages()) {
      while (pending.length > 0 && pending[0]!.timestamp <= v.msg.timestamp) {
        items.push({ kind: "compaction", compaction: pending.shift()! });
      }
      items.push({ kind: "msg", ...v });
    }
    for (const c of pending) items.push({ kind: "compaction", compaction: c });
    return items;
  });

  return (
    <Show when={data()} fallback={<div class="muted" style={{ padding: "1rem" }}>loading transcript…</div>}>
      {(d) => (
        <div class="session-transcript">
          <header class="session-transcript-head">
            <For each={totals().models}>
              {(m) => <span class="model-badge">{m}</span>}
            </For>
            <span class="muted">{totals().tokens} tokens</span>
            <span class="muted">{totals().toolCalls} tool calls</span>
            <Show
              when={d().session.cwd_exists === 1}
              fallback={
                <>
                  <button onclick={() => setResumeOpen(true)}>Resume (worktree gone)</button>
                  <Show when={resumeOpen()}>
                    <div class="resume-modal">
                      <button onclick={() => { setResumeOpen(false); props.onResume("in-main", d()); }}>
                        Resume in main
                      </button>
                      <Show when={d().session.branch}>
                        <button
                          onclick={() => { setResumeOpen(false); props.onResume("recreate-worktree", d()); }}
                        >
                          Recreate worktree from {d().session.branch}
                        </button>
                      </Show>
                      <button onclick={() => setResumeOpen(false)}>Cancel</button>
                    </div>
                  </Show>
                </>
              }
            >
              <button onclick={() => props.onResume("default", d())}>Resume</button>
            </Show>
          </header>
          <SessionSummary
            sessionId={props.sessionId}
            title={d().session.title ?? null}
            isLive={false}
            onJump={jumpTo}
          />
          <ol class="session-transcript-body" ref={bodyRef}>
            <For each={timeline()}>
              {(item) =>
                item.kind === "compaction" ? (
                  <li class="msg-compaction">
                    <Show
                      when={item.compaction.summary}
                      fallback={<span class="msg-compaction-label">{compactionLabel(item.compaction)}</span>}
                    >
                      {(summary) => (
                        <details>
                          <summary class="msg-compaction-label">{compactionLabel(item.compaction)}</summary>
                          <pre class="msg-content">{summary()}</pre>
                        </details>
                      )}
                    </Show>
                  </li>
                ) : (
                  <li class={`msg msg-${item.msg.role}`} data-msg-uuid={item.msg.uuid ?? undefined}>
                    <span class="muted msg-role">{item.msg.role}</span>
                    <MessageBlocks blocks={item.blocks} />
                  </li>
                )
              }
            </For>
          </ol>
        </div>
      )}
    </Show>
  );
}
