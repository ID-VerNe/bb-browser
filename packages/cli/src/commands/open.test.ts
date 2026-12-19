import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { normalizeOpenUrl, resolveOpenTabOption } from "./open.js";

describe("resolveOpenTabOption", () => {
  it("preserves short string tab ids", () => {
    assert.equal(resolveOpenTabOption("a1b2"), "a1b2");
  });

  it("preserves full CDP target ids", () => {
    const targetId = "D9E4E599BD8F29EA64E59C80EEB70234";
    assert.equal(resolveOpenTabOption(targetId), targetId);
  });

  it("preserves numeric strings so the daemon can resolve short ids before indexes", () => {
    assert.equal(resolveOpenTabOption("1234"), "1234");
  });
});

describe("normalizeOpenUrl", () => {
  it("keeps about:blank as-is", () => {
    assert.equal(normalizeOpenUrl("about:blank"), "about:blank");
  });

  it("keeps about: scheme case-insensitively", () => {
    assert.equal(normalizeOpenUrl("ABOUT:blank"), "ABOUT:blank");
  });

  it("keeps file:// URLs as-is", () => {
    assert.equal(normalizeOpenUrl("file:///C:/tmp/a.html"), "file:///C:/tmp/a.html");
  });

  it("keeps https URLs as-is", () => {
    assert.equal(normalizeOpenUrl("https://example.com"), "https://example.com");
  });

  it("keeps http URLs as-is", () => {
    assert.equal(normalizeOpenUrl("http://example.com"), "http://example.com");
  });

  it("prefixes https:// for a bare domain", () => {
    assert.equal(normalizeOpenUrl("example.com"), "https://example.com");
  });

  it("treats host:port as a host, not a scheme", () => {
    assert.equal(normalizeOpenUrl("localhost:3000"), "https://localhost:3000");
  });

  it("treats host:port with a path as a host", () => {
    assert.equal(normalizeOpenUrl("127.0.0.1:8799/x"), "https://127.0.0.1:8799/x");
  });

  it("passes unknown schemes through so the daemon can reject them", () => {
    assert.equal(normalizeOpenUrl("javascript:alert(1)"), "javascript:alert(1)");
  });

  it("does not mistake a port-shaped denied scheme for a host", () => {
    // Issue #141: `javascript:0/x` etc. match `host:port`, but the token
    // before the colon is a known denied scheme, so they must NOT get
    // `https://`; the daemon's guard refuses them instead.
    assert.equal(normalizeOpenUrl("javascript:0/x"), "javascript:0/x");
    assert.equal(normalizeOpenUrl("data:80/x"), "data:80/x");
    assert.equal(normalizeOpenUrl("webcal:1/x"), "webcal:1/x");
  });

  it("keeps the scheme casing of explicit http(s) URLs", () => {
    assert.equal(normalizeOpenUrl("HTTP://example.com"), "HTTP://example.com");
  });

  it("returns an empty string for blank input", () => {
    assert.equal(normalizeOpenUrl(""), "");
    assert.equal(normalizeOpenUrl("   "), "");
  });

  it("trims surrounding whitespace", () => {
    assert.equal(normalizeOpenUrl("  example.com  "), "https://example.com");
  });
});
