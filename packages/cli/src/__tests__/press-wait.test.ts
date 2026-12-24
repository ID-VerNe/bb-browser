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
    return { result: {} };
  };
}

const noEnsure = async () => {};

interface FakeTimer {
  id: number;
  at: number;
  fn: (...args: unknown[]) => void;
  args: unknown[];
}

interface FakeClock {
  readonly now: number;
  /** Every setTimeout delay requested while the clock is installed. */
  readonly delays: number[];
  setNow(value: number): void;
  advance(ms: number): Promise<void>;
  flush(): Promise<void>;
}

/**
 * A deterministic clock for the wait-loop tests. Wall-clock upper bounds turn
 * scheduler overshoot into false reds (#44); driving the timers ourselves lets
 * the assertions describe semantics ("timeout wins at the deadline", "sleep is
 * derived from remaining") instead of how busy the CI machine happened to be.
 * Globals are restored in `finally` so the rest of the file runs untouched.
 */
async function withFakeClock<T>(run: (clock: FakeClock) => Promise<T>): Promise<T> {
  const realNow = Date.now;
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  const realSetImmediate = globalThis.setImmediate;
  let now = 1_700_000_000_000;
  let nextId = 1;
  const timers = new Map<number, FakeTimer>();
  const delays: number[] = [];
  const flush = async () => {
    await new Promise<void>(resolve => realSetImmediate(resolve));
  };

  globalThis.Date.now = () => now;
  globalThis.setTimeout = ((callback: (...args: unknown[]) => void, delay = 0, ...args: unknown[]) => {
    const id = nextId++;
    timers.set(id, { id, at: now + delay, fn: callback, args });
    delays.push(delay);
    return id as unknown as ReturnType<typeof setTimeout>;
  }) as typeof setTimeout;
  globalThis.clearTimeout = ((id: unknown) => {
    timers.delete(id as number);
  }) as typeof clearTimeout;

  const clock: FakeClock = {
    get now() {
      return now;
    },
    delays,
    setNow(value: number) {
      now = value;
    },
    async advance(ms: number) {
      const target = now + ms;
      for (;;) {
        const due = [...timers.values()]
          .filter(timer => timer.at <= target)
          .sort((a, b) => a.at - b.at || a.id - b.id)[0];
        if (!due) break;
        timers.delete(due.id);
        now = due.at;
        due.fn(...due.args);
        await flush();
      }
      now = target;
      await flush();
    },
    flush,
  };

  try {
    return await run(clock);
  } finally {
    globalThis.Date.now = realNow;
    globalThis.setTimeout = realSetTimeout;
    globalThis.clearTimeout = realClearTimeout;
  }
}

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

  it("spends the whole budget before giving up and sleeps only the remaining time", async () => {
    await withFakeClock(async clock => {
      const requests: Request[] = [];
      const run = pressCommand("Enter", {
        waitFor: "false",
        timeoutMs: 120,
        json: true,
        ensure: noEnsure,
        send: recordingSender([{ result: false }], requests),
      });
      let timedOut = false;
      run.catch(() => {
        timedOut = true;
      });

      await clock.flush();
      await clock.advance(100);
      assert.equal(timedOut, false, "must not give up before the 120ms deadline");

      await clock.advance(20);
      assert.equal(timedOut, true, "must give up exactly when the deadline arrives");
      await assert.rejects(run, /Timed out after 120ms waiting for: false/);

      // A race timer and a poll sleep are scheduled per iteration. The sleeps
      // must be [100, 20], not [100, 100]: the old wall-clock bound existed to
      // catch a fixed 100ms sleep overshooting the 120ms budget (#44).
      assert.deepEqual(clock.delays, [120, 100, 20, 20], "poll sleeps must use the remaining budget");
      assert.equal(requests.some(r => r.method === "press"), false, "no key may be sent on timeout");
    });
  });

  it("bounds a slow eval request by racing it against the deadline", async () => {
    // The daemon gives an eval up to 30s. Awaiting it unchecked means
    // --timeout 50 can block for seconds and still press afterwards.
    await withFakeClock(async clock => {
      const requests: Request[] = [];
      let evalResolved = false;
      let resolveEval: (() => void) | undefined;
      const run = pressCommand("Enter", {
        waitFor: "true",
        timeoutMs: 50,
        json: true,
        ensure: noEnsure,
        send: async (request: Request) => {
          requests.push(request);
          if (request.method !== "eval") return { result: { result: true } };
          return new Promise<Response>(resolve => {
            resolveEval = () => {
              evalResolved = true;
              resolve({ result: { result: true } });
            };
          });
        },
      });
      let timedOut = false;
      run.catch(() => {
        timedOut = true;
      });

      await clock.flush();
      await clock.advance(50);
      assert.equal(timedOut, true, "the deadline must win while the eval is still pending");
      await assert.rejects(run, /Timed out after 50ms/);
      assert.equal(evalResolved, false, "the eval must not have been awaited");
      assert.equal(requests.some(r => r.method === "press"), false);

      // Resolve the losing request so no promise is left dangling.
      resolveEval?.();
    });
  });

  it("does not press when the predicate wins the race at the deadline", async () => {
    // Mutation guard for press.ts: removing the deadline re-check before the
    // key is sent makes this test fail (the key would be pressed after 50ms).
    await withFakeClock(async clock => {
      const requests: Request[] = [];
      let resolveEval: ((response: Response) => void) | undefined;
      const run = pressCommand("Enter", {
        waitFor: "true",
        timeoutMs: 50,
        json: true,
        ensure: noEnsure,
        send: async (request: Request) => {
          requests.push(request);
          if (request.method !== "eval") return { result: { result: true } };
          return new Promise<Response>(resolve => {
            resolveEval = resolve;
          });
        },
      });
      let timedOut = false;
      run.catch(() => {
        timedOut = true;
      });

      await clock.flush();
      assert.ok(resolveEval, "the eval request must have been sent");
      // Reach the deadline without firing the race timer, then let the eval
      // response win. Date.now() is already at the deadline, so the re-check
      // must reject instead of pressing.
      const deadline = clock.now + 50;
      clock.setNow(deadline);
      resolveEval({ result: { result: true } });
      await clock.flush();

      assert.equal(timedOut, true, "a true predicate at the deadline must still time out");
      await assert.rejects(run, /Timed out after 50ms/);
      assert.equal(requests.some(r => r.method === "press"), false, "no key may be sent after the deadline");
    });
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

describe("press modifier chords (#201)", () => {
  it("splits Ctrl/Cmd aliases into a canonical main key and modifiers", async () => {
    const cases: Array<[string, string, string[]]> = [
      ["ctrl+v", "v", ["Control"]],
      ["Control+V", "V", ["Control"]],
      ["control+v", "v", ["Control"]],
      ["Meta+V", "V", ["Meta"]],
      ["cmd+v", "v", ["Meta"]],
      ["Shift+Tab", "Tab", ["Shift"]],
      ["option+arrowleft", "arrowleft", ["Alt"]],
    ];
    for (const [input, key, modifiers] of cases) {
      const requests: Request[] = [];
      await pressCommand(input, {
        json: true,
        ensure: noEnsure,
        send: async (request) => {
          requests.push(request);
          return { result: {} };
        },
      });
      const press = requests.find((r) => r.method === "press");
      assert.equal(press?.key, key, input);
      assert.deepEqual(press?.modifiers, modifiers, input);
    }
  });

  it("rejects a misspelled modifier before ensuring the daemon or sending a press", async () => {
    const requests: Request[] = [];
    let ensured = 0;
    const logs: string[] = [];
    const originalLog = console.log;
    console.log = (...args: unknown[]) => logs.push(args.join(" "));

    try {
      await assert.rejects(
        pressCommand("Crtl+V", {
          json: true,
          tabId: "ab12",
          ensure: async () => {
            ensured += 1;
          },
          send: async (request) => {
            requests.push(request);
            return { result: {} };
          },
        }),
        /无法识别的修饰键："Crtl"（是否想写 Control？）.*支持 Control\/Ctrl/,
      );
    } finally {
      console.log = originalLog;
    }

    assert.equal(ensured, 0, "an invalid chord must not start or connect the daemon");
    assert.deepEqual(requests, [], "no press request may be sent for a typo");
    assert.deepEqual(logs, [], "the command must not print a successful key press");
  });

  it("accepts a modifier-only chord such as Control+Shift", async () => {
    const requests: Request[] = [];
    const logs: string[] = [];
    const origLog = console.log;
    console.log = (...args: unknown[]) => logs.push(args.join(" "));
    try {
      await pressCommand("Control+Shift", {
        ensure: noEnsure,
        send: async (request) => {
          requests.push(request);
          return { result: { tab: "t1", seq: 1 } };
        },
      });
    } finally {
      console.log = origLog;
    }
    const press = requests.find((r) => r.method === "press");
    assert.equal(press?.key, "");
    assert.deepEqual(press?.modifiers, ["Control", "Shift"]);
    assert.ok(
      logs.some((line) => line.includes("已按下: Control+Shift")),
      `display must not have a trailing '+': ${logs.join("\n")}`,
    );
  });

  it("prints the paste warning to stderr in text mode", async () => {
    const errors: string[] = [];
    const logs: string[] = [];
    const origError = console.error;
    const origLog = console.log;
    console.error = (...args: unknown[]) => errors.push(args.join(" "));
    console.log = (...args: unknown[]) => logs.push(args.join(" "));
    try {
      await pressCommand("Control+V", {
        ensure: noEnsure,
        send: async () => ({
          result: { tab: "t1", seq: 1, warning: "Ctrl/Cmd+V 不保证原生粘贴" },
        }),
      });
    } finally {
      console.error = origError;
      console.log = origLog;
    }
    assert.ok(
      logs.some((line) => line.includes("已按下: Control+V")),
      `stdout should show the pressed chord: ${logs.join("\n")}`,
    );
    assert.ok(
      errors.some((line) => line.includes("粘贴")),
      `stderr should carry the paste warning: ${errors.join("\n")}`,
    );
  });
});
