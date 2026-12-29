/**
 * #357 — text-mode scroll output must agree with `scrollOffset.scrolled`.
 *
 * When the daemon reports `scrolled: false` (no container, or already at the
 * boundary), the CLI must not print an unconditional "已滚动" success line;
 * it prints a warning to stderr and keeps the exit code at 0.
 */

import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import type { Request, Response } from "@bb-browser/shared";
import { scrollCommand } from "../commands/scroll.js";

interface Captured {
  logs: string[];
  errors: string[];
  restore: () => void;
}

function captureConsole(): Captured {
  const logs: string[] = [];
  const errors: string[] = [];
  const origLog = console.log;
  const origError = console.error;
  console.log = (...args: unknown[]) => {
    logs.push(args.map(String).join(" "));
  };
  console.error = (...args: unknown[]) => {
    errors.push(args.map(String).join(" "));
  };
  return {
    logs,
    errors,
    restore: () => {
      console.log = origLog;
      console.error = origError;
    },
  };
}

async function runScroll(
  direction: string,
  target: string | undefined,
  result: unknown,
  options: { locale?: "en" | "zh-CN"; selector?: string } = {},
): Promise<{ cap: Captured; sent: Request[] }> {
  const sent: Request[] = [];
  const cap = captureConsole();
  const exitBefore = process.exitCode;
  try {
    await scrollCommand(direction, target, {
      tabId: "t1",
      locale: options.locale ?? "zh-CN",
      selector: options.selector,
      ensure: async () => {},
      send: async (request: Request): Promise<Response> => {
        sent.push(request);
        return { result } as Response;
      },
    });
  } finally {
    cap.restore();
    // The command must not set a failing exit code for a no-op scroll.
    assert.equal(process.exitCode, exitBefore);
  }
  return { cap, sent };
}

describe("scroll text output", () => {
  afterEach(() => {
    process.exitCode = undefined;
  });

  it("prints the success line when scrolled=true (zh-CN)", async () => {
    const { cap } = await runScroll("down", "300", {
      tab: "t1",
      scrollOffset: { scrolled: true, x: 0, y: 300 },
    });
    assert.equal(cap.logs.length, 1);
    assert.match(cap.logs[0], /^已滚动: down 300px$/);
    assert.equal(cap.errors.length, 0);
  });

  it("prints a warning (not success) when scrolled=false (zh-CN)", async () => {
    const { cap } = await runScroll("down", "300", {
      tab: "t1",
      scrollOffset: { scrolled: false, x: 0, y: 0 },
    });
    assert.equal(cap.logs.length, 0, "no success line on a no-op scroll");
    assert.equal(cap.errors.length, 1);
    assert.match(cap.errors[0], /警告：未发生滚动/);
    assert.match(cap.errors[0], /down 300px/);
    assert.doesNotMatch(cap.errors.join("\n"), /已滚动:/);
  });

  it("includes the selector suffix in both success and warning lines", async () => {
    const { cap } = await runScroll(
      "down",
      "300",
      { tab: "t1", scrollOffset: { scrolled: false, x: 0, y: 0 } },
      { selector: "main" },
    );
    assert.match(cap.errors[0], /down 300px \(main\)/);
  });

  it("localizes the warning and success copy to English", async () => {
    const noScroll = await runScroll(
      "down",
      "300",
      { tab: "t1", scrollOffset: { scrolled: false, x: 0, y: 0 } },
      { locale: "en" },
    );
    assert.equal(noScroll.cap.logs.length, 0);
    assert.match(noScroll.cap.errors[0], /Warning: no scroll occurred/);
    assert.doesNotMatch(noScroll.cap.errors[0], /[一-鿿]/);

    const success = await runScroll(
      "right",
      "120",
      { tab: "t1", scrollOffset: { scrolled: true, x: 120, y: 0 } },
      { locale: "en" },
    );
    assert.match(success.cap.logs[0], /^Scrolled right 120px$/);
  });

  it("keeps the historical success output when scrollOffset is absent (old daemon)", async () => {
    const { cap } = await runScroll("down", "300", { tab: "t1" });
    assert.equal(cap.logs.length, 1);
    assert.match(cap.logs[0], /已滚动: down 300px/);
    assert.equal(cap.errors.length, 0);
  });

  it("does not change into-view text output", async () => {
    const zh = await runScroll("into-view", "@7", {
      tab: "t1",
      scrollOffset: { scrolled: true, x: 0, y: 450 },
    });
    assert.match(zh.cap.logs[0], /已滚动到目标元素: @7/);

    const en = await runScroll(
      "into-view",
      "#footer",
      { tab: "t1", scrollOffset: { scrolled: true, x: 0, y: 450 } },
      { locale: "en" },
    );
    assert.match(en.cap.logs[0], /Scrolled to target element: #footer/);
  });

  it("still sends the directional request with pixels and selector", async () => {
    const { sent } = await runScroll(
      "down",
      "250",
      { tab: "t1", scrollOffset: { scrolled: true, x: 0, y: 250 } },
      { selector: ".pane" },
    );
    assert.deepEqual(sent[0], {
      method: "scroll",
      direction: "down",
      pixels: 250,
      selector: ".pane",
      tabId: "t1",
    });
  });
});
