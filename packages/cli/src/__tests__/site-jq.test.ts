import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { unwrapPinixSiteResult } from "@bb-browser/shared";
import { normalizeSiteJqExpr } from "../commands/site.js";
import { applyJq } from "../jq.js";

describe("site --jq and Pinix envelope unwrapping", () => {
  const hnCarrier = {
    __pinix_site_result: {
      version: "pinix.site-adapter-result.v1",
      metadata: { completeness: "partial", reason: "limit_truncated" },
    },
    data: {
      count: 2,
      posts: [
        { rank: 1, id: 101, title: "First HN story" },
        { rank: 2, id: 102, title: "Second HN story" },
      ],
    },
  };

  const redditThreadCarrier = {
    __pinix_site_result: {
      version: "pinix.site-adapter-result.v1",
      metadata: { completeness: "partial", reason: "comments_omitted" },
    },
    data: {
      post: { id: "t3_post", title: "Thread title" },
      comments_total: 1,
      comments: [{ id: "t1_a", body: "Top comment body" }],
    },
  };

  it("unwraps Pinix carriers by default so Quick Start --jq queries succeed", () => {
    const hnPayload = unwrapPinixSiteResult(hnCarrier);
    assert.equal("__pinix_site_result" in (hnPayload as Record<string, unknown>), false);
    assert.deepEqual(
      applyJq(hnPayload, normalizeSiteJqExpr(hnPayload, ".posts[0].title")),
      ["First HN story"],
    );

    const redditPayload = unwrapPinixSiteResult(redditThreadCarrier);
    assert.deepEqual(
      applyJq(redditPayload, normalizeSiteJqExpr(redditPayload, ".comments[0].body")),
      ["Top comment body"],
    );
  });

  it("preserves leading .data. in --jq when payload itself has a data key", () => {
    const rawCarrier = unwrapPinixSiteResult(hnCarrier, true);
    assert.equal(normalizeSiteJqExpr(rawCarrier, ".data.posts[0].title"), ".data.posts[0].title");
    assert.deepEqual(
      applyJq(rawCarrier, normalizeSiteJqExpr(rawCarrier, ".data.posts[0].title")),
      ["First HN story"],
    );
    assert.deepEqual(
      applyJq(rawCarrier, normalizeSiteJqExpr(rawCarrier, ".__pinix_site_result.metadata.completeness")),
      ["partial"],
    );

    const payloadWithDataKey = { data: { items: ["alpha", "beta"] } };
    assert.equal(normalizeSiteJqExpr(payloadWithDataKey, ".data.items[0]"), ".data.items[0]");
    assert.deepEqual(
      applyJq(payloadWithDataKey, normalizeSiteJqExpr(payloadWithDataKey, ".data.items[0]")),
      ["alpha"],
    );
  });

  it("keeps legacy .data. stripping when payload has no data property", () => {
    const unwrapped = unwrapPinixSiteResult(hnCarrier);
    assert.equal(normalizeSiteJqExpr(unwrapped, ".data.posts[0].title"), ".posts[0].title");
    assert.deepEqual(
      applyJq(unwrapped, normalizeSiteJqExpr(unwrapped, ".data.posts[0].title")),
      ["First HN story"],
    );
  });
});
