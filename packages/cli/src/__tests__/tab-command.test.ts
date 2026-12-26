/**
 * `tab` 子命令解析。
 *
 * `tab select` 是上游 #240 / #71 缺的那个入口：fork 之前只有 `list` / `new`，
 * 重构（8559b772）把历史上的 select 删掉了。
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { Response } from "@bb-browser/shared";
import { parseTabSubcommand, tabCommand } from "../commands/tab.js";

describe("parseTabSubcommand", () => {
  it("defaults to list", () => {
    assert.deepEqual(parseTabSubcommand([]), { action: "tab_list" });
    assert.deepEqual(parseTabSubcommand(["list"]), { action: "tab_list" });
  });

  it("parses new with an optional url", () => {
    assert.deepEqual(parseTabSubcommand(["new"]), {
      action: "tab_new",
      url: undefined,
    });
    assert.deepEqual(parseTabSubcommand(["new", "https://example.com"]), {
      action: "tab_new",
      url: "https://example.com",
    });
  });

  it("parses select with a positional tab reference", () => {
    assert.deepEqual(parseTabSubcommand(["select", "3ef9"]), {
      action: "tab_select",
      tab: "3ef9",
    });
  });

  it("falls back to --tab when the positional is missing", () => {
    assert.deepEqual(parseTabSubcommand(["select"], "3ef9"), {
      action: "tab_select",
      tab: "3ef9",
    });
  });

  it("prefers the positional over --tab", () => {
    assert.deepEqual(parseTabSubcommand(["select", "aaaa"], "bbbb"), {
      action: "tab_select",
      tab: "aaaa",
    });
  });

  it("rejects select without any tab reference", () => {
    assert.throws(() => parseTabSubcommand(["select"]), /tab list/);
  });

  it("rejects unknown subcommands and lists the supported ones", () => {
    assert.throws(() => parseTabSubcommand(["nope"]), /list, new, select/);
  });

  it("points the pre-refactor `tab <n>` form at select", () => {
    // Users (and upstream #71) still type `bb-browser tab 3`, which used to
    // mean "switch to tab index 3".
    assert.throws(() => parseTabSubcommand(["3"]), /tab select <ref>/);
  });
});

describe("tabCommand text output", () => {
  async function run(result: Record<string, unknown>): Promise<{ logs: string[]; errors: string[] }> {
    const logs: string[] = [];
    const errors: string[] = [];
    const originalLog = console.log;
    const originalError = console.error;
    console.log = (...parts: unknown[]) => { logs.push(parts.map(String).join(" ")); };
    console.error = (...parts: unknown[]) => { errors.push(parts.map(String).join(" ")); };
    try {
      await tabCommand(["select", "3ef9"], {
        ensure: async () => {},
        send: async () => ({ result } as unknown as Response),
      });
    } finally {
      console.log = originalLog;
      console.error = originalError;
    }
    return { logs, errors };
  }

  it("surfaces the visibility warning in text mode", async () => {
    const { logs, errors } = await run({
      tab: "3ef9",
      url: "https://example.com",
      title: "Example",
      activated: true,
      visibility: "hidden",
      warning: "Target.activateTarget succeeded, but the tab is still hidden",
    });

    assert.match(logs.join("\n"), /已切换到 \[3ef9\]/);
    assert.equal(errors.length, 1);
    assert.match(errors[0], /提示：.*still hidden/);
  });

  it("stays quiet when the tab is actually visible", async () => {
    const { errors } = await run({
      tab: "3ef9",
      url: "https://example.com",
      title: "Example",
      activated: true,
      visibility: "visible",
    });

    assert.deepEqual(errors, []);
  });

  it("prints the short tab ID when creating a new tab", async () => {
    const logs: string[] = [];
    const originalLog = console.log;
    console.log = (...parts: unknown[]) => { logs.push(parts.map(String).join(" ")); };
    try {
      await tabCommand(["new", "https://example.com"], {
        ensure: async () => {},
        send: async () => ({
          result: { tab: "a1b2", url: "https://example.com" },
        } as unknown as Response),
      });
      await tabCommand(["new"], {
        ensure: async () => {},
        send: async () => ({
          result: { tabId: "c3d4", url: "about:blank" },
        } as unknown as Response),
      });
    } finally {
      console.log = originalLog;
    }

    assert.equal(logs[0], "已创建新标签页 [a1b2]: https://example.com");
    assert.equal(logs[1], "已创建新标签页 [c3d4]: about:blank");
  });
});
