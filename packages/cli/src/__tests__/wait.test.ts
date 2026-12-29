import { describe, it } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import type { Request, Response } from "@bb-browser/shared";
import { parseArgs } from "../parse-args.js";
import { CliUsageError } from "../cli-errors.js";
import {
  buildSelectorPredicate,
  matchesUrlPattern,
  resolveWaitMode,
  waitCommand,
  type SelectorWaitState,
} from "../commands/wait.js";

const noEnsure = async () => {};

function captureConsole() {
  const logs: string[] = [];
  const errors: string[] = [];
  const origLog = console.log;
  const origError = console.error;
  console.log = (...args: unknown[]) => logs.push(args.join(" "));
  console.error = (...args: unknown[]) => errors.push(args.join(" "));
  return {
    logs,
    errors,
    restore() {
      console.log = origLog;
      console.error = origError;
    },
  };
}

describe("parseArgs for wait flags", () => {
  it("parses --state, --text, --url, --load, and --fn value flags", () => {
    const sel = parseArgs(["node", "bb-browser", "wait", ".results", "--state", "hidden", "--tab", "t1"]);
    assert.equal(sel.command, "wait");
    assert.deepEqual(sel.args, [".results"]);
    assert.equal(sel.flags.state, "hidden");
    assert.equal(sel.flags.tab, "t1");

    const text = parseArgs(["node", "bb-browser", "wait", "--text=Loaded", "--timeout=2000", "--tab=t1"]);
    assert.equal(text.flags.text, "Loaded");
    assert.equal(text.flags.timeoutRaw, "2000");
    assert.equal(text.flags.tab, "t1");

    const url = parseArgs(["node", "bb-browser", "wait", "--url", "*/dashboard*", "--tab", "t1"]);
    assert.equal(url.flags.url, "*/dashboard*");

    const load = parseArgs(["node", "bb-browser", "wait", "--load", "networkidle", "--tab", "t1"]);
    assert.equal(load.flags.load, "networkidle");

    const fn = parseArgs(["node", "bb-browser", "wait", "--fn", "window.ready === true", "--tab", "t1"]);
    assert.equal(fn.flags.fn, "window.ready === true");
  });

  it("does not throw on site passthrough flags with arbitrary values", () => {
    const parsed = parseArgs([
      "node",
      "bb-browser",
      "site",
      "github/issues",
      "--state",
      "open",
      "--url",
      "https://example.com",
      "--text",
      "bug",
    ]);
    assert.equal(parsed.command, "site");
    assert.deepEqual(parsed.args, ["github/issues"]);
    assert.equal(parsed.flags.state, "open");
    assert.equal(parsed.flags.url, "https://example.com");
    assert.equal(parsed.flags.text, "bug");
  });
});

describe("resolveWaitMode validation", () => {
  it("resolves all six valid wait modes", () => {
    assert.deepEqual(resolveWaitMode([".results"], {}), {
      kind: "selector",
      selector: ".results",
      state: "visible",
    });
    assert.deepEqual(resolveWaitMode([".spinner"], { state: "hidden" }), {
      kind: "selector",
      selector: ".spinner",
      state: "hidden",
    });
    assert.deepEqual(resolveWaitMode(["250"], {}), { kind: "ms", ms: 250 });
    assert.deepEqual(resolveWaitMode(["0"], {}), { kind: "ms", ms: 0 });
    assert.deepEqual(resolveWaitMode([], { text: "Loaded" }), { kind: "text", text: "Loaded" });
    assert.deepEqual(resolveWaitMode([], { url: "*/dashboard*" }), { kind: "url", pattern: "*/dashboard*" });
    assert.deepEqual(resolveWaitMode([], { load: "domcontentloaded" }), {
      kind: "load",
      load: "domcontentloaded",
    });
    assert.deepEqual(resolveWaitMode([], { fn: "window.ok" }), { kind: "fn", fn: "window.ok" });
  });

  it("rejects zero wait conditions with CliUsageError", () => {
    assert.throws(() => resolveWaitMode([], {}), (err: unknown) => err instanceof CliUsageError);
  });

  it("rejects conflicting wait modes with CliUsageError", () => {
    assert.throws(
      () => resolveWaitMode([".results"], { text: "Loaded" }),
      (err: unknown) => err instanceof CliUsageError && /互斥/.test(err.message),
    );
    assert.throws(
      () => resolveWaitMode(["500"], { url: "*/home" }),
      (err: unknown) => err instanceof CliUsageError && /互斥/.test(err.message),
    );
    assert.throws(
      () => resolveWaitMode([], { text: "Loaded", load: "load" }),
      (err: unknown) => err instanceof CliUsageError && /互斥/.test(err.message),
    );
    assert.throws(
      () => resolveWaitMode([], { url: "/dash", fn: "true" }),
      (err: unknown) => err instanceof CliUsageError && /互斥/.test(err.message),
    );
  });

  it("rejects --state without a CSS selector", () => {
    assert.throws(
      () => resolveWaitMode(["500"], { state: "visible" }),
      (err: unknown) => err instanceof CliUsageError && /--state/.test(err.message),
    );
    assert.throws(
      () => resolveWaitMode([], { text: "ok", state: "hidden" }),
      (err: unknown) => err instanceof CliUsageError && /--state/.test(err.message),
    );
  });

  it("rejects invalid --state, --load, extra positional args, and out-of-range ms", () => {
    assert.throws(
      () => resolveWaitMode([".a"], { state: "bogus" }),
      (err: unknown) => err instanceof CliUsageError && /无效的 --state/.test(err.message),
    );
    assert.throws(
      () => resolveWaitMode([], { load: "interactive" }),
      (err: unknown) => err instanceof CliUsageError && /无效的 --load/.test(err.message),
    );
    assert.throws(
      () => resolveWaitMode([".a", ".b"], {}),
      (err: unknown) => err instanceof CliUsageError && /最多接受一个位置参数/.test(err.message),
    );
    for (const badMs of ["-10", "1.5", "3000000000"]) {
      assert.throws(
        () => resolveWaitMode([badMs], {}),
        (err: unknown) => err instanceof CliUsageError,
        `expected ${badMs} to fail`,
      );
    }
  });
});

