import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { BUILD_VERSION, computeCdpAuthHash } from "@bb-browser/shared";
import { parseArgs } from "../parse-args.js";
import { discoverCdpPort, launchManagedBrowser } from "../cdp-discovery.js";
import {
  assertDaemonLaunchConfigMatch,
  assertDaemonPolicyMatch,
  buildDaemonSpawnSpec,
  buildForegroundDaemonSpawnSpec,
  canUseFileWarmPath,
  extractDaemonSecretArgs,
  hasCdpEndpointMoved,
  resetDaemonCacheForTests,
  resolveWarmDaemonInfo,
  setDefaultLaunchOptions,
} from "../daemon-manager.js";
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

describe("discoverCdpPort managed launch flag isolation", () => {
  const originalEnv = { ...process.env };
  const originalArgv = [...process.argv];

  beforeEach(() => {
    delete process.env.BB_BROWSER_CDP_URL;
    delete process.env.BB_BROWSER_CDP_HEADERS;
    delete process.env.BB_BROWSER_PROFILE;
    delete process.env.BB_CHROME_HEADLESS;
    delete process.env.BB_CHROME_PROXY;
    delete process.env.BB_CHROME_PROXY_BYPASS;
    delete process.env.BB_CHROME_EXECUTABLE_PATH;
    process.argv = ["node", "bb-browser"];
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    process.argv = [...originalArgv];
  });

  it("bypasses port 9222 and cache probes when --headless, --proxy, --proxy-bypass, or --executable-path is active", async () => {
    let defaultPortProbed = false;
    let launched = false;
    const result = await discoverCdpPort({
      headless: true,
      probeDefaultPort: async () => {
        defaultPortProbed = true;
        return true;
      },
      launchBrowser: async () => {
        launched = true;
        return { host: "127.0.0.1", port: 19310 };
      },
    });
    assert.equal(defaultPortProbed, false, "must not probe personal Chrome on 9222");
    assert.equal(launched, true);
    assert.deepEqual(result, { host: "127.0.0.1", port: 19310 });

    // Also via BB_CHROME_PROXY env var
    defaultPortProbed = false;
    launched = false;
    process.env.BB_CHROME_PROXY = "http://127.0.0.1:8080";
    const proxyResult = await discoverCdpPort({
      probeDefaultPort: async () => {
        defaultPortProbed = true;
        return true;
      },
      launchBrowser: async () => {
        launched = true;
        return null;
      },
    });
    assert.equal(defaultPortProbed, false);
    assert.equal(launched, true);
    assert.equal(proxyResult, null);
  });

  it("rejects managed launch flags combined with remote CDP targets or --no-chrome", async () => {
    await assert.rejects(
      () =>
        discoverCdpPort({
          headless: true,
          cdpUrl: "wss://cloud.example/cdp",
          launchBrowser: async () => null,
        }),
      /managed launch flags.*cannot be combined with --cdp-url/,
    );

    await assert.rejects(
      () =>
        discoverCdpPort({
          proxy: "http://127.0.0.1:8080",
          host: "10.0.0.5",
          launchBrowser: async () => null,
        }),
      /managed launch flags.*cannot be combined with non-loopback --cdp-host/,
    );

    process.argv = ["node", "bb-browser", "--headless", "--no-chrome", "open"];
    await assert.rejects(
      () => discoverCdpPort({ launchBrowser: async () => null }),
      /managed launch flags.*cannot be combined with --no-chrome/,
    );

    process.argv = ["node", "bb-browser", "--proxy", "http://127.0.0.1:8080", "--cdp-ws-url", "ws://127.0.0.1:9222/devtools/browser/1"];
    await assert.rejects(
      () => discoverCdpPort({ launchBrowser: async () => null }),
      /managed launch flags.*cannot be combined with --cdp-ws-url/,
    );
  });
});

