import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { BatchRequest, BatchResponse, Request } from "@bb-browser/shared";
import {
  batchCommand,
  formatBatchSummary,
  parseBatchInput,
  splitCommandLine,
  tokensToBatchRequest,
} from "../commands/batch.js";
import { openCommand } from "../commands/open.js";
import { parseArgs } from "../parse-args.js";

describe("splitCommandLine", () => {
  it("splits quoted and escaped tokens cleanly", () => {
    assert.deepEqual(
      splitCommandLine(`network route "*analytics*" --abort`),
      ["network", "route", "*analytics*", "--abort"],
    );
    assert.deepEqual(
      splitCommandLine(`fill @3 'hello world'`),
      ["fill", "@3", "hello world"],
    );
    assert.deepEqual(
      splitCommandLine(`eval "document.title + \\"!\\"" --scoped`),
      ["eval", 'document.title + "!"', "--scoped"],
    );
  });

  it("throws on unterminated quotes", () => {
    assert.throws(() => splitCommandLine(`fill @3 "unterminated`), /未闭合的引号/);
  });
});

describe("tokensToBatchRequest & parseBatchInput", () => {
  it("parses positional pre-navigation staging workflow", () => {
    const commands = parseBatchInput([
      "open",
      "network route *analytics* --abort",
      "goto https://example.com",
      "snap -i",
    ]);

    assert.deepEqual(commands, [
      { method: "open" },
      {
        method: "network",
        action: "route",
        url: "*analytics*",
        routeOptions: { abort: true },
      },
      { method: "goto", url: "https://example.com" },
      { method: "snap", interactive: true },
    ]);
  });

  it("parses --stdin JSONL (objects, token arrays, strings) and plain lines", () => {
    const stdin = [
      '{"method":"open"}',
      '["network","route","*test*","--abort"]',
      '"goto example.com"',
      "snap -i -c",
      "",
    ].join("\n");

    const commands = parseBatchInput([], stdin);
    assert.deepEqual(commands, [
      { method: "open" },
      {
        method: "network",
        action: "route",
        url: "*test*",
        routeOptions: { abort: true },
      },
      { method: "goto", url: "https://example.com" },
      { method: "snap", interactive: true, compact: true },
    ]);
  });

  it("rejects nested batch and daemon lifecycle commands", () => {
    assert.throws(() => tokensToBatchRequest(["batch", "open"]), /不支持 "batch"/);
    assert.throws(() => tokensToBatchRequest(["daemon", "stop"]), /不支持 "daemon"/);
    assert.throws(() => tokensToBatchRequest(["shutdown"]), /不支持 "shutdown"/);
    assert.throws(
      () => parseBatchInput([], '{"method":"batch"}\n'),
      /不支持 "batch"/,
    );
  });

  it("rejects empty input or combining positional args with --stdin", () => {
    assert.throws(() => parseBatchInput([]), /缺少批处理命令/);
    assert.throws(() => parseBatchInput([], "   \n\n"), /未包含任何批处理命令/);
    assert.throws(() => parseBatchInput(["open"], "open\n"), /不能同时传入/);
  });
});

