/**
 * The stage-aware poll behind the browser suites (#96).
 *
 * These run without Chrome: they pin the two things a cold-start timeout needs
 * to be readable — the budget cannot fall below the cold-start floor unless CI
 * asks for it explicitly, and a timeout names the stage, the budget, the elapsed
 * time and the last observation instead of a bare phrase.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  BROWSER_CONNECT_TIMEOUT_ENV,
  DEFAULT_BROWSER_CONNECT_TIMEOUT_MS,
  FIXTURE_SCRIPT_READY,
  MIN_BROWSER_READY_MS,
  PAGE_PARSE_READY,
  browserConnectTimeoutMs,
  readyBudget,
  stageWaitOptions,
  waitForReady,
  type ProbeOutcome,
  type ReadyStage,
} from "./helpers/browser-ready.js";

describe("browserConnectTimeoutMs", () => {
  it("uses the cold-start connect default when no override is set", () => {
    assert.equal(browserConnectTimeoutMs({}), DEFAULT_BROWSER_CONNECT_TIMEOUT_MS);
  });

  it("lets CI raise the connect budget, and ignores junk", () => {
    assert.equal(browserConnectTimeoutMs({ [BROWSER_CONNECT_TIMEOUT_ENV]: "60000" }), 60_000);
    for (const junk of ["", "0", "-5", "12s", "NaN", "  "]) {
      assert.equal(
        browserConnectTimeoutMs({ [BROWSER_CONNECT_TIMEOUT_ENV]: junk }),
        DEFAULT_BROWSER_CONNECT_TIMEOUT_MS,
        `junk ${JSON.stringify(junk)} must not shorten or break the connect budget`,
      );
    }
  });
});

describe("readyBudget", () => {
  it("uses the cold-start floor when no override is set", () => {
    // The old inline budgets were 5 s and 10 s, which a cold Chrome start on a
    // shared runner can miss while the page is fine.
    assert.equal(readyBudget("BB_TEST_READY_MS", {}), MIN_BROWSER_READY_MS);
  });

  it("lets CI raise the budget, and ignores junk", () => {
    assert.equal(readyBudget("BB_TEST_READY_MS", { BB_TEST_READY_MS: "60000" }), 60_000);
    for (const junk of ["", "0", "-5", "12s", "NaN", "  "]) {
      assert.equal(
        readyBudget("BB_TEST_READY_MS", { BB_TEST_READY_MS: junk }),
        MIN_BROWSER_READY_MS,
        `junk ${JSON.stringify(junk)} must not shorten the budget`,
      );
    }
  });

  it("wires each browser suite's env key to its stage", () => {
    assert.deepEqual(
      stageWaitOptions(FIXTURE_SCRIPT_READY, { BB_FIXTURE_READY_TIMEOUT_MS: "45000" }),
      {
        stage: "fixture script",
        label: "the fixture script to run",
        timeoutMs: 45_000,
      },
    );
    assert.deepEqual(stageWaitOptions(PAGE_PARSE_READY, { BB_PAGE_READY_TIMEOUT_MS: "45000" }), {
      stage: "page parse",
      label: "the page to parse",
      timeoutMs: 45_000,
    });
  });
});

describe("waitForReady", () => {
  it("returns the first ready value without sleeping", async () => {
    let slept = 0;
    const value = await waitForReady({
      probe: async (): Promise<ProbeOutcome<string>> => ({ ok: true, value: "ready" }),
      timeoutMs: 1_000,
      stage: "fixture script",
      label: "the fixture script to run",
      sleep: async (ms) => {
        slept += ms;
      },
    });
    assert.equal(value, "ready");
    assert.equal(slept, 0);
  });

  it("retries until the probe is ready", async () => {
    let attempts = 0;
    const value = await waitForReady({
      probe: async (): Promise<ProbeOutcome<number>> =>
        ++attempts < 3 ? { ok: false, detail: `${attempts}/3 anchors` } : { ok: true, value: attempts },
      timeoutMs: 1_000,
      stage: "page parse",
      label: "the page to parse",
      now: () => 0,
      sleep: async () => {},
    });
    assert.equal(value, 3);
  });

  it("names the stage, budget, elapsed time and last observation on timeout", async () => {
    let clock = 0;
    const error = await waitForReady({
      probe: async (): Promise<ProbeOutcome<never>> => ({ ok: false, detail: "saw 0/6000 anchors" }),
      timeoutMs: 20_000,
      stage: "page parse",
      label: "the page to parse",
      now: () => clock,
      sleep: async () => {
        clock += 1_000;
      },
    }).then(
      () => null,
      (err: unknown) => err as Error,
    );

    assert.ok(error, "a probe that is never ready must throw");
    assert.match(error.message, /^page parse: the page to parse did not become ready within 20000 ms/);
    assert.match(error.message, /waited 20000 ms/);
    assert.match(error.message, /saw 0\/6000 anchors/);
    assert.match(error.message, /timeout, not a result/);
  });

  it("folds a throwing probe into the last observation instead of bypassing the message", async () => {
    let clock = 0;
    let calls = 0;
    const error = await waitForReady({
      probe: async (): Promise<ProbeOutcome<never>> => {
        calls += 1;
        throw new Error("dispatchRequest: CDP socket closed");
      },
      timeoutMs: 2_000,
      stage: PAGE_PARSE_READY.stage,
      label: PAGE_PARSE_READY.label,
      now: () => clock,
      sleep: async () => {
        clock += 1_000;
      },
    }).then(
      () => null,
      (err: unknown) => err as Error,
    );

    assert.ok(error, "a throwing probe must still produce the stage-aware timeout");
    assert.ok(calls >= 2, "a thrown CDP error is retried until the budget runs out");
    assert.match(error.message, /^page parse: the page to parse did not become ready within 2000 ms/);
    assert.match(error.message, /probe threw: dispatchRequest: CDP socket closed/);
    assert.match(error.message, /timeout, not a result/);
  });

  it("bounds a hanging probe with the remaining budget", async () => {
    const started = Date.now();
    const error = await waitForReady({
      probe: () => new Promise<ProbeOutcome<never>>(() => {}),
      timeoutMs: 40,
      stage: PAGE_PARSE_READY.stage,
      label: PAGE_PARSE_READY.label,
      intervalMs: 1,
    }).then(
      () => null,
      (err: unknown) => err as Error,
    );

    assert.ok(error, "a hanging probe must not hang the suite");
    assert.ok(Date.now() - started < 2_000, "the probe timeout must fire near the budget");
    assert.match(error.message, /^page parse: the page to parse did not become ready within 40 ms/);
    assert.match(error.message, /probe did not return within \d+ ms/);
    assert.match(error.message, /timeout, not a result/);
  });
});

describe("browser suites fail readably on a cold-start miss", () => {
  const cases: Array<{ name: string; ready: ReadyStage; env: Record<string, string>; detail: RegExp }> = [
    {
      name: "root-chain fixture script",
      ready: FIXTURE_SCRIPT_READY,
      env: { BB_FIXTURE_READY_TIMEOUT_MS: "40" },
      detail: /probe threw: dispatchRequest: CDP socket closed/,
    },
    {
      name: "snapshot-budget page parse",
      ready: PAGE_PARSE_READY,
      env: { BB_PAGE_READY_TIMEOUT_MS: "40" },
      detail: /probe threw: dispatchRequest: CDP socket closed/,
    },
  ];

  for (const { name, ready, env, detail } of cases) {
    it(`${name} names its stage when the real probe cannot reach CDP`, async () => {
      const options = stageWaitOptions(ready, env);
      const error = await waitForReady({
        ...options,
        probe: async () => {
          throw new Error("dispatchRequest: CDP socket closed");
        },
        intervalMs: 1,
      }).then(
        () => null,
        (err: unknown) => err as Error,
      );

      assert.ok(error, `${name} must fail with a timeout message`);
      assert.match(error.message, new RegExp(`^${ready.stage}: ${ready.label} did not become ready within 40 ms`));
      assert.match(error.message, detail);
      assert.match(error.message, /Raise the budget with an environment variable/);
      assert.match(error.message, /timeout, not a result/);
    });
  }
});
