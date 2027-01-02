/**
 * Unit tests for shared daemon command execution helper (`daemon-command.ts`).
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { Request, Response } from "@bb-browser/shared";
import { sendCommand, type SendCommandOptions } from "../client.js";
import { CliCommandError } from "../cli-errors.js";
import {
  ensureDaemonReady,
  executeDaemonCommand,
  resolveDaemonSender,
  type DaemonCommandOptions,
  type TimedDaemonCommandOptions,
} from "../daemon-command.js";

async function captureConsole(fn: () => Promise<void>): Promise<{
  stdout: string[];
  stderr: string[];
}> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const origLog = console.log;
  const origError = console.error;
  console.log = (...args: unknown[]) => stdout.push(args.map(String).join(" "));
  console.error = (...args: unknown[]) => stderr.push(args.map(String).join(" "));
  try {
    await fn();
  } finally {
    console.log = origLog;
    console.error = origError;
  }
  return { stdout, stderr };
}

describe("daemon-command helper", () => {
  it("resolveDaemonSender returns sendCommand directly when no seams are injected", () => {
    assert.equal(resolveDaemonSender({}), sendCommand);
    assert.equal(resolveDaemonSender({ json: true, tabId: "t1" }), sendCommand);
  });

  it("resolveDaemonSender prefers injected send seam and wraps ensure when send is omitted", () => {
    const customSend = async (_req: Request): Promise<Response> => ({ result: {} });
    assert.equal(resolveDaemonSender({ send: customSend }), customSend);

    const wrapped = resolveDaemonSender({ ensure: async () => {} });
    assert.notEqual(wrapped, sendCommand);
  });

  it("ensureDaemonReady invokes injected ensure once and is a no-op in production", async () => {
    let calls = 0;
    await ensureDaemonReady({});
    assert.equal(calls, 0);

    await ensureDaemonReady({
      ensure: async () => {
        calls += 1;
      },
    });
    assert.equal(calls, 1);
  });

  it("executeDaemonCommand forwards SendCommandOptions and returns response + unwrapped result", async () => {
    const seen: Array<{ request: Request; sendOptions?: SendCommandOptions }> = [];
    const options: TimedDaemonCommandOptions = {
      send: async (request, sendOptions) => {
        seen.push({ request, sendOptions });
        return { result: { tab: "t1", url: "https://example.com" } };
      },
    };

    const { response, result, handledJson } = await executeDaemonCommand(
      { method: "eval", script: "1+1", tabId: "t1" },
      options,
      {
        fallbackError: "eval failed",
        transportOptions: { timeoutMs: 7000 },
      },
    );

    assert.equal(seen.length, 1);
    assert.deepEqual(seen[0].request, { method: "eval", script: "1+1", tabId: "t1" });
    assert.deepEqual(seen[0].sendOptions, { timeoutMs: 7000 });
    assert.equal(result.tab, "t1");
    assert.equal(response.result?.url, "https://example.com");
    assert.equal(handledJson, false);
  });

  it("emits pretty or compact JSON via emitJsonResponse when jsonMode is configured", async () => {
    const payload: Response = { result: { tab: "t1", title: "Home" } };
    const send = async () => payload;

    const prettyOut = await captureConsole(async () => {
      const res = await executeDaemonCommand(
        { method: "get", tabId: "t1" },
        { json: true, send } satisfies DaemonCommandOptions,
        { fallbackError: "get failed", jsonMode: "pretty" },
      );
      assert.equal(res.handledJson, true);
    });
    assert.equal(prettyOut.stdout.join("\n"), JSON.stringify(payload, null, 2));

    const compactOut = await captureConsole(async () => {
      const res = await executeDaemonCommand(
        { method: "console", tabId: "t1" },
        { json: true, send } satisfies DaemonCommandOptions,
        { fallbackError: "console failed", jsonMode: "compact" },
      );
      assert.equal(res.handledJson, true);
    });
    assert.equal(compactOut.stdout.join("\n"), JSON.stringify(payload));
  });

  it("propagates CliCommandError with structured context on daemon error responses", async () => {
    await assert.rejects(
      () =>
        executeDaemonCommand(
          { method: "click", ref: "1", tabId: "t1" },
          {
            send: async () => ({
              error: {
                message: "Element not visible",
                code: "hidden",
                hint: "Scroll into view first",
              },
            }),
          },
          { fallbackError: "click failed", jsonMode: "pretty" },
        ),
      (err: unknown) => {
        assert.ok(err instanceof CliCommandError);
        assert.equal(err.message, "Element not visible");
        assert.equal(err.context.code, "hidden");
        assert.equal(err.context.hint, "Scroll into view first");
        return true;
      },
    );
  });

  it("delivers result.warning in text mode and suppresses stderr warning in --json mode", async () => {
    const warnSend = async (): Promise<Response> => ({
      result: { tab: "t1", warning: "Challenge detected" },
    });

    const textOut = await captureConsole(async () => {
      await executeDaemonCommand(
        { method: "back", tabId: "t1" },
        { send: warnSend },
        { fallbackError: "back failed", jsonMode: "pretty" },
      );
    });
    assert.ok(textOut.stderr.some((line) => line.includes("Challenge detected")));

    const jsonOut = await captureConsole(async () => {
      await executeDaemonCommand(
        { method: "back", tabId: "t1" },
        { json: true, send: warnSend },
        { fallbackError: "back failed", jsonMode: "pretty" },
      );
    });
    assert.equal(jsonOut.stderr.length, 0);
    assert.equal(JSON.parse(jsonOut.stdout.join("\n")).result.warning, "Challenge detected");
  });

  it("readiness phase 'before' waits before dispatching the primary daemon request", async () => {
    const calls: Request[] = [];
    const send = async (request: Request): Promise<Response> => {
      calls.push(request);
      if (request.method === "eval") {
        return { result: { result: true } };
      }
      return { result: { tab: "t1", title: "Ready" } };
    };

    const { result } = await executeDaemonCommand(
      { method: "click", ref: "1", tabId: "t1" },
      { tabId: "t1", waitFor: "window.__ready", timeoutMs: 1000, send },
      { fallbackError: "click failed", readiness: { phase: "before" } },
    );

    assert.equal(calls.length, 2);
    assert.equal(calls[0].method, "eval");
    assert.equal(calls[0].tabId, "t1");
    assert.equal(calls[1].method, "click");
    assert.equal(result.title, "Ready");
  });

  it("readiness phase 'after' waits using result.tab and emits JSON only after wait succeeds", async () => {
    const events: string[] = [];
    const send = async (request: Request): Promise<Response> => {
      events.push(`send:${request.method}:${String(request.tabId ?? "")}`);
      if (request.method === "open") {
        return { result: { tab: "t-new", url: "https://example.com" } };
      }
      if (request.method === "eval") {
        return { result: { result: true } };
      }
      return { result: {} };
    };

    const jsonOut = await captureConsole(async () => {
      const res = await executeDaemonCommand(
        { method: "open", url: "https://example.com" },
        { json: true, waitFor: "document.readyState === 'complete'", timeoutMs: 1000, send },
        { fallbackError: "open failed", jsonMode: "pretty", readiness: { phase: "after" } },
      );
      assert.equal(res.handledJson, true);
    });

    assert.deepEqual(events, ["send:open:", "send:eval:t-new"]);
    assert.equal(JSON.parse(jsonOut.stdout.join("\n")).result.tab, "t-new");
  });

  it("readiness validates timeoutMs up front before sending any daemon request", async () => {
    let sent = 0;
    const send = async (): Promise<Response> => {
      sent += 1;
      return { result: {} };
    };

    await assert.rejects(
      () =>
        executeDaemonCommand(
          { method: "click", ref: "1" },
          { timeoutMs: 0, send },
          { fallbackError: "click failed", readiness: { phase: "before" } },
        ),
      /timeout/i,
    );

    assert.equal(sent, 0);
  });

  it("readiness supports resolveTabId and onWaitError without emitting JSON on wait failure", async () => {
    const seenWaitTabs: Array<string | number | undefined> = [];
    const send = async (request: Request): Promise<Response> => {
      if (request.method === "open") {
        return { result: { tab: "t-opened", url: "https://example.com" } };
      }
      seenWaitTabs.push(request.tabId);
      return { result: { result: false } };
    };

    const out = await captureConsole(async () => {
      await assert.rejects(
        () =>
          executeDaemonCommand(
            { method: "open", url: "https://example.com" },
            { json: true, waitFor: "false", timeoutMs: 120, send },
            {
              fallbackError: "open failed",
              jsonMode: "pretty",
              readiness: {
                phase: "after",
                resolveTabId: (result) => `resolved-${String(result.tab)}`,
                onWaitError: (error, _result, tabId) => {
                  const message = error instanceof Error ? error.message : String(error);
                  throw new CliCommandError(`${message} (tab=${String(tabId)})`, {
                    hint: `Close orphan tab ${String(tabId)}`,
                  });
                },
              },
            },
          ),
        (err: unknown) => {
          assert.ok(err instanceof CliCommandError);
          assert.match(err.message, /resolved-t-opened/);
          assert.match(err.context.hint ?? "", /resolved-t-opened/);
          return true;
        },
      );
    });

    assert.ok(seenWaitTabs.length >= 1);
    assert.equal(seenWaitTabs[0], "resolved-t-opened");
    assert.equal(out.stdout.length, 0);
  });
});
