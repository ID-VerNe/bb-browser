import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import http from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import type { ChildProcess } from "node:child_process";
import type WebSocket from "ws";
import {
  buildDaemonLaunchMetadata,
  parseOptions,
  shouldRejectExternalAdoption,
} from "../index.js";
import { shouldManageChrome } from "../chrome-management.js";
import { createChromeManager } from "../chrome.js";
import { buildChromeLaunchCommand, ManagedChromeSupervisor } from "../chrome-supervisor.js";
import { CdpConnection } from "../cdp-connection.js";
import { TabStateManager } from "../tab-state.js";

const { WebSocketServer } = createRequire(import.meta.url)("ws") as any;

function createFakeChild(): ChildProcess {
  const ee = new EventEmitter() as ChildProcess;
  (ee as { pid: number }).pid = 54321;
  (ee as { exitCode: number | null }).exitCode = null;
  (ee as { signalCode: NodeJS.Signals | null }).signalCode = null;
  ee.unref = () => ee;
  ee.kill = () => true;
  return ee;
}

describe("daemon parseOptions (headless, proxy, executable-path, remote CDP)", () => {
  it("defaults to headed mode with no proxy or custom executable", () => {
    const opts = parseOptions([], {});
    assert.equal(opts.headless, false);
    assert.equal(opts.proxy, undefined);
    assert.equal(opts.proxyBypass, undefined);
    assert.equal(opts.executablePath, undefined);
    assert.equal(opts.cdpProtocol, "http");
    assert.equal(opts.cdpHeaders, undefined);
  });

  it("parses CLI flags for headless, proxy, proxy-bypass, executable-path, cdp-url, and cdp-headers", () => {
    const opts = parseOptions(
      [
        "--headless",
        "--proxy",
        "socks5://127.0.0.1:1080",
        "--proxy-bypass",
        "localhost,127.0.0.1",
        "--executable-path",
        "/usr/bin/chromium",
        "--cdp-url",
        "wss://cloud.example/cdp?token=secret",
        "--cdp-headers",
        '{"Authorization":"Bearer tok"}',
      ],
      {},
    );
    assert.equal(opts.headless, true);
    assert.equal(opts.proxy, "socks5://127.0.0.1:1080");
    assert.equal(opts.proxyBypass, "localhost,127.0.0.1");
    assert.equal(opts.executablePath, "/usr/bin/chromium");
    assert.equal(opts.chromeExecutable, "/usr/bin/chromium");
    assert.equal(opts.cdpHost, "cloud.example");
    assert.equal(opts.cdpPort, 443);
    assert.equal(opts.cdpProtocol, "https");
    assert.equal(opts.cdpWsUrl, "wss://cloud.example/cdp?token=secret");
    assert.deepEqual(opts.cdpHeaders, { Authorization: "Bearer tok" });
  });

  it("reads environment variable fallbacks", () => {
    const opts = parseOptions([], {
      BB_CHROME_HEADLESS: "1",
      BB_CHROME_PROXY: "http://proxy.local:8080",
      BB_CHROME_PROXY_BYPASS: "*.internal",
      BB_CHROME_EXECUTABLE_PATH: "/opt/chrome/chrome",
      BB_BROWSER_CDP_URL: "https://remote-cdp.example",
      BB_BROWSER_CDP_HEADERS: "X-API-Key: key_123",
    });
    assert.equal(opts.headless, true);
    assert.equal(opts.proxy, "http://proxy.local:8080");
    assert.equal(opts.proxyBypass, "*.internal");
    assert.equal(opts.executablePath, "/opt/chrome/chrome");
    assert.equal(opts.cdpHost, "remote-cdp.example");
    assert.equal(opts.cdpPort, 443);
    assert.equal(opts.cdpProtocol, "https");
    assert.deepEqual(opts.cdpHeaders, { "X-API-Key": "key_123" });
  });

  it("reads BB_BROWSER_CDP_WS_URL alongside --cdp-host and --cdp-port while preserving CLI precedence", () => {
    const fromEnv = parseOptions(["--cdp-host", "cloud.example", "--cdp-port", "443"], {
      BB_BROWSER_CDP_WS_URL: "wss://cloud.example/devtools/browser/1?token=env_secret",
    });
    assert.equal(fromEnv.cdpHost, "cloud.example");
    assert.equal(fromEnv.cdpPort, 443);
    assert.equal(fromEnv.cdpProtocol, "https");
    assert.equal(fromEnv.cdpWsUrl, "wss://cloud.example/devtools/browser/1?token=env_secret");

    const cliWins = parseOptions(
      ["--cdp-host", "cloud.example", "--cdp-port", "443", "--cdp-ws-url", "wss://cli.example/cdp"],
      { BB_BROWSER_CDP_WS_URL: "wss://env.example/cdp" },
    );
    assert.equal(cliWins.cdpWsUrl, "wss://cli.example/cdp");
  });

  it("extracts proxyAuth credentials for HTTP/HTTPS proxies and rejects authenticated SOCKS5", () => {
    const httpProxy = parseOptions([], {
      BB_CHROME_PROXY: "http://alice:hunter2@proxy.corp:8080",
    });
    assert.equal(httpProxy.proxy, "http://alice:hunter2@proxy.corp:8080");
    assert.deepEqual(httpProxy.proxyAuth, { username: "alice", password: "hunter2" });

    assert.throws(
      () => parseOptions(["--proxy", "socks5://alice:secret@127.0.0.1:1080"], {}),
      (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        assert.match(msg, /Authenticated SOCKS proxies/);
        assert.ok(!msg.includes("secret"));
        return true;
      },
    );
  });
});

