/**
 * The two properties #36 added, at the unit level:
 *
 *   1. `withTargetInputLock` makes one tab's input section atomic — FIFO, failure
 *      tolerant, no leaked entries, bounded wait so a dead CDP socket cannot wedge
 *      the tab forever — while different tabs stay parallel;
 *   2. `replayWithFocusEmulation` verifies the replay with a second probe and
 *      distinguishes "the renderer dropped it" from "the page hid it from us".
 *
 * The press itself lives in `command-dispatch.test.ts`; here the replay callback
 * is a marker so the observed order is exactly the toggle and the replay.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { CdpConnection } from "../cdp-connection.js";
import {
  pendingInputLockCount,
  replayWithFocusEmulation,
  withTargetInputLock,
} from "../input-focus.js";

type RecordedCall = {
  method: string;
  tool?: string;
  enabled?: boolean;
};

/** Minimal CDP double: records the calls a replay makes, in order. */
class FakeCdp {
  readonly calls: RecordedCall[] = [];
  /** What the next probe read reports for `seen`. */
  probeSeen = true;
  /** What `document.visibilityState` reports in that same reading. */
  probeVisibility = "visible";
  /** Return an inconclusive probe reading (context destroyed / stale token). */
  probeUnreadable = false;
  /** Reject `Emulation.setFocusEmulationEnabled`. */
  failEmulation = false;
  /** Armed probe token per target: two targets can hold one each. */
  private readonly tokens = new Map<string, string | null>();

  async sessionCommand<T = unknown>(
    _targetId: string,
    method: string,
    params: Record<string, unknown> = {},
  ): Promise<T> {
    if (method === "Emulation.setFocusEmulationEnabled") {
      this.calls.push({ method, enabled: Boolean(params.enabled) });
      if (this.failEmulation) throw new Error("Emulation.setFocusEmulationEnabled failed");
      return {} as T;
    }
    if (method === "Test.marker") {
      this.calls.push({ method, tool: String(params.name) });
      return {} as T;
    }
    this.calls.push({ method });
    return {} as T;
  }

  async evaluate<T = unknown>(targetId: string, expression: string): Promise<T> {
    const token = /token: "([^"]+)"/.exec(expression)?.[1] ?? null;
    if (expression.includes("addEventListener")) {
      this.calls.push({ method: "probe:arm" });
      this.tokens.set(targetId, token);
      return true as T;
    }
    if (expression.includes("guard.token")) {
      this.calls.push({ method: "probe:read" });
      if (this.probeUnreadable) return { token: null, seen: false, visibility: "hidden" } as T;
      return {
        token: this.tokens.get(targetId) ?? null,
        seen: this.probeSeen,
        visibility: this.probeVisibility,
      } as T;
    }
    return undefined as T;
  }
}

function fake(): FakeCdp & CdpConnection {
  return new FakeCdp() as unknown as FakeCdp & CdpConnection;
}

/** Enable/disable, probe calls and replay markers, in the order observed. */
function trace(cdp: FakeCdp): string[] {
  return cdp.calls.map((call) => {
    if (call.method === "Test.marker") return `replay:${call.tool}`;
    if (call.method === "Emulation.setFocusEmulationEnabled") {
      return `emulation:${call.enabled}`;
    }
    return call.method;
  });
}

describe("replayWithFocusEmulation", () => {
  it("arms the replay probe before enabling and reads it before disabling", async () => {
    const cdp = fake();

    const status = await replayWithFocusEmulation(cdp, "tab-a", async () => {
      await cdp.sessionCommand("tab-a", "Test.marker", { name: "a" });
    });

    assert.equal(status, "delivered");
    assert.deepEqual(trace(cdp), [
      "probe:arm",
      "emulation:true",
      "replay:a",
      "probe:read",
      "emulation:false",
    ]);
  });

  it("reports unverified when the page is visible but hides the replay from us", async () => {
    const cdp = fake();
    cdp.probeSeen = false;
    cdp.probeVisibility = "visible";

    const status = await replayWithFocusEmulation(cdp, "tab-a", async () => {});

    assert.equal(status, "unverified");
  });

  it("reports dropped when the page is still hidden after the toggle", async () => {
    const cdp = fake();
    cdp.probeSeen = false;
    cdp.probeVisibility = "hidden";

    const status = await replayWithFocusEmulation(cdp, "tab-a", async () => {});

    assert.equal(status, "dropped");
  });

  it("reports unknown when the reading is inconclusive", async () => {
    const cdp = fake();
    cdp.probeUnreadable = true;

    const status = await replayWithFocusEmulation(cdp, "tab-a", async () => {});

    assert.equal(status, "unknown");
  });

  it("reports skipped, replays nothing, and takes the probe back down", async () => {
    const cdp = fake();
    cdp.failEmulation = true;

    let replayed = false;
    const status = await replayWithFocusEmulation(cdp, "tab-a", async () => {
      replayed = true;
    });

    assert.equal(status, "skipped");
    assert.equal(replayed, false);
    assert.deepEqual(trace(cdp), ["probe:arm", "emulation:true", "probe:read"]);
  });

  it("switches emulation back off and still reads the probe when the replay throws", async () => {
    const cdp = fake();

    await assert.rejects(
      replayWithFocusEmulation(cdp, "tab-a", async () => {
        throw new Error("Target closed");
      }),
      /Target closed/,
    );
    assert.deepEqual(trace(cdp), [
      "probe:arm",
      "emulation:true",
      "probe:read",
      "emulation:false",
    ]);
  });
});

