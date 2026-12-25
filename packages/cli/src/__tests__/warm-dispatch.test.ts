/**
 * Regression tests for optimistic warm-daemon dispatch and fallback recovery:
 * - Warm `sendCommand`, 5-poll `waitForPredicate`, and `site run` emit zero
 *   `GET /status` and zero `GET /json/version` requests.
 * - Protocol mismatch warnings emit once per process on the warm path and
 *   respect `setProtocolWarningSuppressed`.
 * - Non-retryable errors (`DaemonTimeoutError`, HTTP 400, HTTP 413, daemon
 *   application error payloads) are never retried.
 * - Stale/dead PID, ECONNREFUSED, HTTP 401, outdated/missing `version`, and
 *   explicit CDP overrides (`--cdp-host`, `BB_BROWSER_CDP_URL`) all fall back
 *   to `ensureDaemon()` and preserve baseline recovery/error behavior.
 */

import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const savedHome = process.env.BB_BROWSER_HOME;
const savedCdpUrl = process.env.BB_BROWSER_CDP_URL;
const savedNoChrome = process.env.BB_BROWSER_NO_CHROME;
const savedArgv = [...process.argv];

const DAEMON_DIR = path.join(os.tmpdir(), `bb-browser-test-warm-${process.pid}`);
const CHILD_HOME = path.join(os.tmpdir(), `bb-browser-test-warm-child-${process.pid}`);
mkdirSync(DAEMON_DIR, { recursive: true });
mkdirSync(CHILD_HOME, { recursive: true });

// Freeze DAEMON_JSON onto our isolated temp dir before importing @bb-browser/shared.
process.env.BB_BROWSER_HOME = DAEMON_DIR;
delete process.env.BB_BROWSER_CDP_URL;
const DAEMON_JSON = path.join(DAEMON_DIR, "daemon.json");

let dummyDaemonPid = 0;
function startDummyProcess(): number {
  const child = spawn(process.execPath, ["-e", "setTimeout(() => process.exit(0), 60000)"], {
    stdio: "ignore",
    windowsHide: true,
  });
  if (!child.pid) throw new Error("failed to spawn dummy process");
  dummyDaemonPid = child.pid;
  child.unref();
  return dummyDaemonPid;
}

type Manager = typeof import("../daemon-manager.js");
type Client = typeof import("../client.js");
type Discovery = typeof import("../cdp-discovery.js");
type WaitFor = typeof import("../wait-for.js");
type Shared = typeof import("@bb-browser/shared");

let manager: Manager;
let client: Client;
let discovery: Discovery;
let waitFor: WaitFor;
let shared: Shared;

let fakeCdp: http.Server;
let fakeDaemon: http.Server;
let cdpPort = 0;
let daemonPort = 0;

let cdpVersionCalls = 0;
let statusCalls = 0;
let commandCalls = 0;
let shutdownCalls = 0;
let shutdownsTotal = 0;
let shutdownsAtCaseStart = 0;
let respawnSimulated = false;

let expectedToken = "warm-token";
let statusResponse: Record<string, unknown> = {};
let commandHandler: (
  body: Record<string, unknown>,
  req: http.IncomingMessage,
  res: http.ServerResponse,
) => void;

type FakeDaemonInfo = {
  pid: number;
  host: string;
  port: number;
  token: string;
  cdpHost?: string;
  cdpPort?: number;
  version?: string;
  protocolVersion?: number;
};

let baseInfo: FakeDaemonInfo;

function listen(server: http.Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port));
  });
}

