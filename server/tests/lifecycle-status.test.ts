// server/tests/lifecycle-status.test.ts
import { describe, expect, test } from "bun:test";
import { computeLifecycle, computeSectionStatus, inStartPeriod, DEFAULT_START_PERIOD_S } from "../src/lifecycle/status";

describe("computeLifecycle", () => {
  test("not enabled -> none (even with a config and services up)", () => {
    expect(computeLifecycle({ enabled: false, hasConfig: true, servicesUp: true, health: { exitCode: 0 } })).toBe("none");
  });

  test("enabled but no config -> none", () => {
    expect(computeLifecycle({ enabled: true, hasConfig: false, servicesUp: false, health: null })).toBe("none");
  });

  test("enabled, nothing up -> stopped", () => {
    expect(computeLifecycle({ enabled: true, hasConfig: true, servicesUp: false, health: null })).toBe("stopped");
  });

  test("enabled, up, no health run -> running", () => {
    expect(computeLifecycle({ enabled: true, hasConfig: true, servicesUp: true, health: null })).toBe("running");
  });

  test("enabled, up, health exit 0 -> healthy", () => {
    expect(computeLifecycle({ enabled: true, hasConfig: true, servicesUp: true, health: { exitCode: 0 } })).toBe("healthy");
  });

  test("enabled, up, health nonzero -> errors", () => {
    expect(computeLifecycle({ enabled: true, hasConfig: true, servicesUp: true, health: { exitCode: 1 } })).toBe("errors");
  });
});

describe("computeSectionStatus", () => {
  test("no health command → none (a launcher has no steady-state chip)", () => {
    expect(computeSectionStatus({ hasHealth: false, health: null })).toBe("none");
  });
  test("health defined but not run → none", () => {
    expect(computeSectionStatus({ hasHealth: true, health: null })).toBe("none");
  });
  test("health exit 0 → healthy", () => {
    expect(computeSectionStatus({ hasHealth: true, health: { exitCode: 0 } })).toBe("healthy");
  });
  test("health nonzero → stopped (health is the up-probe for a section)", () => {
    expect(computeSectionStatus({ hasHealth: true, health: { exitCode: 1 } })).toBe("stopped");
  });
});

describe("start period", () => {
  test("failing health inside the start period -> starting, not errors", () => {
    expect(computeLifecycle({ enabled: true, hasConfig: true, servicesUp: true, health: { exitCode: 1 }, inStartPeriod: true })).toBe("starting");
  });
  test("passing health inside the start period -> healthy immediately", () => {
    expect(computeLifecycle({ enabled: true, hasConfig: true, servicesUp: true, health: { exitCode: 0 }, inStartPeriod: true })).toBe("healthy");
  });
  test("section: failing health inside the start period -> starting, not stopped", () => {
    expect(computeSectionStatus({ hasHealth: true, health: { exitCode: 1 }, inStartPeriod: true })).toBe("starting");
  });
  test("inStartPeriod: no start recorded -> false", () => {
    expect(inStartPeriod(null, 30, 1_000)).toBe(false);
  });
  test("inStartPeriod: uses the configured period", () => {
    expect(inStartPeriod(0, 30, 29_999)).toBe(true);
    expect(inStartPeriod(0, 30, 30_000)).toBe(false);
  });
  test("inStartPeriod: defaults to 15s when unset", () => {
    expect(DEFAULT_START_PERIOD_S).toBe(15);
    expect(inStartPeriod(0, undefined, 14_999)).toBe(true);
    expect(inStartPeriod(0, undefined, 15_000)).toBe(false);
  });
  test("inStartPeriod: 0 disables the window", () => {
    expect(inStartPeriod(0, 0, 0)).toBe(false);
  });
});
