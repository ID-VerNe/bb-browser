/**
 * Regression coverage for #345: command modules no longer call ensureDaemon()
 * themselves. The readiness/recovery entry is sendCommand()/sendBatch(); the
 * per-command `options.ensure` test seam is threaded through the default
 * sender so cold-start and dispatch-recovery injection still work.
 *
 * These tests use a real loopback HTTP server and a live dummy PID (so the
 * file-only warm record is trusted), but inject `ensure` so no real daemon or
 * Chrome is spawned. BB_BROWSER_HOME is redirected before DAEMON_JSON freezes.
 */

import { after, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { spawn } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const savedHome = process.env.BB_BROWSER_HOME;
const savedCdpUrl = process.env.BB_BROWSER_CDP_URL;

const TEST_HOME = path.join(os.tmpdir(), `bb-browser-ensure-seam-${process.pid}`);
mkdirSync(TEST_HOME, { recursive: true });
process.env.BB_BROWSER_HOME = TEST_HOME;
delete process.env.BB_BROWSER_CDP_URL;

type Shared = typeof import("@bb-browser/shared");
type Manager = typeof import("../daemon-manager.js");

let shared: Shared;
let manager: Manager;
let tabCommand: typeof import("../commands/tab.js").tabCommand;
let DAEMON_JSON: string;
let buildVersion: string;
let protocolVersion: number;
let dummyPid: number;

interface FakeServer {
  port: number;
  posts: number;
  close: () => Promise<void>;
}

const servers: FakeServer[] = [];

function startServer(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<FakeServer> {
  return new Promise((resolve, reject) => {
    let posts = 0;
    const server = http.createServer((req, res) => {
      if (req.method === "POST") posts += 1;
      handler(req, res);
    });
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as AddressInfo).port;
      const fake: FakeServer = {
        port,
        get posts() {
          return posts;
        },
        close: () => new Promise<void>((res) => server.close(() => res())),
      };
      servers.push(fake);
      resolve(fake);
    });
  });
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

function writeInfo(port: number, overrides: Record<string, unknown> = {}): void {
  writeFileSync(
    DAEMON_JSON,
    JSON.stringify({
      pid: dummyPid,
      host: "127.0.0.1",
      port,
      token: "test-token",
      version: buildVersion,
      protocolVersion,
      ...overrides,
    }),
    { mode: 0o600 },
  );
}

async function closedPort(): Promise<number> {
  const s = http.createServer();
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  const port = (s.address() as AddressInfo).port;
  await new Promise<void>((r) => s.close(() => r()));
  return port;
}

before(async () => {
  shared = await import("@bb-browser/shared");
  manager = await import("../daemon-manager.js");
  ({ tabCommand } = await import("../commands/tab.js"));
  DAEMON_JSON = shared.DAEMON_JSON;
  buildVersion = shared.BUILD_VERSION;
  protocolVersion = shared.PROTOCOL_VERSION;

  const child = spawn(process.execPath, ["-e", "setTimeout(() => process.exit(0), 60000)"], {
    stdio: "ignore",
    windowsHide: true,
  });
  child.unref();
  dummyPid = child.pid ?? 0;
});

after(async () => {
  for (const s of servers) await s.close().catch(() => {});
  try {
    if (dummyPid) process.kill(dummyPid, "SIGKILL");
  } catch {}
  rmSync(TEST_HOME, { recursive: true, force: true });
  if (savedHome === undefined) delete process.env.BB_BROWSER_HOME;
  else process.env.BB_BROWSER_HOME = savedHome;
  if (savedCdpUrl === undefined) delete process.env.BB_BROWSER_CDP_URL;
  else process.env.BB_BROWSER_CDP_URL = savedCdpUrl;
});

beforeEach(() => {
  manager.resetDaemonCacheForTests();
  delete process.env.BB_BROWSER_CDP_URL;
});

describe("command ensure seam threading (#345)", () => {
  it("warm path: one POST and no ensure call from the command", async () => {
    const server = await startServer((_req, res) =>
      json(res, 200, { result: { tabs: [], activeIndex: 0 } }),
    );
    writeInfo(server.port);

    let ensureCalls = 0;
    await tabCommand(["list"], { json: true, ensure: async () => { ensureCalls += 1; } });

    assert.equal(server.posts, 1, "warm tab list must POST exactly once");
    assert.equal(ensureCalls, 0, "warm record must not invoke the command ensure seam");
  });

  it("cold path: injected ensure runs once and is threaded into sendCommand", async () => {
    const server = await startServer((_req, res) =>
      json(res, 200, { result: { tabs: [], activeIndex: 0 } }),
    );
    // No daemon.json: force the cold readiness branch.
    rmSync(DAEMON_JSON, { force: true });

    const ensureOptions: Array<{ forceFullHealthCheck?: boolean }> = [];
    await tabCommand(["list"], {
      json: true,
      ensure: async (options?: { forceFullHealthCheck?: boolean }) => {
        ensureOptions.push(options ?? {});
        writeInfo(server.port);
      },
    });

    assert.equal(server.posts, 1);
    assert.equal(ensureOptions.length, 1, "cold start must run ensure exactly once");
    assert.equal(
      ensureOptions[0].forceFullHealthCheck,
      undefined,
      "initial readiness is not a forced recovery check",
    );
  });

  it("dispatch recovery forwards forceFullHealthCheck and retries once", async () => {
    const dead = await closedPort();
    const good = await startServer((_req, res) =>
      json(res, 200, { result: { tabs: [], activeIndex: 0 } }),
    );
    writeInfo(dead);

    const ensureOptions: Array<{ forceFullHealthCheck?: boolean }> = [];
    await tabCommand(["list"], {
      json: true,
      ensure: async (options?: { forceFullHealthCheck?: boolean }) => {
        ensureOptions.push(options ?? {});
        writeInfo(good.port);
      },
    });

    assert.equal(good.posts, 1, "the same request is retried exactly once");
    assert.equal(ensureOptions.length, 1);
    assert.equal(ensureOptions[0].forceFullHealthCheck, true);
  });
});
