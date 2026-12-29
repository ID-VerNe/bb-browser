/**
 * Regression coverage for issue #293: optimistic warm-daemon dispatch.
 *
 * The warm path must POST /command directly with no GET /status or
 * /json/version preflight. Connection-stage failures and HTTP 401 recover
 * exactly once via clearDaemonCache() + a forced full ensureDaemon(); timeouts,
 * 4xx/5xx other than 401 and ambiguous socket errors must NOT be retried so
 * non-idempotent commands (click/press/upload) cannot execute twice.
 *
 * The suite uses a real loopback HTTP server and a live dummy PID (so
 * isProcessAlive() accepts the record), but injects the recovery `ensure`
 * function so no real daemon/Chrome is spawned. BB_BROWSER_HOME is redirected
 * before the shared DAEMON_JSON constant is frozen.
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

const TEST_HOME = path.join(os.tmpdir(), `bb-browser-warm-dispatch-${process.pid}`);
mkdirSync(TEST_HOME, { recursive: true });
process.env.BB_BROWSER_HOME = TEST_HOME;
delete process.env.BB_BROWSER_CDP_URL;

type Shared = typeof import("@bb-browser/shared");
type Manager = typeof import("../daemon-manager.js");
type Client = typeof import("../client.js");

let shared: Shared;
let manager: Manager;
let client: Client;
let DAEMON_JSON: string;
let buildVersion: string;
let protocolVersion: number;
let dummyPid: number;

interface FakeServer {
  port: number;
  requests: string[];
  posts: number;
  close: () => Promise<void>;
}

const servers: FakeServer[] = [];

function startServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<FakeServer> {
  return new Promise((resolve, reject) => {
    const requests: string[] = [];
    let posts = 0;
    const server = http.createServer((req, res) => {
      requests.push(req.url ?? "");
      if (req.method === "POST") posts += 1;
      handler(req, res);
    });
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as AddressInfo).port;
      const fake: FakeServer = {
        port,
        requests,
        get posts() {
          return posts;
        },
        close: () =>
          new Promise<void>((res) => server.close(() => res())),
      };
      servers.push(fake);
      resolve(fake);
    });
  });
}

/** A port whose listener is already closed, so connect() fails with ECONNREFUSED. */
async function closedPort(): Promise<number> {
  const server = http.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

function writeInfo(overrides: Record<string, unknown> = {}): {
  pid: number;
  host: string;
  port: number;
  token: string;
  version: string;
  protocolVersion: number;
} {
  const info = {
    pid: dummyPid,
    host: "127.0.0.1",
    port: 0,
    token: "test-token",
    version: buildVersion,
    protocolVersion,
    ...overrides,
  };
  writeFileSync(DAEMON_JSON, JSON.stringify(info), { mode: 0o600 });
  return info;
}

function jsonResponse(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

before(async () => {
  shared = await import("@bb-browser/shared");
  manager = await import("../daemon-manager.js");
  client = await import("../client.js");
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
  for (const server of servers) await server.close().catch(() => {});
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

describe("isRecoverableWarmDispatchError", () => {
  it("retries only pre-execution connection errors, 401 and missing record", () => {
    assert.equal(
      manager.isRecoverableWarmDispatchError(
        Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }),
      ),
      true,
    );
    for (const code of ["ENETUNREACH", "EHOSTUNREACH", "ENOTFOUND", "EAI_AGAIN"]) {
      assert.equal(
        manager.isRecoverableWarmDispatchError(
          Object.assign(new Error(code), { code }),
        ),
        true,
        code,
      );
    }
    assert.equal(
      manager.isRecoverableWarmDispatchError(
        new shared.DaemonHttpError({ statusCode: 401, message: "Unauthorized", rawBody: "" }),
      ),
      true,
    );
    assert.equal(
      manager.isRecoverableWarmDispatchError(new manager.DaemonRecordMissingError()),
      true,
    );
  });

  it("never retries timeouts, 400/413/503, other HTTP errors or ambiguous resets", () => {
    assert.equal(
      manager.isRecoverableWarmDispatchError(new shared.DaemonTimeoutError(30000)),
      false,
    );
    for (const status of [400, 403, 404, 413, 500, 503]) {
      assert.equal(
        manager.isRecoverableWarmDispatchError(
          new shared.DaemonHttpError({ statusCode: status, message: "x", rawBody: "" }),
        ),
        false,
        `HTTP ${status}`,
      );
    }
    for (const code of ["ECONNRESET", "EPIPE", "ETIMEDOUT"]) {
      assert.equal(
        manager.isRecoverableWarmDispatchError(
          Object.assign(new Error(code), { code }),
        ),
        false,
        code,
      );
    }
    assert.equal(manager.isRecoverableWarmDispatchError(new Error("boom")), false);
  });
});

describe("sendCommand optimistic warm dispatch", () => {
  it("POSTs directly with no /status or /json/version probe", async () => {
    const server = await startServer((_req, res) => {
      jsonResponse(res, 200, { result: { tab: "t1", title: "Example" } });
    });
    writeInfo({ port: server.port });

    const response = await client.sendCommand({ method: "tab_list" });

    assert.deepEqual(response, { result: { tab: "t1", title: "Example" } });
    assert.equal(server.posts, 1);
    assert.deepEqual(server.requests, ["/command"]);
  });

  it("recovers once from ECONNREFUSED via clearDaemonCache + forced ensure and retries", async () => {
    const deadPort = await closedPort();
    const good = await startServer((_req, res) => {
      jsonResponse(res, 200, { result: { ok: true } });
    });
    writeInfo({ port: deadPort });

    const ensureCalls: Array<{ forceFullHealthCheck?: boolean }> = [];
    const ensure = async (options?: { forceFullHealthCheck?: boolean }) => {
      ensureCalls.push(options ?? {});
      // The real ensureDaemon rewrites daemon.json; simulate that.
      writeInfo({ port: good.port });
    };

    const response = await client.sendCommand(
      { method: "tab_list" },
      { ensure },
    );

    assert.deepEqual(response, { result: { ok: true } });
    assert.equal(ensureCalls.length, 1);
    assert.equal(ensureCalls[0].forceFullHealthCheck, true);
    // Initial refused POST + one successful retry.
    assert.equal(good.posts, 1);
  });

  it("recovers once from HTTP 401 and retries the same request", async () => {
    const unauthorized = await startServer((_req, res) => {
      jsonResponse(res, 401, { error: { message: "Unauthorized" } });
    });
    const good = await startServer((_req, res) => {
      jsonResponse(res, 200, { result: { ok: true } });
    });
    writeInfo({ port: unauthorized.port });

    let ensureCalls = 0;
    const ensure = async () => {
      ensureCalls += 1;
      writeInfo({ port: good.port });
    };

    const response = await client.sendCommand({ method: "tab_list" }, { ensure });
    assert.deepEqual(response, { result: { ok: true } });
    assert.equal(ensureCalls, 1);
    assert.equal(good.posts, 1);
  });

  it("does not retry HTTP 503 (command may already have been dispatched)", async () => {
    const busy = await startServer((_req, res) => {
      jsonResponse(res, 503, { error: { message: "CDP not connected" } });
    });
    writeInfo({ port: busy.port });

    let recoveryCalls = 0;
    await assert.rejects(
      client.sendCommand(
        { method: "click", ref: "0" },
        { ensure: async () => { recoveryCalls += 1; } },
      ),
      (error: unknown) =>
        error instanceof shared.DaemonHttpError && error.statusCode === 503,
    );
    assert.equal(busy.posts, 1);
    assert.equal(recoveryCalls, 0);
  });

  it("runs full ensure before the first POST when version is missing or mismatched", async () => {
    const server = await startServer((_req, res) => {
      jsonResponse(res, 200, { result: { ok: true } });
    });
    writeInfo({ port: server.port, version: "0.0.0-old" });

    let ensureOptions: { forceFullHealthCheck?: boolean } | undefined;
    let ensureCalls = 0;
    const ensure = async (options?: { forceFullHealthCheck?: boolean }) => {
      ensureCalls += 1;
      ensureOptions = options;
    };

    await client.sendCommand({ method: "tab_list" }, { ensure });

    assert.equal(ensureCalls, 1);
    // Preflight recovery is not a dispatch failure, so no forced-full flag.
    assert.equal(ensureOptions, undefined);
    assert.equal(server.posts, 1);
  });

  it("does not use the file fast path with an explicit CDP override", async () => {
    process.env.BB_BROWSER_CDP_URL = "http://127.0.0.1:9222";
    const server = await startServer((_req, res) => {
      jsonResponse(res, 200, { result: { ok: true } });
    });
    writeInfo({ port: server.port });

    let ensureCalls = 0;
    await client.sendCommand(
      { method: "tab_list" },
      { ensure: async () => { ensureCalls += 1; } },
    );

    assert.equal(ensureCalls, 1);
    assert.equal(server.posts, 1);
  });

  it("propagates a hard explicit-CDP failure without POST or retry", async () => {
    process.env.BB_BROWSER_CDP_URL = "http://10.0.0.9:9222";
    writeInfo({ port: 1 });

    // ensure() rejects before any POST is attempted, so the original error
    // propagates and no non-idempotent command is sent.
    await assert.rejects(
      client.sendCommand(
        { method: "open", url: "https://example.com" },
        {
          ensure: async () => {
            throw new Error("CdpHostUnreachableError: 连不上 --cdp-host");
          },
        },
      ),
      /CdpHostUnreachableError/,
    );
  });

  it("does not retry when the recovery ensure itself fails", async () => {
    const deadPort = await closedPort();
    writeInfo({ port: deadPort });

    const ensureError = new Error("ensure failed");
    await assert.rejects(
      client.sendCommand(
        { method: "press", key: "Enter" },
        { ensure: async () => { throw ensureError; } },
      ),
      (error: unknown) => error === ensureError,
    );
  });

  it("warns about protocol mismatch at most once per process and respects suppression", async () => {
    const server = await startServer((_req, res) => {
      jsonResponse(res, 200, { result: { ok: true } });
    });
    writeInfo({ port: server.port, protocolVersion: 999 });

    const errors: string[] = [];
    const originalError = console.error;
    console.error = (...args: unknown[]) => {
      errors.push(args.map(String).join(" "));
    };
    try {
      await client.sendCommand({ method: "tab_list" });
      await client.sendCommand({ method: "tab_list" });
      assert.equal(errors.length, 1);
      assert.match(errors[0], /协议版本不匹配/);

      // A fresh protocol version is silenced under --json-style suppression.
      manager.setProtocolWarningSuppressed(true);
      writeInfo({ port: server.port, protocolVersion: 888 });
      await client.sendCommand({ method: "tab_list" });
      assert.equal(errors.length, 1);
      manager.setProtocolWarningSuppressed(false);
    } finally {
      console.error = originalError;
    }
  });
});

describe("sendBatch optimistic dispatch", () => {
  it("POSTs to /batch directly on a warm record", async () => {
    const server = await startServer((_req, res) => {
      jsonResponse(res, 200, { ok: true, total: 1, succeeded: 1, failed: 0, results: [] });
    });
    writeInfo({ port: server.port });

    const response = await client.sendBatch({
      commands: [{ method: "tab_list" }],
    });

    assert.equal(server.posts, 1);
    assert.deepEqual(server.requests, ["/batch"]);
    assert.equal((response as { total: number }).total, 1);
  });
});