describe("matchesUrlPattern", () => {
  it("matches glob patterns with * and ?", () => {
    assert.equal(matchesUrlPattern("https://app.example.com/dashboard", "*/dashboard*"), true);
    assert.equal(matchesUrlPattern("https://app.example.com/dashboard/settings?a=1", "*/dashboard*"), true);
    assert.equal(matchesUrlPattern("https://app.example.com/login", "*/dashboard*"), false);
    assert.equal(matchesUrlPattern("https://example.com/item/1", "https://example.com/item/?"), true);
    assert.equal(matchesUrlPattern("https://example.com/item/12", "https://example.com/item/?"), false);
    // Regex metacharacters in literal parts must be escaped.
    assert.equal(matchesUrlPattern("https://example.com/a+b(1)?x=1", "https://example.com/a+b(1)*"), true);
  });

  it("matches plain substrings when no wildcards are present", () => {
    assert.equal(matchesUrlPattern("https://example.com/dashboard/home", "/dashboard"), true);
    assert.equal(matchesUrlPattern("https://example.com/login", "/dashboard"), false);
  });
});

describe("buildSelectorPredicate visibility checks", () => {
  interface MockElement {
    isConnected: boolean;
    style: { display: string; visibility: string; opacity: string };
    rect: { width: number; height: number };
    getBoundingClientRect(): { width: number; height: number };
  }

  function makeEl(overrides: Partial<{
    isConnected: boolean;
    display: string;
    visibility: string;
    opacity: string;
    width: number;
    height: number;
  }> = {}): MockElement {
    const rect = { width: overrides.width ?? 100, height: overrides.height ?? 20 };
    return {
      isConnected: overrides.isConnected ?? true,
      style: {
        display: overrides.display ?? "block",
        visibility: overrides.visibility ?? "visible",
        opacity: overrides.opacity ?? "1",
      },
      rect,
      getBoundingClientRect: () => rect,
    };
  }

  function evalSelectorState(elements: MockElement[], state: SelectorWaitState): boolean {
    const predicate = buildSelectorPredicate(".target", state);
    const sandbox = {
      document: {
        querySelector: () => elements[0] ?? null,
        querySelectorAll: () => elements,
      },
      window: {
        getComputedStyle: (el: MockElement) => el.style,
      },
    };
    return Boolean(vm.runInNewContext(predicate, sandbox));
  }

  it("evaluates attached and detached accurately", () => {
    assert.equal(evalSelectorState([], "attached"), false);
    assert.equal(evalSelectorState([makeEl()], "attached"), true);
    assert.equal(evalSelectorState([], "detached"), true);
    assert.equal(evalSelectorState([makeEl()], "detached"), false);
  });

  it("evaluates visible and hidden accurately across CSS and layout states", () => {
    const visible = makeEl();
    const displayNone = makeEl({ display: "none" });
    const visHidden = makeEl({ visibility: "hidden" });
    const opacityZero = makeEl({ opacity: "0" });
    const zeroRect = makeEl({ width: 0, height: 0 });

    assert.equal(evalSelectorState([visible], "visible"), true);
    assert.equal(evalSelectorState([displayNone], "visible"), false);
    assert.equal(evalSelectorState([visHidden], "visible"), false);
    assert.equal(evalSelectorState([opacityZero], "visible"), false);
    assert.equal(evalSelectorState([zeroRect], "visible"), false);
    assert.equal(evalSelectorState([], "visible"), false);

    // If any matched element is visible, visible=true and hidden=false.
    assert.equal(evalSelectorState([displayNone, visible], "visible"), true);
    assert.equal(evalSelectorState([displayNone, visible], "hidden"), false);

    // Detached or all-hidden elements satisfy hidden=true.
    assert.equal(evalSelectorState([], "hidden"), true);
    assert.equal(evalSelectorState([displayNone, visHidden, opacityZero, zeroRect], "hidden"), true);
    assert.equal(evalSelectorState([visible], "hidden"), false);
  });
});

