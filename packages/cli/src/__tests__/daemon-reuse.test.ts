/**
 * Regression coverage for issue #4 / #180: `ensureDaemon()` must not kill a
 * daemon that is temporarily reconnecting to Chrome. Killing it discards the
 * in-memory TabState.refs and the next `fill @n` reports "Unknown ref".
 *
 * End-to-end style: a fake HTTP daemon and a fake CDP endpoint stand in for
 * the real processes, so the real `ensureDaemon()` (including both health
 * checks, stopDaemon and the respawn poll) is exercised.
 */

import { before, beforeEach, afterEach, after, describe, it } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net, { type AddressInfo } from "node:net";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ReusableDaemonStatus } from "../daemon-manager.js";

const savedHome = process.env.BB_BROWSER_HOME;
const savedCdpUrl = process.env.BB_BROWSER_CDP_URL;
const savedNoChrome = process.env.BB_BROWSER_NO_CHROME;

const DAEMON_DIR = path.join(os.tmpdir(), `bb-browser-test-reuse-${process.pid}`);
mkdirSync(DAEMON_DIR, { recursive: true });
// @bb-browser/shared freezes DAEMON_JSON at import time. Set the home before
// the dynamic import in `before()` so the user's daemon.json is never touched.
process.env.BB_BROWSER_HOME = DAEMON_DIR;
const DAEMON_JSON = path.join(DAEMON_DIR, "daemon.json");

// When `ensureDaemon()` replaces a daemon it spawns a real one. That child must
// not see this fixture: our fake daemon.json advertises a live pid and the fake
// daemon's port, so a real daemon would treat it as a stale daemon, POST
// /shutdown to it, and add a second "shutdown" the assertions would blame on
// the CLI (#59). `before()` switches BB_BROWSER_HOME to this throwaway home
// once DAEMON_JSON is frozen, so only the spawned child is redirected.
const CHILD_HOME = path.join(os.tmpdir(), `bb-browser-test-reuse-child-${process.pid}`);
mkdirSync(CHILD_HOME, { recursive: true });

// daemon.json must advertise a *live* pid so `isProcessAlive()` accepts it, but
// that pid must not be the test runner: `stopDaemon()` force-kills it when
// daemon.json is still there after 5 s, and a stalled machine reached exactly
// that branch (#59) — the runner got SIGKILLed and the file reported only a
// fraction of its cases. A throwaway child process absorbs that signal instead,
// and it exits by itself after 60 s so nothing is left behind if we are killed.
let dummyDaemonPid = 0;
function startDummyDaemonProcess(): number {
  const child = spawn(process.execPath, ["-e", "setTimeout(() => process.exit(0), 60000)"], {
    stdio: "ignore",
    windowsHide: true,
  });
  if (!child.pid) throw new Error("failed to spawn the dummy daemon process");
  dummyDaemonPid = child.pid;
  child.unref();
  return dummyDaemonPid;
}

type Manager = typeof import("../daemon-manager.js");
type FakeDaemonInfo = {
  pid: number;
  host: string;
  port: number;
  token: string;
  cdpPort?: number;
  cdpHost?: string;
  cdpWsUrl?: string;
};

let manager: Manager;
let fakeCdp: http.Server | null = null;
let fakeDaemon: http.Server | null = null;
let cdpPort = 0;
let daemonPort = 0;
let baseInfo: FakeDaemonInfo;
// Filled in `before()`: @bb-browser/shared freezes DAEMON_JSON at import time,
// so it must not be imported until BB_BROWSER_HOME has been redirected.
let protocolVersion = 0;
let buildVersion = "";
// The default port the CLI probes before spawning; filled in `before()` for the
// same import-order reason as DAEMON_JSON.
let defaultPort = 0;
let setSuppressed: (value: boolean) => void = () => {};
let statusResponse: Record<string, unknown> = { running: true };
// Scripted /status responses consumed in order; empty falls back to
// statusResponse (or the respawn-ready body). Used to simulate a boot that
// transitions through phases (#295).
let statusQueue: Array<Record<string, unknown>> = [];
let shutdownCalls = 0;
// Never reset by a case: `afterEach` needs to know whether *this* case took the
// stop-and-respawn path, and several cases zero `shutdownCalls` themselves.
let shutdownsTotal = 0;
let shutdownsAtCaseStart = 0;
let statusCalls = 0;
let jsonPresentDuringStatus = false;
let respawnSimulated = false;

function listen(server: http.Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port));
  });
}

/**
 * Bind `server` to a specific port. Returns false when the port is already
 * taken, so a case that needs to *be* the occupant can tell "I own it" from
 * "someone already did" instead of failing with EADDRINUSE.
 */
function listenOn(server: net.Server, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    server.once("error", () => resolve(false));
    server.listen(port, "127.0.0.1", () => resolve(true));
  });
}

function close(server: net.Server | null): Promise<void> {
  return new Promise((resolve) => {
    if (!server) return resolve();
    server.close(() => resolve());
  });
}

function readInfo(): FakeDaemonInfo | null {
  try {
    return JSON.parse(readFileSync(DAEMON_JSON, "utf8")) as FakeDaemonInfo;
  } catch {
    return null;
  }
}

