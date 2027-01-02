/**
 * screenshot flags: --full (protocol fullPage), --wait-for, --wait-network-idle
 * and --timeout. Waits are CLI orchestration over existing eval/network
 * commands; fullPage is a single protocol field read by the daemon (#145).
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Request, Response } from "@bb-browser/shared";
import {
  buildScreenshotRequest,
  normalizeScreenshotFormat,
  screenshotCommand,
  validateScreenshotOptions,
} from "../commands/screenshot.js";
import { CliUsageError } from "../cli-errors.js";
import { parseArgs } from "../parse-args.js";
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

  it("parses --annotate as a boolean flag", () => {
    const on = parseArgs(["node", "bb-browser", "screenshot", "out.png", "--annotate", "--tab", "ab12"]);
    assert.equal(on.command, "screenshot");
    assert.deepEqual(on.args, ["out.png"]);
    assert.equal(on.flags.annotate, true);

    const off = parseArgs(["node", "bb-browser", "screenshot", "--annotate=false", "--tab", "ab12"]);
    assert.equal(off.flags.annotate, false);
  });

  it("forwards annotate, prints ref legend in text mode, and includes refs/snapshot in --json", async () => {
    const requests: Request[] = [];
    const snapshotData = {
      snapshot: 'button [ref=0] "Submit"\nlink [ref=1] "Docs"',
      refs: {
        "0": { xpath: "html/body/button", role: "button", name: "Submit", tagName: "button" },
        "1": { xpath: "html/body/a", role: "link", name: "Docs", tagName: "a" },
      },
    };
    const send = async (request: Request): Promise<Response> => {
      requests.push(request);
      return {
        result: {
          dataUrl: "data:image/png;base64,Zm9v",
          path: "pinix://browser/screenshots/annotated.png",
          fullPage: false,
          annotated: true,
          snapshotData,
        },
      };
    };

    const logs: string[] = [];
    const origLog = console.log;
    console.log = (...args: unknown[]) => {
      logs.push(args.map(String).join(" "));
    };

    try {
      await withTempOutput(async (outputPath) => {
        await screenshotCommand(outputPath, {
          tabId: "ab12",
          annotate: true,
          ensure: noEnsure,
          send,
        });
        assert.equal(logs.length, 2);
        assert.match(logs[0], /截图已保存:/);
        assert.equal(logs[1], snapshotData.snapshot);

        logs.length = 0;
        await screenshotCommand(outputPath, {
          tabId: "ab12",
          annotate: true,
          json: true,
          ensure: noEnsure,
          send,
        });
        assert.equal(logs.length, 1);
        const parsed = JSON.parse(logs[0]) as {
          result: {
            screenshotPath: string;
            fullPage?: boolean;
            annotated?: boolean;
            snapshotData?: { refs: Record<string, unknown>; snapshot: string };
            dataUrl?: string;
            path?: string;
          };
          pinixPath?: string;
        };
        assert.equal(parsed.result.screenshotPath, outputPath);
        assert.equal(parsed.result.fullPage, false);
        assert.equal(parsed.result.annotated, true);
        assert.equal(parsed.result.dataUrl, undefined);
        assert.equal(parsed.result.path, undefined);
        assert.equal(parsed.pinixPath, undefined);
        assert.equal(logs[0].includes("pinix://"), false);
        assert.deepEqual(parsed.result.snapshotData?.refs, snapshotData.refs);
        assert.equal(parsed.result.snapshotData?.snapshot, snapshotData.snapshot);
      });
    } finally {
      console.log = origLog;
    }

    assert.equal(requests.length, 2);
    assert.equal(requests[0].annotate, true);
    assert.equal(requests[1].annotate, true);
  });

  it("throws CliCommandError when dataUrl is missing even if internal path is present", async () => {
    const send = async (): Promise<Response> => ({
      result: {
        path: "pinix://browser/screenshots/only-internal.png",
        tab: "ab12",
      },
    });

    await withTempOutput(async (outputPath) => {
      await assert.rejects(
        screenshotCommand(outputPath, {
          tabId: "ab12",
          json: true,
          ensure: noEnsure,
          send,
        }),
        /Screenshot returned no image data/,
      );
      assert.equal(existsSync(outputPath), false, "must not write file when dataUrl is absent");
    });
  });

  it("emits standard Response envelope with screenshotPath, tab, and fullPage without pinix paths", async () => {
    const send = async (): Promise<Response> => ({
      result: {
        dataUrl: "data:image/png;base64,Zm9v",
        path: "pinix://browser/screenshots/test.png",
        tab: "ab12",
        fullPage: true,
      },
    });

    const logs: string[] = [];
    const origLog = console.log;
    console.log = (...args: unknown[]) => {
      logs.push(args.map(String).join(" "));
    };

    try {
      await withTempOutput(async (outputPath) => {
        await screenshotCommand(outputPath, {
          tabId: "ab12",
          full: true,
          json: true,
          ensure: noEnsure,
          send,
        });
        assert.equal(existsSync(outputPath), true);
        assert.equal(logs.length, 1);
        const parsed = JSON.parse(logs[0]) as { result: Record<string, unknown> };
        assert.deepEqual(parsed, {
          result: {
            screenshotPath: outputPath,
            tab: "ab12",
            fullPage: true,
          },
        });
        assert.equal(logs[0].includes("pinix://"), false);
      });
    } finally {
      console.log = origLog;
    }
  });

  it("fails loudly when --annotate reaches an old daemon that ignores annotate", async () => {
    const requests: Request[] = [];
    const send = async (request: Request): Promise<Response> => {
      requests.push(request);
      return {
        result: {
          dataUrl: "data:image/png;base64,Zm9v",
          path: "pinix://browser/screenshots/old.png",
          fullPage: false,
        },
      };
    };

    await withTempOutput(async (outputPath) => {
      await assert.rejects(
        screenshotCommand(outputPath, {
          tabId: "ab12",
          annotate: true,
          ensure: noEnsure,
          send,
        }),
        /Daemon does not support annotated screenshots \(--annotate\)/,
      );
      assert.equal(existsSync(outputPath), false, "must not save an unannotated image");
    });
    assert.equal(requests[0].annotate, true);
  });

  describe("buildScreenshotRequest element clip / format / quality", () => {
    function parsed(args: string[]) {
      return parseArgs(["node", "bb-browser", "screenshot", ...args]);
    }

    it("strips a leading @ from --ref and forwards format/quality", () => {
      const request = buildScreenshotRequest(
        parsed(["--ref", "@3", "--format", "jpg", "--quality", "80", "--tab", "ab12"]),
        { defaultTabId: "ab12" },
      );
      assert.equal(request.method, "screenshot");
      assert.equal(request.ref, "3");
      assert.equal(request.format, "jpeg");
      assert.equal(request.quality, 80);
      assert.equal(request.includeBase64, true);
      assert.equal(request.fullPage, undefined);
    });

    it("forwards --full as fullPage without a ref", () => {
      const request = buildScreenshotRequest(
        parsed(["--full", "--tab", "ab12"]),
        { defaultTabId: "ab12" },
      );
      assert.equal(request.fullPage, true);
      assert.equal(request.ref, undefined);
    });

    it("rejects --full together with --ref", () => {
      assert.throws(
        () =>
          buildScreenshotRequest(
            parsed(["--full", "--ref", "1", "--tab", "ab12"]),
            { defaultTabId: "ab12" },
          ),
        /mutually exclusive|互斥/,
      );
    });

    it("rejects quality for PNG and out-of-range quality", () => {
      assert.throws(
        () => validateScreenshotOptions({ format: "png", quality: 50 }),
        /仅适用于 jpeg\/webp/,
      );
      assert.throws(
        () => validateScreenshotOptions({ format: "jpeg", quality: 120 }),
        /0-100/,
      );
      assert.throws(
        () => validateScreenshotOptions({ format: "webp", quality: -1 }),
        /0-100/,
      );
    });

    it("normalizes jpg alias and rejects unsupported formats", () => {
      assert.equal(normalizeScreenshotFormat("JPG"), "jpeg");
      assert.equal(normalizeScreenshotFormat("webp"), "webp");
      assert.equal(normalizeScreenshotFormat(undefined), "png");
      assert.throws(
        () => normalizeScreenshotFormat("gif"),
        (error: unknown) => error instanceof CliUsageError,
      );
    });

    it("validates before ensure and does not send when --full/--ref conflict", async () => {
      const requests: Request[] = [];
      let ensured = 0;
      const send = async (request: Request): Promise<Response> => {
        requests.push(request);
        return screenshotResponse();
      };
      await assert.rejects(
        screenshotCommand(undefined, {
          tabId: "ab12",
          full: true,
          ref: "1",
          ensure: async () => {
            ensured += 1;
          },
          send,
        }),
        /互斥/,
      );
      assert.equal(ensured, 0);
      assert.deepEqual(requests, []);
    });

    it("forwards --if-changed and --threshold and rejects invalid threshold or non-PNG before ensure", async () => {
      const request = buildScreenshotRequest(
        parsed(["--if-changed", "--threshold", "0.02", "--tab", "ab12"]),
        { defaultTabId: "ab12" },
      );
      assert.equal(request.ifChanged, true);
      assert.equal(request.threshold, 0.02);

      let ensured = 0;
      const send = async (): Promise<Response> => screenshotResponse();
      for (const badThreshold of ["-0.1", "1.5", "not-a-number", ""]) {
        await assert.rejects(
          screenshotCommand(undefined, {
            tabId: "ab12",
            ifChanged: true,
            threshold: badThreshold,
            ensure: async () => { ensured += 1; },
            send,
          }),
          CliUsageError,
        );
      }
      await assert.rejects(
        screenshotCommand(undefined, {
          tabId: "ab12",
          ifChanged: true,
          format: "jpeg",
          ensure: async () => { ensured += 1; },
          send,
        }),
        CliUsageError,
      );
      assert.equal(ensured, 0);
    });

    it("skips writing file and omits screenshotPath when daemon returns changed: false", async () => {
      const tmp = mkdtempSync(path.join(tmpdir(), "bb-shot-ifchanged-"));
      const outPath = path.join(tmp, "should-not-exist.png");
      const logs: string[] = [];
      const origLog = console.log;
      console.log = (...args: unknown[]) => logs.push(args.join(" "));
      try {
        await screenshotCommand(outPath, {
          tabId: "ab12",
          ifChanged: true,
          threshold: "0.01",
          json: true,
          send: async () => ({
            result: {
              changed: false,
              revision: "s1",
              pixelChangeRatio: 0,
              diffPixels: 0,
              totalPixels: 100,
              tab: "ab12",
            },
          }),
        });
        assert.equal(existsSync(outPath), false, "unchanged screenshot must not write to disk");
        const output = JSON.parse(logs.join("\n"));
        assert.equal(output.result.changed, false);
        assert.equal(output.result.revision, "s1");
        assert.equal(output.result.pixelChangeRatio, 0);
        assert.equal(output.result.screenshotPath, undefined);
        assert.equal(output.result.dataUrl, undefined);
      } finally {
        console.log = origLog;
        rmSync(tmp, { recursive: true, force: true });
      }
    });

    it("saves file and reports changed: true, revision, and pixelChangeRatio when changed", async () => {
      const tmp = mkdtempSync(path.join(tmpdir(), "bb-shot-ifchanged-"));
      const outPath = path.join(tmp, "changed.png");
      const logs: string[] = [];
      const origLog = console.log;
      console.log = (...args: unknown[]) => logs.push(args.join(" "));
      try {
        await screenshotCommand(outPath, {
          tabId: "ab12",
          ifChanged: true,
          json: true,
          send: async () => ({
            result: {
              ...screenshotResponse().result,
              changed: true,
              revision: "s2",
              pixelChangeRatio: 0.25,
              diffPixels: 25,
              totalPixels: 100,
            },
          }),
        });
        assert.equal(existsSync(outPath), true, "changed screenshot must write to disk");
        const output = JSON.parse(logs.join("\n"));
        assert.equal(output.result.changed, true);
        assert.equal(output.result.revision, "s2");
        assert.equal(output.result.pixelChangeRatio, 0.25);
        assert.equal(output.result.screenshotPath, outPath);
      } finally {
        console.log = origLog;
        rmSync(tmp, { recursive: true, force: true });
      }
    });
  });
});
