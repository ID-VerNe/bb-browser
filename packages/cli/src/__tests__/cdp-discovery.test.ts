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
import { writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { createServer as createTcpServer, type Server as TcpServer } from "node:net";
import { createServer as createHttpServer, type Server as HttpServer } from "node:http";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { canUpgradeWebSocket, CdpHostUnreachableError, discoverCdpPort, tryDevToolsActivePort } from "../cdp-discovery.js";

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

describe("OpenClaw gating and BB_BROWSER_CDP_URL fail-fast", () => {
  const savedArgv = process.argv.slice();
  const savedEnvUrl = process.env.BB_BROWSER_CDP_URL;

  afterEach(() => {
    process.argv = savedArgv.slice();
    if (savedEnvUrl === undefined) {
      delete process.env.BB_BROWSER_CDP_URL;
    } else {
      process.env.BB_BROWSER_CDP_URL = savedEnvUrl;
    }
  });

  it("does not probe OpenClaw on cold start when --openclaw is absent and openclaw is not on PATH", async () => {
    delete process.env.BB_BROWSER_CDP_URL;
    let openClawCalls = 0;
    const endpoint = await discoverCdpPort({
      port: await closedPort(),
      launchBrowser: async () => null,
      hasOpenClaw: () => false,
      tryOpenClaw: async () => {
        openClawCalls += 1;
        return null;
      },
    });

    assert.equal(endpoint, null);
    assert.equal(openClawCalls, 0);
  });

  it("probes OpenClaw without npx when openclaw is installed on PATH", async () => {
    delete process.env.BB_BROWSER_CDP_URL;
    const calls: boolean[] = [];
    await discoverCdpPort({
      port: await closedPort(),
      launchBrowser: async () => null,
      hasOpenClaw: () => true,
      tryOpenClaw: async (allowNpx) => {
        calls.push(allowNpx);
        return null;
      },
    });

    assert.deepEqual(calls, [false]);
  });

  it("allows npx OpenClaw probe when --openclaw is explicitly passed", async () => {
    delete process.env.BB_BROWSER_CDP_URL;
    process.argv = [...savedArgv, "--openclaw"];
    const calls: boolean[] = [];
    await discoverCdpPort({
      port: await closedPort(),
      launchBrowser: async () => null,
      hasOpenClaw: () => false,
      tryOpenClaw: async (allowNpx) => {
        calls.push(allowNpx);
        return null;
      },
    });

    assert.deepEqual(calls, [true]);
  });

  it("fails fast on unreachable remote BB_BROWSER_CDP_URL without falling back locally", async () => {
    process.env.BB_BROWSER_CDP_URL = `http://192.0.2.1:${await closedPort()}`;
    let launched = 0;

    await assert.rejects(
      discoverCdpPort({
        launchBrowser: async () => {
          launched += 1;
          return { host: "127.0.0.1", port: 9222 };
        },
      }),
      (error: unknown) => error instanceof CdpHostUnreachableError,
    );
    assert.equal(launched, 0);
  });
});
