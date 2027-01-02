import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  computeCdpAuthHash,
  formatHostForUrl,
  hasManagedLaunchFlags,
  parseCdpHeaders,
  parseCdpUrl,
  parseProxyConfig,
  redactCdpUrl,
  redactSensitiveText,
  validateExecutablePath,
} from "../index.js";

describe("parseCdpUrl", () => {
  it("resolves default port 443 and https protocol for portless wss:// URLs", () => {
    const parsed = parseCdpUrl("wss://chrome.browserless.io/playwright?token=secret123");
    assert.equal(parsed.host, "chrome.browserless.io");
    assert.equal(parsed.port, 443);
    assert.equal(parsed.protocol, "https");
    assert.equal(
      parsed.browserWebSocketUrl,
      "wss://chrome.browserless.io/playwright?token=secret123",
    );
  });

  it("resolves default port 80 and http protocol for portless ws:// URLs", () => {
    const parsed = parseCdpUrl("ws://cdp.internal/devtools/browser/abc");
    assert.equal(parsed.host, "cdp.internal");
    assert.equal(parsed.port, 80);
    assert.equal(parsed.protocol, "http");
    assert.equal(parsed.browserWebSocketUrl, "ws://cdp.internal/devtools/browser/abc");
  });

  it("resolves default ports for https:// and http:// URLs", () => {
    const httpsParsed = parseCdpUrl("https://cdp.cloud.example");
    assert.equal(httpsParsed.host, "cdp.cloud.example");
    assert.equal(httpsParsed.port, 443);
    assert.equal(httpsParsed.protocol, "https");
    assert.equal(httpsParsed.browserWebSocketUrl, undefined);

    const httpParsed = parseCdpUrl("http://127.0.0.1");
    assert.equal(httpParsed.host, "127.0.0.1");
    assert.equal(httpParsed.port, 80);
    assert.equal(httpParsed.protocol, "http");
    assert.equal(httpParsed.browserWebSocketUrl, undefined);
  });

  it("preserves explicit ports and strips brackets from IPv6 hosts", () => {
    const parsed = parseCdpUrl("http://[::1]:9222");
    assert.equal(parsed.host, "::1");
    assert.equal(parsed.port, 9222);
    assert.equal(parsed.protocol, "http");
    assert.equal(formatHostForUrl(parsed.host), "[::1]");
  });

  it("rejects malformed URLs and unsupported schemes without leaking query tokens", () => {
    assert.throws(() => parseCdpUrl("not-a-url"), /Malformed CDP URL/);
    assert.throws(
      () => parseCdpUrl("ftp://example.com/cdp?token=supersecret"),
      (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        assert.match(msg, /Unsupported CDP URL scheme/);
        assert.ok(!msg.includes("supersecret"), "error must redact query token");
        return true;
      },
    );
  });
});

describe("parseCdpHeaders", () => {
  it("parses JSON object format", () => {
    const headers = parseCdpHeaders('{"Authorization":"Bearer tok_123","X-API-Key":"k_456"}');
    assert.deepEqual(headers, {
      Authorization: "Bearer tok_123",
      "X-API-Key": "k_456",
    });
  });

  it("parses comma-separated Key: Value format", () => {
    const headers = parseCdpHeaders("Authorization: Bearer tok_123, X-Custom: val:with:colons");
    assert.deepEqual(headers, {
      Authorization: "Bearer tok_123",
      "X-Custom": "val:with:colons",
    });
  });

  it("rejects CRLF injection and malformed headers", () => {
    assert.throws(
      () => parseCdpHeaders('{"Authorization":"Bearer ok\\r\\nX-Injected: evil"}'),
      /Invalid header value/,
    );
    assert.throws(() => parseCdpHeaders("NotAHeader"), /Invalid --cdp-headers/);
    assert.throws(() => parseCdpHeaders('["not","an","object"]'), /JSON object/);
    assert.throws(() => parseCdpHeaders('{"X-Num":123}'), /expected a string/);
  });
});

describe("redactCdpUrl & redactSensitiveText", () => {
  it("redacts URL query parameters and userinfo", () => {
    assert.equal(
      redactCdpUrl("wss://user:pass@cloud.example:443/cdp?token=secret&region=us"),
      "wss://<redacted>@cloud.example/cdp?token=<redacted>&region=us",
    );
    assert.equal(
      redactCdpUrl("http://proxyuser:proxypass@proxy.corp:8080"),
      "http://<redacted>@proxy.corp:8080/",
    );
  });

  it("redacts auth headers, query tokens, and URL credentials in free text", () => {
    const raw =
      "Failed connecting to wss://cloud.example/cdp?token=abc123 with " +
      "Authorization: Bearer eyJhbGciOi.secret.sig and X-API-Key: key_999 and " +
      "Proxy-Authorization: Basic dXNlcjpwYXNz via http://alice:hunter2@proxy.local:8080";
    const redacted = redactSensitiveText(raw);
    assert.ok(!redacted.includes("abc123"));
    assert.ok(!redacted.includes("eyJhbGciOi"));
    assert.ok(!redacted.includes("key_999"));
    assert.ok(!redacted.includes("dXNlcjpwYXNz"));
    assert.ok(!redacted.includes("hunter2"));
    assert.ok(redacted.includes("<redacted>"));
  });
});

