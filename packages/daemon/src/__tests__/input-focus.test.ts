/**
 * `replayWithFocusEmulation` — the two properties that cannot be observed from
 * `dispatchRequest` alone (#36):
 *
 *   1. the enable → replay → read → disable section is atomic **per target**, so
 *      two concurrent clicks on one tab cannot close each other's window;
 *   2. different targets stay parallel — a global lock would serialize unrelated
 *      clicks behind one another.
 *
 * Plus the bookkeeping: no leaked chain entries and a failed replay does not
 * wedge the next one.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { CdpConnection } from "../cdp-connection.js";
import { pendingReplayCount, replayWithFocusEmulation } from "../input-focus.js";

type RecordedCall = {
  method: string;
  tool?: string;
  enabled?: boolean;
};

/** Minimal CDP double: records the calls a replay makes, in order. */
class FakeCdp {
  readonly calls: RecordedCall[] = [];
  /** What the next probe read reports. */
  probeSeen = true;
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
      this.tokens.set(targetId, token);
      return true as T;
    }
    if (expression.includes("guard.token")) {
      return {
        token: this.tokens.get(targetId) ?? null,
        seen: this.probeSeen,
        visibility: "visible",
      } as T;
    }
    return undefined as T;
  }
}

function fake(): FakeCdp & CdpConnection {
  return new FakeCdp() as unknown as FakeCdp & CdpConnection;
}

/** Enable/disable and replay markers, in the order they were observed. */
function trace(cdp: FakeCdp): string[] {
  return cdp.calls
    .filter((call) => call.method === "Test.marker" || call.method === "Emulation.setFocusEmulationEnabled")
    .map((call) =>
      call.method === "Test.marker" ? `replay:${call.tool}` : `emulation:${call.enabled}`,
    );
}

describe("replayWithFocusEmulation", () => {
  it("wraps the replay in one enable/disable pair", async () => {
    const cdp = fake();

    const status = await replayWithFocusEmulation(cdp, "tab-a", async () => {
      await cdp.sessionCommand("tab-a", "Test.marker", { name: "a" });
    });

    assert.equal(status, "delivered");
    assert.deepEqual(trace(cdp), ["emulation:true", "replay:a", "emulation:false"]);
  });

  it("serializes two clicks on the same target", async () => {
    const cdp = fake();

    await Promise.all([
      replayWithFocusEmulation(cdp, "tab-a", async () => {
        await cdp.sessionCommand("tab-a", "Test.marker", { name: "a1" });
      }),
      replayWithFocusEmulation(cdp, "tab-a", async () => {
        await cdp.sessionCommand("tab-a", "Test.marker", { name: "a2" });
      }),
    ]);

    // Without the per-target chain this interleaves (enable, enable, ...) and the
    // second replay runs with emulation already switched off.
    assert.deepEqual(trace(cdp), [
      "emulation:true",
      "replay:a1",
      "emulation:false",
      "emulation:true",
      "replay:a2",
      "emulation:false",
    ]);
  });

  it("keeps different targets parallel", async () => {
    const cdp = fake();
    // A barrier: both replays must be in flight at the same time. A global lock
    // would leave the first one waiting forever.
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
      setTimeout(() => reject(new Error("replays were serialized across targets")), 2000),
    );

    const run = Promise.all([
      replayWithFocusEmulation(cdp, "tab-a", async () => {
        await cdp.sessionCommand("tab-a", "Test.marker", { name: "a" });
        await joinBarrier();
      }),
      replayWithFocusEmulation(cdp, "tab-b", async () => {
        await cdp.sessionCommand("tab-b", "Test.marker", { name: "b" });
        await joinBarrier();
      }),
    ]);

    assert.deepEqual(await Promise.race([run, timeout]), ["delivered", "delivered"]);
  });

  it("reports skipped without replaying when the toggle cannot be enabled", async () => {
    const cdp = fake();
    cdp.failEmulation = true;

    let replayed = false;
    const status = await replayWithFocusEmulation(cdp, "tab-a", async () => {
      replayed = true;
    });

    assert.equal(status, "skipped");
    assert.equal(replayed, false);
    // No stray disable either.
    assert.deepEqual(trace(cdp), ["emulation:true"]);
  });

  it("reports dropped when the replay probe misses", async () => {
    const cdp = fake();
    cdp.probeSeen = false;

    const status = await replayWithFocusEmulation(cdp, "tab-a", async () => {});

    assert.equal(status, "dropped");
  });

  it("switches emulation back off and keeps the chain usable when the replay throws", async () => {
    const cdp = fake();

    await assert.rejects(
      replayWithFocusEmulation(cdp, "tab-a", async () => {
        throw new Error("Target closed");
      }),
      /Target closed/,
    );
    assert.deepEqual(trace(cdp), ["emulation:true", "emulation:false"]);
    assert.equal(pendingReplayCount(), 0, "the chain entry must not leak");

    // A failure must not wedge the next click on the same tab.
    const status = await replayWithFocusEmulation(cdp, "tab-a", async () => {
      await cdp.sessionCommand("tab-a", "Test.marker", { name: "after" });
    });
    assert.equal(status, "delivered");
    assert.deepEqual(trace(cdp).slice(-3), [
      "emulation:true",
      "replay:after",
      "emulation:false",
    ]);
  });

  it("drops the chain entry once the section completes", async () => {
    const cdp = fake();

    await replayWithFocusEmulation(cdp, "tab-a", async () => {});
    assert.equal(pendingReplayCount(), 0);

    // A leaked entry would also break the next run on that target.
    const status = await replayWithFocusEmulation(cdp, "tab-a", async () => {});
    assert.equal(status, "delivered");
  });
});