function handleDaemonRequest(req: http.IncomingMessage, res: http.ServerResponse): void {
  const send = (body: unknown): void => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(body));
  };

  if (req.method === "POST" && req.url === "/shutdown") {
    shutdownCalls++;
    shutdownsTotal++;
    // A real daemon removes daemon.json when it stops, and the replacement
    // writes it again. Recreate it only after the CLI has had its look: its
    // "is daemon.json gone?" check runs in the tick right after this reply
    // (measured at 6-22 ms even on a busy machine), and its respawn poll waits
    // 200 ms before reading the file. 120 ms sits between the two with margin
    // on both sides, so neither side of the hand-off races.
    try { rmSync(DAEMON_JSON); } catch {}
    setTimeout(() => {
      writeFileSync(DAEMON_JSON, JSON.stringify(baseInfo));
      respawnSimulated = true;
    }, 120);
    send({});
    return;
  }

  if (req.method === "GET" && req.url === "/status") {
    statusCalls++;
    jsonPresentDuringStatus = existsSync(DAEMON_JSON);
    const queued = statusQueue.shift();
    const body = queued ?? (respawnSimulated
      ? { running: true, cdpConnected: true, cdpReconnecting: false, protocolVersion: protocolVersion, version: buildVersion }
      : statusResponse);
    send(body);
    return;
  }

  res.writeHead(404);
  res.end();
}

before(async () => {
  const shared = await import("@bb-browser/shared");
  protocolVersion = shared.PROTOCOL_VERSION;
  buildVersion = shared.BUILD_VERSION;
  defaultPort = shared.DAEMON_PORT;
  setSuppressed = (await import("../daemon-manager.js")).setProtocolWarningSuppressed;
  // DAEMON_JSON is frozen on DAEMON_DIR now, so the CLI keeps using the
  // fixture while any spawned daemon inherits CHILD_HOME and stays away from it.
  process.env.BB_BROWSER_HOME = CHILD_HOME;
  statusResponse = { running: true, protocolVersion, version: buildVersion };
  fakeCdp = http.createServer((req, res) => {
    if (req.url !== "/json/version") {
      res.writeHead(404);
      res.end();
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      Browser: "FakeChrome/1.0",
      "Protocol-Version": "1.3",
      webSocketDebuggerUrl: `ws://127.0.0.1:${cdpPort}/devtools/browser/fake`,
    }));
  });
  cdpPort = await listen(fakeCdp);
  process.env.BB_BROWSER_CDP_URL = `http://127.0.0.1:${cdpPort}`;
  // The daemon `ensureDaemon()` spawns here must stay browserless: the fixture
  // supplies its own fake CDP, and a real Chrome would outlive the killed daemon
  // and hold port 19824 for the next case (#81).
  process.env.BB_BROWSER_NO_CHROME = "1";

  fakeDaemon = http.createServer(handleDaemonRequest);
  daemonPort = await listen(fakeDaemon);
  baseInfo = {
    pid: startDummyDaemonProcess(),
    host: "127.0.0.1",
    port: daemonPort,
    token: "test-token",
    cdpPort,
    cdpHost: "127.0.0.1",
  };
  writeFileSync(DAEMON_JSON, JSON.stringify(baseInfo));

  manager = await import("../daemon-manager.js");
});

// Every case here is allowed to leave a real daemon behind: the respawn cases
// spawn one that connects to the fake CDP and stays healthy. It binds the
// default port, so the *next* case's ensureDaemon() would see a foreign daemon
// and refuse ("another bb-browser daemon is already listening"). The reliable
// cleanup is `afterEach`, which knows a spawn happened and waits for the child
// to register; the kill here is the cheap first pass for anything left over.
beforeEach(() => {
  shutdownsAtCaseStart = shutdownsTotal;
  jsonPresentDuringStatus = false;
  stopChildDaemon();
  try { rmSync(path.join(CHILD_HOME, "daemon.json"), { force: true }); } catch {}
});

// Only the stop-and-respawn cases spawn a real daemon; waiting for it in the
// other cases would cost seconds per run for nothing.
afterEach(async () => {
  if (shutdownsTotal > shutdownsAtCaseStart) await reapSpawnedChild();
});

/** How long a respawn case may take to register; it is a boot, not a request. */
const REAP_TIMEOUT_MS = 5000;

/**
 * Wait for the daemon a respawn case spawned, then kill it.
 *
 * `ensureDaemon()` reports success as soon as the *fixture* answers /status,
 * while the real child starts listening and only then writes
 * `CHILD_HOME/daemon.json` — so reading that file in `beforeEach` usually
 * misses it (measured: 1 case in 19 saw it). The leftover then meets the next
 * case as the occupant of the default port, and the branch it takes depends on
 * the moment it is probed: `findPortOccupant()` prints the "port … is in use"
 * notice while the child does not answer /status yet (still starting, already
 * killed, or the 1.5 s probe timed out), and `isDaemonAnswered()` makes
 * `ensureDaemon()` refuse with "another bb-browser daemon is already
 * listening" once it does. Both variants are the same leftover, and waiting
 * for the registration removes both (#87).
 */
