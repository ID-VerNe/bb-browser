/**
 * Issue #361: index dispatch usage/error lines are localized in `en` and
 * byte-identical in `zh-CN`. Covers the exact overlay, interpolated patterns,
 * the star hint, and the reportCliUsageError output funnel (text + JSON).
 */
import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  USAGE_LINE_EN,
  starGhHint,
  translateCliUsageLine,
} from "../usage-copy.js";
import {
  CliUsageError,
  reportCliUsageError,
} from "../cli-errors.js";

const CJK = /[一-鿿]/;

const originalLog = console.log;
const originalError = console.error;
let stdout: string[] = [];
let stderr: string[] = [];

afterEach(() => {
  console.log = originalLog;
  console.error = originalError;
  stdout = [];
  stderr = [];
});

function capture() {
  stdout = [];
  stderr = [];
  console.log = (...args: unknown[]) => stdout.push(args.join(" "));
  console.error = (...args: unknown[]) => stderr.push(args.join(" "));
}

describe("usage line overlay (#361)", () => {
  it("every English overlay value is non-empty and CJK-free", () => {
    for (const [zh, en] of Object.entries(USAGE_LINE_EN)) {
      assert.ok(zh.length > 0);
      assert.ok(en.length > 0, `empty English for ${zh}`);
      assert.equal(CJK.test(en), false, `English still has CJK: ${en}`);
      // zh source is the exact key and must round-trip unchanged.
      assert.equal(translateCliUsageLine(zh, "zh-CN"), zh);
    }
  });

  it("translates representative index usage lines in en", () => {
    assert.equal(
      translateCliUsageLine("错误：缺少 ref 参数", "en"),
      "Error: Missing ref parameter",
    );
    assert.equal(
      translateCliUsageLine(
        "用法：bb-browser eval <script> | --file <path> | --stdin | - [--tab <tabId> | --domain <host>] [--args <json>] [--timeout <ms>] [--scoped]",
        "en",
      ),
      "Usage: bb-browser eval <script> | --file <path> | --stdin | - [--tab <tabId> | --domain <host>] [--args <json>] [--timeout <ms>] [--scoped]",
    );
  });

  it("handles interpolated jq and unknown-attribute messages", () => {
    const jq = "--jq 仅支持 site 命令（当前命令: snap）";
    assert.equal(
      translateCliUsageLine(jq, "en"),
      "--jq is only supported by the site command (current command: snap)",
    );
    assert.equal(translateCliUsageLine(jq, "zh-CN"), jq);

    const attr = '错误：未知属性 "bogus"';
    assert.equal(
      translateCliUsageLine(attr, "en"),
      'Error: Unknown property "bogus"',
    );
    assert.equal(translateCliUsageLine(attr, "zh-CN"), attr);
  });

  it("passes already-English and unknown lines through unchanged", () => {
    const en = "Missing --tab. Run 'bb-browser tab list' to see open tabs.";
    assert.equal(translateCliUsageLine(en, "en"), en);
    assert.equal(translateCliUsageLine(en, "zh-CN"), en);
  });

  it("localizes the star GitHub CLI hint", () => {
    assert.equal(
      starGhHint("en"),
      "GitHub CLI is required; install it and sign in: https://cli.github.com",
    );
    assert.equal(
      starGhHint("zh-CN"),
      "需要先安装并登录 GitHub CLI: https://cli.github.com",
    );
  });
});

describe("reportCliUsageError locale funnel (#361)", () => {
  it("renders English text lines for an en usage error", () => {
    capture();
    const error = new CliUsageError(
      "错误：缺少 URL 参数",
      "用法：bb-browser open [url] [--tab current|<tabId>]",
    );
    const code = reportCliUsageError(error, false, "en");
    assert.equal(code, 1);
    assert.equal(stdout.length, 0);
    assert.equal(stderr.length, 2);
    assert.match(stderr[0], /^Error: Missing URL parameter$/);
    assert.match(stderr[1], /^Usage: bb-browser open /);
    assert.equal(CJK.test(stderr.join("\n")), false);
  });

  it("keeps zh text lines byte-identical", () => {
    capture();
    const error = new CliUsageError(
      "错误：缺少 URL 参数",
      "用法：bb-browser open [url] [--tab current|<tabId>]",
    );
    reportCliUsageError(error, false, "zh-CN");
    assert.deepEqual(stderr, [
      "错误：缺少 URL 参数",
      "用法：bb-browser open [url] [--tab current|<tabId>]",
    ]);
  });

  it("localizes the JSON error message in en without changing the shape", () => {
    capture();
    const error = new CliUsageError("错误：缺少 ref 参数");
    reportCliUsageError(error, true, "en");
    assert.equal(stderr.length, 0);
    const payload = JSON.parse(stdout[0]);
    assert.deepEqual(Object.keys(payload), ["error"]);
    assert.equal(payload.error.message, "Error: Missing ref parameter");
  });

  it("keeps the zh JSON message unchanged", () => {
    capture();
    const error = new CliUsageError("错误：缺少 ref 参数");
    reportCliUsageError(error, true, "zh-CN");
    const payload = JSON.parse(stdout[0]);
    assert.equal(payload.error.message, "错误：缺少 ref 参数");
  });
});
