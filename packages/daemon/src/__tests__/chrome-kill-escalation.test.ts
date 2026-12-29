/**
 * #295: the managed Chrome supervisor escalates SIGTERM to SIGKILL when the
 * owned process ignores the graceful signal and does not exit within the
 * configurable budget. White-box: terminateChild is private.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { ManagedChromeSupervisor } from "../chrome-supervisor.js";

interface FakeChild {
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
  killed: boolean;
  signals: string[];
  kill(signal?: NodeJS.Signals | number): boolean;
}

function makeChild(): FakeChild {
  const child: FakeChild = {
    exitCode: null,
    signalCode: null,
    killed: false,
    signals: [],
    kill(signal) {
      this.signals.push(String(signal));
      // Simulate a process that ignores SIGTERM: it stays alive and `killed`
      // is not set by Node because the signal was not delivered/acted upon.
      return true;
    },
  };
  return child;
}

function makeSupervisor(killEscalationMs: number): ManagedChromeSupervisor {
  return new ManagedChromeSupervisor({
    manager: {} as never,
    host: "127.0.0.1",
    port: 9222,
    userDataDir: "/tmp/fake-profile",
    managed: true,
    killEscalationMs,
  });
}

function terminate(sup: ManagedChromeSupervisor, child: FakeChild): void {
  (
    sup as unknown as { terminateChild(c: ChildProcess): void }
  ).terminateChild(child as unknown as ChildProcess);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("ManagedChromeSupervisor kill escalation", () => {
  it("sends SIGKILL after the escalation budget when SIGTERM is ignored", async () => {
    const sup = makeSupervisor(20);
    const child = makeChild();

    terminate(sup, child);
    assert.deepEqual(child.signals, ["SIGTERM"]);

    await sleep(80);

    assert.ok(
      child.signals.includes("SIGKILL"),
      `expected SIGKILL escalation, got ${child.signals.join(",")}`,
    );
    assert.equal(
      child.signals.filter((s) => s === "SIGKILL").length,
      1,
      "the escalation timer must fire at most once",
    );
  });

  it("does not escalate when killEscalationMs is 0", async () => {
    const sup = makeSupervisor(0);
    const child = makeChild();

    terminate(sup, child);
    await sleep(60);

    assert.deepEqual(child.signals, ["SIGTERM"]);
  });
});
