/**
 * `tab` 子命令解析。
 *
 * `tab select` 是上游 #240 / #71 缺的那个入口：fork 之前只有 `list` / `new`，
 * 重构（8559b772）把历史上的 select 删掉了。
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { parseTabSubcommand } from "../commands/tab.js";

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