function close(server: http.Server | null): Promise<void> {
  return new Promise((resolve) => {
    if (!server) return resolve();
    server.close(() => resolve());
  });
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

function stopChildDaemon(): void {
  const childJson = path.join(CHILD_HOME, "daemon.json");
  try {
    const info = JSON.parse(readFileSync(childJson, "utf8")) as { pid?: number };
    if (typeof info.pid === "number" && info.pid > 0 && info.pid !== process.pid) {
      process.kill(info.pid, "SIGKILL");
    }
  } catch {}
}

async function reapSpawnedChild(): Promise<void> {
  const childJson = path.join(CHILD_HOME, "daemon.json");
  const deadline = Date.now() + 5000;
  let pid = 0;
  while (Date.now() < deadline) {
    try {
      const info = JSON.parse(readFileSync(childJson, "utf8")) as { pid?: number };
      if (typeof info.pid === "number" && info.pid > 0 && info.pid !== process.pid) {
        pid = info.pid;
        break;
      }
    } catch {}
    await new Promise((r) => setTimeout(r, 50));
  }
  if (pid > 0) {
    try { process.kill(pid, "SIGKILL"); } catch {}
    const gone = Date.now() + 2000;
    while (Date.now() < gone && isPidAlive(pid)) {
      await new Promise((r) => setTimeout(r, 25));
    }
  }
  try { rmSync(childJson, { force: true }); } catch {}
}

function defaultCommandHandler(
  body: Record<string, unknown>,
  _req: http.IncomingMessage,
  res: http.ServerResponse,
): void {
  res.writeHead(200, { "Content-Type": "application/json" });
  if (body.method === "tab_list") {
    res.end(JSON.stringify({ result: { tabs: [{ tab: "t1", url: "https://example.com", title: "Ex", active: true }], activeIndex: 0 } }));
    return;
  }
  if (body.method === "site_info") {
    res.end(JSON.stringify({ result: { name: "demo/test", args: {} } }));
    return;
  }
  if (body.method === "site_run") {
    res.end(JSON.stringify({ result: { result: { ok: true } } }));
    return;
  }
  res.end(JSON.stringify({ result: { ok: true, method: body.method } }));
}

before(async () => {
  shared = await import("@bb-browser/shared");
  // Switch BB_BROWSER_HOME after DAEMON_JSON is frozen so any spawned child
  // daemon writes to CHILD_HOME instead of clobbering our fixture.
  process.env.BB_BROWSER_HOME = CHILD_HOME;
  process.env.BB_BROWSER_NO_CHROME = "1";

  fakeCdp = http.createServer((req, res) => {
    if (req.url === "/json/version") {
      cdpVersionCalls++;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        Browser: "FakeChrome/1.0",
        "Protocol-Version": "1.3",
        webSocketDebuggerUrl: `ws://127.0.0.1:${cdpPort}/devtools/browser/fake`,
      }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  cdpPort = await listen(fakeCdp);

  fakeDaemon = http.createServer((req, res) => {
    if (req.method === "POST" && req.url === "/shutdown") {
      shutdownCalls++;
      shutdownsTotal++;
      try { rmSync(DAEMON_JSON); } catch {}
      setTimeout(() => {
        writeFileSync(DAEMON_JSON, JSON.stringify(baseInfo));
        respawnSimulated = true;
      }, 120);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({}));
      return;
    }

    if (req.method === "GET" && req.url === "/status") {
      statusCalls++;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(
        respawnSimulated
          ? {
              running: true,
              cdpConnected: true,
              cdpReconnecting: false,
              version: shared.BUILD_VERSION,
              protocolVersion: shared.PROTOCOL_VERSION,
            }
          : statusResponse,
      ));
      return;
    }

    if (req.method === "POST" && req.url === "/command") {
      commandCalls++;
      if (req.headers.authorization !== `Bearer ${expectedToken}`) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Unauthorized" }));
        return;
      }
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
        commandHandler(body, req, res);
      });
      return;
    }

    res.writeHead(404);
    res.end();
  });
  daemonPort = await listen(fakeDaemon);

  baseInfo = {
    pid: startDummyProcess(),
    host: "127.0.0.1",
    port: daemonPort,
    token: expectedToken,
    cdpHost: "127.0.0.1",
    cdpPort,
    version: shared.BUILD_VERSION,
    protocolVersion: shared.PROTOCOL_VERSION,
  };

  manager = await import("../daemon-manager.js");
  client = await import("../client.js");
  discovery = await import("../cdp-discovery.js");
  waitFor = await import("../wait-for.js");
});