describe("computeCdpAuthHash", () => {
  it("returns undefined when neither wsUrl nor headers are present", () => {
    assert.equal(computeCdpAuthHash(undefined, undefined), undefined);
    assert.equal(computeCdpAuthHash(undefined, {}), undefined);
  });

  it("is deterministic and independent of header insertion order", () => {
    const h1 = computeCdpAuthHash("wss://cloud.example/cdp?token=a", {
      "X-B": "2",
      "X-A": "1",
    });
    const h2 = computeCdpAuthHash("wss://cloud.example/cdp?token=a", {
      "X-A": "1",
      "X-B": "2",
    });
    const h3 = computeCdpAuthHash("wss://cloud.example/cdp?token=b", {
      "X-A": "1",
      "X-B": "2",
    });
    assert.ok(h1);
    assert.equal(h1, h2);
    assert.notEqual(h1, h3);
  });
});

describe("validateExecutablePath", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(path.join(os.tmpdir(), "bb-shared-exec-"));
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("returns resolved path for an executable file", () => {
    const bin = path.join(tmpDir, "chrome");
    writeFileSync(bin, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    assert.equal(validateExecutablePath(bin), path.resolve(bin));
  });

  it("throws a clear error when the path does not exist or is a directory", () => {
    const missing = path.join(tmpDir, "does-not-exist");
    assert.throws(() => validateExecutablePath(missing), /not found/);

    const dir = path.join(tmpDir, "a-dir");
    mkdirSync(dir);
    assert.throws(() => validateExecutablePath(dir), /not a regular file/);
  });

  if (process.platform !== "win32") {
    it("throws when file is not executable on POSIX", () => {
      const nonExec = path.join(tmpDir, "not-exec");
      writeFileSync(nonExec, "hello", { mode: 0o644 });
      assert.throws(() => validateExecutablePath(nonExec), /not executable/);
    });
  }
});

describe("hasManagedLaunchFlags", () => {
  it("returns true for headless: true, proxy, proxyBypass, or executablePath", () => {
    assert.equal(hasManagedLaunchFlags({ headless: true }), true);
    assert.equal(hasManagedLaunchFlags({ proxy: "http://127.0.0.1:8080" }), true);
    assert.equal(hasManagedLaunchFlags({ proxyBypass: "localhost" }), true);
    assert.equal(hasManagedLaunchFlags({ executablePath: "/usr/bin/chromium" }), true);
  });

  it("returns false when unset or when headless is explicitly false without other flags", () => {
    assert.equal(hasManagedLaunchFlags(undefined), false);
    assert.equal(hasManagedLaunchFlags({}), false);
    assert.equal(hasManagedLaunchFlags({ headless: false }), false);
    assert.equal(hasManagedLaunchFlags({ proxy: "   " }), false);
  });
});

describe("parseProxyConfig", () => {
  it("strips credentials from HTTP/HTTPS proxy URLs and decodes percent-encoded credentials", () => {
    assert.deepEqual(parseProxyConfig("http://alice:hunter%402@proxy.corp:8080"), {
      server: "http://proxy.corp:8080",
      credentials: { username: "alice", password: "hunter@2" },
    });
    assert.deepEqual(parseProxyConfig("https://user:pass@proxy.corp:8443/"), {
      server: "https://proxy.corp:8443",
      credentials: { username: "user", password: "pass" },
    });
  });

  it("preserves unauthenticated HTTP, HTTPS, and SOCKS5 proxies without credentials", () => {
    assert.deepEqual(parseProxyConfig("http://127.0.0.1:8080"), {
      server: "http://127.0.0.1:8080",
    });
    assert.deepEqual(parseProxyConfig("socks5://127.0.0.1:1080"), {
      server: "socks5://127.0.0.1:1080",
    });
    assert.deepEqual(parseProxyConfig("http=proxy1:8080;https=proxy2:8443"), {
      server: "http=proxy1:8080;https=proxy2:8443",
    });
  });

  it("fails fast with a redacted error on authenticated SOCKS5/SOCKS4 proxies", () => {
    for (const url of [
      "socks5://alice:supersecret@127.0.0.1:1080",
      "socks5h://bob:topsecret@proxy.local:1080",
      "socks4://carol:pw123@proxy.local:1080",
    ]) {
      assert.throws(
        () => parseProxyConfig(url),
        (err: unknown) => {
          const msg = err instanceof Error ? err.message : String(err);
          assert.match(msg, /Authenticated SOCKS proxies/);
          assert.match(msg, /<redacted>@/);
          assert.ok(!msg.includes("supersecret"));
          assert.ok(!msg.includes("topsecret"));
          assert.ok(!msg.includes("pw123"));
          return true;
        },
      );
    }
  });
});
