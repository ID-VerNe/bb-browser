import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { isProcessAlive } from "../daemon-client.js";

const originalKill = process.kill;
let killCalls: Array<{ pid: number; signal?: NodeJS.Signals | number }>;
let nextError: NodeJS.ErrnoException | null;

function makeErrnoException(code: string): NodeJS.ErrnoException {
  const error = new Error(code) as NodeJS.ErrnoException;
  error.code = code;
  return error;
}

beforeEach(() => {
  killCalls = [];
  nextError = null;
  process.kill = ((pid: number, signal?: NodeJS.Signals | number) => {
    killCalls.push({ pid, signal });
    if (nextError) throw nextError;
  }) as unknown as typeof process.kill;
});

afterEach(() => {
  process.kill = originalKill;
});

describe("isProcessAlive", () => {
  it("treats EPERM as alive because the process exists but cannot be signaled", () => {
    nextError = makeErrnoException("EPERM");

    assert.equal(isProcessAlive(41980), true);
    assert.deepEqual(killCalls, [{ pid: 41980, signal: 0 }]);
  });

  it("treats ESRCH as dead", () => {
    nextError = makeErrnoException("ESRCH");

    assert.equal(isProcessAlive(41980), false);
    assert.deepEqual(killCalls, [{ pid: 41980, signal: 0 }]);
  });

  it("conservatively treats other signal errors as alive", () => {
    nextError = makeErrnoException("EACCES");

    assert.equal(isProcessAlive(41980), true);
  });

  for (const pid of [0, -1, 1.5, Number.NaN]) {
    it(`rejects invalid pid ${String(pid)} without signaling`, () => {
      assert.equal(isProcessAlive(pid), false);
      assert.deepEqual(killCalls, []);
    });
  }

  it("returns true when signal 0 succeeds", () => {
    assert.equal(isProcessAlive(41980), true);
  });
});
