import { For, Index, Show } from "solid-js";
import type { LiveSessionRow } from "../api";
import RelativeTime from "./RelativeTime";
import { agentIcon } from "../lib/agents";
import {
  canOpen, chipTitle, groupSessions, isClosed, originBadge, originOf, sortSessions, statusOf,
  type SessionGroupBy, type SessionSortBy,
} from "../lib/session-list";
import { useLiveSessions } from "../lib/useLiveSessions";
import {
  sessionsGroupBy, setSessionsGroupBy, sessionsPaneOpen, setSessionsPaneOpen,
  sessionsSortBy, setSessionsSortBy,
} from "../lib/preferences";

// Docked left alternative to the bottom SessionBar, for when there are too many
// parallel sessions to scroll through sideways. Collapses to a narrow rail.
export default function SessionsPane() {
  const { rows, remove, open } = useLiveSessions(50);
  const groups = () => groupSessions(sortSessions(rows(), sessionsSortBy()), sessionsGroupBy());
  const anyWaiting = () => rows().some((s) => statusOf(s) === "waiting");

  // the worktree says more than the branch when it isn't the main checkout
  const where = (s: LiveSessionRow) =>
    s.worktreeLabel && s.worktreeLabel !== "main" ? s.worktreeLabel : s.branch;

  return (
    <Show
      when={sessionsPaneOpen()}
      fallback={
        <aside class="sessions-rail">
          <button
            type="button"
            class={`sessions-rail-toggle${anyWaiting() ? " has-waiting" : ""}`}
            title="show sessions"
            aria-expanded="false"
            onclick={() => setSessionsPaneOpen(true)}
          >
            <span class="sessions-rail-label">sessions ›</span>
            <span class="sessions-count">{rows().length}</span>
          </button>
        </aside>
      }
    >
      <aside class="sessions-pane">
        <div class="sessions-pane-head">
          <span class="sessions-pane-title">sessions</span>
          <button type="button" class="info-toggle" title="hide sessions" aria-expanded="true" onclick={() => setSessionsPaneOpen(false)}>
            ‹ hide
          </button>
        </div>
        <div class="sessions-pane-controls">
          <select
            aria-label="group by"
            value={sessionsGroupBy()}
            onchange={(e) => setSessionsGroupBy(e.currentTarget.value as SessionGroupBy)}
          >
            <option value="project">group: project</option>
            <option value="status">group: status</option>
            <option value="origin">group: origin</option>
            <option value="none">group: none</option>
          </select>
          <select
            aria-label="sort by"
            value={sessionsSortBy()}
            onchange={(e) => setSessionsSortBy(e.currentTarget.value as SessionSortBy)}
          >
            <option value="status">sort: status</option>
            <option value="project">sort: project</option>
            <option value="recent">sort: recent</option>
          </select>
        </div>
        <div class="sessions-pane-list">
          <Show when={rows().length > 0} fallback={<div class="sessions-pane-empty">no live sessions</div>}>
            {/* Index, not For: groups are rebuilt each poll, so keying them by
                identity would remount every row; by position the inner For
                still sees the same (reconciled) row objects. */}
            <Index each={groups()}>
              {(g) => (
                <div class="sessions-group">
                  <Show when={g().label}>
                    <div class="sessions-group-head">
                      {g().label}
                      <span class="sessions-group-count">{g().rows.length}</span>
                    </div>
                  </Show>
                  <For each={g().rows}>
                    {(s) => (
                      <div class="sessions-item-wrap">
                        <button
                          type="button"
                          class={`sessions-item sessions-item-${statusOf(s)}${canOpen(s) ? "" : " sessions-item-inert"}`}
                          title={chipTitle(s)}
                          aria-disabled={!canOpen(s)}
                          onClick={() => open(s)}
                        >
                          <span class="sessions-item-top">
                            <span class={`session-chip-dot session-chip-dot-${isClosed(s) ? "closed" : s.state}`} />
                            <span class="session-chip-agent" aria-hidden="true">{agentIcon(s.agent)}</span>
                            <Show when={s.profile && s.profile !== "default"}>
                              <span class="session-profile-badge">{s.profile}</span>
                            </Show>
                            <Show when={originBadge(s)}>
                              {(badge) => (
                                <span class={`session-origin-badge session-origin-${originOf(s)}`}>{badge()}</span>
                              )}
                            </Show>
                            <Show when={sessionsGroupBy() !== "project"}>
                              <span class="session-chip-project">{s.projectName ?? "unassigned"}</span>
                            </Show>
                            <span class="sessions-item-where">{where(s)}</span>
                            <span class="session-chip-time"><RelativeTime ms={s.lastEventAt} /></span>
                          </span>
                          {/* no prompt yet — the short id at least tells otherwise-identical rows apart */}
                          <Show
                            when={s.lastUserMsg}
                            fallback={<span class="sessions-item-msg sessions-item-msg-id">{s.agentSessionId.slice(0, 8)}</span>}
                          >
                            <span class="sessions-item-msg">{s.lastUserMsg}</span>
                          </Show>
                        </button>
                        <Show when={isClosed(s)}>
                          <button
                            type="button"
                            class="sessions-item-remove"
                            title="Remove session"
                            aria-label="Remove session"
                            onClick={() => remove(s)}
                          >
                            ×
                          </button>
                        </Show>
                      </div>
                    )}
                  </For>
                </div>
              )}
            </Index>
          </Show>
        </div>
      </aside>
    </Show>
  );
}
