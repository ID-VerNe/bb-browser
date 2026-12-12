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
  MIN_BROWSER_READY_MS,
  readyBudget,
  waitForReady,
  type ProbeOutcome,
} from "./helpers/browser-ready.js";

describe("readyBudget", () => {
  it("never returns less than the cold-start floor", () => {
    // The old inline budgets were 5 s and 10 s, which a cold Chrome start on a
    // shared runner can miss while the page is fine.
    assert.ok(readyBudget(5_000, "BB_TEST_READY_MS", {}) >= MIN_BROWSER_READY_MS);
    assert.ok(readyBudget(10_000, "BB_TEST_READY_MS", {}) >= MIN_BROWSER_READY_MS);
  });

  it("lets CI raise the budget, and ignores junk", () => {
    assert.equal(readyBudget(5_000, "BB_TEST_READY_MS", { BB_TEST_READY_MS: "60000" }), 60_000);
    for (const junk of ["", "0", "-5", "12s", "NaN", "  "]) {
      assert.equal(
        readyBudget(5_000, "BB_TEST_READY_MS", { BB_TEST_READY_MS: junk }),
        MIN_BROWSER_READY_MS,
        `junk ${JSON.stringify(junk)} must not shorten the budget`,
      );
    }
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
});
