import { createResource, createSignal, onCleanup } from "solid-js";
import { useNavigate } from "@solidjs/router";
import { fetchLiveSessions, markSessionDone, type LiveSessionRow } from "../api";
import { canOpen, isClosed, isLiveForestSession } from "./session-list";
import { reconciledStorageBy } from "./reconciledStorage";

/** Polls the live sessions list every 3s and owns remove/open for any view of it. */
export function useLiveSessions(limit?: number) {
  const navigate = useNavigate();
  // Reconciled so each 3s poll updates rows in place instead of handing every
  // <For> brand-new objects — a rebuild mid-click swallows the click.
  const [sessions, { refetch }] = createResource(async () => (await fetchLiveSessions(limit)).sessions, {
    storage: reconciledStorageBy<LiveSessionRow[]>("agentSessionId"),
  });

  const interval = setInterval(() => {
    if (!document.hidden) void refetch();
  }, 3000);
  onCleanup(() => clearInterval(interval));

  // Sessions the user just removed, hidden immediately so the row vanishes before
  // the next 3s poll. The server also filters dismissed sessions, so once the poll
  // lands the row stays gone; this set is belt-and-suspenders against the poll lag.
  const [removed, setRemoved] = createSignal<Set<string>>(new Set());
  const rows = () =>
    (sessions.error ? [] : sessions() ?? []).filter(
      // suppress only while still closed — if the session is resumed (server
      // un-dismisses it), it comes back not-closed and reappears on its own.
      (s) => !(removed().has(s.agentSessionId) && isClosed(s)),
    );

  const remove = (s: LiveSessionRow) => {
    setRemoved((prev) => new Set(prev).add(s.agentSessionId));
    void markSessionDone(s.agentSessionId)
      .then(() => refetch())
      .catch(() => {
        // dismissal failed — restore the row so the user can try again
        setRemoved((prev) => {
          const next = new Set(prev);
          next.delete(s.agentSessionId);
          return next;
        });
      });
  };

  const open = (s: LiveSessionRow) => {
    if (!canOpen(s)) return; // inert — nothing to open (esp. a closed Codex chip)
    if (isLiveForestSession(s)) {
      // its terminal is still open — focus it
      navigate(`/projects/${encodeURIComponent(s.projectId!)}?term=${encodeURIComponent(s.ptySessionId!)}`);
      return;
    }
    // closed, or running outside Forest — open it in the session reader so you can
    // inspect the transcript (and confirm it isn't running elsewhere) before resuming.
    navigate(`/projects/${encodeURIComponent(s.projectId!)}?session=${encodeURIComponent(s.agentSessionId)}`);
  };

  return { rows, remove, open };
}
