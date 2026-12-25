import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { isPinixSiteResultCarrier, unwrapPinixSiteResult } from "../pinix-carrier.js";

describe("pinix-carrier", () => {
  const sampleCarrier = {
    __pinix_site_result: {
      version: "pinix.site-adapter-result.v1",
      metadata: { completeness: "partial", reason: "limit_truncated" },
    },
    data: {
      count: 2,
      posts: [
        { rank: 1, title: "First HN story" },
        { rank: 2, title: "Second HN story" },
      ],
    },
  };

  it("detects valid Pinix site-result carriers", () => {
    assert.equal(isPinixSiteResultCarrier(sampleCarrier), true);
  });

  it("rejects non-carriers and malformed carriers", () => {
    assert.equal(isPinixSiteResultCarrier(null), false);
    assert.equal(isPinixSiteResultCarrier(undefined), false);
    assert.equal(isPinixSiteResultCarrier("string"), false);
    assert.equal(isPinixSiteResultCarrier([]), false);
    assert.equal(isPinixSiteResultCarrier({ data: { posts: [] } }), false);
    assert.equal(isPinixSiteResultCarrier({ __pinix_site_result: {} }), false);
    assert.equal(isPinixSiteResultCarrier({ __pinix_site_result: null, data: {} }), false);
    assert.equal(isPinixSiteResultCarrier({ __pinix_site_result: [], data: {} }), false);
    assert.equal(isPinixSiteResultCarrier({ error: "Not logged in" }), false);
  });

  it("unwraps data by default and preserves carrier when rawEnvelope is true", () => {
    assert.deepEqual(unwrapPinixSiteResult(sampleCarrier), sampleCarrier.data);
    assert.deepEqual(unwrapPinixSiteResult(sampleCarrier, false), sampleCarrier.data);
    assert.deepEqual(unwrapPinixSiteResult(sampleCarrier, true), sampleCarrier);
  });

  it("returns non-carrier payloads untouched", () => {
    const plain = { count: 1, data: [{ id: 1 }] };
    assert.equal(unwrapPinixSiteResult(plain), plain);
    assert.equal(unwrapPinixSiteResult(plain, true), plain);
  });
});
