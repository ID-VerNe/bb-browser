import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { isRef, parseRef } from "../ref-utils.js";

describe("parseRef", () => {
  it("strips a single leading @ prefix", () => {
    assert.equal(parseRef("@0"), "0");
    assert.equal(parseRef("@5"), "5");
    assert.equal(parseRef("@123"), "123");
    assert.equal(parseRef("@@5"), "@5");
  });

  it("returns bare refs and non-@ strings unchanged", () => {
    assert.equal(parseRef("0"), "0");
    assert.equal(parseRef("42"), "42");
    assert.equal(parseRef("#submit"), "#submit");
    assert.equal(parseRef("https://example.com/@user"), "https://example.com/@user");
    assert.equal(parseRef(""), "");
  });
});

describe("isRef", () => {
  it("recognizes @-prefixed refs and bare numeric refs", () => {
    assert.equal(isRef("@0"), true);
    assert.equal(isRef("@5"), true);
    assert.equal(isRef("@foo"), true);
    assert.equal(isRef("0"), true);
    assert.equal(isRef("42"), true);
  });

  it("rejects CSS selectors, URLs, negative numbers, and empty strings", () => {
    assert.equal(isRef("#submit"), false);
    assert.equal(isRef(".btn"), false);
    assert.equal(isRef("div > button"), false);
    assert.equal(isRef("https://example.com/img.png"), false);
    assert.equal(isRef("-5"), false);
    assert.equal(isRef("5px"), false);
    assert.equal(isRef(""), false);
  });
});
