/**
 * Issue #361: the `guide` command body is a locale catalog. English keeps the
 * historical text; zh-CN gets a real translation while command lines/URLs
 * stay identical.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { getGuideText } from "../guide-text.js";

const CJK = /[一-鿿]/;

describe("guide text catalog (#361)", () => {
  it("renders the historical English guide without CJK", () => {
    const en = getGuideText("en");
    assert.ok(en.startsWith("How to turn any website into a bb-browser site adapter"));
    assert.ok(en.includes("bb-browser network requests"));
    assert.ok(en.includes("https://github.com/ID-VerNe/bb-sites/blob/main/SKILL.md"));
    assert.equal(CJK.test(en), false);
  });

  it("renders a Chinese guide with the same commands and URL", () => {
    const zh = getGuideText("zh-CN");
    assert.ok(zh.startsWith("如何把任意网站做成 bb-browser site adapter"));
    assert.ok(zh.includes("逆向 API"));
    assert.ok(zh.includes("bb-browser network requests"));
    assert.ok(zh.includes("https://github.com/ID-VerNe/bb-sites/blob/main/SKILL.md"));
    assert.ok(CJK.test(zh));
  });

  it("falls back to English for an unknown locale", () => {
    assert.equal(getGuideText("fr" as never), getGuideText("en"));
  });
});