beforeEach(() => {
  process.argv = [...savedArgv];
  delete process.env.BB_BROWSER_CDP_URL;
  manager.clearDaemonCache();
  manager.setProtocolWarningSuppressed(false);
  expectedToken = "warm-token";
  cdpVersionCalls = 0;
  statusCalls = 0;
  commandCalls = 0;
  shutdownCalls = 0;
  shutdownsAtCaseStart = shutdownsTotal;
  respawnSimulated = false;
  statusResponse = {
    running: true,
    cdpConnected: true,
    cdpReconnecting: false,
    version: shared.BUILD_VERSION,
    protocolVersion: shared.PROTOCOL_VERSION,
  };
  commandHandler = defaultCommandHandler;
  writeFileSync(DAEMON_JSON, JSON.stringify(baseInfo));
  stopChildDaemon();
  try { rmSync(path.join(CHILD_HOME, "daemon.json"), { force: true }); } catch {}
});

afterEach(async () => {
  process.argv = [...savedArgv];
  delete process.env.BB_BROWSER_CDP_URL;
  manager.setProtocolWarningSuppressed(false);
  if (shutdownsTotal > shutdownsAtCaseStart) {
    await reapSpawnedChild();
  }
});

after(async () => {
  await close(fakeDaemon);
  await close(fakeCdp);
  try { if (dummyDaemonPid) process.kill(dummyDaemonPid, "SIGKILL"); } catch {}
  stopChildDaemon();
  await new Promise((r) => setTimeout(r, 200));
  rmSync(DAEMON_DIR, { recursive: true, force: true });
  rmSync(CHILD_HOME, { recursive: true, force: true });
  process.argv = [...savedArgv];
  if (savedCdpUrl === undefined) delete process.env.BB_BROWSER_CDP_URL;
  else process.env.BB_BROWSER_CDP_URL = savedCdpUrl;
  if (savedNoChrome === undefined) delete process.env.BB_BROWSER_NO_CHROME;
  else process.env.BB_BROWSER_NO_CHROME = savedNoChrome;
  if (savedHome === undefined) delete process.env.BB_BROWSER_HOME;
  else process.env.BB_BROWSER_HOME = savedHome;
});

describe("hasExplicitCdpOverride", () => {
  it("returns false when no override flags or env vars are set", () => {
    assert.equal(discovery.hasExplicitCdpOverride(["node", "cli.js", "tab", "list"], {}), false);
  });

  it("detects --cdp-host, --port, --openclaw, and BB_BROWSER_CDP_URL", () => {
    assert.equal(discovery.hasExplicitCdpOverride(["node", "cli.js", "--cdp-host", "10.0.0.1"], {}), true);
    assert.equal(discovery.hasExplicitCdpOverride(["node", "cli.js", "--cdp-host=10.0.0.1"], {}), true);
    assert.equal(discovery.hasExplicitCdpOverride(["node", "cli.js", "--port", "9333"], {}), true);
    assert.equal(discovery.hasExplicitCdpOverride(["node", "cli.js", "--port=9333"], {}), true);
    assert.equal(discovery.hasExplicitCdpOverride(["node", "cli.js", "--openclaw"], {}), true);
    assert.equal(
      discovery.hasExplicitCdpOverride(["node", "cli.js", "tab", "list"], { BB_BROWSER_CDP_URL: "http://127.0.0.1:9222" }),
      true,
    );
  });
});

