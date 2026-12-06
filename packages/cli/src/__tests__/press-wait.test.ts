/**
 * `--wait-for` on `press`: async React-Select options are not present when the
 * fill command returns, so Enter fired immediately is swallowed. The wait is
 * CLI orchestration over the existing `eval` command — no protocol change.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { Request, Response } from "@bb-browser/shared";
import { pressCommand } from "../commands/press.js";

function recordingSender(
  evalResults: Array<{ result?: boolean; error?: string }>,
  requests: Request[],
) {
  let evalIndex = 0;
  return async (request: Request): Promise<Response> => {
    requests.push(request);
    if (request.method === "eval") {
      const next = evalResults[Math.min(evalIndex, evalResults.length - 1)];
      evalIndex += 1;
      if (next?.error) return { error: { message: next.error } };
      return { result: { result: next?.result ?? false } };
    }
    return { result: { ok: true } };
  };
}

const noEnsure = async () => {};

describe("press --wait-for", () => {
  it("polls the predicate before sending the key", async () => {
    const requests: Request[] = [];
    await pressCommand("Enter", {
      tabId: "ab12",
      waitFor: "document.querySelectorAll('[role=option]').length > 0",
      timeoutMs: 2000,
      json: true,
      ensure: noEnsure,
      send: recordingSender([{ result: false }, { result: true }], requests),
    });

    const evals = requests.filter(r => r.method === "eval");
    const presses = requests.filter(r => r.method === "press");
    assert.equal(evals.length, 2);
    assert.equal(presses.length, 1);
    assert.equal(evals[0].tabId, "ab12");
    assert.match(String(evals[0].script), /querySelectorAll/);
    assert.equal(presses[0].key, "Enter");
  });

  it("awaits a promise-returning expression instead of coercing it", async () => {
    const requests: Request[] = [];
    await pressCommand("Enter", {
      waitFor: "Promise.resolve(true)",
      timeoutMs: 2000,
      json: true,
      ensure: noEnsure,
      send: recordingSender([{ result: true }], requests),
    });
    assert.match(String(requests[0].script), /async \(\) => !!\(await \(/);
  });

  it("fails with a readable error when the predicate never becomes true", async () => {
    const requests: Request[] = [];
    const started = Date.now();
    await assert.rejects(
      pressCommand("Enter", {
        waitFor: "false",
        timeoutMs: 120,
        json: true,
        ensure: noEnsure,
        send: recordingSender([{ result: false }], requests),
      }),
      /Timed out after 120ms waiting for: false/,
    );
    const elapsed = Date.now() - started;
    // Timing, not just text: polling in a tight loop would also produce the
    // right message, so the budget has to be observably spent. The upper bound
    // is what keeps the poll sleep derived from the remaining budget: a fixed
    // 100ms sleep overshoots a 120ms budget by a full extra interval (~200ms).
    assert.ok(elapsed >= 110, `timed out after ${elapsed}ms; the 120ms budget was not spent`);
    assert.ok(elapsed < 180, `timed out after ${elapsed}ms; overshoot of the 120ms budget is too large`);
    assert.equal(requests.some(r => r.method === "press"), false, "no key may be sent on timeout");
  });

  it("bounds a slow eval request by the wall-clock budget", async () => {
    // The daemon gives an eval up to 30s. Awaiting it unchecked means
    // --timeout 50 can block for seconds and still press afterwards.
    const requests: Request[] = [];
    const started = Date.now();
    await assert.rejects(
      pressCommand("Enter", {
        waitFor: "true",
        timeoutMs: 50,
        json: true,
        ensure: noEnsure,
        send: async (request: Request) => {
          requests.push(request);
          await new Promise(resolve => setTimeout(resolve, 200));
          return { result: { result: true } };
        },
      }),
      /Timed out after 50ms/,
    );
    const elapsed = Date.now() - started;
    // Two implementations are distinguishable here: racing the request finishes
    // at the 50ms budget, awaiting it finishes at the fake's 200ms. 120ms keeps
    // that gap while leaving ~70ms of scheduler slack for a loaded CI box.
    assert.ok(elapsed < 120, `--timeout 50 took ${elapsed}ms; the eval request must be raced, not awaited`);
    assert.equal(requests.some(r => r.method === "press"), false);
  });

  it("rejects a timeout past the setTimeout ceiling instead of overflowing", async () => {
    // 3e9 exceeds 2^31-1; passing it through made setTimeout fire in ~1ms while
    // the error claimed the full budget had elapsed (#31).
    const requests: Request[] = [];
    let ensured = 0;
    await assert.rejects(
      pressCommand("Enter", {
        waitFor: "true",
        timeoutMs: 3_000_000_000,
        json: true,
        ensure: async () => {
          ensured += 1;
        },
        send: recordingSender([{ result: true }], requests),
      }),
      /--timeout must be at most 2147483647ms/,
    );
    // ensureDaemonRunning() spawns the daemon and, on first use, a managed
    // Chrome. Rejecting after it would leave that process behind for a request
    // that is already known to be invalid.
    assert.equal(ensured, 0, "an invalid timeout must be rejected before the daemon is ensured");
    assert.deepEqual(requests, [], "an invalid timeout must not reach the daemon");
  });

  it("surfaces an eval failure instead of pressing blindly", async () => {
    const requests: Request[] = [];
    await assert.rejects(
      pressCommand("Enter", {
        waitFor: "window.missing",
        timeoutMs: 1000,
        json: true,
        ensure: noEnsure,
        send: recordingSender([{ error: "boom" }], requests),
      }),
      /--wait-for failed: boom/,
    );
    assert.equal(requests.some(r => r.method === "press"), false);
  });

  it("does not poll when --wait-for is absent", async () => {
    const requests: Request[] = [];
    await pressCommand("a", {
      json: true,
      ensure: noEnsure,
      send: recordingSender([], requests),
    });
    assert.deepEqual(
      requests.map(r => r.method),
      ["press"],
    );
  });

  it("rejects a non-positive timeout", async () => {
    await assert.rejects(
      pressCommand("Enter", {
        timeoutMs: 0,
        waitFor: "true",
        json: true,
        ensure: noEnsure,
        send: async () => ({}),
      }),
      /--timeout must be a positive number/,
    );
  });
});
