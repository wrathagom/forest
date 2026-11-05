// server/src/lifecycle/status.ts

/** Steady-state statuses (transient starting/stopping come from the registry). */
export type LifecycleStatus =
  | "none"      // not enabled, or no forest.yaml
  | "stopped"   // enabled, nothing up
  | "running"   // enabled, up, no health command / health not run
  | "healthy"   // enabled, up, health exit 0
  | "errors"    // enabled, up, health exit nonzero
  | "starting"  // registry-owned
  | "stopping"; // registry-owned

export type LifecycleInput = {
  enabled: boolean;
  hasConfig: boolean;
  servicesUp: boolean;
  health: { exitCode: number } | null;
  /** Within the post-start grace window: a failing health reads as `starting`. */
  inStartPeriod?: boolean;
};

/** Grace window (seconds) after a successful Start when `start_period` is unset. */
export const DEFAULT_START_PERIOD_S = 15;

/**
 * Pure: is `now` still inside the start period that began at `startedAt`?
 * Mirrors Docker's HEALTHCHECK `start_period`: during it, a failing health check
 * means "still booting", not "broken"; a passing one counts immediately.
 */
export function inStartPeriod(
  startedAt: number | null,
  periodS: number | undefined,
  now: number = Date.now(),
): boolean {
  if (startedAt === null) return false;
  return now - startedAt < (periodS ?? DEFAULT_START_PERIOD_S) * 1000;
}

/** Pure: maps enabled/hasConfig/servicesUp/health to a steady-state status. */
export function computeLifecycle(input: LifecycleInput): LifecycleStatus {
  if (!input.enabled || !input.hasConfig) return "none";
  if (!input.servicesUp) return "stopped";
  if (input.health === null) return "running";
  if (input.health.exitCode === 0) return "healthy";
  return input.inStartPeriod ? "starting" : "errors";
}

export type SectionStatusInput = {
  hasHealth: boolean;
  health: { exitCode: number } | null;
  inStartPeriod?: boolean;
};

/**
 * Pure: a section's status from its health probe. A section has no independent
 * up-detection, so health *is* the up-probe: exit 0 → healthy, nonzero →
 * stopped (or `starting` inside the post-start grace window). A section with no
 * health command (or one not yet run) has no
 * observable steady-state → `none`. Transient starting/stopping is owned by the
 * registry and applied by the caller, not here.
 */
export function computeSectionStatus(input: SectionStatusInput): LifecycleStatus {
  if (!input.hasHealth || input.health === null) return "none";
  if (input.health.exitCode === 0) return "healthy";
  return input.inStartPeriod ? "starting" : "stopped";
}