describe("isRecoverableWarmDispatchError", () => {
  it("classifies connection errors and HTTP 401 as recoverable", () => {
    for (const code of ["ECONNREFUSED", "ECONNRESET", "EPIPE"]) {
      const err = new Error(`socket ${code}`) as NodeJS.ErrnoException;
      err.code = code;
      assert.equal(manager.isRecoverableWarmDispatchError(err), true, code);
    }
    const nested = new Error("connect ECONNREFUSED") as NodeJS.ErrnoException;
    nested.code = "ECONNREFUSED";
    assert.equal(manager.isRecoverableWarmDispatchError(new AggregateError([nested], "agg")), true);
    assert.equal(
      manager.isRecoverableWarmDispatchError(new Error('Daemon HTTP 401: {"error":"Unauthorized"}')),
      true,
    );
  });

  it("never retries DaemonTimeoutError or HTTP 400 / 413 / 503", () => {
    assert.equal(manager.isRecoverableWarmDispatchError(new shared.DaemonTimeoutError(5000)), false);
    assert.equal(manager.isRecoverableWarmDispatchError(new Error('Daemon HTTP 400: {"error":"bad"}')), false);
    assert.equal(manager.isRecoverableWarmDispatchError(new Error('Daemon HTTP 413: {"error":"too large"}')), false);
    assert.equal(manager.isRecoverableWarmDispatchError(new Error('Daemon HTTP 503: {"error":"not connected"}')), false);
    assert.equal(manager.isRecoverableWarmDispatchError(new Error("Invalid JSON from daemon: oops")), false);
  });
});

describe("optimistic warm-daemon dispatch (zero extra probes)", () => {
  it("warm sendCommand sends 1 POST /command with 0 GET /status and 0 GET /json/version", async () => {
    const resp = await client.sendCommand({ method: "tab_list" });
    assert.ok(resp.result?.tabs);
    assert.equal(commandCalls, 1);
    assert.equal(statusCalls, 0, "warm dispatch must not probe GET /status");
    assert.equal(cdpVersionCalls, 0, "warm dispatch must not probe GET /json/version");
  });

  it("five-poll waitForPredicate + press sends 6 POST /command with 0 GET /status and 0 GET /json/version", async () => {
    let evalTicks = 0;
    commandHandler = (body, _req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      if (body.method === "eval") {
        evalTicks++;
        res.end(JSON.stringify({ result: { result: evalTicks >= 5, tab: "t1" } }));
        return;
      }
      res.end(JSON.stringify({ result: { tab: "t1" } }));
    };

    await waitFor.waitForPredicate("window.ready", 5000, "t1", (req) => client.sendCommand(req));
    const pressResp = await client.sendCommand({ method: "press", key: "Enter", tabId: "t1" });
    assert.ok(pressResp.result);
    assert.equal(evalTicks, 5);
    assert.equal(commandCalls, 6, "5 eval polls + 1 press = 6 POST /command calls");
    assert.equal(statusCalls, 0, "polling must not probe GET /status");
    assert.equal(cdpVersionCalls, 0, "polling must not probe GET /json/version");
  });

  it("warm site run (site_info + site_run) sends 2 POST /command with 0 GET /status and 0 GET /json/version", async () => {
    const infoResp = await client.sendCommand({ method: "site_info", siteName: "demo/test" });
    assert.ok(infoResp.result);
    const runResp = await client.sendCommand({ method: "site_run", siteName: "demo/test", siteArgs: {} });
    assert.ok(runResp.result);
    assert.equal(commandCalls, 2);
    assert.equal(statusCalls, 0);
    assert.equal(cdpVersionCalls, 0);
  });

  it("emits protocol mismatch warning once per process on warm path and respects suppression", async () => {
    const mismatchedInfo: FakeDaemonInfo = { ...baseInfo, protocolVersion: 9991 };
    writeFileSync(DAEMON_JSON, JSON.stringify(mismatchedInfo));

    const written: string[] = [];
    const originalError = console.error;
    console.error = (...args: unknown[]) => written.push(args.map(String).join(" "));
    try {
      await client.sendCommand({ method: "tab_list" });
      await client.sendCommand({ method: "tab_list" });
    } finally {
      console.error = originalError;
    }

    assert.equal(statusCalls, 0);
    assert.equal(cdpVersionCalls, 0);
    assert.equal(written.length, 1, "protocol mismatch warning must be emitted once per process");
    assert.match(written[0], /协议版本不匹配/);

    // Suppressed mode (--json / --jq) must keep stderr clean even for a new mismatched version.
    manager.clearDaemonCache();
    writeFileSync(DAEMON_JSON, JSON.stringify({ ...baseInfo, protocolVersion: 9992 }));
    manager.setProtocolWarningSuppressed(true);
    const suppressed: string[] = [];
    console.error = (...args: unknown[]) => suppressed.push(args.map(String).join(" "));
    try {
      await client.sendCommand({ method: "tab_list" });
    } finally {
      console.error = originalError;
      manager.setProtocolWarningSuppressed(false);
    }
    assert.deepEqual(suppressed, []);
  });

  it("ensureDaemon skips discoverCdpPort when live daemon exists without explicit CDP override", async () => {
    await manager.ensureDaemon();
    assert.equal(statusCalls, 1);
    assert.equal(cdpVersionCalls, 0, "ensureDaemon must skip GET /json/version when live daemon is reusable");
  });
});

