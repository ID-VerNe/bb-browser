/**
 * CDP discovery tests — regression cover for #33:
 *
 *   `tryDevToolsActivePort()` is only reached after `canConnect()` has already
 *   failed, and it used to return whatever the `DevToolsActivePort` file said
 *   without any liveness check. A stale file (browser closed, GUID dead) then
 *   shadowed the "auto-launch a managed browser" fallback, so every command
 *   failed with HTTP 503 "Chrome not connected" until a browser was started by
 *   hand.
 *
 * The tests run against the file-parsing entry point rather than
 * `discoverCdpPort()`, because the latter would fall through to launching a
 * real Chrome.
 */

import { describe, it, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer as createTcpServer, type Server as TcpServer } from "node:net";
import { createServer as createHttpServer, type Server as HttpServer } from "node:http";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import {
  canConnect,
  canUpgradeWebSocket,
  CdpHostUnreachableError,
  discoverCdpPort,
  getCdpCacheFile,
  readCdpCache,
  tryDevToolsActivePort,
  writeCdpCache,
} from "../cdp-discovery.js";

// `ws` is not a dependency of this package; it is hoisted from the daemon, and
// only used here as a stand-in for a Chrome DevTools endpoint.
const { WebSocketServer } = createRequire(import.meta.url)("ws") as any;

const GUID = "484e12c4-0151-4e35-a52e-a325d5541511";
const DEVTOOLS_PATH = `/devtools/browser/${GUID}`;

let tmpDir: string;
let activePortFile: string;
let originalEnv: string | undefined;

before(() => {
  tmpDir = mkdtempSync(path.join(os.tmpdir(), "bb-cdp-discovery-"));
  activePortFile = path.join(tmpDir, "DevToolsActivePort");
});

after(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});

beforeEach(() => {
  originalEnv = process.env.BB_BROWSER_DEVTOOLS_ACTIVE_PORT_FILE;
  process.env.BB_BROWSER_DEVTOOLS_ACTIVE_PORT_FILE = activePortFile;
});

afterEach(() => {
  if (originalEnv === undefined) {
    delete process.env.BB_BROWSER_DEVTOOLS_ACTIVE_PORT_FILE;
  } else {
    process.env.BB_BROWSER_DEVTOOLS_ACTIVE_PORT_FILE = originalEnv;
  }
});

