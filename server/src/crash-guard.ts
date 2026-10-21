import type { Level } from "./log";

type Deps = {
  log: (level: Level, msg: string, meta?: Record<string, unknown>) => void;
  /** Called for everything that isn't survivable. Shuts down and exits. */
  fatal: () => void;
};

/** EMFILE/ENFILE: the fd table is full. Transient — fds free up as children exit. */
export function isFdExhaustion(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return code === "EMFILE" || code === "ENFILE";
}

/**
 * Decide what an uncaught error does to the server. Forest owns every agent
 * terminal's pty, so exiting kills all of them. Running out of fds for a moment
 * (a scan burst) isn't worth that: log it and carry on. Anything else is still
 * fatal, as it was before this handler existed.
 */
export function handleUncaught(err: unknown, kind: "exception" | "rejection", deps: Deps): void {
  const meta = { kind, error: err instanceof Error ? err.message : String(err), stack: (err as Error)?.stack };
  if (isFdExhaustion(err)) {
    deps.log("error", "out of file descriptors; continuing", meta);
    return;
  }
  deps.log("error", "uncaught error; exiting", meta);
  deps.fatal();
}
