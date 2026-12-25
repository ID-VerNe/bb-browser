/**
 * screenshot flags: --full (protocol fullPage), --wait-for, --wait-network-idle
 * and --timeout. Waits are CLI orchestration over existing eval/network
 * commands; fullPage is a single protocol field read by the daemon (#145).
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Request, Response } from "@bb-browser/shared";
import { screenshotCommand } from "../commands/screenshot.js";
import { countInFlightRequests, waitForNetworkIdle } from "../wait-for.js";

const noEnsure = async () => {};

function screenshotResponse(): Response {
  return {
    result: {
      dataUrl: "data:image/png;base64,Zm9v",
      path: "pinix://browser/screenshots/test.png",
      fullPage: true,
    },
  };
}

function withTempOutput<T>(run: (outputPath: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(path.join(tmpdir(), "bb-shot-cli-"));
  return run(path.join(dir, "out.png")).finally(() => {
    rmSync(dir, { recursive: true, force: true });
  });
}

interface FakeTimer {
  id: number;
  at: number;
  fn: (...args: unknown[]) => void;
  args: unknown[];
}

interface FakeClock {
  readonly now: number;
  readonly delays: number[];
  setNow(value: number): void;
  advance(ms: number): Promise<void>;
  flush(): Promise<void>;
}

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
    globalThis.setImmediate = realSetImmediate;
  }
}

describe("screenshot command", () => {
  it("sends fullPage only when --full is set", async () => {
    const requests: Request[] = [];
    const send = async (request: Request): Promise<Response> => {
      requests.push(request);
      return screenshotResponse();
    };

    await withTempOutput(async (outputPath) => {
      await screenshotCommand(outputPath, { tabId: "ab12", json: true, ensure: noEnsure, send });
      await screenshotCommand(outputPath, { tabId: "ab12", json: true, full: true, ensure: noEnsure, send });
    });

    assert.equal(requests.length, 2);
    assert.equal(requests[0].method, "screenshot");
    assert.equal(requests[0].fullPage, undefined);
    assert.equal(requests[0].includeBase64, true);
    assert.equal(requests[1].fullPage, true);
  });

  it("fails loudly when --full reaches an old daemon that ignores fullPage", async () => {
    const requests: Request[] = [];
    const send = async (request: Request): Promise<Response> => {
      requests.push(request);
      return {
        result: {
          dataUrl: "data:image/png;base64,Zm9v",
          path: "pinix://browser/screenshots/old.png",
        },
      };
    };

    await withTempOutput(async (outputPath) => {
      await assert.rejects(
        screenshotCommand(outputPath, {
          tabId: "ab12",
          full: true,
          json: true,
          ensure: noEnsure,
          send,
        }),
        /Daemon does not support full-page screenshots \(--full\)/,
      );
      assert.equal(existsSync(outputPath), false, "must not save a viewport-only image");
    });
    assert.equal(requests[0].fullPage, true);
  });

  it("rejects an invalid timeout before ensuring the daemon", async () => {
    const requests: Request[] = [];
    let ensured = 0;
    const ensure = async () => {
      ensured += 1;
    };
    const send = async (request: Request): Promise<Response> => {
      requests.push(request);
      return screenshotResponse();
    };

    await assert.rejects(
      screenshotCommand(undefined, {
        tabId: "ab12",
        timeoutMs: 3_000_000_000,
        waitFor: "true",
        ensure,
        send,
      }),
      /--timeout must be at most 2147483647ms/,
    );
    await assert.rejects(
      screenshotCommand(undefined, { tabId: "ab12", timeoutMs: 0, ensure, send }),
      /--timeout must be a positive number/,
    );
    assert.equal(ensured, 0);
    assert.deepEqual(requests, []);
  });

  it("waits for --wait-for before taking the screenshot", async () => {
    const requests: Request[] = [];
    let evalIndex = 0;
    const send = async (request: Request): Promise<Response> => {
      requests.push(request);
      if (request.method === "eval") {
        const results = [false, true];
        return { result: { result: results[Math.min(evalIndex++, results.length - 1)] } };
      }
      return screenshotResponse();
    };

    await withTempOutput(async (outputPath) => {
      await screenshotCommand(outputPath, {
        tabId: "ab12",
        json: true,
        waitFor: "document.querySelector('#app') !== null",
        timeoutMs: 2000,
        ensure: noEnsure,
        send,
      });
    });

    assert.deepEqual(
      requests.map((request) => request.method),
      ["eval", "eval", "screenshot"],
    );
    assert.equal(requests.at(-1)?.tabId, "ab12");
  });

  it("waits for a 500ms quiet window before screenshotting with --wait-network-idle", async () => {
    await withFakeClock(async (clock) => {
      const requests: Request[] = [];
      const send = async (request: Request): Promise<Response> => {
        requests.push(request);
        if (request.method === "network") {
          return { result: { pendingRequests: 0, networkRequests: [], tab: "ab12", cursor: 0 } };
        }
        return screenshotResponse();
      };

      await withTempOutput(async (outputPath) => {
        const run = screenshotCommand(outputPath, {
          tabId: "ab12",
          json: true,
          waitNetworkIdle: true,
          timeoutMs: 2000,
          ensure: noEnsure,
          send,
        });
        let done = false;
        run.then(() => {
          done = true;
        });

        await clock.flush();
        assert.equal(done, false, "must not screenshot before the idle window elapses");
        assert.equal(requests.some((request) => request.method === "screenshot"), false);
        assert.equal(requests[0].method, "network");
        assert.equal(requests[0].action, "requests");
        assert.equal(requests[0].limit, 1, "new daemon polls only need the count");

        await clock.advance(499);
        assert.equal(done, false, "499ms of quiet is not idle yet");
        await clock.advance(1);
        await clock.flush();
        assert.equal(done, true);
        assert.equal(requests.at(-1)?.method, "screenshot");
      });
    });
  });

  it("times out --wait-network-idle without taking a screenshot", async () => {
    await withFakeClock(async (clock) => {
      const requests: Request[] = [];
      const send = async (request: Request): Promise<Response> => {
        requests.push(request);
        if (request.method === "network") {
          return { result: { pendingRequests: 1, networkRequests: [], tab: "ab12", cursor: 0 } };
        }
        return screenshotResponse();
      };

      const run = screenshotCommand(undefined, {
        tabId: "ab12",
        waitNetworkIdle: true,
        timeoutMs: 120,
        ensure: noEnsure,
        send,
      });
      let timedOut = false;
      run.catch(() => {
        timedOut = true;
      });

      await clock.flush();
      await clock.advance(120);
      assert.equal(timedOut, true);
      await assert.rejects(run, /Timed out after 120ms waiting for network idle/);
      assert.equal(requests.some((request) => request.method === "screenshot"), false);
    });
  });

  it("surfaces a network polling error instead of screenshotting", async () => {
    const requests: Request[] = [];
    const send = async (request: Request): Promise<Response> => {
      requests.push(request);
      if (request.method === "network") return { error: { message: "boom" } };
      return screenshotResponse();
    };

    await assert.rejects(
      screenshotCommand(undefined, {
        tabId: "ab12",
        waitNetworkIdle: true,
        timeoutMs: 1000,
        ensure: noEnsure,
        send,
      }),
      /--wait-network-idle failed: boom/,
    );
    assert.equal(requests.some((request) => request.method === "screenshot"), false);
  });

  it("falls back to the full request list for daemons without pendingRequests", async () => {
    await withFakeClock(async (clock) => {
      const requests: Request[] = [];
      const send = async (request: Request): Promise<Response> => {
        requests.push(request);
        return { result: { networkRequests: [], tab: "ab12", cursor: 0 } };
      };

      const run = waitForNetworkIdle({
        tabId: "ab12",
        timeoutMs: 1000,
        send,
        idleMs: 500,
        pollMs: 100,
      });
      let done = false;
      run.then(() => {
        done = true;
      });

      await clock.flush();
      assert.equal(requests[0].limit, 1);
      assert.equal(requests[1].limit, 500, "legacy daemon retries with the full list");
      await clock.advance(500);
      assert.equal(done, true);
    });
  });

  it("dedupes legacy redirect entries by requestId, keeping the latest hop", () => {
    const base = { url: "https://example.com/a", method: "GET", type: "XHR", timestamp: 1 };
    const requests = [
      // Previous redirect hop: responseReceived never fired for it, so the
      // stale array entry still has no status.
      { ...base, requestId: "r1" },
      // Current hop for the same requestId already got its headers.
      { ...base, requestId: "r1", status: 200 },
      // A genuinely pending request.
      { ...base, requestId: "r2" },
    ];
    assert.equal(countInFlightRequests(requests), 1);

    // If the last hop for an id is still pending, it counts once (not twice).
    assert.equal(
      countInFlightRequests([
        { ...base, requestId: "r1", status: 302 },
        { ...base, requestId: "r1" },
      ]),
      1,
    );
  });

  it("ignores legacy entries whose latest hop failed or is a long-lived stream", () => {
    const base = { url: "https://example.com/a", method: "GET", type: "XHR", timestamp: 1 };
    assert.equal(
      countInFlightRequests([
        { ...base, requestId: "r1" },
        { ...base, requestId: "r1", failed: true },
        { ...base, requestId: "ws", type: "WebSocket" },
        { ...base, requestId: "es", type: "EventSource" },
        { ...base, requestId: "m", type: "Media" },
      ]),
      0,
    );
  });

  it("counts unresponded legacy requests as in-flight until they finish", async () => {
    let polls = 0;
    let finished = false;
    const send = async (): Promise<Response> => {
      polls += 1;
      return {
        result: {
          networkRequests: [
            { requestId: "r1", url: "https://example.com/api", method: "GET", type: "XHR", timestamp: 1, ...(finished ? { status: 200, failed: false } : {}) },
          ],
          tab: "ab12",
          cursor: 0,
        },
      };
    };

    const run = waitForNetworkIdle({
      tabId: "ab12",
      timeoutMs: 3000,
      send,
      idleMs: 100,
      pollMs: 20,
    });
    let done = false;
    run.then(() => {
      done = true;
    });

    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(done, false, "pending request must keep the wait open");
    finished = true;
    await run;
    assert.equal(done, true);
    assert.ok(polls > 1);
  });

  it("forwards --ref (stripping @), --format, and --quality and strips any image/* data URL prefix", async () => {
    const requests: Request[] = [];
    const send = async (request: Request): Promise<Response> => {
      requests.push(request);
      return {
        result: {
          dataUrl: "data:image/jpeg;base64,aGVsbG8=",
          path: "pinix://browser/screenshots/test.jpeg",
          fullPage: false,
        },
      };
    };

    await withTempOutput(async (outputPath) => {
      const jpgPath = outputPath.replace(/\.png$/, ".jpeg");
      await screenshotCommand(jpgPath, {
        tabId: "ab12",
        json: true,
        ref: "@3",
        format: "jpeg",
        quality: 80,
        ensure: noEnsure,
        send,
      });
      assert.equal(readFileSync(jpgPath, "utf8"), "hello");
    });

    assert.equal(requests.length, 1);
    assert.equal(requests[0].ref, "3");
    assert.equal(requests[0].format, "jpeg");
    assert.equal(requests[0].quality, 80);
  });

  it("strips data:image/webp;base64, prefix and uses matching default extension when path is omitted", async () => {
    const logs: string[] = [];
    const origLog = console.log;
    console.log = (...args: unknown[]) => {
      logs.push(args.map(String).join(" "));
    };
    let savedPath: string | undefined;
    try {
      const send = async (): Promise<Response> => ({
        result: {
          dataUrl: "data:image/webp;base64,d2VicA==",
          path: "pinix://browser/screenshots/test.webp",
          fullPage: false,
        },
      });
      await screenshotCommand(undefined, {
        tabId: "ab12",
        json: true,
        format: "webp",
        quality: 0,
        ensure: noEnsure,
        send,
      });
      const parsed = JSON.parse(logs[0] ?? "{}") as { path?: string };
      savedPath = parsed.path;
      assert.ok(savedPath?.endsWith(".webp"), `expected .webp default path, got ${savedPath}`);
      assert.equal(readFileSync(savedPath!, "utf8"), "webp");
    } finally {
      console.log = origLog;
      if (savedPath && existsSync(savedPath)) rmSync(savedPath, { force: true });
    }
  });

  it("rejects --full + --ref, --quality with png, invalid format, and out-of-range quality before ensure()", async () => {
    let ensured = 0;
    const ensure = async () => {
      ensured += 1;
    };
    const requests: Request[] = [];
    const send = async (request: Request): Promise<Response> => {
      requests.push(request);
      return screenshotResponse();
    };

    await assert.rejects(
      screenshotCommand(undefined, { tabId: "ab12", full: true, ref: "@1", ensure, send }),
      /Cannot combine --full with --ref/,
    );
    await assert.rejects(
      screenshotCommand(undefined, { tabId: "ab12", quality: 80, ensure, send }),
      /--quality is only supported for jpeg and webp formats/,
    );
    await assert.rejects(
      screenshotCommand(undefined, { tabId: "ab12", format: "png", quality: 50, ensure, send }),
      /--quality is only supported for jpeg and webp formats/,
    );
    await assert.rejects(
      screenshotCommand(undefined, { tabId: "ab12", format: "gif", ensure, send }),
      /--format must be one of png, jpeg, webp/,
    );
    await assert.rejects(
      screenshotCommand(undefined, { tabId: "ab12", format: "jpeg", quality: 101, ensure, send }),
      /--quality must be between 0 and 100/,
    );
    await assert.rejects(
      screenshotCommand(undefined, { tabId: "ab12", format: "webp", quality: -1, ensure, send }),
      /--quality must be between 0 and 100/,
    );
    await assert.rejects(
      screenshotCommand(undefined, { tabId: "ab12", ref: " @ ", ensure, send }),
      /--ref must be a non-empty element ref/,
    );

    assert.equal(ensured, 0);
    assert.deepEqual(requests, []);
  });
});