async function reapSpawnedChild(): Promise<void> {
  const childJson = path.join(CHILD_HOME, "daemon.json");
  const deadline = Date.now() + REAP_TIMEOUT_MS;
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
    // The socket is released when the process is gone, not when the signal is
    // sent, and the next case probes the port immediately.
    const gone = Date.now() + 2000;
    while (Date.now() < gone && isPidAlive(pid)) {
      await new Promise((r) => setTimeout(r, 25));
    }
  }
  try { rmSync(childJson, { force: true }); } catch {}
}

/** `ESRCH` means gone; any other error (EPERM included) still means alive. */
function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

after(async () => {
  await close(fakeDaemon);
  await close(fakeCdp);
  try { if (dummyDaemonPid) process.kill(dummyDaemonPid, "SIGKILL"); } catch {}
  rmSync(DAEMON_DIR, { recursive: true, force: true });
  stopChildDaemon();
  // The kill is asynchronous on the daemon side: give the handle a moment.
  await new Promise((r) => setTimeout(r, 200));
  rmSync(CHILD_HOME, { recursive: true, force: true });
  if (savedCdpUrl === undefined) delete process.env.BB_BROWSER_CDP_URL;
  else process.env.BB_BROWSER_CDP_URL = savedCdpUrl;
  if (savedNoChrome === undefined) delete process.env.BB_BROWSER_NO_CHROME;
  else process.env.BB_BROWSER_NO_CHROME = savedNoChrome;
  if (savedHome === undefined) delete process.env.BB_BROWSER_HOME;
  else process.env.BB_BROWSER_HOME = savedHome;
});

/**
 * Kill the daemon `ensureDaemon()` spawned into the child home, if it outlived
 * its case.
 *
 * It holds `CHILD_HOME/daemon.json` open on Windows, and now that discovery
 * works on win32 (#81) it can also hold a browser under `chrome-data`; either
 * one turns the temp-dir cleanup into ENOTEMPTY or EPERM. Killing by the pid the
 * child itself wrote is exact, unlike retrying the delete and hoping.
 */
function stopChildDaemon(): void {
  const childJson = path.join(CHILD_HOME, "daemon.json");
  try {
    const info = JSON.parse(readFileSync(childJson, "utf8")) as { pid?: number };
    if (typeof info.pid === "number" && info.pid > 0 && info.pid !== process.pid) {
      process.kill(info.pid, "SIGKILL");
    }
  } catch {}
}

describe("isReusableDaemonStatus", () => {
  const cases: Array<{ name: string; status: ReusableDaemonStatus; expected: boolean }> = [
    { name: "connected daemon", status: { running: true, cdpConnected: true }, expected: true },
    { name: "missing running flag", status: { cdpConnected: true }, expected: false },
    {
      name: "reconnecting after a Chrome restart",
      status: { running: true, cdpConnected: false, cdpReconnecting: true, cdpEverConnected: true },
      expected: true,
    },
    { name: "genuine disconnect", status: { running: true, cdpConnected: false }, expected: false },
    {
      name: "reconnect flag explicitly false",
      status: { running: true, cdpConnected: false, cdpReconnecting: false },
      expected: false,
    },
  ];

  for (const c of cases) {
    it(c.name, () => {
      assert.equal(manager.isReusableDaemonStatus(c.status), c.expected);
    });
  }
});

describe("ensureDaemon reuses a reconnecting daemon", () => {
  it("cold cache: reconnecting daemon is reused, not stopped or respawned", async () => {
    statusResponse = {
      running: true,
      protocolVersion: protocolVersion,
      version: buildVersion,
      cdpConnected: false,
      cdpReconnecting: true,
      cdpReconnectAttempts: 2,
      cdpEverConnected: true,
    };
    respawnSimulated = false;
    shutdownCalls = 0;
    statusCalls = 0;

    await manager.ensureDaemon();

    assert.equal(shutdownCalls, 0, "must not send /shutdown while reconnecting");
    assert.equal(statusCalls, 1, "only the existing-info health check should run");
    assert.deepEqual(readInfo(), baseInfo, "daemon.json must be left untouched");
  });

  it("warm cache: the quick re-check also keeps the reconnecting daemon", async () => {
    shutdownCalls = 0;
    statusCalls = 0;

    await manager.ensureDaemon();

    assert.equal(shutdownCalls, 0, "quick re-check must not stop the daemon");
    assert.equal(statusCalls, 1);
  });

  it("genuine disconnect: stop and respawn still happen", async () => {
    statusResponse = { running: true, protocolVersion: protocolVersion, cdpConnected: false, version: buildVersion };
    respawnSimulated = false;
    shutdownCalls = 0;
    statusCalls = 0;

    await manager.ensureDaemon();

    assert.equal(shutdownCalls, 1, "a daemon that cannot reconnect must be stopped");
    assert.ok(
      statusCalls >= 2,
      `expected /status polling after respawn, got ${statusCalls} call(s)`,
    );
  });
});

