# Sessions side pane — design

## Problem

The session bar is a single horizontal strip at the bottom of the app. With many
parallel agent sessions it overflows and has to be scrolled sideways, and the
live endpoint caps it at 10 sessions anyway. There is also no way to see at a
glance where a session came from (a Forest terminal, the MCP server, mobile, or
started outside Forest).

## Goals

- A setting to move the session list from the bottom bar to a docked left pane.
- In the pane: group by project / status / origin / none, sort by project /
  status / recent.
- Show each session's origin (Forest terminal, MCP, mobile, external).
- The bottom bar keeps working exactly as today when selected (the default).

## Non-goals

- Running both views at once.
- New server-side origin tracking — `launchedVia` + `ptySessionId` already
  cover it.
- Changing what clicking a session does.

## Design

### 1. Preferences

In `web/src/lib/preferences.ts` (all `persistedSignal`, client-side):

- `sessionsLocation: "bottom" | "left"` — default `"bottom"`.
- `sessionsPaneOpen: boolean` — default `true`.
- `sessionsGroupBy: "project" | "status" | "origin" | "none"` — default `"project"`.
- `sessionsSortBy: "project" | "status" | "recent"` — default `"status"`.

`sessionsLocation` gets a control in Settings → Appearance. Group/sort are set
from the pane itself.

### 2. Shared data layer

- `useLiveSessions(limit)` (new, `web/src/lib/useLiveSessions.ts`): owns the
  3 s poll, optimistic remove (`markSessionDone` + rollback), and
  `openSession(s)` navigation — lifted verbatim from `SessionBar.tsx`. Both
  views use it.
- `web/src/lib/session-list.ts` (pure, tested):
  - `canOpen`, `isClosed`, `isLiveForestSession`, `chipTitle` (moved from
    `SessionBar.tsx`).
  - `originOf(s)`: `launchedVia` `"mcp"` → `mcp`, `"mobile"` → `mobile`;
    else `ptySessionId` set → `forest`; else `external`.
  - `statusOf(s)`: `closed` if `endedAt !== null`, else `s.state`
    (`waiting` / `working` / `stale`). Rank: waiting, working, stale, closed.
  - `sortSessions(rows, by)`: project → by project name (unassigned last);
    status → by status rank; recent → by `lastEventAt` desc. Recent is the
    tie-breaker for every mode.
  - `groupSessions(rows, by)`: returns ordered `{ key, label, rows }[]`.
    Group order: project alphabetical (unassigned last), status by rank,
    origin forest / mcp / mobile / external; `none` → a single group with no
    header. Rows inside a group keep the sort order.

### 3. Left pane — `web/src/components/SessionsPane.tsx`

- `App.tsx` layout becomes header → `.app-body` row (`SessionsPane` when
  location is left, then `main`) → `SessionBar` when location is bottom.
- Collapsed: a narrow rail with a vertical `sessions ›` button and a count
  badge, accented when any session is waiting.
- Expanded (fixed width ~280px, scrolls vertically): header with `‹ hide`,
  group select, sort select; group headers show label + count; rows show
  status dot, agent icon, profile badge (non-default), origin badge
  (`mcp` / `mobile` / `ext`; none for Forest terminals), project name (hidden
  when grouping by project), branch/worktree, a one-line last-prompt snippet,
  relative time, and `×` on closed sessions. Inert rows (`!canOpen`) are
  styled like inert chips. Row tooltip reuses `chipTitle`.
- Rendered on all non-bare routes, same as the bar today. Unlike the bar, it
  stays visible with zero sessions (rail shows count 0, expanded pane shows
  "no live sessions") so the toggle doesn't jump in and out of the layout.

### 4. Server

- `GET /api/agent-sessions/live?limit=N`: default 10, clamped to 1..50.
  Over-fetch stays `limit * 2` before filtering dismissals.
- `LiveEntry` already serializes `launchedVia`; add
  `launchedVia: "mobile" | "mcp" | null` to the web `LiveSessionRow` type.
- `fetchLiveSessions(limit?)` passes the query param. The bar keeps 10; the
  pane asks for 50. `LiveAgentSessions.list` takes the limit directly.

### 5. Error handling

Same as today: a failed poll yields an empty list; a failed dismissal restores
the row.

### 6. Testing

- Unit tests for `originOf`, `statusOf`, `sortSessions`, `groupSessions`.
- Route test for `limit` (default, clamp).
- Manual: switch location in settings, collapse/expand persists across reload,
  each group/sort combination, click and remove behave like the bar.