describe("managed launch external adoption & daemon.json metadata gating", () => {
  it("refuses external browser adoption when managed launch flags are active", () => {
    assert.equal(
      shouldRejectExternalAdoption(true, { headless: true }, true),
      true,
    );
    assert.equal(
      shouldRejectExternalAdoption(true, { headless: false, proxy: "http://127.0.0.1:8080" }, true),
      true,
    );
    assert.equal(
      shouldRejectExternalAdoption(true, { headless: false }, true),
      false,
    );
    assert.equal(
      shouldRejectExternalAdoption(true, { headless: true }, false),
      false,
    );
  });

  it("records launch flags in daemon.json only when the daemon owns the managed browser", () => {
    const opts = {
      headless: true,
      proxy: "http://alice:hunter2@proxy.corp:8080",
      proxyBypass: "localhost",
      executablePath: "/usr/bin/chromium",
    };
    assert.deepEqual(buildDaemonLaunchMetadata(opts, false), {});
    assert.deepEqual(buildDaemonLaunchMetadata(opts, true), {
      headless: true,
      proxy: "http://<redacted>@proxy.corp:8080/",
      proxyBypass: "localhost",
      executablePath: "/usr/bin/chromium",
    });
  });
});

describe("shouldManageChrome", () => {
  it("disables managed Chrome for https, ws/wss, non-loopback, or --no-chrome", () => {
    assert.equal(shouldManageChrome({ noChrome: false, cdpHost: "127.0.0.1", cdpProtocol: "https" }), false);
    assert.equal(shouldManageChrome({ noChrome: false, cdpHost: "127.0.0.1", cdpWsUrl: "wss://cloud.example/cdp" }), false);
    assert.equal(shouldManageChrome({ noChrome: false, cdpHost: "10.0.0.2", cdpProtocol: "http" }), false);
    assert.equal(shouldManageChrome({ noChrome: true, cdpHost: "127.0.0.1", cdpProtocol: "http" }), false);
    assert.equal(shouldManageChrome({ noChrome: false, cdpHost: "127.0.0.1", cdpProtocol: "http" }), true);
  });
});