describe("non-retryable errors on warm dispatch", () => {
  it("does not retry daemon application error payloads", async () => {
    commandHandler = (_body, _req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: "Unknown ref: 99" } }));
    };

    const resp = await client.sendCommand({ method: "click", ref: "99", tabId: "t1" });
    assert.equal(resp.error?.message, "Unknown ref: 99");
    assert.equal(commandCalls, 1);
    assert.equal(statusCalls, 0);
  });

  it("does not retry HTTP 400 or HTTP 413 responses", async () => {
    for (const statusCode of [400, 413]) {
      commandCalls = 0;
      statusCalls = 0;
      commandHandler = (_body, _req, res) => {
        res.writeHead(statusCode, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: `HTTP ${statusCode}` } }));
      };

      await assert.rejects(
        () => client.sendCommand({ method: "click", ref: "1", tabId: "t1" }),
        new RegExp(`Daemon HTTP ${statusCode}`),
      );
      assert.equal(commandCalls, 1, `HTTP ${statusCode} must not be retried`);
      assert.equal(statusCalls, 0, `HTTP ${statusCode} must not trigger ensureDaemon`);
    }
  });

  it("does not retry DaemonTimeoutError", async () => {
    commandHandler = (_body, _req, res) => {
      setTimeout(() => {
        if (!res.writableEnded) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ result: {} }));
        }
      }, 300);
    };

    await assert.rejects(
      () => client.sendCommand({ method: "press", key: "Enter", tabId: "t1" }, { timeoutMs: 50 }),
      shared.DaemonTimeoutError,
    );
    assert.equal(commandCalls, 1, "DaemonTimeoutError must not be retried");
    assert.equal(statusCalls, 0, "DaemonTimeoutError must not trigger ensureDaemon");
  });
});

