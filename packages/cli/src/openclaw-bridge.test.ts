import test from "node:test";
import assert from "node:assert/strict";
import { buildOpenClawArgs, getOpenClawExecTimeout, ocWaitForTabReady } from "./openclaw-bridge.js";

test("places browser-level flags before subcommand", () => {
  assert.deepEqual(buildOpenClawArgs(["status", "--json"], 5000), [
    "openclaw",
    "browser",
    "--json",
    "--timeout",
    "5000",
    "status",
  ]);
});

test("preserves subcommand flags and values after subcommand", () => {
  assert.deepEqual(buildOpenClawArgs(["evaluate", "--fn", "() => document.title", "--target-id", "abc123"], 120000), [
    "openclaw",
    "browser",
    "--timeout",
    "120000",
    "evaluate",
    "--fn",
    "() => document.title",
    "--target-id",
    "abc123",
  ]);
});

test("adds a small buffer to the exec timeout", () => {
  assert.equal(getOpenClawExecTimeout(120000), 125000);
});

test("requires a browser subcommand", () => {
  assert.throws(() => buildOpenClawArgs([], 5000), /requires a subcommand/);
});

test("ocWaitForTabReady returns immediately when tab is already ready", async () => {
  let calls = 0;
  let sleeps = 0;
  await ocWaitForTabReady("target-1", {
    timeoutMs: 2000,
    pollMs: 50,
    evaluate: () => {
      calls++;
      return { readyState: "complete", href: "https://example.com/" };
    },
    sleep: async () => {
      sleeps++;
    },
  });
  assert.equal(calls, 1);
  assert.equal(sleeps, 0);
});

test("ocWaitForTabReady polls through loading and transient errors until ready", async () => {
  let calls = 0;
  let sleeps = 0;
  const responses: Array<() => unknown> = [
    () => { throw new Error("context destroyed"); },
    () => ({ readyState: "loading", href: "about:blank" }),
    () => ({ readyState: "interactive", href: "https://example.com/feed" }),
  ];
  await ocWaitForTabReady("target-2", {
    timeoutMs: 5000,
    pollMs: 10,
    evaluate: () => {
      const fn = responses[Math.min(calls, responses.length - 1)];
      calls++;
      return fn();
    },
    sleep: async () => {
      sleeps++;
    },
  });
  assert.equal(calls, 3);
  assert.equal(sleeps, 2);
});

test("ocWaitForTabReady throws a clear timeout error when tab never becomes ready", async () => {
  await assert.rejects(
    () =>
      ocWaitForTabReady("target-3", {
        timeoutMs: 25,
        pollMs: 5,
        evaluate: () => ({ readyState: "loading", href: "about:blank" }),
      }),
    /OpenClaw tab "target-3" did not become ready/,
  );
});
