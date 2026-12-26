import { test } from "node:test";
import assert from "node:assert/strict";
import { buildOpenClawAdapterFn } from "@bb-browser/shared";
import { getCommandHelp } from "../command-help.js";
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
  assert.equal(resolved.action, "bb-browser open https://example.com");
});

test("non-auth errors do not get a login hint", () => {
  const resolved = resolveSiteErrorHint({ error: "Cloudflare verification required" }, "example.com");
  assert.ok(resolved.hint && resolved.hint.length > 0);
  assert.doesNotMatch(resolved.hint, /log in/i);
  assert.match(resolved.hint, /anti-bot|verification/i);
  assert.equal(resolved.action, "bb-browser open https://example.com");
});

test("adapter hint does not need a domain", () => {
  const resolved = resolveSiteErrorHint({ error: "HTTP 403", hint: "Turnstile check" });
  assert.equal(resolved.hint, "Turnstile check");
});

test("adapter action is preserved when hint is omitted", () => {
  const resolved = resolveSiteErrorHint(
    { error: "HTTP 429", action: "bb-browser open https://example.com/status" },
    "example.com",
  );
  assert.ok(resolved.hint && /429|rate-limit/i.test(resolved.hint));
  assert.equal(resolved.action, "bb-browser open https://example.com/status");
});

test("login fallback can name the OpenClaw browser", () => {
  const resolved = resolveSiteErrorHint({ error: "HTTP 401" }, "example.com", "your OpenClaw browser");
  assert.equal(
    resolved.hint,
    "Please log in to https://example.com in your OpenClaw browser first, then retry.",
  );
  assert.equal(resolved.action, "bb-browser open https://example.com");
});

test("bare HTTP 429 error receives rate-limit hint and retry action without login hint", () => {
  const resolved = resolveSiteErrorHint({ error: "HTTP 429" }, "example.com");
  assert.ok(resolved.hint && resolved.hint.length > 0);
  assert.ok(resolved.action && resolved.action.length > 0);
  assert.match(resolved.hint, /429|rate-limit/i);
  assert.doesNotMatch(resolved.hint, /log in/i);
});

test("bare non-JSON HTML parse error receives parse hint and action without login hint", () => {
  const resolved = resolveSiteErrorHint({ error: "Unexpected token '<'" }, "bilibili.com");
  assert.ok(resolved.hint && resolved.hint.length > 0);
  assert.ok(resolved.action && resolved.action.length > 0);
  assert.match(resolved.hint, /non-JSON|HTML/i);
  assert.doesNotMatch(resolved.hint, /log in/i);
  assert.equal(resolved.action, "bb-browser open https://bilibili.com");
});

test("generic bare error receives fallback hint and action without login hint", () => {
  const resolved = resolveSiteErrorHint({ error: "API error" }, "example.com");
  assert.ok(resolved.hint && resolved.hint.length > 0);
  assert.ok(resolved.action && resolved.action.length > 0);
  assert.doesNotMatch(resolved.hint, /log in/i);
  assert.equal(resolved.action, "bb-browser open https://example.com");
});

test("generic bare error without domain still produces non-empty hint and action", () => {
  const resolved = resolveSiteErrorHint({ error: "API error" });
  assert.ok(resolved.hint && resolved.hint.length > 0);
  assert.ok(resolved.action && resolved.action.length > 0);
  assert.doesNotMatch(resolved.hint, /log in/i);
});

test("OpenClaw wrapper converts uncaught SyntaxError into structured error", async () => {
  const fnSrc = buildOpenClawAdapterFn(
    `async () => { JSON.parse("<!DOCTYPE html><html></html>"); }`,
    "{}",
    { domain: "www.bilibili.com", browserLabel: "your OpenClaw browser" },
  );
  const fn = new Function(`return (${fnSrc});`)() as () => Promise<{
    error: string;
    hint: string;
    action: string;
  }>;
  const out = await fn();
  assert.match(out.error, /SyntaxError/);
  assert.match(out.hint, /non-JSON/i);
  assert.match(out.hint, /your OpenClaw browser/);
  assert.equal(out.action, "bb-browser open https://www.bilibili.com");
});

test("OpenClaw wrapper preserves normal empty search results", async () => {
  const fnSrc = buildOpenClawAdapterFn(
    `async () => ({ count: 0, items: [] })`,
    "{}",
    { domain: "www.bilibili.com" },
  );
  const fn = new Function(`return (${fnSrc});`)() as () => Promise<{ count: number; items: unknown[] }>;
  const out = await fn();
  assert.deepEqual(out, { count: 0, items: [] });
});

test("site --help directs issue reports to ID-VerNe/bb-browser", () => {
  const help = getCommandHelp("site");
  assert.ok(help);
  assert.match(help, /gh issue create --repo ID-VerNe\/bb-browser/);
  assert.match(help, /bb-browser site github\/issue-create ID-VerNe\/bb-browser/);
  assert.match(help, /https:\/\/github\.com\/ID-VerNe\/bb-sites/);
});

test("managed browser mode surfaces managed-profile login guidance", () => {
  const resolved = resolveSiteErrorHint(
    { error: "HTTP 401" },
    "x.com",
    { browserMode: "managed" },
  );
  assert.match(resolved.hint ?? "", /isolated managed profile/i);
  assert.match(resolved.hint ?? "", /remote debugging/i);
  assert.equal(resolved.action, "bb-browser open https://x.com");
});

test("personal browser mode uses personal-browser login hint", () => {
  const resolved = resolveSiteErrorHint(
    { error: "HTTP 403" },
    "x.com",
    { browserMode: "personal" },
  );
  assert.equal(
    resolved.hint,
    "Please log in to https://x.com in your personal Chrome browser first, then retry.",
  );
});