describe("fallback recovery to ensureDaemon", () => {
  it("recovers when direct POST /command hits ECONNREFUSED (closed port)", async () => {
    // Allocate and immediately close a port so connecting to it fails with ECONNREFUSED.
    const deadServer = http.createServer();
    const deadPort = await listen(deadServer);
    await close(deadServer);

    writeFileSync(DAEMON_JSON, JSON.stringify({ ...baseInfo, port: deadPort }));
    process.env.BB_BROWSER_CDP_URL = ""; // ensure no override during initial warm attempt

    // When ensureDaemon runs after ECONNREFUSED, it will try /status on deadPort,
    // fail, call stopDaemon (which deletes daemon.json after SIGKILLing? No — our
    // deadPort has live dummyDaemonPid, so let's instead point daemon.json at the
    // real fakeDaemon before ensureDaemon reads it, simulating a restarted daemon).
    // Better: simulate in-process stale cachedInfo pointing to deadPort while
    // daemon.json on disk already has the healthy live daemon!
    writeFileSync(DAEMON_JSON, JSON.stringify({ ...baseInfo, port: deadPort }));
    // Populate in-process cache via resolveWarmDaemonInfo (points to deadPort),
    // then update daemon.json on disk to the healthy daemon (simulating a restart
    // between cache population and POST /command).
    const warmed = await manager.resolveWarmDaemonInfo();
    assert.equal(warmed?.port, deadPort);
    writeFileSync(DAEMON_JSON, JSON.stringify(baseInfo));

    const resp = await client.sendCommand({ method: "tab_list" });
    assert.ok(resp.result?.tabs);
    assert.equal(statusCalls, 1, "ECONNREFUSED must clear cache and fall back to ensureDaemon");
    assert.equal(commandCalls, 1, "retried POST /command must succeed against the live daemon");
  });

  it("recovers when direct POST /command receives HTTP 401 (stale token)", async () => {
    // Populate warm cache with an old token while disk daemon.json has the current token.
    writeFileSync(DAEMON_JSON, JSON.stringify({ ...baseInfo, token: "stale-token" }));
    const warmed = await manager.resolveWarmDaemonInfo();
    assert.equal(warmed?.token, "stale-token");
    writeFileSync(DAEMON_JSON, JSON.stringify(baseInfo));

    const resp = await client.sendCommand({ method: "tab_list" });
    assert.ok(resp.result?.tabs);
    assert.equal(statusCalls, 1, "HTTP 401 must clear cache and fall back to ensureDaemon");
    assert.equal(commandCalls, 2, "first 401 attempt + one retry after ensureDaemon");
  });

  it("falls back to ensureDaemon when daemon.json has an outdated or missing version", async () => {
    // Provide BB_BROWSER_CDP_URL? No, keep it unset? Wait: if version mismatches,
    // ensureDaemon() stops the old daemon and needs discoverCdpPort() to find fakeCdp.
    // Set BB_BROWSER_CDP_URL? No, setting BB_BROWSER_CDP_URL would itself trigger cold path.
    // Instead, verify resolveWarmDaemonInfo() returns null for both outdated and missing version,
    // and verify sendCommand() calls ensureDaemon() (which probes /status and replaces).
    writeFileSync(DAEMON_JSON, JSON.stringify({ ...baseInfo, version: "2026.0101.0" }));
    assert.equal(await manager.resolveWarmDaemonInfo(), null, "outdated version must force cold fallback");

    const withoutVersion = { ...baseInfo };
    delete withoutVersion.version;
    writeFileSync(DAEMON_JSON, JSON.stringify(withoutVersion));
    assert.equal(await manager.resolveWarmDaemonInfo(), null, "missing version must force cold fallback");

    // End-to-end check: sendCommand with missing version calls GET /status via ensureDaemon().
    // Fake daemon reports matching version on /status so no child spawn is needed here,
    // proving sendCommand went through ensureDaemon() instead of direct POST /command.
    const resp = await client.sendCommand({ method: "tab_list" });
    assert.ok(resp.result?.tabs);
    assert.equal(statusCalls, 1, "missing daemon.json version must go through ensureDaemon GET /status");
    assert.equal(commandCalls, 1);
  });

  it("falls back to ensureDaemon when daemon.json records a dead PID", async () => {
    writeFileSync(DAEMON_JSON, JSON.stringify({ ...baseInfo, pid: 999999999 }));
    assert.equal(await manager.resolveWarmDaemonInfo(), null, "dead PID must force cold fallback");
  });

  it("falls back to ensureDaemon when BB_BROWSER_CDP_URL is set", async () => {
    process.env.BB_BROWSER_CDP_URL = `http://127.0.0.1:${cdpPort}`;
    const resp = await client.sendCommand({ method: "tab_list" });
    assert.ok(resp.result?.tabs);
    assert.equal(cdpVersionCalls, 1, "BB_BROWSER_CDP_URL must trigger discoverCdpPort");
    assert.equal(statusCalls, 1, "BB_BROWSER_CDP_URL must verify daemon via GET /status");
    assert.equal(commandCalls, 1);
  });

  it("preserves --cdp-host hard-failure behavior instead of using warm local daemon", async () => {
    const deadServer = http.createServer();
    const deadPort = await listen(deadServer);
    await close(deadServer);

    process.argv = [...savedArgv, "--cdp-host", "127.0.0.1", "--port", String(deadPort)];

    await assert.rejects(
      () => client.sendCommand({ method: "tab_list" }),
      discovery.CdpHostUnreachableError,
    );
    assert.equal(commandCalls, 0, "unreachable --cdp-host must never dispatch to local warm daemon");
  });
});
