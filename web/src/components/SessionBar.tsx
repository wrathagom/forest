import { For, Show } from "solid-js";
import RelativeTime from "./RelativeTime";
import { agentIcon } from "../lib/agents";
import { canOpen, chipTitle, isClosed } from "../lib/session-list";
import { useLiveSessions } from "../lib/useLiveSessions";

export default function SessionBar() {
  const { rows, remove, open } = useLiveSessions();

  return (
    <Show when={rows().length > 0}>
      <div class="session-bar">
        <For each={rows()}>
          {(s) => (
            <div class="session-chip-wrap">
              <button
                type="button"
                class={`session-chip session-chip-${s.state}${canOpen(s) ? "" : " session-chip-inert"}`}
                title={chipTitle(s)}
                aria-disabled={!canOpen(s)}
                onClick={() => open(s)}
              >
                <span class={`session-chip-dot session-chip-dot-${isClosed(s) ? "closed" : s.state}`} />
                <span class="session-chip-agent" aria-hidden="true">{agentIcon(s.agent)}</span>
                <Show when={s.profile && s.profile !== "default"}>
                  <span class="session-profile-badge">{s.profile}</span>
                </Show>
                <span class="session-chip-project">{s.projectName ?? "unassigned"}</span>
                <span class="session-chip-time"><RelativeTime ms={s.lastEventAt} /></span>
              </button>
              <Show when={isClosed(s)}>
                <button
                  type="button"
                  class="session-chip-remove"
                  title="Remove session from bar"
                  aria-label="Remove session from bar"
                  onClick={() => remove(s)}
                >
                  ×
                </button>
              </Show>
            </div>
          )}
        </For>
      </div>
    </Show>
  );
}