describe("withTargetInputLock", () => {
  it("runs same-target sections in FIFO order", async () => {
    const order: string[] = [];

    await Promise.all([
      withTargetInputLock("tab-a", async () => {
        order.push("a1:start");
        await new Promise((resolve) => setTimeout(resolve, 20));
        order.push("a1:end");
      }),
      withTargetInputLock("tab-a", async () => {
        order.push("a2:start");
        order.push("a2:end");
      }),
    ]);

    assert.deepEqual(order, ["a1:start", "a1:end", "a2:start", "a2:end"]);
  });

  it("keeps different targets parallel", async () => {
    // A barrier: both sections must be in flight at once. A global lock would
    // leave the first one waiting and the guard would trip.
    let arrived = 0;
    let release = () => {};
    const bothInFlight = new Promise<void>((resolve) => {
      release = () => {
        arrived += 1;
        if (arrived === 2) resolve();
      };
    });
    const joinBarrier = async () => {
      release();
      await bothInFlight;
    };
    const timeout = new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error("sections were serialized across targets")), 2000),
    );

    const run = Promise.all([
      withTargetInputLock("tab-a", joinBarrier),
      withTargetInputLock("tab-b", joinBarrier),
    ]);

    await Promise.race([run, timeout]);
  });

  it("keeps running after a rejected section", async () => {
    const first = withTargetInputLock("tab-a", async () => {
      throw new Error("boom");
    });
    // Queued behind the failing one before it settles.
    const second = withTargetInputLock("tab-a", async () => "after");

    await assert.rejects(first, /boom/);
    assert.equal(await second, "after", "a rejected predecessor must not wedge the queue");
  });

  it("starts a queued section while the previous one is still running, after the wait budget", async () => {
    // The wait budget is what keeps a dead CDP socket from wedging the tab
    // forever: the section runs anyway, with a warning.
    const WAIT_BUDGET_MS = 50;
    // Date.now() rounds to whole milliseconds and the event loop can schedule
    // the timer a millisecond or two late/early, so a budget wait can measure
    // slightly under the nominal budget. The tolerance covers that jitter
    // without weakening the check: a section that never waits still measures
    // near zero and fails the assertion.
    const WAIT_BUDGET_TOLERANCE_MS = 5;

    let release = () => {};
    const stuck = withTargetInputLock("tab-a", () =>
      new Promise<void>((resolve) => {
        release = resolve;
      }),
    );

    const started = performance.now();
    const result = await withTargetInputLock(
      "tab-a",
      async () => "ran anyway",
      WAIT_BUDGET_MS,
    );
    const waited = performance.now() - started;

    assert.equal(result, "ran anyway");
    assert.ok(
      waited >= WAIT_BUDGET_MS - WAIT_BUDGET_TOLERANCE_MS,
      `queued section did not wait for the budget (${waited.toFixed(1)}ms)`,
    );
    release();
    await stuck;
  });

  it("does not leave its wait timer behind when the predecessor settles", async () => {
    // `Promise.race` alone leaves the 30s budget pending after the predecessor
    // wins, one timer per queued section — enough to keep a Node process alive
    // for the whole budget (the two-file suite went 2.6s -> 30s without the
    // clearTimeout).
    const activeTimeouts = () =>
      process.getActiveResourcesInfo().filter((resource) => resource === "Timeout").length;

    const before = activeTimeouts();
    let release = () => {};
    const first = withTargetInputLock("tab-a", () =>
      new Promise<void>((resolve) => {
        release = resolve;
      }),
    );
    const queued = withTargetInputLock("tab-a", async () => "second");
    release();
    await Promise.all([first, queued]);
    // Let any leftover timer fire or be collected before counting.
    await new Promise((resolve) => setTimeout(resolve, 10));

    assert.ok(
      activeTimeouts() <= before,
      `wait timer leaked: ${before} before, ${activeTimeouts()} after`,
    );
  });

  it("drops the chain entry once the section completes", async () => {
    await withTargetInputLock("tab-a", async () => undefined);
    assert.equal(pendingInputLockCount(), 0);

    // A leaked entry would also make the next run wait for a settled promise.
    assert.equal(await withTargetInputLock("tab-a", async () => "ok"), "ok");
  });

  it("drops the chain entry when the section throws synchronously", async () => {
    await assert.rejects(
      withTargetInputLock("tab-a", (() => {
        throw new Error("sync boom");
      }) as () => Promise<never>),
      /sync boom/,
    );
    assert.equal(pendingInputLockCount(), 0);
  });
});
