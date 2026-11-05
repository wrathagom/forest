// server/src/lifecycle/augment.ts
import type { Snapshot } from "../scanner/types";
import type { ForestConfig } from "./config";
import { computeLifecycle, inStartPeriod } from "./status";

export type AugmentInput = {
  enabled: boolean;
  config: ForestConfig | null;
  /** A YAML parse error from a present-but-broken forest.yaml; carried onto the snapshot. */
  parseError?: string | null;
  /** Runs the health command; only called when enabled + config.health + servicesUp. */
  runHealth: () => Promise<{ exitCode: number }>;
  /** When a Start last succeeded (registry), for the start-period grace window. */
  startedAt?: number | null;
  now?: number;
};

function servicesUp(snap: Snapshot): boolean {
  return snap.services.docker.some((d) => d.state === "running") || snap.services.processes.length > 0;
}

/**
 * Fold a lifecycle status into `snap`. Health runs only when the project is
 * enabled, its config declares a `health` command, and services are already up —
 * so a discovered-but-not-enabled repo never executes anything.
 */
export async function augmentWithLifecycle(snap: Snapshot, input: AugmentInput): Promise<Snapshot> {
  const hasConfig = input.config !== null;
  const up = servicesUp(snap);
  let health: { exitCode: number } | null = null;

  if (input.enabled && hasConfig && input.config!.health && up) {
    try {
      health = await input.runHealth();
    } catch {
      // A failed-to-run health command is "up but unhealthy", not a scan failure.
      health = { exitCode: 1 };
    }
  }

  snap.lifecycle = {
    status: computeLifecycle({
      enabled: input.enabled,
      hasConfig,
      servicesUp: up,
      health,
      inStartPeriod: inStartPeriod(input.startedAt ?? null, input.config?.startPeriod, input.now),
    }),
    hasConfig,
    enabled: input.enabled,
    health,
  };
  if (input.config?.url) snap.lifecycle.url = input.config.url;
  if (input.parseError) snap.lifecycle.parseError = input.parseError;
  return snap;
}
