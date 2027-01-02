/**
 * Pure request-builder tests for `find` (#298).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { parseArgs } from "../parse-args.js";
import { buildFindRequest, findCommand } from "../commands/find.js";
import { CliUsageError } from "../cli-errors.js";

function build(tokens: string[]) {
  const parsed = parseArgs(["node", "bb-browser", ...tokens]);
  return buildFindRequest(parsed, { mode: "standalone" });
}

describe("buildFindRequest", () => {
  it("builds a read-only locator request", () => {
    const req = build(["find", "role", "Submit"]);
    assert.equal(req.method, "find");
    assert.equal(req.findKind, "role");
    assert.equal(req.findQuery, "Submit");
    assert.equal(req.findAction, undefined);
    assert.equal(req.findActionArgs, undefined);
  });

  it("passes --name/--exact/--nth/--limit", () => {
    const req = build([
      "find",
      "role",
      "button",
      "--name",
      "Submit",
      "--exact",
      "--nth",
      "2",
      "--limit",
      "10",
    ]);
    assert.equal(req.findName, "Submit");
    assert.equal(req.findExact, true);
    assert.equal(req.nth, 2);
    assert.equal(req.findLimit, 10);
  });

  it("supports each locator kind", () => {
    for (const kind of ["css", "text", "label", "testid"] as const) {
      const req = build(["find", kind, "q"]);
      assert.equal(req.findKind, kind);
    }
  });

  it("forwards an action and its arguments", () => {
    const fill = build(["find", "label", "Email", "fill", "a@b.com"]);
    assert.equal(fill.findAction, "fill");
    assert.deepEqual(fill.findActionArgs, ["a@b.com"]);

    const select = build(["find", "role", "combobox", "select", "opt1"]);
    assert.equal(select.findAction, "select");
    assert.deepEqual(select.findActionArgs, ["opt1"]);

    const click = build(["find", "text", "Submit", "click"]);
    assert.equal(click.findAction, "click");
    assert.equal(click.findActionArgs, undefined);
  });

  it("preserves the `attr` keyword so the daemon can strip it (B2)", () => {
    // `find text=X get attr href` -> actionArgs ["attr","href"]; the daemon
    // removes the literal "attr" before calling getAttribute.
    const req = build(["find", "text", "X", "get", "attr", "href"]);
    assert.equal(req.findAction, "get");
    assert.deepEqual(req.findActionArgs, ["attr", "href"]);

    const bare = build(["find", "css", ".x", "get", "text"]);
    assert.deepEqual(bare.findActionArgs, ["text"]);
  });

  it("propagates the tab id", () => {
    const parsed = parseArgs(["node", "bb-browser", "find", "css", "#x", "--tab", "abcd"]);
    const req = buildFindRequest(parsed, { mode: "standalone" });
    assert.equal(req.tabId, "abcd");
  });

  it("rejects missing query", () => {
    assert.throws(() => build(["find", "role"]), CliUsageError);
    assert.throws(() => build(["find"]), CliUsageError);
  });

  it("rejects an unknown locator kind", () => {
    assert.throws(() => build(["find", "xpath", "//button"]), /未知 locator 种类/);
  });

  it("forwards --force when specified", () => {
    const req = build(["find", "role", "button", "--name", "Submit", "click", "--force"]);
    assert.equal(req.force, true);
    assert.equal(req.findAction, "click");
    assert.equal(req.findName, "Submit");
  });

  it("rejects an unsupported action", () => {
    assert.throws(
      () => build(["find", "text", "x", "drag", "@1", "@2"]),
      /find 不支持动作/,
    );
  });
});

describe("findCommand output & flag forwarding", () => {
  it("formats find ... get value, box, and count in text mode matching standalone get", async () => {
    const capture = async (fn: () => Promise<void>): Promise<string[]> => {
      const logs: string[] = [];
      const orig = console.log;
      console.log = (...args: unknown[]) => logs.push(args.map(String).join(" "));
      try {
        await fn();
      } finally {
        console.log = orig;
      }
      return logs;
    };

    const textOut = await capture(() =>
      findCommand("text", "Total", "get", ["text"], {
        tabId: "t1",
        ensure: async () => {},
        send: async () => ({ result: { value: "$42.00" } }),
      }),
    );
    assert.deepEqual(textOut, ["$42.00"]);

    const boxOut = await capture(() =>
      findCommand("css", "#card", "get", ["box"], {
        tabId: "t1",
        ensure: async () => {},
        send: async () => ({ result: { box: { x: 10, y: 20, width: 100, height: 50 } } }),
      }),
    );
    assert.deepEqual(boxOut, ["x=10 y=20 width=100 height=50"]);

    const countOut = await capture(() =>
      findCommand("css", ".row", "get", ["count"], {
        tabId: "t1",
        ensure: async () => {},
        send: async () => ({ result: { count: 7 } }),
      }),
    );
    assert.deepEqual(countOut, ["7"]);

    // Verify force flag is forwarded by findCommand
    const sent: unknown[] = [];
    await capture(() =>
      findCommand("role", "button", "click", [], {
        tabId: "t1",
        name: "Submit",
        force: true,
        ensure: async () => {},
        send: async (req) => {
          sent.push(req);
          return { result: { role: "button", name: "Submit" } };
        },
      }),
    );
    assert.equal((sent[0] as { force?: boolean }).force, true);
  });
});