describe("two-phase startup (#295)", () => {
  function resetCold(): void {
    manager.resetDaemonCacheForTests();
    writeFileSync(DAEMON_JSON, JSON.stringify(baseInfo));
    statusQueue = [];
    respawnSimulated = false;
  }

  it("polls a downloading daemon to readiness instead of stopping it", async () => {
    resetCold();
    shutdownCalls = 0;
    statusCalls = 0;
    statusQueue = [
      {
        running: true,
        cdpConnected: false,
        cdpReconnecting: false,
        startupPhase: "downloading",
        version: buildVersion,
        protocolVersion,
        logFile: "/tmp/daemon.log",
      },
      {
        running: true,
        cdpConnected: false,
        cdpReconnecting: false,
        startupPhase: "launching",
      },
      {
        running: true,
        cdpConnected: false,
        cdpReconnecting: false,
        startupPhase: "connecting",
      },
      {
        running: true,
        cdpConnected: true,
        startupPhase: "ready",
        version: buildVersion,
        protocolVersion,
      },
    ];

    await manager.ensureDaemon({ pollIntervalMs: 1, hardTimeoutMs: 5000 });

    assert.equal(shutdownCalls, 0, "a booting daemon must not be killed");
    assert.ok(
      statusCalls >= 4,
      `expected phase polling, got ${statusCalls} /status calls`,
    );
    assert.deepEqual(readInfo(), baseInfo, "daemon.json must be untouched");
  });

  it("fails fast on a terminal startupPhase=failed without respawning", async () => {
    resetCold();
    shutdownCalls = 0;
    statusCalls = 0;
    statusResponse = {
      running: true,
      cdpConnected: false,
      cdpReconnecting: false,
      startupPhase: "failed",
      lastError: "managed Chrome launch failed: ENOENT",
      logFile: "/tmp/failed.log",
      version: buildVersion,
      protocolVersion,
    };

    await assert.rejects(
      manager.ensureDaemon({ pollIntervalMs: 1, hardTimeoutMs: 5000 }),
      (error: unknown) => {
        assert.ok(error instanceof manager.DaemonStartupError);
        assert.equal((error as { phase?: string }).phase, "failed");
        assert.match((error as Error).message, /managed Chrome launch failed/);
        return true;
      },
    );
    assert.equal(shutdownCalls, 0, "a failed boot must not trigger a stop/respawn loop");
  });

  it("fails fast on failed phase even when CDP reconnecting keeps it reusable", async () => {
    // Review blocker: a terminal managed-Chrome failure can coexist with the
    // independent CDP auto-reconnect loop, so /status reports both
    // startupPhase=failed and cdpReconnecting=true. The version-matched reuse
    // fast path must not swallow the failure.
    resetCold();
    shutdownCalls = 0;
    statusCalls = 0;
    statusResponse = {
      running: true,
      cdpConnected: false,
      cdpReconnecting: true,
      cdpReconnectAttempts: 3,
      cdpEverConnected: true,
      startupPhase: "failed",
      lastError: "managed Chrome launch failed: ENOENT",
      logFile: "/tmp/failed-reconnect.log",
      version: buildVersion,
      protocolVersion,
    };

    await assert.rejects(
      manager.ensureDaemon({ pollIntervalMs: 1, hardTimeoutMs: 5000 }),
      (error: unknown) => {
        assert.ok(error instanceof manager.DaemonStartupError);
        assert.equal((error as { phase?: string }).phase, "failed");
        assert.match((error as Error).message, /managed Chrome launch failed/);
        assert.match((error as Error).message, /failed-reconnect\.log/);
        return true;
      },
    );
    assert.equal(shutdownCalls, 0, "failed+reconnecting must not stop/respawn");
  });

  it("polls a connecting daemon that is also reconnecting instead of early-returning", async () => {
    // Review blocker: cdpReconnecting=true makes isReusableDaemonStatus() true;
    // the in-progress phase must still drive waitForDaemonReady() rather than
    // returning on the version match after a single health check.
    resetCold();
    shutdownCalls = 0;
    statusCalls = 0;
    statusQueue = [
      {
        running: true,
        cdpConnected: false,
        cdpReconnecting: true,
        cdpReconnectAttempts: 1,
        startupPhase: "connecting",
        version: buildVersion,
        protocolVersion,
        logFile: "/tmp/connecting.log",
      },
      {
        running: true,
        cdpConnected: true,
        cdpReconnecting: false,
        startupPhase: "ready",
        version: buildVersion,
        protocolVersion,
      },
    ];

    await manager.ensureDaemon({ pollIntervalMs: 1, hardTimeoutMs: 5000 });

    assert.equal(shutdownCalls, 0, "a booting/reconnecting daemon must not be killed");
    assert.ok(
      statusCalls >= 2,
      `expected phase polling after the initial health check, got ${statusCalls} /status calls`,
    );
  });
});

