import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { BatchResponse, Response } from "@bb-browser/shared";
import { CliCommandError, CliUsageError } from "../cli-errors.js";
import { parseHttpStatusCode, parseSinceValue } from "../request-builder-utils.js";
import { batchCommand, formatBatchSummary, tokensToBatchRequest } from "../commands/batch.js";
import { recordCommand } from "../commands/record.js";
import { traceCommand } from "../commands/trace.js";
import { networkCommand } from "../commands/network.js";
import { getHelpText } from "../help-text.js";
import { resolveSiteErrorHint } from "../site-errors.js";
import { ocFindTabByDomain } from "../openclaw-bridge.js";
import { siteCommand } from "../commands/site.js";

async function captureConsole(fn: () => Promise<void>): Promise<{ logs: string[]; errors: string[] }> {
  const logs: string[] = [];
  const errors: string[] = [];
  const originalLog = console.log;
  const originalError = console.error;
  const originalExitCode = process.exitCode;
  console.log = (...parts: unknown[]) => { logs.push(parts.map(String).join(" ")); };
  console.error = (...parts: unknown[]) => { errors.push(parts.map(String).join(" ")); };
  try {
    await fn();
  } finally {
    console.log = originalLog;
    console.error = originalError;
    process.exitCode = originalExitCode;
  }
  return { logs, errors };
}