describe("ChromeManager.launch() headless, proxy, and executablePath", () => {
  let tmpDir: string;
  let fakeBinary: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(path.join(os.tmpdir(), "bb-daemon-h5-"));
    fakeBinary = path.join(tmpDir, "fake-chrome");
    writeFileSync(fakeBinary, "#!/bin/sh\nexit 0\n", { encoding: "utf8", mode: 0o755 });
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("keeps headed mode by default when headless is unset", () => {
    let spawnedArgs: string[] = [];
    const manager = createChromeManager({
      findSystemChrome: () => fakeBinary,
      spawn: ((_bin: string, args: readonly string[]) => {
        spawnedArgs = [...args];
        return createFakeChild();
      }) as typeof import("node:child_process").spawn,
    });

    manager.launch(19300, { userDataDir: path.join(tmpDir, "profile") });
    assert.ok(!spawnedArgs.includes("--headless=new"));
    assert.ok(!spawnedArgs.some((a) => a.startsWith("--proxy-server=")));
  });

  it("passes --headless=new, --proxy-server, --proxy-bypass-list, and validated executablePath", () => {
    let spawnedBin = "";
    let spawnedArgs: string[] = [];
    const manager = createChromeManager({
      findSystemChrome: () => "/should/not/be/used",
      spawn: ((bin: string, args: readonly string[]) => {
        spawnedBin = bin;
        spawnedArgs = [...args];
        return createFakeChild();
      }) as typeof import("node:child_process").spawn,
    });

    manager.launch(19301, {
      userDataDir: path.join(tmpDir, "profile"),
      executablePath: fakeBinary,
      headless: true,
      proxy: "http://127.0.0.1:8080",
      proxyBypass: "localhost;127.0.0.1",
    });

    assert.equal(spawnedBin, path.resolve(fakeBinary));
    assert.ok(spawnedArgs.includes("--headless=new"));
    assert.ok(spawnedArgs.includes("--proxy-server=http://127.0.0.1:8080"));
    assert.ok(spawnedArgs.includes("--proxy-bypass-list=localhost;127.0.0.1"));
  });

  it("strips username and password from --proxy-server argv even when passed via BB_CHROME_PROXY", () => {
    let spawnedArgs: string[] = [];
    const manager = createChromeManager({
      findSystemChrome: () => fakeBinary,
      spawn: ((_bin: string, args: readonly string[]) => {
        spawnedArgs = [...args];
        return createFakeChild();
      }) as typeof import("node:child_process").spawn,
    });

    const prevProxy = process.env.BB_CHROME_PROXY;
    process.env.BB_CHROME_PROXY = "http://alice:hunter2@proxy.corp:8080";
    try {
      manager.launch(19305, { userDataDir: path.join(tmpDir, "profile") });
    } finally {
      if (prevProxy === undefined) delete process.env.BB_CHROME_PROXY;
      else process.env.BB_CHROME_PROXY = prevProxy;
    }

    assert.ok(spawnedArgs.includes("--proxy-server=http://proxy.corp:8080"));
    assert.ok(!spawnedArgs.some((a) => a.includes("alice") || a.includes("hunter2")));
  });

  it("fails fast when explicit executablePath does not exist", () => {
    const missing = path.join(tmpDir, "missing-chrome");
    const manager = createChromeManager({
      findSystemChrome: () => fakeBinary,
      spawn: (() => {
        throw new Error("spawn should not be called");
      }) as unknown as typeof import("node:child_process").spawn,
    });

    assert.throws(
      () => manager.launch(19302, { executablePath: missing }),
      /not found/,
    );
  });

  it("validates explicit executablePath in ManagedChromeSupervisor.ensureBinary() and redacts proxy in launch command", async () => {
    const missing = path.join(tmpDir, "missing-chrome");
    let ensureCalled = false;
    const manager = createChromeManager({ findSystemChrome: () => fakeBinary });
    manager.ensureBinary = async () => {
      ensureCalled = true;
      return fakeBinary;
    };

    const supervisor = new ManagedChromeSupervisor({
      manager,
      host: "127.0.0.1",
      port: 19303,
      userDataDir: path.join(tmpDir, "profile"),
      executablePath: missing,
      managed: true,
    });

    await assert.rejects(() => supervisor.ensureBinary(), /not found/);
    assert.equal(ensureCalled, false, "must not silently download managed Chrome");

    const cmd = buildChromeLaunchCommand({
      binaryPath: fakeBinary,
      port: 19303,
      userDataDir: "/tmp/profile",
      headless: true,
      proxy: "http://alice:secret@proxy.corp:8080",
      proxyBypass: "localhost",
    });
    assert.ok(cmd.includes("--headless=new"));
    assert.ok(cmd.includes("--proxy-bypass-list=") && cmd.includes("localhost"));
    assert.ok(!cmd.includes("secret"), "proxy password must be redacted in launchCommand");
  });
});

