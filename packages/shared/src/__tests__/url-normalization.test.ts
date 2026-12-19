/**
 * URL normalization regression tests (issue #141).
 *
 * Covers the shared `normalizeNavigationUrl` rules that both the CLI (`open`)
 * and the daemon (`open` / `goto`) use: bare hosts and `host:port` tokens get
 * a `https://` prefix; known/denied schemes pass through untouched so the
 * daemon's guard can refuse them before any tab is created.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  HOST_PORT_PATTERN,
  KNOWN_SCHEMES,
  normalizeNavigationUrl,
  parseUrlScheme,
  stripUrlIgnoredChars,
} from "../url-normalization.js";

describe("stripUrlIgnoredChars", () => {
  it("removes TAB, LF, CR and NUL anywhere in the URL", () => {
    assert.equal(stripUrlIgnoredChars("a\tb\nc\rd\u0000e"), "abcde");
  });

  it("leaves ordinary text and spaces intact", () => {
    assert.equal(stripUrlIgnoredChars("https://example.com/a b"), "https://example.com/a b");
  });
});

describe("parseUrlScheme", () => {
  it("lowercases the scheme and keeps the trailing colon", () => {
    assert.equal(parseUrlScheme("https://example.com"), "https:");
    assert.equal(parseUrlScheme("HTTP://example.com"), "http:");
    assert.equal(parseUrlScheme("File:///C:/x"), "file:");
  });

  it("recognizes known schemes", () => {
    assert.equal(parseUrlScheme("about:blank"), "about:");
    assert.equal(parseUrlScheme("javascript:alert(1)"), "javascript:");
    assert.equal(parseUrlScheme("data:80/x"), "data:");
    assert.equal(parseUrlScheme("webcal:1/x"), "webcal:");
  });

  it("returns null for scheme-less hosts", () => {
    assert.equal(parseUrlScheme("example.com"), null);
    assert.equal(parseUrlScheme("127.0.0.1:8799/x"), null);
  });

  it("treats a non-known host:port token as a scheme candidate", () => {
    // `localhost:3000` parses as scheme `localhost:`; KNOWN_SCHEMES decides
    // whether it is really a scheme. The host:port branch only runs for tokens
    // that are not in KNOWN_SCHEMES.
    assert.equal(parseUrlScheme("localhost:3000"), "localhost:");
    assert.equal(KNOWN_SCHEMES.has("localhost:"), false);
    assert.equal(HOST_PORT_PATTERN.test("localhost:3000"), true);
  });
});

describe("normalizeNavigationUrl", () => {
  describe("schemes passed through unchanged", () => {
    const passthrough: Array<[string, string]> = [
      ["https://example.com", "https://example.com"],
      ["http://example.com", "http://example.com"],
      ["HTTP://example.com", "HTTP://example.com"],
      ["file:///C:/tmp/a.html", "file:///C:/tmp/a.html"],
      ["about:blank", "about:blank"],
      ["ABOUT:blank", "ABOUT:blank"],
      ["javascript:alert(1)", "javascript:alert(1)"],
      ["javascript:0/(window.__pwn=6)", "javascript:0/(window.__pwn=6)"],
      ["data:80/x", "data:80/x"],
      ["webcal:1/x", "webcal:1/x"],
      ["mailto:a@b.com", "mailto:a@b.com"],
    ];

    for (const [input, expected] of passthrough) {
      it(`keeps ${input} as-is`, () => {
        assert.equal(normalizeNavigationUrl(input), expected);
      });
    }
  });

  describe("bare hosts and host:port tokens get https://", () => {
    const prefixed: Array<[string, string]> = [
      ["example.com", "https://example.com"],
      ["localhost", "https://localhost"],
      ["localhost:3000", "https://localhost:3000"],
      ["127.0.0.1:8799/x", "https://127.0.0.1:8799/x"],
      ["  example.com  ", "https://example.com"],
    ];

    for (const [input, expected] of prefixed) {
      it(`prefixes ${input}`, () => {
        assert.equal(normalizeNavigationUrl(input), expected);
      });
    }
  });

  it("does not mistake a port-shaped denied scheme for a host", () => {
    // Regression for issue #141: these match `host:port`, but the token before
    // the colon is a known (denied) scheme, so they must NOT get `https://`.
    const payloads = ["javascript:0/x", "data:80/x", "webcal:1/x", "vbscript:1", "chrome:1/x"];
    for (const payload of payloads) {
      assert.equal(normalizeNavigationUrl(payload), payload);
      assert.doesNotMatch(normalizeNavigationUrl(payload), /^https:\/\//);
    }
  });

  it("trims surrounding whitespace and rejects empty input", () => {
    assert.equal(normalizeNavigationUrl(""), "");
    assert.equal(normalizeNavigationUrl("   "), "");
    assert.equal(normalizeNavigationUrl("\t\n  example.com  \r"), "https://example.com");
  });

  it("analyzes the stripped probe for schemes hidden behind ignored chars", () => {
    // `java\tscript:…` parses as javascript: once the TAB is dropped, so it
    // must not fall into the bare-host / host:port branch and get `https://`.
    const hidden = ["java\tscript:alert(1)", "java\nscript:alert(1)", "\u0000javascript:alert(1)"];
    for (const payload of hidden) {
      assert.equal(parseUrlScheme(payload), "javascript:");
      assert.doesNotMatch(normalizeNavigationUrl(payload), /^https:\/\//);
    }
  });
});