describe("batch session propagation, screenshot persistence, summaries & warnings", () => {
  it("propagates per-step --session and rejects invalid or conflicting session names", () => {
    const req = tokensToBatchRequest(["open", "https://example.com", "--session", "work"]);
    assert.equal(req.session, "work");

    assert.throws(
      () => tokensToBatchRequest(["open", "https://example.com", "--session", "../bad"]),
      CliUsageError,
    );
    assert.throws(
      () => tokensToBatchRequest(["tab", "new", "--session", "a", "--isolated-context", "b"]),
      CliUsageError,
    );
  });

  it("persists batch screenshot dataUrl to disk, strips dataUrl, and fails step on write error", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "bb-batch-shot-"));
    try {
      const targetPath = path.join(dir, "shot.png");
      const pngBase64 = Buffer.from("fake-png-bytes").toString("base64");

      const { logs } = await captureConsole(async () => {
        await batchCommand([`screenshot ${targetPath}`], {
          json: true,
          send: async () => ({
            ok: true,
            total: 1,
            succeeded: 1,
            failed: 0,
            stoppedEarly: false,
            results: [
              {
                index: 0,
                method: "screenshot",
                ok: true,
                durationMs: 12,
                result: {
                  dataUrl: `data:image/png;base64,${pngBase64}`,
                  screenshotPath: targetPath,
                },
              },
            ],
          } as BatchResponse),
        });
      });

      assert.equal(existsSync(targetPath), true);
      assert.equal(readFileSync(targetPath, "utf-8"), "fake-png-bytes");
      const parsed = JSON.parse(logs.join("\n")) as BatchResponse;
      assert.equal(parsed.ok, true);
      assert.equal(parsed.results[0].result?.dataUrl, undefined);
      assert.equal(parsed.results[0].result?.screenshotPath, targetPath);

      // Write error into a directory path marks step and batch failed
      const dirAsFile = path.join(dir, "existing-dir");
      mkdirSync(dirAsFile);
      const { logs: errLogs } = await captureConsole(async () => {
        await batchCommand([`screenshot ${dirAsFile}`], {
          json: true,
          send: async () => ({
            ok: true,
            total: 1,
            succeeded: 1,
            failed: 0,
            stoppedEarly: false,
            results: [
              {
                index: 0,
                method: "screenshot",
                ok: true,
                durationMs: 5,
                result: {
                  dataUrl: `data:image/png;base64,${pngBase64}`,
                  screenshotPath: dirAsFile,
                },
              },
            ],
          } as BatchResponse),
        });
      });
      const failedPayload = JSON.parse(errLogs.join("\n")) as BatchResponse;
      assert.equal(failedPayload.ok, false);
      assert.equal(failedPayload.failed, 1);
      assert.equal(failedPayload.succeeded, 0);
      assert.equal(failedPayload.results[0].ok, false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("renders rich batch step summaries including full snapshot tree and per-step warnings in human mode only", async () => {
    const response: BatchResponse = {
      ok: true,
      total: 4,
      succeeded: 4,
      failed: 0,
      stoppedEarly: false,
      results: [
        {
          index: 0,
          method: "snap",
          ok: true,
          durationMs: 10,
          result: {
            snapshotData: {
              snapshot: "- button \"Submit\" [ref=1]\n- textbox \"Email\" [ref=2]",
              refs: { "1": { role: "button", name: "Submit" }, "2": { role: "textbox", name: "Email" } },
            },
            warning: "Challenge detected on page",
          } as unknown as Response["result"],
        },
        {
          index: 1,
          method: "screenshot",
          ok: true,
          durationMs: 8,
          result: { screenshotPath: "/tmp/example.png" },
        },
        {
          index: 2,
          method: "record",
          ok: true,
          durationMs: 4,
          result: { recordStatus: { recording: true, path: "/tmp/out.mp4" } } as unknown as Response["result"],
        },
        {
          index: 3,
          method: "session_list",
          ok: true,
          durationMs: 2,
          result: { sessions: [{ name: "work", tabCount: 2, browserContextId: "ctx-1" }] },
        },
      ],
    };

    const summary = formatBatchSummary(response).join("\n");
    assert.ok(summary.includes("- button \"Submit\" [ref=1]"));
    assert.ok(summary.includes("- textbox \"Email\" [ref=2]"));
    assert.ok(summary.includes("/tmp/example.png"));

    const human = await captureConsole(async () => {
      await batchCommand(["snap"], {
        send: async () => response,
      });
    });
    assert.ok(human.errors.some((line) => line.includes("Challenge detected on page")));

    const jsonOut = await captureConsole(async () => {
      await batchCommand(["snap"], {
        json: true,
        send: async () => response,
      });
    });
    assert.deepEqual(jsonOut.errors, []);
  });
});

describe("CLI validators, record --tab, trace, network, and help text", () => {
  it("validates parseSinceValue and parseHttpStatusCode strictly", () => {
    assert.equal(parseSinceValue("last_action"), "last_action");
    assert.equal(parseSinceValue("0"), 0);
    assert.equal(parseSinceValue("1700000000000"), 1700000000000);
    assert.throws(() => parseSinceValue("-5"), CliUsageError);
    assert.throws(() => parseSinceValue("1.5"), CliUsageError);
    assert.throws(() => parseSinceValue("yesterday"), CliUsageError);

    assert.equal(parseHttpStatusCode("200"), 200);
    assert.equal(parseHttpStatusCode("404"), 404);
    assert.equal(parseHttpStatusCode("599"), 599);
    assert.throws(() => parseHttpStatusCode("99"), CliUsageError);
    assert.throws(() => parseHttpStatusCode("600"), CliUsageError);
    assert.throws(() => parseHttpStatusCode("4xx"), CliUsageError);
  });

  it("enforces --tab on standalone record start while keeping stop/status and batch optional", async () => {
    await assert.rejects(
      () => recordCommand("start", "./out.mp4", { send: async () => ({ result: {} }) }),
      CliUsageError,
    );
    // record stop / status work without --tab
    await assert.doesNotReject(() =>
      recordCommand("stop", undefined, { json: true, send: async () => ({ result: {} } as Response) }),
    );
    await assert.doesNotReject(() =>
      recordCommand("status", undefined, { json: true, send: async () => ({ result: {} } as Response) }),
    );
    // batch mode allows record start without --tab (inherits propagated tab)
    const batchReq = tokensToBatchRequest(["record", "start", "./out.mp4"]);
    assert.equal(batchReq.method, "record");
    assert.equal(batchReq.tabId, undefined);
  });

  it("validates trace --since / --limit and throws CliCommandError when trace body is missing", async () => {
    await assert.rejects(
      () => traceCommand("events", { since: "not-a-timestamp", send: async () => ({ result: {} }) }),
      CliUsageError,
    );
    await assert.rejects(
      () => traceCommand("events", { limit: 0, send: async () => ({ result: {} }) }),
      CliUsageError,
    );
    await assert.rejects(
      () => traceCommand("body", { requestId: "req-1", send: async () => ({ result: {} }) }),
      CliCommandError,
    );
  });

  it("validates network route --status 100..599 while keeping network requests --status 4xx", async () => {
    await assert.rejects(
      () => networkCommand("route", "*api*", { status: "4xx", send: async () => ({ result: {} }) }),
      CliUsageError,
    );
    await assert.rejects(
      () => networkCommand("route", "*api*", { status: "999", send: async () => ({ result: {} }) }),
      CliUsageError,
    );
    await assert.doesNotReject(() =>
      networkCommand("requests", undefined, {
        status: "4xx",
        json: true,
        send: async () => ({ result: { networkRequests: [] } }),
      }),
    );
  });

  it("documents record, network routes/offline, download wait/list, trace export/flags, screenshot --annotate in both zh and en help", () => {
    for (const locale of ["zh-CN", "en"] as const) {
      const help = getHelpText(locale);
      for (const token of [
        "record",
        "network routes",
        "network offline",
        "download wait",
        "download list",
        "trace export",
        "--screenshots",
        "--snapshots",
        "--annotate",
      ]) {
        assert.ok(help.includes(token), `expected ${locale} help text to include "${token}"`);
      }
    }
  });
});

describe("site CLI discovery, fast-fail, platform filter, error reportability & OpenClaw strictDomain", () => {
  it("guides users to run bb-browser site update when catalog is empty and fast-fails siteRun without calling send", async () => {
    const emptyHome = mkdtempSync(path.join(tmpdir(), "bb-empty-sites-"));
    const prevHome = process.env.BB_BROWSER_HOME;
    process.env.BB_BROWSER_HOME = emptyHome;
    try {
      const searchOut = await captureConsole(async () => {
        await siteCommand(["search", "reddit"]);
      });
      assert.ok(searchOut.logs.join("\n").includes("bb-browser site update"));

      const recOut = await captureConsole(async () => {
        await siteCommand(["recommend"]);
      });
      assert.ok(recOut.logs.join("\n").includes("bb-browser site update"));

      let sendCalls = 0;
      await assert.rejects(
        () => siteCommand(["run", "reddit/thread"], {
          send: async () => {
            sendCalls++;
            return { result: {} } as Response;
          },
        }),
        (err: unknown) =>
          err instanceof CliCommandError
          && /no site adapters installed/.test(err.message)
          && /bb-browser site update/.test(err.context?.hint ?? ""),
      );
      assert.equal(sendCalls, 0, "missing adapter must fast-fail locally without calling daemon send");
    } finally {
      if (prevHome === undefined) delete process.env.BB_BROWSER_HOME;
      else process.env.BB_BROWSER_HOME = prevHome;
      rmSync(emptyHome, { recursive: true, force: true });
    }
  });

  it("supports optional platform filter in site list (text and JSON)", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "bb-site-list-"));
    const prevHome = process.env.BB_BROWSER_HOME;
    process.env.BB_BROWSER_HOME = home;
    try {
      mkdirSync(path.join(home, "sites", "reddit"), { recursive: true });
      mkdirSync(path.join(home, "sites", "github"), { recursive: true });
      writeFileSync(
        path.join(home, "sites", "reddit", "hot.js"),
        `/* @meta\n{"name":"reddit/hot","description":"Hot posts","domain":"www.reddit.com"}\n*/\nasync function() {}`,
      );
      writeFileSync(
        path.join(home, "sites", "github", "repo.js"),
        `/* @meta\n{"name":"github/repo","description":"Repo info","domain":"github.com"}\n*/\nasync function() {}`,
      );

      const jsonOut = await captureConsole(async () => {
        await siteCommand(["list", "reddit"], { json: true });
      });
      const parsed = JSON.parse(jsonOut.logs.join("\n")) as Array<{ name: string }>;
      assert.deepEqual(parsed.map((s) => s.name), ["reddit/hot"]);
    } finally {
      if (prevHome === undefined) delete process.env.BB_BROWSER_HOME;
      else process.env.BB_BROWSER_HOME = prevHome;
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("classifies site error reportability accurately even when custom hints exist", () => {
    const rateLimit = resolveSiteErrorHint(
      { error: "HTTP 429 Too Many Requests", hint: "Custom hint" },
      "api.example.com",
    );
    assert.equal(rateLimit.reportable, false);

    const authWall = resolveSiteErrorHint(
      { error: "HTTP 401 Unauthorized" },
      "app.example.com",
    );
    assert.equal(authWall.reportable, false);

    const antiBot = resolveSiteErrorHint(
      { error: "Cloudflare Turnstile captcha required" },
      "example.com",
    );
    assert.equal(antiBot.reportable, false);

    const brokenAdapter = resolveSiteErrorHint(
      { error: "Unexpected token '<' in JSON at position 0" },
      "example.com",
    );
    assert.equal(brokenAdapter.reportable, true);
  });

  it("enforces strictDomain in ocFindTabByDomain", () => {
    const tabs = [
      { targetId: "t-sub", url: "https://sub.app.example.com/feed", title: "Sub", type: "page" },
      { targetId: "t-exact", url: "https://app.example.com/home", title: "Exact", type: "page" },
    ];
    assert.equal(ocFindTabByDomain(tabs, "app.example.com", false)?.targetId, "t-sub");
    assert.equal(ocFindTabByDomain(tabs, "app.example.com", true)?.targetId, "t-exact");
    assert.equal(
      ocFindTabByDomain([tabs[0]], "app.example.com", true),
      undefined,
    );
  });
});
