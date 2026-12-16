import { test } from "node:test";
import assert from "node:assert/strict";
import { resolveSiteErrorHint } from "../site-errors.js";

test("adapter hint wins over the 403 login fallback", () => {
  const resolved = resolveSiteErrorHint(
    { error: "HTTP 403", hint: "Cloudflare verification required", action: "bb-browser open https://example.com" },
    "example.com",
  );
  assert.equal(resolved.hint, "Cloudflare verification required");
  assert.equal(resolved.action, "bb-browser open https://example.com");
});

test("login fallback is derived only when the adapter has no hint", () => {
  const resolved = resolveSiteErrorHint({ error: "HTTP 403" }, "example.com");
  assert.equal(
    resolved.hint,
    "Please log in to https://example.com in your browser first, then retry.",
  );
});

test("non-auth errors do not get a login hint", () => {
  const resolved = resolveSiteErrorHint({ error: "Cloudflare verification required" }, "example.com");
  assert.equal(resolved.hint, undefined);
});

test("adapter hint does not need a domain", () => {
  const resolved = resolveSiteErrorHint({ error: "HTTP 403", hint: "Turnstile check" });
  assert.equal(resolved.hint, "Turnstile check");
});

test("login fallback can name the OpenClaw browser", () => {
  const resolved = resolveSiteErrorHint({ error: "HTTP 401" }, "example.com", "your OpenClaw browser");
  assert.equal(
    resolved.hint,
    "Please log in to https://example.com in your OpenClaw browser first, then retry.",
  );
});
