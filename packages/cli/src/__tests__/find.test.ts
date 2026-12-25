import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { Request, Response } from "@bb-browser/shared";
import { parseArgs } from "../parse-args.js";
import { buildFindRequest, findCommand } from "../commands/find.js";
import { clickCommand } from "../commands/click.js";
import { fillCommand } from "../commands/fill.js";
import { getCommand } from "../commands/get.js";
import { checkCommand } from "../commands/check.js";
import { selectCommand } from "../commands/select.js";

describe("CLI parseArgs for find & selector flags", () => {
  it("parses --name, --exact, and --nth alongside find positional args", () => {
    const parsed = parseArgs([
      "node",
      "bb-browser",
      "find",
      "role",
      "button",
      "click",
      "--name",
      "Submit",
      "--exact",
      "--nth",
      "2",
      "--tab",
      "a1b2",
    ]);
    assert.equal(parsed.command, "find");
    assert.deepEqual(parsed.args, ["role", "button", "click"]);
    assert.equal(parsed.flags.name, "Submit");
    assert.equal(parsed.flags.exact, true);
    assert.equal(parsed.flags.nth, 2);
    assert.equal(parsed.flags.tab, "a1b2");
  });

  it("parses --nth on direct click with CSS selector", () => {
    const parsed = parseArgs([
      "node",
      "bb-browser",
      "click",
      "button.submit",
      "--nth",
      "1",
      "--tab",
      "a1b2",
    ]);
    assert.equal(parsed.command, "click");
    assert.deepEqual(parsed.args, ["button.submit"]);
    assert.equal(parsed.flags.nth, 1);
  });
});

describe("buildFindRequest & findCommand", () => {
  it("builds requests for find without action and with actions", () => {
    assert.deepEqual(
      buildFindRequest("role", "button", undefined, [], {
        tabId: "t1",
        name: "Submit",
        exact: true,
      }),
      {
        method: "find",
        locator: { kind: "role", value: "button", name: "Submit", exact: true },
        tabId: "t1",
      },
    );

    assert.deepEqual(
      buildFindRequest("label", "Email", "fill", ["a@b.com"], { tabId: "t1" }),
      {
        method: "find",
        locator: { kind: "label", value: "Email" },
        action: "fill",
        text: "a@b.com",
        tabId: "t1",
      },
    );

    assert.deepEqual(
      buildFindRequest("testid", "agree", "check", [], { tabId: "t1", nth: 0 }),
      {
        method: "find",
        locator: { kind: "testid", value: "agree" },
        action: "check",
        nth: 0,
        tabId: "t1",
      },
    );

    assert.deepEqual(
      buildFindRequest("css", "h1.title", "get", ["text"], { tabId: "t1" }),
      {
        method: "find",
        locator: { kind: "css", value: "h1.title" },
        action: "get",
        attribute: "text",
        tabId: "t1",
      },
    );
  });

  it("validates locator kind, action, and required action arguments", () => {
    assert.throws(() => buildFindRequest("xpath", "//div", undefined, []), /不支持的定位器类型/);
    assert.throws(() => buildFindRequest("role", "button", "bogus", []), /不支持的 find 动作/);
    assert.throws(() => buildFindRequest("label", "Email", "fill", []), /缺少 text 参数/);
    assert.throws(() => buildFindRequest("role", "combobox", "select", []), /缺少 value 参数/);
    assert.throws(() => buildFindRequest("css", "h1", "get", ["url"]), /不支持的属性/);
  });

  it("dispatches findCommand through send seam", async () => {
    const sent: Request[] = [];
    await findCommand("role", "button", "click", [], {
      tabId: "t1",
      name: "Submit",
      json: true,
      ensure: async () => {},
      send: async (req): Promise<Response> => {
        sent.push(req);
        return { result: { tab: "t1", seq: 1 } };
      },
    });
    assert.equal(sent.length, 1);
    assert.deepEqual(sent[0], {
      method: "find",
      locator: { kind: "role", value: "button", name: "Submit" },
      action: "click",
      tabId: "t1",
    });
  });
});

describe("direct element commands with ref vs CSS selector and --nth", () => {
  it("routes @ref and numeric ref to request.ref, and CSS selector to request.selector", async () => {
    const sent: Request[] = [];
    const send = async (req: Request): Promise<Response> => {
      sent.push(req);
      return { result: { tab: "t1", value: "ok", checked: true } };
    };
    const ensure = async () => {};

    await clickCommand("@3", { tabId: "t1", json: true, send, ensure });
    await clickCommand("button.submit", { tabId: "t1", nth: 1, json: true, send, ensure });
    await fillCommand("input[name=email]", "a@b.com", { tabId: "t1", json: true, send, ensure });
    await checkCommand("#agree", { tabId: "t1", json: true, send, ensure });
    await selectCommand("select#country", "us", { tabId: "t1", json: true, send, ensure });
    await getCommand("text", "h1.title", { tabId: "t1", json: true, send, ensure });

    assert.deepEqual(sent[0], { method: "click", ref: "3", tabId: "t1" });
    assert.deepEqual(sent[1], { method: "click", selector: "button.submit", nth: 1, tabId: "t1" });
    assert.deepEqual(sent[2], { method: "fill", selector: "input[name=email]", text: "a@b.com", tabId: "t1" });
    assert.deepEqual(sent[3], { method: "check", selector: "#agree", tabId: "t1" });
    assert.deepEqual(sent[4], { method: "select", selector: "select#country", value: "us", tabId: "t1" });
    assert.deepEqual(sent[5], { method: "get", attribute: "text", selector: "h1.title", tabId: "t1" });
  });

  it("rejects --nth combined with a snapshot ref before calling daemon", async () => {
    await assert.rejects(
      () => clickCommand("@1", { nth: 0, ensure: async () => {}, send: async () => ({}) }),
      /--nth 只能与 CSS 选择器或定位器一起使用/,
    );
    await assert.rejects(
      () => fillCommand("2", "hi", { nth: 1, ensure: async () => {}, send: async () => ({}) }),
      /--nth 只能与 CSS 选择器或定位器一起使用/,
    );
    await assert.rejects(
      () => getCommand("text", "@5", { nth: 0, ensure: async () => {}, send: async () => ({}) }),
      /--nth 只能与 CSS 选择器或定位器一起使用/,
    );
  });
});