describe("daemon build version (#194)", () => {
  it("matches only the exact build version", () => {
    assert.equal(manager.isDaemonVersionMatch({ version: buildVersion }), true);
    assert.equal(manager.isDaemonVersionMatch({ version: "2026.1201.1" }), false);
    assert.equal(manager.isDaemonVersionMatch({}), false);
    assert.equal(
      manager.isDaemonVersionMatch({ version: "x" }, "x"),
      true,
      "explicit expected version is honored",
    );
  });

  async function captured(fn: () => Promise<void>): Promise<string[]> {
    const written: string[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => { written.push(args.map(String).join(" ")); };
    try {
      await fn();
    } finally {
      console.error = original;
    }
    return written;
  }

  it("replaces a daemon running an older build and explains why", async () => {
    statusResponse = {
      running: true,
      protocolVersion,
      version: "2026.1201.1",
      cdpConnected: true,
    };
    respawnSimulated = false;
    shutdownCalls = 0;
    statusCalls = 0;

    const written = await captured(() => manager.ensureDaemon());

    assert.equal(shutdownCalls, 1, "a build mismatch must stop the stale daemon");
    const warnings = written.filter((line) => !line.startsWith("bb-browser: port "));
    assert.equal(warnings.length, 1, `expected one version warning, got:\n${written.join("\n")}`);
    assert.match(warnings[0], /版本不一致/);
    assert.match(warnings[0], /2026\.1201\.1/);
    assert.match(warnings[0], /正在重启 daemon/);
    assert.ok(statusCalls >= 2, "a replacement daemon should be polled");
  });

  it("keeps daemon.json when signal 0 fails with EPERM and still restarts a mismatched daemon (#206)", async () => {
    statusResponse = {
      running: true,
      protocolVersion,
      version: "2026.1201.1",
      cdpConnected: true,
    };
    respawnSimulated = false;
    shutdownCalls = 0;
    statusCalls = 0;
    jsonPresentDuringStatus = false;

    // The previous respawn case leaves the warm-cache flag set. This case
    // specifically exercises the cold PID-liveness probe, so reset the cache
    // and recreate the fixture record before entering ensureDaemon().
    manager.resetDaemonCacheForTests();
    writeFileSync(DAEMON_JSON, JSON.stringify(baseInfo));

    const originalKill = process.kill;
    let signalZeroCalls = 0;
    process.kill = ((pid: number, signal?: NodeJS.Signals | number) => {
      if (signal === 0) {
        signalZeroCalls++;
        const error = new Error(`kill EPERM: ${pid}`) as NodeJS.ErrnoException;
        error.code = "EPERM";
        throw error;
      }
      return originalKill(pid, signal);
    }) as unknown as typeof process.kill;

    try {
      await manager.ensureDaemon();
    } finally {
      process.kill = originalKill;
    }

    assert.ok(signalZeroCalls >= 1, "the initial PID liveness probe must run");
    assert.equal(
      jsonPresentDuringStatus,
      true,
      "EPERM must be treated as alive and must not delete daemon.json before /status",
    );
    assert.equal(shutdownCalls, 1, "the old build must still be stopped through the version-mismatch path");
    assert.ok(statusCalls >= 2, "the replacement daemon must be polled");
  });

  it("treats a missing version as a stale daemon predating #194", async () => {
    statusResponse = { running: true, protocolVersion, cdpConnected: true };
    respawnSimulated = false;
    shutdownCalls = 0;

    const written = await captured(() => manager.ensureDaemon());

    assert.equal(shutdownCalls, 1);
    const warnings = written.filter((line) => !line.startsWith("bb-browser: port "));
    assert.equal(warnings.length, 1, `expected one version warning, got:\n${written.join("\n")}`);
    assert.match(warnings[0], /旧版本（未上报）/);
  });

  it("replaces a mismatched daemon on the warm-cache re-check", async () => {
    statusResponse = {
      running: true,
      protocolVersion,
      version: buildVersion,
      cdpConnected: true,
    };
    respawnSimulated = false;
    shutdownCalls = 0;
    await manager.ensureDaemon();
    assert.equal(shutdownCalls, 0, "matching daemon is reused");

    statusResponse = {
      running: true,
      protocolVersion,
      version: "2026.1203.3",
      cdpConnected: true,
    };
    const written = await captured(() => manager.ensureDaemon());

    assert.equal(shutdownCalls, 1);
    assert.ok(written.some((line) => line.includes("版本不一致") && line.includes("2026.1203.3")));
  });

  it("keeps stderr clean under --json while still replacing the daemon", async () => {
    statusResponse = {
      running: true,
      protocolVersion,
      version: "2026.1204.4",
      cdpConnected: true,
    };
    respawnSimulated = false;
    shutdownCalls = 0;
    setSuppressed(true);
    let written: string[];
    try {
      written = await captured(() => manager.ensureDaemon());
    } finally {
      setSuppressed(false);
    }
    assert.equal(shutdownCalls, 1);
    const stale = written.filter((line) => !line.startsWith("bb-browser: port "));
    assert.deepEqual(stale, []);
  });

  it("announces a mismatched version only once per process", () => {
    const status = { running: true, version: "2026.1299.9" };
    let warns = 0;
    const warn = () => { warns++; };
    assert.equal(manager.warnIfDaemonVersionMismatch(status, warn), true);
    assert.equal(manager.warnIfDaemonVersionMismatch(status, warn), false);
    assert.equal(warns, 1);
  });
});

describe("daemon protocol handshake (#38)", () => {
  /**
   * The single line the spawn path is allowed to write that is not this
   * suite's subject: `ensureDaemon()` reports a busy default port before
   * spawning (`daemon-manager.ts`). Everything else has to stay silent, so the
   * split below is a blacklist of known noise rather than a whitelist of
   * expected warnings — `--json` is the only case guarding
   * `setProtocolWarningSuppressed`, and it must keep failing on *any* stray
   * stderr line, not just on a differently-worded one (#87 review).
   */
  const PORT_NOTICE = "bb-browser: port ";

  type CapturedStderr = {
    /** Everything `ensureDaemon()` wrote to stderr. */
    all: string[];
    /** `all` minus the busy-port notice; the respawn cases assert on this. */
    beyondPortNotice: string[];
  };

  /**
   * Run `ensureDaemon()` and capture its stderr.
   *
   * Cases that never respawn assert `all` is empty: any new line is a
   * regression. The respawn cases assert `beyondPortNotice` instead, because a
   * leftover child from an earlier case can make the spawn path announce the
   * port it found taken — unrelated to the handshake (#87).
   */
  async function ensureWithCapturedStderr(t: TestContext): Promise<CapturedStderr> {
    const written: string[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => { written.push(args.map(String).join(" ")); };
    try {
      await manager.ensureDaemon();
    } finally {
      console.error = original;
    }
    const beyondPortNotice = written.filter((line) => !line.startsWith(PORT_NOTICE));
    for (const line of written) {
      if (line.startsWith(PORT_NOTICE)) t.diagnostic(`unrelated stderr: ${line}`);
    }
    return { all: written, beyondPortNotice };
  }

  it("still reuses an old-protocol daemon, but tells the user how to restart it", async (t) => {
    statusResponse = { running: true, protocolVersion: 0, cdpConnected: true, version: buildVersion };
    respawnSimulated = false;
    shutdownCalls = 0;
    statusCalls = 0;

    const { all } = await ensureWithCapturedStderr(t);

    assert.equal(shutdownCalls, 0, "a mismatched daemon must not be killed mid-command");
    assert.deepEqual(readInfo(), baseInfo, "daemon.json must be left untouched");
    assert.equal(all.length, 1, "reuse must write the handshake warning and nothing else");
    assert.match(all[0], /协议版本不匹配/);
    assert.match(all[0], /bb-browser daemon stop/);
  });

  it("does not repeat the warning on a warm status re-check", async (t) => {
    statusResponse = { running: true, protocolVersion: 0, cdpConnected: true, version: buildVersion };
    const { all } = await ensureWithCapturedStderr(t);
    assert.deepEqual(all, []);
  });

  it("flags a daemon that predates the handshake as stale", async (t) => {
    statusResponse = { running: true, cdpConnected: true, version: buildVersion };
    const { all } = await ensureWithCapturedStderr(t);
    assert.equal(all.length, 1, "reuse must write the handshake warning and nothing else");
    assert.match(all[0], /旧版本（未上报）/);
  });

  it("stays silent on a matching protocol", async (t) => {
    statusResponse = { running: true, protocolVersion: protocolVersion, cdpConnected: true, version: buildVersion };
    const { all } = await ensureWithCapturedStderr(t);
    assert.deepEqual(all, []);
  });

  it("does not warn about a daemon it is about to stop", async (t) => {
    statusResponse = { running: true, protocolVersion: 8, cdpConnected: false, version: buildVersion };
    respawnSimulated = false;
    shutdownCalls = 0;

    const { beyondPortNotice } = await ensureWithCapturedStderr(t);

    assert.equal(shutdownCalls, 1);
    assert.deepEqual(beyondPortNotice, [], "the old daemon is being replaced, not reused");
  });

  it("stays silent under --json even for a stale daemon", async (t) => {
    statusResponse = { running: true, protocolVersion: 7, cdpConnected: true, version: buildVersion };
    respawnSimulated = false;
    setSuppressed(true);
    let all: string[];
    try {
      ({ all } = await ensureWithCapturedStderr(t));
    } finally {
      setSuppressed(false);
    }
    // The only case that guards `--json` keeping stderr clean, so it asserts on
    // everything rather than on the warnings alone.
    assert.deepEqual(all, []);
  });

  /**
   * #87 in one case. A socket that does not speak HTTP holds the default port,
   * so `findPortOccupant()` reports it and `ensureDaemon()` prints the "port is
   * in use" notice before spawning. That notice is not a protocol mismatch:
   * reproducing the busy port here keeps the regression deterministic instead
   * of waiting for a leftover daemon to win the race on CI. (The replacement
   * daemon then has to pick another port; `port-selection` covers that, this
   * case does not assert it.)
   */
  it("does not read a busy-port notice as a protocol warning", async (t) => {
    statusResponse = { running: true, protocolVersion: 8, cdpConnected: false, version: buildVersion };
    respawnSimulated = false;
    shutdownCalls = 0;

    const holder = net.createServer();
    const probes = new Set<net.Socket>();
    holder.on("connection", (socket) => {
      probes.add(socket);
      socket.on("close", () => probes.delete(socket));
    });
    const holding = await listenOn(holder, defaultPort);
    if (!holding) {
      // Losing the port to a daemon is not "skip": every respawn case would be
      // refused before spawning, so the suite cannot run in this environment at
      // all. Say that instead of quietly dropping the strongest assertion.
      if (await manager.isDaemonAnswered("127.0.0.1", defaultPort)) {
        assert.fail(
          `a bb-browser daemon owns port ${defaultPort}; stop it before running this suite`,
        );
      }
      t.diagnostic(`port ${defaultPort} is held by another process; the notice may or may not appear`);
    }

    let captured: CapturedStderr;
    try {
      captured = await ensureWithCapturedStderr(t);
    } finally {
      if (holding) {
        // `net.Server.close()` waits for open connections, and the CLI's
        // `isDaemonAnswered()` probe is one: it gives up after 1.5 s but the
        // socket stays until destroyed, so closing first would hang the case.
        for (const socket of probes) socket.destroy();
        await close(holder);
      }
    }

    assert.equal(shutdownCalls, 1, "the stale daemon is still replaced");
    assert.deepEqual(captured.beyondPortNotice, [], "a busy port is not a protocol mismatch");
    if (holding) {
      const notice = `port ${defaultPort} is in use`;
      assert.ok(
        captured.all.some((line) => line.includes(notice)),
        `expected "${notice}" in the captured stderr, got:\n${captured.all.join("\n") || "(nothing)"}`,
      );
    }
  });
});

/**
 * #83: a daemon is reusable only if it points at the *same* CDP endpoint.
 * Discovery can now be redirected with `--cdp-host`, so "same port" stopped
 * being a sufficient identity test — the same 9222 on another machine is a
 * different browser.
 */
describe("hasCdpEndpointMoved (#83)", () => {
  it("keeps the daemon when the endpoint is identical", () => {
    assert.equal(
      manager.hasCdpEndpointMoved(
        { cdpPort: 9222, cdpHost: "127.0.0.1" },
        { host: "127.0.0.1", port: 9222 },
      ),
      false,
    );
  });

  it("restarts when the CDP host changes but the port does not", () => {
    assert.equal(
      manager.hasCdpEndpointMoved(
        { cdpPort: 9222, cdpHost: "127.0.0.1" },
        { host: "172.20.144.1", port: 9222 },
      ),
      true,
    );
  });

  it("restarts when the port or the browser websocket moves", () => {
    assert.equal(
      manager.hasCdpEndpointMoved({ cdpPort: 9222 }, { host: "127.0.0.1", port: 9333 }),
      true,
    );
    assert.equal(
      manager.hasCdpEndpointMoved(
        { cdpPort: 9222, cdpWsUrl: "ws://127.0.0.1:9222/devtools/browser/old" },
        { host: "127.0.0.1", port: 9222, browserWebSocketUrl: "ws://127.0.0.1:9222/devtools/browser/new" },
      ),
      true,
    );
  });

  it("does not restart a daemon whose daemon.json predates cdpHost", () => {
    // Compatibility: an absent field must not be read as "different host".
    assert.equal(
      manager.hasCdpEndpointMoved({ cdpPort: 9222 }, { host: "172.20.144.1", port: 9222 }),
      false,
    );
  });

  it("reports nothing to move when there is no daemon.json", () => {
    assert.equal(manager.hasCdpEndpointMoved(null, { host: "127.0.0.1", port: 9222 }), false);
  });
});

describe("daemon Hub token environment passing", () => {
  it("buildDaemonSpawnSpec omits --hub-token from argv and passes BB_BROWSER_HUB_TOKEN in env", () => {
    const hubToken = "secret-hub-token-123";
    const spec = manager.buildDaemonSpawnSpec(
      "/fake/daemon.js",
      { host: "127.0.0.1", port: 9222 },
      {
        BB_BROWSER_HUB_URL: "https://hub.example.com",
        PINIX_HUB_TOKEN: hubToken,
      },
    );

    assert.ok(spec.args.includes("--hub"));
    assert.ok(spec.args.includes("https://hub.example.com"));
    assert.ok(!spec.args.includes("--hub-token"), "must not pass --hub-token in argv");
    assert.ok(!spec.args.join(" ").includes(hubToken), "must not leak Hub token in argv");
    assert.equal(spec.env.BB_BROWSER_HUB_TOKEN, hubToken);
  });

  it("ensureDaemon spawns daemon without --hub-token in argv and sets BB_BROWSER_HUB_TOKEN in env", async () => {
    const savedHubUrl = process.env.BB_BROWSER_HUB_URL;
    const savedHubToken = process.env.BB_BROWSER_HUB_TOKEN;
    const savedPinixHubToken = process.env.PINIX_HUB_TOKEN;
    const savedPinixToken = process.env.PINIX_TOKEN;

    const hubToken = "super-secret-hub-token";
    process.env.BB_BROWSER_HUB_URL = "https://hub.example.com";
    delete process.env.BB_BROWSER_HUB_TOKEN;
    process.env.PINIX_HUB_TOKEN = hubToken;
    delete process.env.PINIX_TOKEN;

    // Force ensureDaemon to take the spawn path by removing daemon.json and resetting cache.
    manager.resetDaemonCacheForTests();
    rmSync(DAEMON_JSON, { force: true });
    statusResponse = { running: true, protocolVersion, cdpConnected: true, version: buildVersion };

    let spawnedArgs: readonly string[] = [];
    let spawnedEnv: NodeJS.ProcessEnv | undefined;

    const fakeSpawn = ((
      _command: string,
      args: readonly string[] = [],
      opts: { env?: NodeJS.ProcessEnv } = {},
    ) => {
      spawnedArgs = args;
      spawnedEnv = opts.env;
      // Simulate the spawned daemon writing daemon.json pointing at our fakeDaemon.
      writeFileSync(DAEMON_JSON, JSON.stringify(baseInfo));
      return { unref() {} };
    }) as unknown as typeof spawn;

    try {
      await manager.ensureDaemon({ spawnFn: fakeSpawn });
    } finally {
      if (savedHubUrl === undefined) delete process.env.BB_BROWSER_HUB_URL;
      else process.env.BB_BROWSER_HUB_URL = savedHubUrl;
      if (savedHubToken === undefined) delete process.env.BB_BROWSER_HUB_TOKEN;
      else process.env.BB_BROWSER_HUB_TOKEN = savedHubToken;
      if (savedPinixHubToken === undefined) delete process.env.PINIX_HUB_TOKEN;
      else process.env.PINIX_HUB_TOKEN = savedPinixHubToken;
      if (savedPinixToken === undefined) delete process.env.PINIX_TOKEN;
      else process.env.PINIX_TOKEN = savedPinixToken;
    }

    assert.ok(spawnedArgs.includes("--hub"), "spawned daemon should receive --hub");
    assert.ok(!spawnedArgs.includes("--hub-token"), "spawned daemon must not receive --hub-token in argv");
    assert.ok(!spawnedArgs.join(" ").includes(hubToken), "spawned argv must not contain Hub token");
    assert.equal(spawnedEnv?.BB_BROWSER_HUB_TOKEN, hubToken, "spawned child env must carry BB_BROWSER_HUB_TOKEN");
  });

  it("buildDaemonSpawnSpec forwards containment flags and moves --hub-token from daemonArgs to env", () => {
    const spec = manager.buildDaemonSpawnSpec(
      "/fake/daemon.js",
      { host: "127.0.0.1", port: 9222 },
      {},
      [
        "--allowed-domains",
        "example.com,*.example.com",
        "--content-boundaries",
        "--hub",
        "https://hub.example.com",
        "--hub-token",
        "cli-hub-secret",
      ],
    );

    assert.ok(spec.args.includes("--allowed-domains"));
    assert.ok(spec.args.includes("example.com,*.example.com"));
    assert.ok(spec.args.includes("--content-boundaries"));
    assert.ok(spec.args.includes("--hub"));
    assert.ok(!spec.args.includes("--hub-token"));
    assert.ok(!spec.args.join(" ").includes("cli-hub-secret"));
    assert.equal(spec.env.BB_BROWSER_HUB_TOKEN, "cli-hub-secret");

    const eqSpec = manager.buildDaemonSpawnSpec(
      "/fake/daemon.js",
      { host: "127.0.0.1", port: 9222 },
      {},
      ["--hub-token=eq-secret", "--content-boundaries"],
    );
    assert.ok(!eqSpec.args.join(" ").includes("eq-secret"));
    assert.equal(eqSpec.env.BB_BROWSER_HUB_TOKEN, "eq-secret");
  });

  it("ensureDaemon fails closed when requested containment flags conflict with a running daemon", async () => {
    manager.resetDaemonCacheForTests();
    writeFileSync(DAEMON_JSON, JSON.stringify(baseInfo));
    respawnSimulated = false;
    statusResponse = {
      running: true,
      protocolVersion,
      cdpConnected: true,
      version: buildVersion,
      allowedDomains: [],
      contentBoundaries: false,
    };
    shutdownCalls = 0;

    await assert.rejects(
      manager.ensureDaemon({
        daemonArgs: ["--allowed-domains", "example.com", "--content-boundaries"],
      }),
      /different security policy[\s\S]*bb-browser daemon stop/i,
    );
    assert.equal(shutdownCalls, 0, "policy mismatch must fail closed without killing the daemon");

    // Bare ensureDaemon() with no extra flags keeps reusing the running daemon.
    await manager.ensureDaemon();
    assert.equal(shutdownCalls, 0);

    // Warm-cache check also fails closed on policy mismatch.
    await assert.rejects(
      manager.ensureDaemon({
        daemonArgs: ["--content-boundaries"],
      }),
      /different security policy[\s\S]*bb-browser daemon stop/i,
    );

    // Matching policy succeeds and reuses the running daemon.
    statusResponse = {
      running: true,
      protocolVersion,
      cdpConnected: true,
      version: buildVersion,
      allowedDomains: ["example.com", "sub.example.com"],
      contentBoundaries: true,
    };
    await manager.ensureDaemon({
      daemonArgs: ["--allowed-domains", "SUB.EXAMPLE.COM,example.com", "--content-boundaries"],
    });
    assert.equal(shutdownCalls, 0);
  });
});
