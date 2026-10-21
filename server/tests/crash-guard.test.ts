import { describe, expect, test } from "bun:test";
import { handleUncaught, isFdExhaustion } from "../src/crash-guard";

function errWithCode(code: string): Error {
  return Object.assign(new Error(`${code}: too many open files, posix_spawn 'git'`), { code });
}

function harness() {
  const logs: Array<{ level: string; msg: string }> = [];
  let fatalCalls = 0;
  return {
    logs,
    fatalCalls: () => fatalCalls,
    deps: { log: (level: string, msg: string) => { logs.push({ level, msg }); }, fatal: () => { fatalCalls++; } },
  };
}

describe("isFdExhaustion", () => {
  test("matches EMFILE and ENFILE only", () => {
    expect(isFdExhaustion(errWithCode("EMFILE"))).toBe(true);
    expect(isFdExhaustion(errWithCode("ENFILE"))).toBe(true);
    expect(isFdExhaustion(errWithCode("ENOENT"))).toBe(false);
    expect(isFdExhaustion(new Error("boom"))).toBe(false);
    expect(isFdExhaustion(null)).toBe(false);
    expect(isFdExhaustion("EMFILE")).toBe(false);
  });
});

describe("handleUncaught", () => {
  test("fd exhaustion is logged and survived", () => {
    const h = harness();
    handleUncaught(errWithCode("EMFILE"), "exception", h.deps);
    expect(h.fatalCalls()).toBe(0);
    expect(h.logs).toEqual([{ level: "error", msg: "out of file descriptors; continuing" }]);
  });

  test("anything else is still fatal", () => {
    const h = harness();
    handleUncaught(new TypeError("x is undefined"), "rejection", h.deps);
    expect(h.fatalCalls()).toBe(1);
    expect(h.logs[0]?.msg).toBe("uncaught error; exiting");
  });
});
