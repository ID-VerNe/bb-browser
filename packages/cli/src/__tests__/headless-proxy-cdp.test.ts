import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { computeCdpAuthHash } from "@bb-browser/shared";
import { parseArgs } from "../parse-args.js";
import { discoverCdpPort, launchManagedBrowser } from "../cdp-discovery.js";
import { buildDaemonSpawnSpec, hasCdpEndpointMoved } from "../daemon-manager.js";
import { redactLogLine } from "../daemon-log.js";

describe("CLI parseArgs (headless, proxy, executable-path, remote CDP)", () => {
  it("parses all new global launch and remote CDP flags", () => {
    const parsed = parseArgs([
      "node",
      "bb-browser",
      "--headless",
      "--proxy",
      "socks5://127.0.0.1:1080",
      "--proxy-bypass=localhost,127.0.0.1",
      "--executable-path",
      "/usr/bin/chromium",
      "--cdp-url",
      "wss://cloud.example/cdp?token=secret",
      "--cdp-headers",
      '{"Authorization":"Bearer tok"}',
      "open",
      "https://example.com",
    ]);

    assert.equal(parsed.command, "open");
    assert.deepEqual(parsed.args, ["https://example.com"]);
    assert.equal(parsed.flags.headless, true);
    assert.equal(parsed.flags.proxy, "socks5://127.0.0.1:1080");
    assert.equal(parsed.flags.proxyBypass, "localhost,127.0.0.1");
    assert.equal(parsed.flags.executablePath, "/usr/bin/chromium");
    assert.equal(parsed.flags.cdpUrl, "wss://cloud.example/cdp?token=secret");
    assert.equal(parsed.flags.cdpHeaders, '{"Authorization":"Bearer tok"}');
  });
});

