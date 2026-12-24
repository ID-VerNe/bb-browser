/**
 * Unit tests for stale-daemon cleanup (#216).
 *
 * `cleanupStaleDaemon` is extracted from the daemon entry so its failure
 * branches (denied SIGKILL, process surviving SIGKILL, ESRCH race) can be
 * exercised with injected liveness/kill/exit dependencies. The real
 * `daemon.json` path is isolated via BB_BROWSER_HOME set before the module is
 * imported.
 */

import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  mkdirSync,
  rmSync,
  unlinkSync,
  writeFileSync,
  existsSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";

const home = mkdtempSync(path.join(os.tmpdir(), "bb-stale-cleanup-"));
process.env.BB_BROWSER_HOME = home;
const daemonJson = path.join(home, "daemon.json");

const { cleanupStaleDaemon } = await import("../stale-daemon.js");

const PID = 424242;

class ExitCalled extends Error {
  constructor(readonly code: number) {
    super(`process.exit(${code})`);
    this.name = "ExitCalled";
  }
}

interface Harness {
  errors: string[];
  kills: Array<{ pid: number; signal: NodeJS.Signals | number }>;
  cleanupCalls: number;
  exitCodes: number[];
  setAlive: (alive: boolean) => void;
  setKillBehavior: (
    fn: (pid: number, signal: NodeJS.Signals | number) => void,
  ) => void;
  writeRecord: () => void;
  removeRecord: () => void;
  run: () => Promise<void>;
}

function makeHarness(overrides: {
  /** Initial liveness. A sequence lets the process die after N polls. */
  alive?: boolean | boolean[];
  killError?: NodeJS.ErrnoException | null;
  /** Called from process.kill; may mutate liveness or throw. */
  onKill?: (pid: number, signal: NodeJS.Signals | number) => void;
  gracefulTimeoutMs?: number;
  forceKillConfirmMs?: number;
} = {}): Harness {
  const aliveSequence = Array.isArray(overrides.alive)
    ? [...overrides.alive]
    : null;
  // The last sequence value is sticky once the queued values are consumed.
  let alive = Array.isArray(overrides.alive)
    ? (overrides.alive[overrides.alive.length - 1] ?? true)
    : (overrides.alive ?? true);
  const killError: NodeJS.ErrnoException | null = overrides.killError ?? null;
  let killBehavior:
    | ((pid: number, signal: NodeJS.Signals | number) => void)
    | null = overrides.onKill ?? null;

  const errors: string[] = [];
  const kills: Harness["kills"] = [];
  let cleanupCalls = 0;
  const exitCodes: number[] = [];

  const originalConsoleError = console.error;
  console.error = (...args: unknown[]) => {
    errors.push(args.map((arg) => String(arg)).join(" "));
  };

  const writeRecord = () => {
    mkdirSync(home, { recursive: true });
    writeFileSync(
      daemonJson,
      JSON.stringify({
        pid: PID,
        host: "127.0.0.1",
        port: 19999,
        token: "test-token",
      }),
    );
  };

  const removeRecord = () => {
    try {
      unlinkSync(daemonJson);
    } catch {}
  };

  const isAlive = () => {
    if (aliveSequence && aliveSequence.length > 1) {
      // Shift the sequence only while more than one value remains, so the
      // final state is sticky.
      return aliveSequence.shift() as boolean;
    }
    return alive;
  };

  const run = async () => {
    try {
      await cleanupStaleDaemon({
        gracefulTimeoutMs: overrides.gracefulTimeoutMs ?? 0,
        forceKillConfirmMs: overrides.forceKillConfirmMs ?? 0,
        pollIntervalMs: 0,
        sleep: async () => {},
        isAlive,
        kill: (pid, signal) => {
          kills.push({ pid, signal });
          if (killBehavior) {
            killBehavior(pid, signal);
            return;
          }
          if (killError) throw killError;
        },
        requestGracefulShutdown: async () => {},
        cleanupJson: () => {
          cleanupCalls += 1;
          removeRecord();
        },
        exit: (code) => {
          exitCodes.push(code);
          throw new ExitCalled(code);
        },
      });
    } finally {
      console.error = originalConsoleError;
    }
  };

  return {
    errors,
    kills,
    get cleanupCalls() {
      return cleanupCalls;
    },
    exitCodes,
    setAlive: (v) => {
      alive = v;
    },
    setKillBehavior: (fn) => {
      killBehavior = fn;
    },
    writeRecord,
    removeRecord,
    run,
  };
}

