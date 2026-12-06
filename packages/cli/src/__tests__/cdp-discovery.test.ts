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
import { canUpgradeWebSocket, tryDevToolsActivePort } from "../cdp-discovery.js";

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