describe("discoverCdpPort remote/cloud CDP URL handling", () => {
  const originalEnv = { ...process.env };
  const originalArgv = [...process.argv];

  beforeEach(() => {
    delete process.env.BB_BROWSER_CDP_URL;
    delete process.env.BB_BROWSER_CDP_HEADERS;
    delete process.env.BB_BROWSER_PROFILE;
    process.argv = ["node", "bb-browser"];
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    process.argv = [...originalArgv];
  });

  it("resolves portless wss:// and ws:// URLs with default ports 443 and 80 without launching local Chrome", async () => {
    let launchCalled = false;
    const wssEndpoint = await discoverCdpPort({
      cdpUrl: "wss://cloud.example/devtools/browser/1?token=secret",
      launchBrowser: async () => {
        launchCalled = true;
        return null;
      },
    });
    assert.deepEqual(wssEndpoint, {
      host: "cloud.example",
      port: 443,
      protocol: "https",
      browserWebSocketUrl: "wss://cloud.example/devtools/browser/1?token=secret",
    });
    assert.equal(launchCalled, false);

    process.env.BB_BROWSER_CDP_URL = "ws://cdp.internal/browser";
    const wsEndpoint = await discoverCdpPort({
      launchBrowser: async () => {
        launchCalled = true;
        return null;
      },
    });
    assert.deepEqual(wsEndpoint, {
      host: "cdp.internal",
      port: 80,
      protocol: "http",
      browserWebSocketUrl: "ws://cdp.internal/browser",
    });
    assert.equal(launchCalled, false);
  });

  it("fails fast on malformed or unreachable --cdp-url and BB_BROWSER_CDP_URL without falling back to local Chrome", async () => {
    let launchCalled = false;
    await assert.rejects(
      () =>
        discoverCdpPort({
          cdpUrl: "not-a-valid-url",
          launchBrowser: async () => {
            launchCalled = true;
            return { host: "127.0.0.1", port: 9222 };
          },
        }),
      /Malformed CDP URL/,
    );
    assert.equal(launchCalled, false);

    // Grab an unused ephemeral port
    const probe = http.createServer();
    await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
    const addr = probe.address();
    const unusedPort = typeof addr === "object" && addr ? addr.port : 0;
    await new Promise<void>((resolve) => probe.close(() => resolve()));

    process.env.BB_BROWSER_CDP_URL = `http://127.0.0.1:${unusedPort}/?token=secret999`;
    await assert.rejects(
      () =>
        discoverCdpPort({
          launchBrowser: async () => {
            launchCalled = true;
            return { host: "127.0.0.1", port: 9222 };
          },
        }),
      (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        assert.match(msg, /cannot reach CDP endpoint/);
        assert.ok(!msg.includes("secret999"), "error must redact query token");
        return true;
      },
    );
    assert.equal(launchCalled, false);
  });

  it("forwards custom headers during HTTP /json/version discovery", async () => {
    const server = http.createServer((req, res) => {
      if (req.url === "/json/version" && req.headers["x-api-key"] === "expected-key") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ Browser: "Chrome/Test" }));
        return;
      }
      res.writeHead(401);
      res.end("Unauthorized");
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;

    try {
      const ok = await discoverCdpPort({
        cdpUrl: `http://127.0.0.1:${port}`,
        cdpHeaders: { "X-API-Key": "expected-key" },
      });
      assert.deepEqual(ok, { host: "127.0.0.1", port, protocol: "http" });

      await assert.rejects(
        () =>
          discoverCdpPort({
            cdpUrl: `http://127.0.0.1:${port}`,
            cdpHeaders: { "X-API-Key": "wrong-key" },
          }),
        /cannot reach CDP endpoint/,
      );
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe("launchManagedBrowser executablePath validation", () => {
  it("fails fast on missing executablePath instead of falling back to system Chrome", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "bb-cli-exec-"));
    try {
      await assert.rejects(
        () =>
          launchManagedBrowser({
            executablePath: path.join(tmpDir, "missing-chrome"),
            userDataDir: path.join(tmpDir, "profile"),
          }),
        /not found/,
      );
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("buildDaemonSpawnSpec secret isolation & launch flags", () => {
  it("passes --cdp-headers via child env only (never in argv) and redacts proxy credentials from argv", () => {
    const spec = buildDaemonSpawnSpec(
      "/app/daemon.js",
      { host: "cloud.example", port: 443, protocol: "https" },
      {},
      ["--cdp-headers", '{"X-From-Arg":"secret2"}'],
      undefined,
      {
        headless: true,
        proxy: "http://alice:hunter2@proxy.corp:8080",
        proxyBypass: "localhost",
        executablePath: "/usr/bin/chromium",
        cdpHeaders: { Authorization: "Bearer secret1" },
      },
    );

    assert.ok(spec.args.includes("--cdp-protocol"));
    assert.ok(spec.args.includes("https"));
    assert.ok(spec.args.includes("--headless"));
    assert.ok(spec.args.includes("--proxy-bypass"));
    assert.ok(spec.args.includes("--executable-path"));
    assert.ok(!spec.args.includes("--cdp-headers"), "--cdp-headers must never be in daemon argv");
    assert.ok(!spec.args.some((a) => a.includes("secret1") || a.includes("secret2")));
    assert.ok(!spec.args.some((a) => a.includes("hunter2")), "proxy password must not be in argv");
    assert.equal(spec.env.BB_CHROME_PROXY, "http://alice:hunter2@proxy.corp:8080");
    assert.equal(spec.env.BB_BROWSER_CDP_HEADERS, '{"X-From-Arg":"secret2"}');
  });

  it("passes non-credential proxy via --proxy flag and keeps launchOptions cdpHeaders in env", () => {
    const spec = buildDaemonSpawnSpec(
      "/app/daemon.js",
      { host: "127.0.0.1", port: 9222, protocol: "http" },
      {},
      [],
      undefined,
      {
        proxy: "socks5://127.0.0.1:1080",
        cdpHeaders: { "X-API-Key": "secret-key" },
      },
    );

    assert.ok(spec.args.includes("--proxy"));
    assert.ok(spec.args.includes("socks5://127.0.0.1:1080"));
    assert.ok(!spec.args.includes("--cdp-headers"));
    assert.equal(spec.env.BB_BROWSER_CDP_HEADERS, '{"X-API-Key":"secret-key"}');
  });
});

describe("hasCdpEndpointMoved", () => {
  it("detects changes in headless, proxy, executablePath, protocol, and cdpAuthHash", () => {
    const baseInfo = {
      cdpHost: "127.0.0.1",
      cdpPort: 9222,
      cdpProtocol: "http" as const,
      headless: undefined,
      proxy: undefined,
      proxyBypass: undefined,
      executablePath: undefined,
      cdpWsUrl: undefined,
      cdpAuthHash: undefined,
      profileKey: undefined,
    };
    const baseEndpoint = { host: "127.0.0.1", port: 9222, protocol: "http" as const };

    assert.equal(hasCdpEndpointMoved(baseInfo, baseEndpoint, undefined, {}), false);
    assert.equal(hasCdpEndpointMoved(baseInfo, baseEndpoint, undefined, { headless: true }), true);
    assert.equal(
      hasCdpEndpointMoved(baseInfo, baseEndpoint, undefined, { proxy: "http://127.0.0.1:8080" }),
      true,
    );
    assert.equal(
      hasCdpEndpointMoved(baseInfo, baseEndpoint, undefined, { executablePath: "/usr/bin/chrome" }),
      true,
    );
    assert.equal(
      hasCdpEndpointMoved(
        baseInfo,
        { host: "127.0.0.1", port: 9222, protocol: "https" },
        undefined,
        {},
      ),
      true,
    );

    const authHash = computeCdpAuthHash(undefined, { Authorization: "Bearer a" });
    const authedInfo = { ...baseInfo, cdpAuthHash: authHash };
    assert.equal(
      hasCdpEndpointMoved(authedInfo, baseEndpoint, undefined, {
        cdpHeaders: { Authorization: "Bearer a" },
      }),
      false,
    );
    assert.equal(
      hasCdpEndpointMoved(authedInfo, baseEndpoint, undefined, {
        cdpHeaders: { Authorization: "Bearer b" },
      }),
      true,
    );
  });
});

describe("redactLogLine", () => {
  it("redacts query tokens, Basic/Bearer auth, X-API-Key, Proxy-Authorization, and proxy credentials", () => {
    const line =
      "Error connecting to wss://cloud.example/cdp?token=secret123 " +
      "Authorization: Basic dXNlcjpwYXNz X-API-Key: key_abc " +
      "Proxy-Authorization: Bearer proxy_tok http://u:p@proxy.local:8080";
    const redacted = redactLogLine(line);
    assert.ok(!redacted.includes("secret123"));
    assert.ok(!redacted.includes("dXNlcjpwYXNz"));
    assert.ok(!redacted.includes("key_abc"));
    assert.ok(!redacted.includes("proxy_tok"));
    assert.ok(!redacted.includes("u:p@"));
  });
});