describe("batchCommand execution & output", () => {
  it("sends one BatchRequest, prints JSON under --json, and sets exitCode 1 on failure", async () => {
    const sent: BatchRequest[] = [];
    const logs: string[] = [];
    const origLog = console.log;
    const origExitCode = process.exitCode;
    console.log = (...args: unknown[]) => logs.push(args.map(String).join(" "));
    process.exitCode = undefined;

    try {
      const failureResponse: BatchResponse = {
        ok: false,
        total: 3,
        succeeded: 1,
        failed: 1,
        stoppedEarly: true,
        results: [
          { index: 0, method: "open", ok: true, result: { tab: "abcd", url: "about:blank" }, durationMs: 5 },
          { index: 1, method: "click", ok: false, error: { message: "Unknown ref: 99" }, durationMs: 2 },
        ],
      };

      await batchCommand(["open", "click @99", "snap -i"], {
        json: true,
        continueOnError: false,
        send: async (req) => {
          sent.push(req);
          return failureResponse;
        },
      });

      assert.equal(sent.length, 1);
      assert.equal(sent[0].commands.length, 3);
      assert.equal(process.exitCode, 1);
      const parsed = JSON.parse(logs.join("\n")) as BatchResponse;
      assert.equal(parsed.ok, false);
      assert.equal(parsed.results.length, 2);
      assert.equal(parsed.stoppedEarly, true);
    } finally {
      console.log = origLog;
      process.exitCode = origExitCode;
    }
  });

  it("formats human-readable step summaries and forwards --continue-on-error", async () => {
    const sent: BatchRequest[] = [];
    const logs: string[] = [];
    const origLog = console.log;
    const origExitCode = process.exitCode;
    console.log = (...args: unknown[]) => logs.push(args.map(String).join(" "));
    process.exitCode = undefined;

    try {
      const okResponse: BatchResponse = {
        ok: true,
        total: 2,
        succeeded: 2,
        failed: 0,
        results: [
          { index: 0, method: "open", ok: true, result: { tab: "a1b2", url: "about:blank" }, durationMs: 4 },
          { index: 1, method: "network", ok: true, result: { tab: "a1b2", routeCount: 1 }, durationMs: 3 },
        ],
      };

      await batchCommand([], {
        stdin: true,
        continueOnError: true,
        readStdin: async () => "open\nnetwork route *ads* --abort\n",
        send: async (req) => {
          sent.push(req);
          return okResponse;
        },
      });

      assert.equal(sent.length, 1);
      assert.equal(sent[0].continueOnError, true);
      assert.equal(process.exitCode, undefined);
      const out = logs.join("\n");
      assert.match(out, /\[0\] open: ok/);
      assert.match(out, /tab=a1b2/);
      assert.match(out, /\[1\] network: ok/);
      assert.match(out, /Batch succeeded: 2\/2 succeeded, 0 failed/);
    } finally {
      console.log = origLog;
      process.exitCode = origExitCode;
    }
  });

  it("formatBatchSummary includes batch-level error when timed out", () => {
    const lines = formatBatchSummary({
      ok: false,
      total: 2,
      succeeded: 1,
      failed: 0,
      stoppedEarly: true,
      error: { message: "Batch timed out after 50ms" },
      results: [{ index: 0, method: "open", ok: true, result: { tab: "1234" }, durationMs: 40 }],
    });
    assert.ok(lines.some((line) => line.includes("Batch timed out after 50ms")));
    assert.ok(lines.some((line) => line.includes("(stopped early)")));
  });
});

describe("URL-less openCommand & parseArgs batch flags", () => {
  it("parses --stdin and --continue-on-error in parseArgs", () => {
    const parsed = parseArgs(["node", "bb", "batch", "--stdin", "--continue-on-error", "--json"]);
    assert.equal(parsed.command, "batch");
    assert.equal(parsed.flags.stdin, true);
    assert.equal(parsed.flags.continueOnError, true);
    assert.equal(parsed.flags.json, true);
  });

  it("sends open without url when url and tab are omitted", async () => {
    const sent: Request[] = [];
    const logs: string[] = [];
    const origLog = console.log;
    console.log = (...args: unknown[]) => logs.push(args.map(String).join(" "));

    try {
      await openCommand(undefined, {
        ensure: async () => {},
        send: async (req) => {
          sent.push(req);
          return { result: { tab: "9f01", tabId: "TARGET9F01", url: "about:blank" } };
        },
      });
    } finally {
      console.log = origLog;
    }

    assert.deepEqual(sent, [{ method: "open" }]);
    assert.ok(logs.includes("tab: 9f01"));
    assert.ok(logs.includes("url: about:blank"));
  });

  it("still rejects URL-less open when --tab is provided", async () => {
    await assert.rejects(
      () => openCommand(undefined, { tab: "abcd", ensure: async () => {} }),
      /缺少 URL 参数/,
    );
  });
});
