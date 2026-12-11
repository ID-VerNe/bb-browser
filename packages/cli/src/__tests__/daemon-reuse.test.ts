/**
 * Regression coverage for issue #4 / #180: `ensureDaemon()` must not kill a
 * daemon that is temporarily reconnecting to Chrome. Killing it discards the
 * in-memory TabState.refs and the next `fill @n` reports "Unknown ref".
 *
 * End-to-end style: a fake HTTP daemon and a fake CDP endpoint stand in for
 * the real processes, so the real `ensureDaemon()` (including both health
 * checks, stopDaemon and the respawn poll) is exercised.
 */

import { before, beforeEach, after, describe, it } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
let setSuppressed: (value: boolean) => void = () => {};
let statusResponse: Record<string, unknown> = { running: true };
let shutdownCalls = 0;
let statusCalls = 0;
let respawnSimulated = false;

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
    send(respawnSimulated
      ? { running: true, cdpConnected: true, cdpReconnecting: false, protocolVersion: protocolVersion }
      : statusResponse);
    return;
  }

  res.writeHead(404);
  res.end();
}

before(async () => {
  protocolVersion = (await import("@bb-browser/shared")).PROTOCOL_VERSION;
  setSuppressed = (await import("../daemon-manager.js")).setProtocolWarningSuppressed;
  // DAEMON_JSON is frozen on DAEMON_DIR now, so the CLI keeps using the
  // fixture while any spawned daemon inherits CHILD_HOME and stays away from it.
  process.env.BB_BROWSER_HOME = CHILD_HOME;
  statusResponse = { running: true, protocolVersion };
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
// default port 19824, so the *next* case's ensureDaemon() would see a foreign
// daemon and refuse ("another bb-browser daemon is already listening"). Clear it
// per case instead of only in after().
beforeEach(() => {
  stopChildDaemon();
  try { rmSync(path.join(CHILD_HOME, "daemon.json"), { force: true }); } catch {}
});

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
    statusResponse = { running: true, protocolVersion: protocolVersion, cdpConnected: false };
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

describe("daemon protocol handshake (#38)", () => {
  async function ensureWithCapturedWarnings(): Promise<string[]> {
    const warnings: string[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => { warnings.push(args.map(String).join(" ")); };
    try {
      await manager.ensureDaemon();
    } finally {
      console.error = original;
    }
    return warnings;
  }

  it("still reuses an old-protocol daemon, but tells the user how to restart it", async () => {
    statusResponse = { running: true, protocolVersion: 0, cdpConnected: true };
    respawnSimulated = false;
    shutdownCalls = 0;
    statusCalls = 0;

    const warnings = await ensureWithCapturedWarnings();

    assert.equal(shutdownCalls, 0, "a mismatched daemon must not be killed mid-command");
    assert.deepEqual(readInfo(), baseInfo, "daemon.json must be left untouched");
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /协议版本不匹配/);
    assert.match(warnings[0], /bb-browser daemon stop/);
  });

  it("does not repeat the warning on a warm status re-check", async () => {
    statusResponse = { running: true, protocolVersion: 0, cdpConnected: true };
    const warnings = await ensureWithCapturedWarnings();
    assert.deepEqual(warnings, []);
  });

  it("flags a daemon that predates the handshake as stale", async () => {
    statusResponse = { running: true, cdpConnected: true };
    const warnings = await ensureWithCapturedWarnings();
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /旧版本（未上报）/);
  });

  it("stays silent on a matching protocol", async () => {
    statusResponse = { running: true, protocolVersion: protocolVersion, cdpConnected: true };
    const warnings = await ensureWithCapturedWarnings();
    assert.deepEqual(warnings, []);
  });

  it("does not warn about a daemon it is about to stop", async () => {
    statusResponse = { running: true, protocolVersion: 8, cdpConnected: false };
    respawnSimulated = false;
    shutdownCalls = 0;

    const warnings = await ensureWithCapturedWarnings();

    assert.equal(shutdownCalls, 1);
    assert.deepEqual(warnings, [], "the old daemon is being replaced, not reused");
  });

  it("stays silent under --json even for a stale daemon", async () => {
    statusResponse = { running: true, protocolVersion: 7, cdpConnected: true };
    respawnSimulated = false;
    setSuppressed(true);
    let warnings: string[];
    try {
      warnings = await ensureWithCapturedWarnings();
    } finally {
      setSuppressed(false);
    }
    assert.deepEqual(warnings, []);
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
