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

  it("trims surrounding whitespace", () => {
    assert.equal(normalizeOpenUrl("  example.com  "), "https://example.com");
  });
});
