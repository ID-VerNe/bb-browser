import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  buildOpenClawAdapterFn,
  buildSiteAdapterScript,
  parseSiteMetaContent,
  validateSiteArgs,
} from "../index.js";

describe("site-catalog strictDomain & validateSiteArgs", () => {
  it("parses strictDomain from /* @meta */ JSON and defaults undefined when omitted", () => {
    const strictMeta = parseSiteMetaContent(
      `/* @meta\n{"name":"demo/strict","description":"Strict","domain":"app.example.com","strictDomain":true}\n*/\nasync function() {}`,
      "/tmp/demo/strict.js",
      "local",
      "/tmp",
    );
    assert.equal(strictMeta?.strictDomain, true);

    const nonStrictMeta = parseSiteMetaContent(
      `/* @meta\n{"name":"demo/loose","description":"Loose","domain":"app.example.com"}\n*/\nasync function() {}`,
      "/tmp/demo/loose.js",
      "local",
      "/tmp",
    );
    assert.equal(nonStrictMeta?.strictDomain, undefined);
  });

  it("validates required args and regex patterns via validateSiteArgs", () => {
    const meta = parseSiteMetaContent(
      `/* @meta\n{"name":"demo/search","description":"Search","domain":"example.com","args":{"query":{"required":true},"limit":{"required":false,"pattern":"^[0-9]+$"}}}\n*/\nasync function() {}`,
      "/tmp/demo/search.js",
      "local",
      "/tmp",
    )!;

    assert.doesNotThrow(() => validateSiteArgs(meta, { query: "hello", limit: "10" }));
    assert.throws(() => validateSiteArgs(meta, {}), /query/i);
    assert.throws(() => validateSiteArgs(meta, { query: "hello", limit: "abc" }), /limit/i);
  });
});

describe("site-wrapper __bbCheckHtmlResponse helper", () => {
  function runWallCheck(
    mode: "daemon" | "openclaw",
    resp: { status?: number; url?: string } | null,
    html: string,
    doc?: { title?: string; body?: { innerText?: string } },
  ): Promise<unknown> {
    const adapterCode = `async function(args) { return __bbCheckHtmlResponse(args.__resp, args.__html, args.__doc); }`;
    const argsJson = JSON.stringify({
      __resp: resp,
      __html: html,
      __doc: doc,
    });
    if (mode === "daemon") {
      const script = buildSiteAdapterScript(adapterCode, argsJson);
      assert.ok(script.includes("function __bbCheckHtmlResponse("));
      const fn = new Function(`return (${script});`);
      return Promise.resolve(fn());
    }
    const fnStr = buildOpenClawAdapterFn(adapterCode, argsJson);
    assert.ok(fnStr.includes("function __bbCheckHtmlResponse("));
    const fn = new Function(`return (${fnStr})();`);
    return Promise.resolve(fn());
  }

  for (const mode of ["daemon", "openclaw"] as const) {
    it(`[${mode}] detects HTTP 429 rate-limit responses`, async () => {
      const result = await runWallCheck(mode, { status: 429, url: "https://example.com/api" }, "<html>Too Many Requests</html>") as Record<string, unknown>;
      assert.ok(result && typeof result === "object");
      assert.match(String(result.error), /429|rate.?limit/i);
      assert.equal(typeof result.hint, "string");
    });

    it(`[${mode}] detects HTTP 401/403 authentication walls`, async () => {
      const result = await runWallCheck(mode, { status: 403, url: "https://example.com/private" }, "<html>Forbidden</html>") as Record<string, unknown>;
      assert.ok(result && typeof result === "object");
      assert.match(String(result.error), /403|auth|login|forbidden/i);
      assert.equal(typeof result.hint, "string");
    });

    it(`[${mode}] detects Cloudflare/Turnstile/captcha challenge pages`, async () => {
      const result = await runWallCheck(
        mode,
        { status: 200, url: "https://example.com/" },
        "<html><head><title>Just a moment...</title></head><body>cf-turnstile challenge-platform</body></html>",
      ) as Record<string, unknown>;
      assert.ok(result && typeof result === "object");
      assert.match(String(result.error), /captcha|challenge|verify|bot/i);
      assert.equal(typeof result.hint, "string");
    });

    it(`[${mode}] returns null for normal 200 HTML pages and stays read-only`, async () => {
      const doc = { title: "Normal Article", body: { innerText: "Hello world" } };
      const result = await runWallCheck(
        mode,
        { status: 200, url: "https://example.com/article" },
        "<html><head><title>Normal Article</title></head><body><h1>Hello world</h1></body></html>",
        doc,
      );
      assert.equal(result, null);
      assert.equal(doc.title, "Normal Article");
    });
  }
});
