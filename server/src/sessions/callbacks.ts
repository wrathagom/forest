import type { Database } from "bun:sqlite";
import type { WaitInfo } from "./waiting";

type Logger = (level: string, msg: string, meta?: Record<string, unknown>) => void;

/** Delays before retries 2..5; attempt 1 is immediate. */
export const BACKOFF_MS = [1_000, 5_000, 30_000, 120_000] as const;
const SEND_TIMEOUT_MS = 10_000;
const DAY_MS = 86_400_000;
/** Finished (delivered/failed) deliveries are kept this long for debugging. */
const DELIVERY_RETENTION_MS = 7 * DAY_MS;
/** A registration with nothing pending is forgotten after this long. */
const REGISTRATION_RETENTION_MS = 30 * DAY_MS;

const effectivePort = (u: URL) => u.port || (u.protocol === "https:" ? "443" : "80");

/**
 * Callbacks only go to allowlisted `host[:port]`s over http(s). Ports compare
 * by effective value, so `localhost:80` matches `http://localhost/`. Each entry
 * is parsed as a URL authority under the callback's own scheme; entries that
 * carry a path, userinfo, or whitespace never match.
 */
export function isAllowedCallback(url: string, hosts: string[]): boolean {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return false;
  return hosts.some((raw) => {
    const h = raw.trim();
    if (!h || /[\s/@]/.test(h)) return false;
    let a: URL;
    try {
      a = new URL(`${u.protocol}//${h}`);
    } catch {
      return false;
    }
    return a.hostname === u.hostname && effectivePort(a) === effectivePort(u);
  });
}

export type CallbackDeps = {
  db: Database;
  describeSession: (sessionId: string) => { projectId: string | null; projectName: string | null };
  fetch?: typeof fetch;
  now?: () => number;
  log?: Logger;
};

type DeliveryRow = { wait_id: string; url: string; payload: string; attempts: number };

/**
 * POSTs `session.waiting` / `session.ended` events to the callback a launcher
 * (Sirdar) registered for a session. Every event is a row keyed by its waitId,
 * written before the first attempt, so a restart resumes pending sends and never
 * repeats delivered ones. Receivers must still dedupe on waitId (a crash between
 * a 2xx and the status write can duplicate).
 */
export class CallbackDispatcher {
  private timer: ReturnType<typeof setInterval> | null = null;
  private ticking = false;

  constructor(private readonly deps: CallbackDeps) {}

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  register(sessionId: string, url: string, context: string | null): void {
    this.deps.db
      .query(
        `INSERT INTO session_callbacks (session_id, url, context, created_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(session_id) DO UPDATE SET url = excluded.url, context = excluded.context`,
      )
      .run(sessionId, url, context, this.now());
  }

  private lookup(sessionId: string): { url: string; context: string | null } | null {
    return (
      this.deps.db
        .query<{ url: string; context: string | null }, [string]>(
          "SELECT url, context FROM session_callbacks WHERE session_id = ?",
        )
        .get(sessionId) ?? null
    );
  }

  onWaiting(sessionId: string, info: WaitInfo): void {
    const cb = this.lookup(sessionId);
    if (!cb) return;
    const s = this.deps.describeSession(sessionId);
    this.enqueue(info.waitId, sessionId, cb.url, {
      event: "session.waiting",
      waitId: info.waitId,
      sessionId,
      projectId: s.projectId,
      projectName: s.projectName,
      reason: info.reason,
      prompt: info.prompt,
      ...(info.questions
        ? { questions: info.questions.map((q) => ({ question: q.question, options: q.options, multiSelect: q.multiSelect })) }
        : {}),
      context: cb.context,
    });
  }

  onEnded(sessionId: string, runId: string | null): void {
    const cb = this.lookup(sessionId);
    if (!cb) return;
    const s = this.deps.describeSession(sessionId);
    // Keyed by PTY run: a duplicate sessionend for one exit dedupes, while a
    // resumed session that exits again (new PTY run) is its own event.
    const waitId = `${sessionId}:ended:${runId ?? "0"}`;
    this.enqueue(waitId, sessionId, cb.url, {
      event: "session.ended", waitId, sessionId, projectId: s.projectId, projectName: s.projectName, context: cb.context,
    });
  }

  private enqueue(waitId: string, sessionId: string, url: string, payload: Record<string, unknown>): void {
    const now = this.now();
    this.deps.db
      .query(
        `INSERT OR IGNORE INTO callback_deliveries
           (wait_id, session_id, url, payload, status, attempts, next_attempt_at, updated_at)
         VALUES (?, ?, ?, ?, 'pending', 0, ?, ?)`,
      )
      .run(waitId, sessionId, url, JSON.stringify(payload), now, now);
  }

  /** Send every due pending delivery. Safe to call concurrently (re-entrant calls no-op). */
  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      const due = this.deps.db
        .query<DeliveryRow, [number]>(
          `SELECT wait_id, url, payload, attempts FROM callback_deliveries
            WHERE status = 'pending' AND next_attempt_at <= ?
            ORDER BY next_attempt_at ASC LIMIT 20`,
        )
        .all(this.now());
      for (const row of due) await this.attempt(row);
    } finally {
      this.ticking = false;
    }
  }

  private async attempt(row: DeliveryRow): Promise<void> {
    const fetchFn = this.deps.fetch ?? fetch;
    let ok = false;
    let detail = "";
    try {
      const res = await fetchFn(row.url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: row.payload,
        // An allowlisted host must not bounce the event somewhere else.
        redirect: "error",
        signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
      });
      ok = res.ok;
      if (!ok) detail = `HTTP ${res.status}`;
    } catch (err) {
      detail = (err as Error).message;
    }
    const now = this.now();
    const attempts = row.attempts + 1;
    if (ok) {
      this.deps.db
        .query("UPDATE callback_deliveries SET status = 'delivered', attempts = ?, updated_at = ? WHERE wait_id = ?")
        .run(attempts, now, row.wait_id);
      return;
    }
    if (attempts > BACKOFF_MS.length) {
      this.deps.db
        .query("UPDATE callback_deliveries SET status = 'failed', attempts = ?, updated_at = ? WHERE wait_id = ?")
        .run(attempts, now, row.wait_id);
      this.deps.log?.("warn", "callback: giving up", { waitId: row.wait_id, url: row.url, detail });
      return;
    }
    this.deps.db
      .query("UPDATE callback_deliveries SET attempts = ?, next_attempt_at = ?, updated_at = ? WHERE wait_id = ?")
      .run(attempts, now + BACKOFF_MS[attempts - 1]!, now, row.wait_id);
  }

  /** Drop finished deliveries older than 7 days and registrations older than 30 days with nothing pending. */
  prune(now: number = this.now()): void {
    this.deps.db
      .query("DELETE FROM callback_deliveries WHERE status IN ('delivered', 'failed') AND updated_at < ?")
      .run(now - DELIVERY_RETENTION_MS);
    this.deps.db
      .query(
        `DELETE FROM session_callbacks WHERE created_at < ? AND NOT EXISTS (
           SELECT 1 FROM callback_deliveries d WHERE d.session_id = session_callbacks.session_id AND d.status = 'pending')`,
      )
      .run(now - REGISTRATION_RETENTION_MS);
  }

  start(intervalMs = 1_000): void {
    if (this.timer) return;
    try {
      this.prune();
    } catch (err) {
      this.deps.log?.("warn", "callback: prune failed", { detail: (err as Error).message });
    }
    this.timer = setInterval(() => void this.tick(), intervalMs);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}