describe("waitCommand execution", () => {
  it("validates flags, --timeout, and --tab before ensuring the daemon", async () => {
    let ensured = 0;
    const ensure = async () => { ensured += 1; };
    const send = async (): Promise<Response> => ({ result: { result: true } });

    await assert.rejects(
      waitCommand([], { tabId: "ab12", ensure, send }),
      (err: unknown) => err instanceof CliUsageError,
    );
    await assert.rejects(
      waitCommand([".results"], { tabId: "ab12", timeoutMs: 0, ensure, send }),
      /--timeout must be a positive number/,
    );
    await assert.rejects(
      waitCommand([".results"], { ensure, send }),
      (err: unknown) => err instanceof CliUsageError && /Missing --tab/.test(err.message),
    );
    assert.equal(ensured, 0);
  });

  it("runs fixed millisecond sleep without requiring --tab or starting daemon", async () => {
    let ensured = 0;
    const out = captureConsole();
    try {
      await waitCommand(["5"], {
        json: true,
        ensure: async () => { ensured += 1; },
      });
    } finally {
      out.restore();
    }
    assert.equal(ensured, 0);
    const parsed = JSON.parse(out.logs.join("\n")) as {
      result: { matched: boolean; mode: string; ms: number };
    };
    assert.equal(parsed.result.matched, true);
    assert.equal(parsed.result.mode, "ms");
    assert.equal(parsed.result.ms, 5);
  });

  it("polls selector state and retries transient navigation errors", async () => {
    const requests: Request[] = [];
    let attempt = 0;
    const send = async (request: Request): Promise<Response> => {
      requests.push(request);
      attempt += 1;
      if (attempt === 1) return { error: { message: "Execution context was destroyed" } };
      if (attempt === 2) return { result: { result: false } };
      return { result: { result: true } };
    };

    const out = captureConsole();
    try {
      await waitCommand([".results-list"], {
        state: "visible",
        tabId: "ab12",
        timeoutMs: 1000,
        json: true,
        ensure: noEnsure,
        send,
      });
    } finally {
      out.restore();
    }

    assert.equal(requests.length, 3);
    assert.ok(requests.every(r => r.method === "eval" && r.tabId === "ab12"));
    const parsed = JSON.parse(out.logs.join("\n")) as {
      result: Record<string, unknown>;
    };
    assert.equal(parsed.result.matched, true);
    assert.equal(parsed.result.mode, "selector");
    assert.equal(parsed.result.selector, ".results-list");
    assert.equal(parsed.result.state, "visible");
    assert.equal(parsed.result.tab, "ab12");
  });

  it("supports --text, --url, --load (domcontentloaded/load/networkidle), and --fn", async () => {
    const runMode = async (options: Parameters<typeof waitCommand>[1]) => {
      const requests: Request[] = [];
      const out = captureConsole();
      try {
        await waitCommand([], {
          tabId: "ab12",
          timeoutMs: 1000,
          ensure: noEnsure,
          send: async (request: Request): Promise<Response> => {
            requests.push(request);
            if (request.method === "network") {
              return {
                result: { pendingRequests: 0, networkRequests: [], tab: "ab12", cursor: 0 },
              };
            }
            return { result: { result: true } };
          },
          ...options,
        });
      } finally {
        out.restore();
      }
      return { requests, logs: out.logs };
    };

    const textRun = await runMode({ text: "Loaded" });
    assert.match(String(textRun.requests[0].script), /innerText\.includes\("Loaded"\)/);
    assert.match(textRun.logs[0], /已就绪: text "Loaded"/);

    const urlRun = await runMode({ url: "*/dashboard*" });
    assert.match(String(urlRun.requests[0].script), /window\.location\.href/);
    assert.match(urlRun.logs[0], /已就绪: url "\*\/dashboard\*"/);

    const dclRun = await runMode({ load: "domcontentloaded" });
    assert.match(String(dclRun.requests[0].script), /readyState === "interactive"/);

    const loadRun = await runMode({ load: "load" });
    assert.match(String(loadRun.requests[0].script), /readyState === "complete"/);

    const netRun = await runMode({ load: "networkidle" });
    assert.ok(netRun.requests.length > 0 && netRun.requests.every(r => r.method === "network"));

    const fnRun = await runMode({ fn: "window.ready === true", json: true });
    assert.match(String(fnRun.requests[0].script), /window\.ready === true/);
    const fnJson = JSON.parse(fnRun.logs.join("\n")) as { result: Record<string, unknown> };
    assert.equal(fnJson.result.mode, "fn");
    assert.equal(fnJson.result.fn, "window.ready === true");
  });

  it("fails with a descriptive timeout error when the condition is not met", async () => {
    await assert.rejects(
      waitCommand([".missing"], {
        tabId: "ab12",
        timeoutMs: 20,
        ensure: noEnsure,
        send: async () => ({ result: { result: false } }),
      }),
      /Timed out after 20ms waiting for: selector "\.missing" to be visible/,
    );
  });
});