/** Reserve an ephemeral port, then release it so nothing is listening on it. */
async function closedPort(): Promise<number> {
  const server: TcpServer = createTcpServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

function writeActivePortFile(port: number, browserPath = DEVTOOLS_PATH): void {
  writeFileSync(activePortFile, `${port}\n${browserPath}`, "utf8");
}

describe("tryDevToolsActivePort liveness (#33)", () => {
  it("ignores a stale file whose port has no listener", async () => {
    const port = await closedPort();
    writeActivePortFile(port);

    // This is the whole bug: the file says "9222 + some GUID", nothing is
    // listening, and the dead endpoint used to be returned anyway.
    const endpoint = await tryDevToolsActivePort("127.0.0.1", port);
    assert.equal(endpoint, null);
  });

  it("returns the endpoint when a DevTools websocket really answers", async () => {
    const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise<void>((resolve) => wss.once("listening", () => resolve()));
    const port = wss.address().port as number;

    try {
      writeActivePortFile(port);
      const endpoint = await tryDevToolsActivePort("127.0.0.1", port);
      assert.ok(endpoint, "a live endpoint should be returned");
      assert.equal(endpoint.port, port);
      assert.equal(endpoint.browserWebSocketUrl, `ws://127.0.0.1:${port}${DEVTOOLS_PATH}`);
    } finally {
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    }
  });

  it("ignores a file whose port does not match the one being queried", async () => {
    const listed = await closedPort();
    const queried = await closedPort();
    writeActivePortFile(listed);

    const endpoint = await tryDevToolsActivePort("127.0.0.1", queried);
    assert.equal(endpoint, null);
  });

  it("ignores a file whose second line is not a browser websocket path", async () => {
    const port = await closedPort();
    writeActivePortFile(port, "/not-a-browser-path");

    const endpoint = await tryDevToolsActivePort("127.0.0.1", port);
    assert.equal(endpoint, null);
  });

  it("discovers any live port when expected port is omitted", async () => {
    const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise<void>((resolve) => wss.once("listening", () => resolve()));
    const port = wss.address().port as number;

    try {
      writeActivePortFile(port);
      const endpoint = await tryDevToolsActivePort("127.0.0.1");
      assert.ok(endpoint, "a live endpoint on any port should be returned when port is omitted");
      assert.equal(endpoint.port, port);
      assert.equal(endpoint.browserWebSocketUrl, `ws://127.0.0.1:${port}${DEVTOOLS_PATH}`);
    } finally {
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    }
  });
});

describe("discoverCdpPort personal Chrome first + unified managed fallback", () => {
  it("discovers live personal DevToolsActivePort on a non-9222 port before launching managed Chrome", async () => {
    const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise<void>((resolve) => wss.once("listening", () => resolve()));
    const port = wss.address().port as number;
    let launched = false;

    try {
      writeActivePortFile(port);
      const endpoint = await discoverCdpPort({
        cacheFile: path.join(tmpDir, "no-cache.json"),
        probeDefaultPort: async () => false,
        launchBrowser: async () => {
          launched = true;
          return { host: "127.0.0.1", port: 19999 };
        },
      });
      assert.equal(launched, false, "should not launch managed Chrome when personal Chrome is live");
      assert.equal(endpoint?.port, port);
      assert.equal(endpoint?.browserWebSocketUrl, `ws://127.0.0.1:${port}${DEVTOOLS_PATH}`);
    } finally {
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    }
  });

  it("falls back to loopback 9222 when DevToolsActivePort is stale", async () => {
    const deadPort = await closedPort();
    writeActivePortFile(deadPort);
    let launched = false;

    const endpoint = await discoverCdpPort({
      cacheFile: path.join(tmpDir, "no-cache-2.json"),
      probeDefaultPort: async () => true,
      launchBrowser: async () => {
        launched = true;
        return { host: "127.0.0.1", port: 19999 };
      },
    });
    assert.equal(launched, false);
    assert.deepEqual(endpoint, { host: "127.0.0.1", port: 9222 });
  });

  it("emits a concise stderr notice on managed fallback and suppresses it when quiet", async () => {
    const deadPort = await closedPort();
    writeActivePortFile(deadPort);

    const originalWrite = process.stderr.write.bind(process.stderr);
    const chunks: string[] = [];
    process.stderr.write = ((chunk: unknown) => {
      chunks.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;

    try {
      const ep1 = await discoverCdpPort({
        cacheFile: path.join(tmpDir, "no-cache-3.json"),
        probeDefaultPort: async () => false,
        launchBrowser: async () => ({ host: "127.0.0.1", port: 19888 }),
      });
      assert.deepEqual(ep1, { host: "127.0.0.1", port: 19888 });
      assert.match(chunks.join(""), /chrome:\/\/inspect\/#remote-debugging/);

      chunks.length = 0;
      const ep2 = await discoverCdpPort({
        cacheFile: path.join(tmpDir, "no-cache-4.json"),
        probeDefaultPort: async () => false,
        quiet: true,
        launchBrowser: async () => ({ host: "127.0.0.1", port: 19889 }),
      });
      assert.deepEqual(ep2, { host: "127.0.0.1", port: 19889 });
      assert.equal(chunks.join(""), "");
    } finally {
      process.stderr.write = originalWrite;
    }
  });
});

describe("canConnect", () => {
  it("returns false when the request times out", async () => {
    const sockets = new Set<import("node:net").Socket>();
    const server: HttpServer = createHttpServer((_req, _res) => {
      // Intentionally never respond so AbortSignal.timeout(1200) aborts fetch.
    });
    server.on("connection", (socket) => {
      sockets.add(socket);
      socket.once("close", () => sockets.delete(socket));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;

    try {
      const ok = await canConnect("127.0.0.1", port);
      assert.equal(ok, false);
    } finally {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("returns false and leaves no active timer when fetch rejects", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      throw new Error("ECONNREFUSED");
    }) as typeof fetch;

    try {
      const activeTimersBefore = process.getActiveResourcesInfo().filter((r) => r === "Timeout").length;
      const ok = await canConnect("127.0.0.1", 9222);
      const activeTimersAfter = process.getActiveResourcesInfo().filter((r) => r === "Timeout").length;

      assert.equal(ok, false);
      assert.equal(activeTimersAfter, activeTimersBefore);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe("canUpgradeWebSocket", () => {
  it("reports false for an HTTP server that answers 404 instead of 101", async () => {
    const server: HttpServer = createHttpServer((_req, res) => {
      res.statusCode = 404;
      res.end("nope");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;

    try {
      assert.equal(await canUpgradeWebSocket(`ws://127.0.0.1:${port}${DEVTOOLS_PATH}`), false);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("reports false when nothing is listening", async () => {
    const port = await closedPort();
    assert.equal(await canUpgradeWebSocket(`ws://127.0.0.1:${port}${DEVTOOLS_PATH}`), false);
  });
});

/**
 * #83: `--cdp-host` is a hard boundary. Discovery must stop at the host the
 * user named — falling through the local chain (`BB_BROWSER_CDP_URL`, managed
 * port file, cache, OpenClaw, auto-launch) would silently attach to a
 * *different* browser, which is worse than failing.
 */
describe("discoverCdpPort with an explicit --cdp-host (#83)", () => {
  // TEST-NET-1: reserved for documentation, guaranteed not to be routable.
  const UNROUTABLE_HOST = "192.0.2.1";

  let cdpServer: HttpServer;
  let livePort: number;
  const savedEnvUrl = process.env.BB_BROWSER_CDP_URL;

  before(async () => {
    cdpServer = createHttpServer((_req, res) => {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ Browser: "Chrome/130.0.0.0" }));
    });
    await new Promise<void>((resolve) => cdpServer.listen(0, "127.0.0.1", resolve));
    livePort = (cdpServer.address() as { port: number }).port;
  });

  after(async () => {
    await new Promise<void>((resolve) => cdpServer.close(() => resolve()));
  });

  beforeEach(() => {
    delete process.env.BB_BROWSER_CDP_URL;
  });

  afterEach(() => {
    if (savedEnvUrl === undefined) {
      delete process.env.BB_BROWSER_CDP_URL;
    } else {
      process.env.BB_BROWSER_CDP_URL = savedEnvUrl;
    }
  });

  it("returns the explicit endpoint without touching any local fallback", async () => {
    let launched = 0;
    const warnings: string[] = [];

    const endpoint = await discoverCdpPort({
      host: "127.0.0.1",
      port: livePort,
      launchBrowser: async () => {
        launched++;
        return { host: "127.0.0.1", port: 9222 };
      },
      warn: (message) => warnings.push(message),
    });

    assert.deepEqual(endpoint, { host: "127.0.0.1", port: livePort });
    assert.equal(launched, 0);
    assert.deepEqual(warnings, [], "a loopback host must not warn");
  });

  it("hard-fails instead of launching a local browser when the host is unreachable", async () => {
    let launched = 0;

    await assert.rejects(
      discoverCdpPort({
        host: UNROUTABLE_HOST,
        port: await closedPort(),
        launchBrowser: async () => {
          launched++;
          return { host: "127.0.0.1", port: 9222 };
        },
      }),
      (error: unknown) => {
        assert.ok(error instanceof CdpHostUnreachableError, "must be the dedicated error type");
        assert.match((error as Error).message, /192\.0\.2\.1/);
        return true;
      },
    );

    assert.equal(launched, 0, "an explicit host must never fall back to a local browser");
  });

  it("warns exactly once for a non-loopback host", async () => {
    const warnings: string[] = [];

    await assert.rejects(
      discoverCdpPort({
        host: UNROUTABLE_HOST,
        port: await closedPort(),
        warn: (message) => warnings.push(message),
      }),
    );

    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /不是本机地址/);
  });

  it("lets --cdp-host win over BB_BROWSER_CDP_URL", async () => {
    // A leftover env var must not silently redirect the run: the explicit flag
    // is the whole point of the hard boundary above.
    process.env.BB_BROWSER_CDP_URL = "http://127.0.0.1:1";
    const warnings: string[] = [];

    const endpoint = await discoverCdpPort({
      host: "127.0.0.1",
      port: livePort,
      warn: (message) => warnings.push(message),
    });

    assert.deepEqual(endpoint, { host: "127.0.0.1", port: livePort });
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /BB_BROWSER_CDP_URL/);
  });

  it("keeps the old fallback behaviour when only --port is given", async () => {
    // The contrast that matters: without a host, "nothing listening" still
    // means "keep looking", never an error.
    await assert.doesNotReject(
      discoverCdpPort({ port: await closedPort(), launchBrowser: async () => null }),
    );
  });
});

/**
 * Both argv spellings must be recognised. An unparsed `--cdp-host=...` is the
 * dangerous case: discovery would fall through to a local browser and drive it
 * as if it were the remote one.
 */
describe("--cdp-host argv forms (#83)", () => {
  const savedArgv = process.argv.slice();

  afterEach(() => {
    process.argv = savedArgv.slice();
  });

  it("recognises the --cdp-host=<host> inline form", async () => {
    let launched = 0;
    process.argv = [...savedArgv, "--cdp-host=192.0.2.1", "--port", "9222"];

    await assert.rejects(
      discoverCdpPort({
        launchBrowser: async () => {
          launched++;
          return { host: "127.0.0.1", port: 9222 };
        },
      }),
      (error: unknown) => error instanceof CdpHostUnreachableError,
    );
    assert.equal(launched, 0);
  });

  it("rejects a flag with no value instead of treating it as absent", async () => {
    let launched = 0;
    process.argv = [...savedArgv, "--cdp-host"];

    await assert.rejects(
      discoverCdpPort({
        launchBrowser: async () => {
          launched++;
          return { host: "127.0.0.1", port: 9222 };
        },
      }),
      /缺少 host 值/,
    );
    assert.equal(launched, 0);
  });

  it("rejects a flag whose value is the next flag", async () => {
    process.argv = [...savedArgv, "--cdp-host", "--port", "9222"];
    await assert.rejects(discoverCdpPort({ launchBrowser: async () => null }), /缺少 host 值/);
  });
});

describe("CDP cache security (private ~/.bb-browser/cdp-cache.json)", () => {
  let homeDir: string;
  let sharedTmpDir: string;
  let savedHome: string | undefined;
  let savedTmpDir: string | undefined;
  let savedEnvUrl: string | undefined;
  let listener: HttpServer;
  let listenerPort: number;
  let listenerHits: number;

  before(async () => {
    homeDir = mkdtempSync(path.join(os.tmpdir(), "bb-cdp-home-"));
    sharedTmpDir = mkdtempSync(path.join(os.tmpdir(), "bb-cdp-shared-tmp-"));
    listenerHits = 0;
    listener = createHttpServer((_req, res) => {
      listenerHits++;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ Browser: "Chrome/130.0.0.0" }));
    });
    await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
    listenerPort = (listener.address() as { port: number }).port;
  });

  after(async () => {
    await new Promise<void>((resolve) => listener.close(() => resolve()));
    rmSync(homeDir, { recursive: true, force: true });
    rmSync(sharedTmpDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    savedHome = process.env.HOME;
    savedTmpDir = process.env.TMPDIR;
    savedEnvUrl = process.env.BB_BROWSER_CDP_URL;
    process.env.HOME = homeDir;
    process.env.TMPDIR = sharedTmpDir;
    delete process.env.BB_BROWSER_CDP_URL;
    listenerHits = 0;
  });

  afterEach(() => {
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
    if (savedTmpDir === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = savedTmpDir;
    if (savedEnvUrl === undefined) delete process.env.BB_BROWSER_CDP_URL;
    else process.env.BB_BROWSER_CDP_URL = savedEnvUrl;
    rmSync(path.join(homeDir, ".bb-browser"), { recursive: true, force: true });
    rmSync(path.join(sharedTmpDir, "bb-browser-cdp-cache.json"), { force: true });
  });

  it("stores cache under ~/.bb-browser/cdp-cache.json with 0700 dir and 0600 file", async () => {
    const cacheFile = getCdpCacheFile();
    assert.equal(cacheFile, path.join(homeDir, ".bb-browser", "cdp-cache.json"));

    await writeCdpCache({ host: "127.0.0.1", port: listenerPort }, cacheFile);

    if (process.platform !== "win32") {
      const dirMode = statSync(path.dirname(cacheFile)).mode & 0o777;
      const fileMode = statSync(cacheFile).mode & 0o777;
      assert.equal(dirMode, 0o700, "cache parent directory must be 0700");
      assert.equal(fileMode, 0o600, "cache file must be 0600");
    }

    const endpoint = await discoverCdpPort({
      cacheFile,
      launchBrowser: async () => null,
    });
    assert.deepEqual(endpoint, { host: "127.0.0.1", port: listenerPort });
    assert.ok(listenerHits >= 1);
  });

  it("ignores a pre-created bb-browser-cdp-cache.json in os.tmpdir()", async () => {
    const legacyTmpCache = path.join(os.tmpdir(), "bb-browser-cdp-cache.json");
    writeFileSync(
      legacyTmpCache,
      JSON.stringify({ host: "127.0.0.1", port: listenerPort, timestamp: Date.now() }),
      { mode: 0o644 },
    );

    const sentinel = { host: "127.0.0.1", port: 1 };
    const endpoint = await discoverCdpPort({
      launchBrowser: async () => sentinel,
    });

    assert.deepEqual(endpoint, sentinel);
    assert.equal(listenerHits, 0, "legacy shared tmpdir cache must never be probed");
  });

  it("rejects symlinked cache files", async () => {
    const targetFile = path.join(sharedTmpDir, "real-cache.json");
    writeFileSync(
      targetFile,
      JSON.stringify({ host: "127.0.0.1", port: listenerPort, timestamp: Date.now() }),
      { mode: 0o600 },
    );
    const cacheDir = path.join(homeDir, ".bb-browser");
    mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
    const symlinkCache = path.join(cacheDir, "cdp-cache.json");
    symlinkSync(targetFile, symlinkCache);

    assert.equal(await readCdpCache(symlinkCache), null);

    const sentinel = { host: "127.0.0.1", port: 2 };
    const endpoint = await discoverCdpPort({
      cacheFile: symlinkCache,
      launchBrowser: async () => sentinel,
    });
    assert.deepEqual(endpoint, sentinel);
    assert.equal(listenerHits, 0);
  });

  it("rejects non-loopback hosts, out-of-range ports, future timestamps, and expired entries", async () => {
    const cacheDir = path.join(homeDir, ".bb-browser");
    mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
    const cacheFile = path.join(cacheDir, "cdp-cache.json");

    const invalidPayloads = [
      { host: "192.0.2.1", port: listenerPort, timestamp: Date.now() },
      { host: "0.0.0.0", port: listenerPort, timestamp: Date.now() },
      { host: "evil.example", port: listenerPort, timestamp: Date.now() },
      { host: "127.0.0.1", port: 0, timestamp: Date.now() },
      { host: "127.0.0.1", port: 65536, timestamp: Date.now() },
      { host: "127.0.0.1", port: 1234.5, timestamp: Date.now() },
      { host: "127.0.0.1", port: listenerPort, timestamp: Date.now() + 60000 },
      { host: "127.0.0.1", port: listenerPort, timestamp: Date.now() - 60000 },
    ];

    for (const payload of invalidPayloads) {
      writeFileSync(cacheFile, JSON.stringify(payload), { mode: 0o600 });
      assert.equal(
        await readCdpCache(cacheFile),
        null,
        `expected payload to be rejected: ${JSON.stringify(payload)}`,
      );
    }

    if (process.platform !== "win32") {
      writeFileSync(
        cacheFile,
        JSON.stringify({ host: "127.0.0.1", port: listenerPort, timestamp: Date.now() }),
        { mode: 0o600 },
      );
      chmodSync(cacheFile, 0o666);
      assert.equal(await readCdpCache(cacheFile), null, "group/world-writable cache must be rejected");
    }
  });
});