beforeEach(() => {
  mkdirSync(home, { recursive: true });
});

afterEach(() => {
  try {
    rmSync(home, { recursive: true, force: true });
  } catch {}
});

describe("cleanupStaleDaemon (#216)", () => {
  it("keeps daemon.json and exits non-zero when SIGKILL is denied (EPERM)", async () => {
    const h = makeHarness({
      killError: Object.assign(new Error(`kill EPERM: ${PID}`), {
        code: "EPERM",
      }),
    });
    h.writeRecord();

    await assert.rejects(h.run(), (error: unknown) => {
      assert.ok(error instanceof ExitCalled);
      assert.equal(error.code, 1);
      return true;
    });

    assert.equal(h.cleanupCalls, 0, "record must not be removed after EPERM");
    assert.ok(existsSync(daemonJson), "daemon.json must survive a denied kill");
    assert.deepEqual(h.exitCodes, [1]);
    assert.equal(h.kills.length, 1);
    assert.equal(h.kills[0].signal, "SIGKILL");

    const output = h.errors.join("\n");
    assert.match(output, new RegExp(`PID ${PID}`));
    assert.match(output, /EPERM/);
    assert.match(output, /daemon\.json/);
    assert.match(output, /Stop-Process|kill -9/);
  });

  it("keeps daemon.json and exits non-zero when the process survives SIGKILL", async () => {
    const h = makeHarness({ alive: true });
    h.writeRecord();
    // SIGKILL succeeds but the injected liveness check still reports alive.
    h.setKillBehavior(() => {});

    await assert.rejects(h.run(), (error: unknown) => {
      assert.ok(error instanceof ExitCalled);
      assert.equal(error.code, 1);
      return true;
    });

    assert.equal(h.cleanupCalls, 0);
    assert.ok(existsSync(daemonJson));
    const output = h.errors.join("\n");
    assert.match(output, new RegExp(`PID ${PID}`));
    assert.match(output, /still alive after SIGKILL/);
    assert.match(output, /Stop-Process|kill -9/);
  });

  it("treats ESRCH from SIGKILL as an already-exited process and cleans up", async () => {
    const h = makeHarness({ alive: true });
    h.writeRecord();
    // The process exits between the liveness check and SIGKILL: kill throws
    // ESRCH and the subsequent liveness poll reports it dead.
    h.setKillBehavior((_pid, _signal) => {
      h.setAlive(false);
      throw Object.assign(new Error(`kill ESRCH: ${PID}`), { code: "ESRCH" });
    });

    await h.run();

    assert.equal(h.cleanupCalls, 1, "ESRCH means the stale record is removable");
    assert.ok(!existsSync(daemonJson));
    assert.deepEqual(h.exitCodes, []);
    assert.equal(h.kills.length, 1);
    assert.ok(
      !h.errors.some((line) => /failed to stop stale daemon/i.test(line)),
    );
  });

  it("removes the record after SIGKILL and confirmation that the process died", async () => {
    const h = makeHarness({ alive: true });
    h.writeRecord();
    h.setKillBehavior(() => h.setAlive(false));

    await h.run();

    assert.equal(h.cleanupCalls, 1);
    assert.ok(!existsSync(daemonJson));
    assert.deepEqual(h.exitCodes, []);
  });

  it("cleans up immediately when the recorded PID is already dead", async () => {
    const h = makeHarness({ alive: false });
    h.writeRecord();

    await h.run();

    assert.equal(h.cleanupCalls, 1);
    assert.ok(!existsSync(daemonJson));
    assert.equal(h.kills.length, 0, "must not signal a dead process");
  });

  it("does nothing when daemon.json is missing", async () => {
    const h = makeHarness();
    h.removeRecord();

    await h.run();

    assert.equal(h.cleanupCalls, 0);
    assert.equal(h.kills.length, 0);
    assert.deepEqual(h.exitCodes, []);
  });

  it("cleans up when the old daemon exits during graceful shutdown", async () => {
    // First liveness poll after the HTTP shutdown request sees it alive;
    // the next poll sees it gone.
    const h = makeHarness({ alive: [true, false], gracefulTimeoutMs: 1000 });
    h.writeRecord();

    await h.run();

    assert.equal(h.cleanupCalls, 1);
    assert.ok(!existsSync(daemonJson));
    assert.equal(h.kills.length, 0, "no force kill needed after clean exit");
  });
});
