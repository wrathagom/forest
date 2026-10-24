import type { LiveSessionRow } from "../api";

// A chip is clickable only if its session belongs to a known project — the session
// reader lives under the project route, so a session whose cwd maps to no project
// has nowhere to open and stays inert.
export const hasProject = (s: LiveSessionRow): boolean => !!s.projectId;
// A Forest-launched session whose terminal is still open — clicking re-joins that terminal.
export const isLiveForestSession = (s: LiveSessionRow): boolean => !!s.ptySessionId && s.endedAt === null;
// A closed session — its Forest PTY has exited (SessionEnd). External sessions have no endedAt.
export const isClosed = (s: LiveSessionRow): boolean => s.endedAt !== null;
// A Codex chip is actionable only while its terminal is live in Forest — Codex
// sessions are never written to the vault, so there is no transcript to open once
// the terminal closes. Claude chips stay openable (their transcript persists).
export const canOpen = (s: LiveSessionRow): boolean =>
  hasProject(s) && (s.agent !== "codex" || isLiveForestSession(s));

export function chipTitle(s: LiveSessionRow): string {
  const parts = [`${s.agent}: ${s.lastUserMsg ?? s.agentSessionId}`];
  if (s.branch) parts.push(`branch: ${s.branch}`);
  if (s.worktreeLabel && s.worktreeLabel !== "main") parts.push(`worktree: ${s.worktreeLabel}`);
  if (!canOpen(s)) {
    parts.push(s.agent === "codex" ? "(codex — closed, not clickable)" : "(no project — not clickable)");
  } else if (!s.ptySessionId) {
    parts.push("(running outside Forest — click to view)");
  } else if (isClosed(s)) {
    parts.push("(closed — click to view)");
  }
  return parts.join("\n");
}

export type SessionOrigin = "forest" | "mcp" | "mobile" | "external";
export type SessionStatus = "waiting" | "working" | "stale" | "closed";
export type SessionGroupBy = "project" | "status" | "origin" | "none";
export type SessionSortBy = "project" | "status" | "recent";
export type SessionGroup = { key: string; label: string; rows: LiveSessionRow[] };

// launchedVia is checked first: MCP/mobile runs also have a ptySessionId.
export function originOf(s: LiveSessionRow): SessionOrigin {
  if (s.launchedVia === "mcp") return "mcp";
  if (s.launchedVia === "mobile") return "mobile";
  return s.ptySessionId ? "forest" : "external";
}

// Forest terminals are the common case, so they carry no badge.
const ORIGIN_BADGE: Record<SessionOrigin, string | null> = { forest: null, mcp: "mcp", mobile: "mobile", external: "ext" };
export const originBadge = (s: LiveSessionRow): string | null => ORIGIN_BADGE[originOf(s)];

export const statusOf = (s: LiveSessionRow): SessionStatus => (isClosed(s) ? "closed" : s.state);

const STATUS_RANK: Record<SessionStatus, number> = { waiting: 0, working: 1, stale: 2, closed: 3 };
const STATUS_LABEL: Record<SessionStatus, string> = { waiting: "waiting", working: "working", stale: "idle", closed: "closed" };
const ORIGIN_ORDER: SessionOrigin[] = ["forest", "mcp", "mobile", "external"];
const ORIGIN_LABEL: Record<SessionOrigin, string> = { forest: "forest terminal", mcp: "mcp", mobile: "mobile", external: "external" };

// alphabetical, case-insensitive, unassigned (null) last
function compareNames(a: string | null, b: string | null): number {
  if (a === b) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return a.localeCompare(b, undefined, { sensitivity: "base" });
}

export function sortSessions(rows: LiveSessionRow[], by: SessionSortBy): LiveSessionRow[] {
  const primary = (a: LiveSessionRow, b: LiveSessionRow): number => {
    if (by === "project") return compareNames(a.projectName, b.projectName);
    if (by === "status") return STATUS_RANK[statusOf(a)] - STATUS_RANK[statusOf(b)];
    return 0;
  };
  return [...rows].sort((a, b) => primary(a, b) || b.lastEventAt - a.lastEventAt);
}

export function groupSessions(rows: LiveSessionRow[], by: SessionGroupBy): SessionGroup[] {
  if (by === "none") return [{ key: "all", label: "", rows }];
  const groups = new Map<string, SessionGroup>();
  for (const s of rows) {
    const [key, label] =
      by === "project" ? [s.projectId ?? "", s.projectId ? s.projectName ?? s.projectId : "unassigned"]
      : by === "status" ? [statusOf(s), STATUS_LABEL[statusOf(s)]]
      : [originOf(s), ORIGIN_LABEL[originOf(s)]];
    const g = groups.get(key) ?? { key, label, rows: [] };
    g.rows.push(s);
    groups.set(key, g);
  }
  const order = (g: SessionGroup): number =>
    by === "status" ? STATUS_RANK[g.key as SessionStatus] : ORIGIN_ORDER.indexOf(g.key as SessionOrigin);
  return [...groups.values()].sort((a, b) =>
    by === "project"
      ? compareNames(a.key === "" ? null : a.label, b.key === "" ? null : b.label)
      : order(a) - order(b),
  );
}