describe("omitted-flag inheritance and fail-closed launch config conflicts", () => {
  afterEach(() => {
    resetDaemonCacheForTests();
  });

  it("inherits active headless/proxy/proxyBypass/executablePath daemon on warm path and hasCdpEndpointMoved when omitted", async () => {
    const runningInfo = {
      pid: process.pid,
      host: "127.0.0.1",
      port: 19824,
      token: "tok",
      version: BUILD_VERSION,
      cdpHost: "127.0.0.1",
      cdpPort: 19311,
      cdpProtocol: "http" as const,
      headless: true,
      proxy: "http://<redacted>@proxy.corp:8080/",
      proxyBypass: "localhost",
      executablePath: "/usr/bin/chromium",
    };
    const endpoint = { host: "127.0.0.1", port: 19311, protocol: "http" as const };

    // Omitting all launch flags inherits the running daemon
    setDefaultLaunchOptions({});
    assert.equal(canUseFileWarmPath(runningInfo), true);
    const warm = await resolveWarmDaemonInfo({ info: runningInfo, explicitCdpOverride: false });
    assert.equal(warm, runningInfo);
    assert.equal(hasCdpEndpointMoved(runningInfo, endpoint, undefined, {}), false);

    // Repeating identical flags also matches
    setDefaultLaunchOptions({
      headless: true,
      proxy: "http://alice:hunter2@proxy.corp:8080",
      proxyBypass: "localhost",
      executablePath: "/usr/bin/chromium",
    });
    assert.equal(canUseFileWarmPath(runningInfo), true);

    // Explicit --headless=false conflicts and disables warm path
    setDefaultLaunchOptions({ headless: false });
    assert.equal(canUseFileWarmPath(runningInfo), false);
    assert.equal(hasCdpEndpointMoved(runningInfo, endpoint, undefined, { headless: false }), true);
  });

  it("fails closed in assertDaemonLaunchConfigMatch with redacted proxy credentials", () => {
    const runningInfo = {
      headless: true,
      proxy: "http://<redacted>@proxy.corp:8080/",
      proxyBypass: "localhost",
      executablePath: "/usr/bin/chromium",
      profileKey: "path:/tmp/work",
    };

    // Omitted flags do not throw
    assert.doesNotThrow(() => assertDaemonLaunchConfigMatch(runningInfo, undefined, {}));

    // Explicit --headless=false throws actionable error
    assert.throws(
      () => assertDaemonLaunchConfigMatch(runningInfo, undefined, { headless: false }),
      /headless \(running: true, requested: false\)[\s\S]*bb-browser daemon stop/,
    );

    // Explicit conflicting credentialed proxy redacts password in error
    assert.throws(
      () =>
        assertDaemonLaunchConfigMatch(runningInfo, undefined, {
          proxy: "http://bob:topsecretpw@other.proxy:8080",
        }),
      (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        assert.match(msg, /proxy \(running:/);
        assert.match(msg, /<redacted>@other\.proxy:8080/);
        assert.ok(!msg.includes("topsecretpw"), "proxy password must be redacted");
        assert.match(msg, /bb-browser daemon stop/);
        return true;
      },
    );
  });
});

describe("daemon secret env isolation & policy error redaction", () => {
  it("moves cdpInfo.browserWebSocketUrl and all secret flags out of detached and foreground argv into env", () => {
    const detached = buildDaemonSpawnSpec(
      "/app/daemon.js",
      {
        host: "cloud.example",
        port: 443,
        protocol: "https",
        browserWebSocketUrl: "wss://cloud.example/cdp?token=ws_secret_1",
      },
      {},
      [
        "--hub-token=hub_secret_2",
        "--cdp-url",
        "https://cloud.example/cdp?apiKey=url_secret_3",
        "--proxy=http://alice:proxy_secret_4@proxy.corp:8080",
        "--cdp-headers",
        '{"Authorization":"Bearer hdr_secret_5"}',
        "--allowed-domains",
        "example.com",
      ],
    );

    const joinedDetached = detached.args.join(" ");
    for (const secret of [
      "ws_secret_1",
      "hub_secret_2",
      "url_secret_3",
      "proxy_secret_4",
      "hdr_secret_5",
    ]) {
      assert.ok(!joinedDetached.includes(secret), `detached argv leaked ${secret}`);
    }
    assert.ok(!detached.args.includes("--cdp-ws-url"));
    assert.ok(!detached.args.includes("--cdp-url"));
    assert.ok(!detached.args.includes("--hub-token"));
    assert.ok(!detached.args.includes("--cdp-headers"));
    assert.ok(detached.args.includes("--allowed-domains"));
    assert.equal(detached.env.BB_BROWSER_CDP_WS_URL, "wss://cloud.example/cdp?token=ws_secret_1");
    assert.equal(detached.env.BB_BROWSER_HUB_TOKEN, "hub_secret_2");
    assert.equal(detached.env.BB_BROWSER_CDP_URL, "https://cloud.example/cdp?apiKey=url_secret_3");
    assert.equal(detached.env.BB_CHROME_PROXY, "http://alice:proxy_secret_4@proxy.corp:8080");
    assert.equal(detached.env.BB_BROWSER_CDP_HEADERS, '{"Authorization":"Bearer hdr_secret_5"}');

    const fg = buildForegroundDaemonSpawnSpec(
      "/app/daemon.js",
      [
        "--hub",
        "https://hub.example",
        "--hub-token",
        "fg_hub_secret",
        "--cdp-ws-url=wss://cloud.example/cdp?token=fg_ws_secret",
        "--cdp-url=https://cloud.example?token=fg_url_secret",
        "--proxy",
        "http://u:fg_proxy_secret@proxy.corp:8080",
        "--cdp-headers={\"X-API-Key\":\"fg_hdr_secret\"}",
      ],
      {},
    );
    const joinedFg = fg.args.join(" ");
    for (const secret of [
      "fg_hub_secret",
      "fg_ws_secret",
      "fg_url_secret",
      "fg_proxy_secret",
      "fg_hdr_secret",
    ]) {
      assert.ok(!joinedFg.includes(secret), `foreground argv leaked ${secret}`);
    }
    assert.equal(fg.env.BB_BROWSER_HUB_TOKEN, "fg_hub_secret");
    assert.equal(fg.env.BB_BROWSER_CDP_WS_URL, "wss://cloud.example/cdp?token=fg_ws_secret");
    assert.equal(fg.env.BB_BROWSER_CDP_URL, "https://cloud.example?token=fg_url_secret");
    assert.equal(fg.env.BB_CHROME_PROXY, "http://u:fg_proxy_secret@proxy.corp:8080");
    assert.equal(fg.env.BB_BROWSER_CDP_HEADERS, '{"X-API-Key":"fg_hdr_secret"}');
    assert.ok(fg.args.includes("--hub"));

    // Non-credential proxy remains in argv
    const plain = extractDaemonSecretArgs(["--proxy", "http://127.0.0.1:8080"], {});
    assert.deepEqual(plain.args, ["--proxy", "http://127.0.0.1:8080"]);
  });

  it("redacts all secret flag values in assertDaemonPolicyMatch errors", () => {
    assert.throws(
      () =>
        assertDaemonPolicyMatch(
          { running: true, allowedDomains: ["a.example"], contentBoundaries: false },
          [
            "--allowed-domains",
            "b.example",
            "--hub-token",
            "secret_hub_tok",
            "--cdp-headers",
            '{"Authorization":"Bearer secret_hdr_tok"}',
            "--proxy",
            "http://alice:secret_proxy_pw@proxy.corp:8080",
            "--cdp-url=https://cloud.example/cdp?token=secret_url_tok",
            "--cdp-ws-url",
            "wss://cloud.example/cdp?apiKey=secret_ws_tok",
          ],
        ),
      (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        assert.match(msg, /<redacted>/);
        for (const secret of [
          "secret_hub_tok",
          "secret_hdr_tok",
          "secret_proxy_pw",
          "secret_url_tok",
          "secret_ws_tok",
        ]) {
          assert.ok(!msg.includes(secret), `policy mismatch error leaked ${secret}`);
        }
        return true;
      },
    );
  });

  it("rejects authenticated SOCKS5 proxy in launchManagedBrowser without spawning Chrome", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "bb-cli-socks-"));
    const fakeBin = path.join(tmpDir, "fake-chrome");
    writeFileSync(fakeBin, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    try {
      await assert.rejects(
        () =>
          launchManagedBrowser({
            executablePath: fakeBin,
            userDataDir: path.join(tmpDir, "profile"),
            proxy: "socks5://alice:supersecret@127.0.0.1:1080",
          }),
        (err: unknown) => {
          const msg = err instanceof Error ? err.message : String(err);
          assert.match(msg, /Authenticated SOCKS proxies/);
          assert.ok(!msg.includes("supersecret"));
          return true;
        },
      );
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