describe("CdpConnection custom header forwarding and error redaction", () => {
  it("forwards custom headers on both /json/version discovery and WebSocket upgrade", async () => {
    let seenHttpAuth: string | undefined;
    let seenHttpApiKey: string | undefined;
    let seenWsAuth: string | undefined;
    let seenWsApiKey: string | undefined;

    const wss = new WebSocketServer({ noServer: true });
    wss.on("connection", (ws: WebSocket) => {
      ws.on("message", (raw: WebSocket.RawData) => {
        const msg = JSON.parse(String(raw)) as { id: number; method: string };
        if (msg.method === "Target.setDiscoverTargets" || msg.method === "Target.setAutoAttach") {
          ws.send(JSON.stringify({ id: msg.id, result: {} }));
        } else if (msg.method === "Target.getTargets") {
          ws.send(JSON.stringify({ id: msg.id, result: { targetInfos: [] } }));
        } else {
          ws.send(JSON.stringify({ id: msg.id, result: {} }));
        }
      });
    });

    const server = http.createServer((req, res) => {
      if (req.url === "/json/version") {
        seenHttpAuth = req.headers.authorization;
        seenHttpApiKey = req.headers["x-api-key"] as string | undefined;
        const addr = server.address();
        const port = typeof addr === "object" && addr ? addr.port : 0;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/test-id`,
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    server.on("upgrade", (req, socket, head) => {
      seenWsAuth = req.headers.authorization;
      seenWsApiKey = req.headers["x-api-key"] as string | undefined;
      wss.handleUpgrade(req, socket, head, (ws: WebSocket) => {
        wss.emit("connection", ws, req);
      });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;

    const tabManager = new TabStateManager();
    const cdp = new CdpConnection("127.0.0.1", port, tabManager, undefined, {
      autoReconnect: false,
      headers: {
        Authorization: "Bearer super-secret-token",
        "X-API-Key": "api-key-123",
      },
    });

    try {
      await cdp.connect();
      assert.equal(cdp.connected, true);
      assert.equal(seenHttpAuth, "Bearer super-secret-token");
      assert.equal(seenHttpApiKey, "api-key-123");
      assert.equal(seenWsAuth, "Bearer super-secret-token");
      assert.equal(seenWsApiKey, "api-key-123");
    } finally {
      cdp.disconnect();
      wss.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("redacts query tokens in lastError when direct WebSocket connection fails", async () => {
    // Grab an unused ephemeral port
    const probe = http.createServer();
    await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
    const addr = probe.address();
    const unusedPort = typeof addr === "object" && addr ? addr.port : 0;
    await new Promise<void>((resolve) => probe.close(() => resolve()));

    const tabManager = new TabStateManager();
    const cdp = new CdpConnection(
      "127.0.0.1",
      unusedPort,
      tabManager,
      `ws://127.0.0.1:${unusedPort}/devtools/browser/abc?token=topsecret999`,
      { autoReconnect: false, connectAttemptTimeoutMs: 500 },
    );

    await assert.rejects(() => cdp.connect());
    if (cdp.lastError) {
      assert.ok(!cdp.lastError.includes("topsecret999"), "lastError must redact query tokens");
    }
  });

  it("enables browser-level Fetch with handleAuthRequests for proxyAuth, answers Proxy challenges, cancels non-Proxy challenges, and continues non-auth requests", async () => {
    const receivedCommands: Array<{ method: string; params?: Record<string, unknown> }> = [];
    let activeWs: WebSocket | null = null;

    const wss = new WebSocketServer({ noServer: true });
    wss.on("connection", (ws: WebSocket) => {
      activeWs = ws;
      ws.on("message", (raw: WebSocket.RawData) => {
        const msg = JSON.parse(String(raw)) as {
          id: number;
          method: string;
          params?: Record<string, unknown>;
        };
        receivedCommands.push({ method: msg.method, params: msg.params });
        if (msg.method === "Target.getTargets") {
          ws.send(JSON.stringify({ id: msg.id, result: { targetInfos: [] } }));
        } else {
          ws.send(JSON.stringify({ id: msg.id, result: {} }));
        }
      });
    });

    const server = http.createServer((_req, res) => {
      res.writeHead(404);
      res.end();
    });
    server.on("upgrade", (req, socket, head) => {
      wss.handleUpgrade(req, socket, head, (ws: WebSocket) => {
        wss.emit("connection", ws, req);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;

    const tabManager = new TabStateManager();
    const cdp = new CdpConnection(
      "127.0.0.1",
      port,
      tabManager,
      `ws://127.0.0.1:${port}/devtools/browser/proxy-auth`,
      {
        autoReconnect: false,
        proxyAuth: { username: "alice", password: "proxy-secret" },
      },
    );

    try {
      await cdp.connect();
      assert.equal(cdp.connected, true);
      assert.equal(cdp.browserFetchEnabled, true);

      const fetchEnable = receivedCommands.find((c) => c.method === "Fetch.enable");
      assert.ok(fetchEnable, "Fetch.enable must be called when proxyAuth is configured");
      assert.equal(fetchEnable?.params?.handleAuthRequests, true);

      // 1. Proxy auth challenge -> ProvideCredentials
      activeWs!.send(
        JSON.stringify({
          method: "Fetch.authRequired",
          params: {
            requestId: "req-proxy-1",
            authChallenge: { source: "Proxy", origin: "http://proxy.corp:8080", scheme: "Basic" },
          },
        }),
      );
      // 2. Non-proxy (Server) auth challenge -> CancelAuth (never leak proxy creds)
      activeWs!.send(
        JSON.stringify({
          method: "Fetch.authRequired",
          params: {
            requestId: "req-server-1",
            authChallenge: { source: "Server", origin: "https://example.com", scheme: "Basic" },
          },
        }),
      );
      // 3. Regular paused request with empty allowedDomains -> Fetch.continueRequest
      activeWs!.send(
        JSON.stringify({
          method: "Fetch.requestPaused",
          params: {
            requestId: "req-normal-1",
            request: { url: "https://example.com/page" },
          },
        }),
      );

      // Wait briefly for async event handlers to send CDP replies
      await new Promise((resolve) => setTimeout(resolve, 50));

      const proxyReply = receivedCommands.find(
        (c) => c.method === "Fetch.continueWithAuth" && c.params?.requestId === "req-proxy-1",
      );
      assert.deepEqual(proxyReply?.params?.authChallengeResponse, {
        response: "ProvideCredentials",
        username: "alice",
        password: "proxy-secret",
      });

      const serverReply = receivedCommands.find(
        (c) => c.method === "Fetch.continueWithAuth" && c.params?.requestId === "req-server-1",
      );
      assert.deepEqual(serverReply?.params?.authChallengeResponse, {
        response: "CancelAuth",
      });

      const continueReply = receivedCommands.find(
        (c) => c.method === "Fetch.continueRequest" && c.params?.requestId === "req-normal-1",
      );
      assert.ok(continueReply, "non-auth paused request must be continued when allowedDomains is empty");
    } finally {
      cdp.disconnect();
      wss.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("skips browser-level Fetch.enable when neither allowedDomains nor proxyAuth is configured", async () => {
    const receivedMethods: string[] = [];
    const wss = new WebSocketServer({ noServer: true });
    wss.on("connection", (ws: WebSocket) => {
      ws.on("message", (raw: WebSocket.RawData) => {
        const msg = JSON.parse(String(raw)) as { id: number; method: string };
        receivedMethods.push(msg.method);
        if (msg.method === "Target.getTargets") {
          ws.send(JSON.stringify({ id: msg.id, result: { targetInfos: [] } }));
        } else {
          ws.send(JSON.stringify({ id: msg.id, result: {} }));
        }
      });
    });

    const server = http.createServer((_req, res) => {
      res.writeHead(404);
      res.end();
    });
    server.on("upgrade", (req, socket, head) => {
      wss.handleUpgrade(req, socket, head, (ws: WebSocket) => {
        wss.emit("connection", ws, req);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;

    const tabManager = new TabStateManager();
    const cdp = new CdpConnection(
      "127.0.0.1",
      port,
      tabManager,
      `ws://127.0.0.1:${port}/devtools/browser/no-fetch`,
      { autoReconnect: false },
    );

    try {
      await cdp.connect();
      assert.equal(cdp.browserFetchEnabled, false);
      assert.ok(!receivedMethods.includes("Fetch.enable"));
    } finally {
      cdp.disconnect();
      wss.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
