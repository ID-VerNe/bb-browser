/**
 * Daemon startup tests — reproduces and verifies fixes for:
 *   - #136: "Daemon did not start in time" when no Chrome running
 *   - #143: "找不到chrome" on Windows/Linux
 *   - #141: IPv6/IPv4 mismatch
 *   - #118: daemon exits immediately
 *
 * Root cause: daemon-manager.ts spawns daemon without passing CDP info,
 * daemon's own discoverCdpPort only tries port 9222 + managed port file,
 * does NOT auto-launch Chrome. CLI's cdp-discovery.ts has full 6-level
 * discovery (including auto-launch) but daemon never uses it.
 *
 * These tests verify the startup chain WITHOUT requiring a real Chrome browser.
 *
 * Test ports live in the 18000–18012 block: below the Linux ephemeral range
 * 32768–60999, so they cannot collide with ports handed out by listen(0).
 */

import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { spawn, execSync, type ChildProcess } from "node:child_process";
import { readFileSync, writeFileSync, existsSync, unlinkSync, mkdirSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import http from "node:http";
import { findPortOccupant, isDaemonAnswered, isPortInUse } from "../daemon-manager.js";
// `ws` ships no types here and is not a dependency of this package; the fake
// DevTools WebSocket below is test scaffolding, so it is loaded through
// createRequire (untyped) instead of pulling @types/ws into the CLI build.
const { WebSocketServer } = createRequire(import.meta.url)("ws") as any;

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

// Use isolated temp dir to avoid conflicts with parallel test suites
const DAEMON_DIR = path.join(os.tmpdir(), `bb-browser-test-startup-${process.pid}`);
mkdirSync(DAEMON_DIR, { recursive: true });
process.env.BB_BROWSER_HOME = DAEMON_DIR;
const DAEMON_JSON = path.join(DAEMON_DIR, "daemon.json");
const DAEMON_LOG = path.join(DAEMON_DIR, "daemon.log");
const MANAGED_PORT_FILE = path.join(DAEMON_DIR, "browser", "cdp-port");
const DEVTOOLS_ACTIVE_PORT_FILE = path.join(DAEMON_DIR, "DevToolsActivePort");
const DAEMON_ENTRY = path.resolve(
  import.meta.dirname,
  "../../../daemon/src/index.ts",
);
const TSX_CLI = path.resolve(
  import.meta.dirname,
  "../../../../node_modules/tsx/dist/cli.mjs",
);

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

type DaemonInfo = { pid: number; host: string; port: number; token: string };
type CapturedOutput = { stdout: string; stderr: string };
type WaitContext = {
  child?: ChildProcess;
  output?: CapturedOutput;
  logPath?: string;
};

const DIAG_TAIL_CHARS = 4000;
const DIAG_LOG_LINES = 20;
const REDACTED = "<redacted>";

/**
 * Never echo a bearer token into CI logs.
 *
 * The daemon prints `[Daemon] Auth token: <token>` to stderr as soon as it
 * listens (packages/daemon/src/index.ts), and a startup timeout is precisely
 * the moment that line is still sitting in the tail we attach to the error.
 * The value is scrubbed at this single choke point so that no call site has to
 * remember to — but the *line* survives as `[Daemon] Auth token: <redacted>`,
 * because "the daemon got that far" is the diagnostic we are after.
 */
function redactSecrets(text: string): string {
  if (!text) return text;
  return text
    // `[Daemon] Auth token: abc123` — keep the label, drop the value.
    .replace(/(\[Daemon\] Auth token:\s*)\S+/gi, `$1${REDACTED}`)
    // `"token":"abc123"` / `"token" : "abc123"` (JSON).
    .replace(/("token"\s*:\s*)"[^"]*"/gi, `$1"${REDACTED}"`)
    // `token=abc123` / `token: abc123` (query string, prose, env dump).
    .replace(
      /(\btoken\s*[=:]\s*)("[^"]*"|'[^']*'|[^\s,;&"'}]+)/gi,
      `$1${REDACTED}`,
    )
    // `Authorization: Bearer abc123` — the credential follows the scheme.
    .replace(/(\bauthorization\s*[=:]\s*)(?:bearer\s+)?\S+/gi, `$1${REDACTED}`)
    // Bare `Bearer abc123`, long enough not to be ordinary prose.
    .replace(/(\bbearer\s+)[\w.~+/-]{8,}=*/gi, `$1${REDACTED}`);
}

function keepTail(text: string, maxChars = DIAG_TAIL_CHARS): string {
  return text.length <= maxChars ? text : text.slice(-maxChars);
}

function formatTail(text: string | undefined): string {
  const trimmed = (text ?? "").trim();
  return trimmed ? keepTail(trimmed) : "(none)";
}

function readDaemonLogTail(logPath: string): string {
  try {
    const lines = readFileSync(logPath, "utf8").split(/\r?\n/);
    const tail = lines.slice(-DIAG_LOG_LINES).join("\n").trim();
    return tail || "(empty)";
  } catch {
    return "(missing)";
  }
}

/** Drain both pipes so a failed startup produces evidence, not a bare timeout. */
function captureChildOutput(child: ChildProcess): CapturedOutput {
  const output: CapturedOutput = { stdout: "", stderr: "" };
  child.stdout?.on("data", (chunk: Buffer) => {
    output.stdout = keepTail(output.stdout + chunk.toString(), DIAG_TAIL_CHARS * 2);
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    output.stderr = keepTail(output.stderr + chunk.toString(), DIAG_TAIL_CHARS * 2);
  });
  return output;
}

function describeChild(child?: ChildProcess): string {
  if (!child) return "unknown (no child handle passed)";
  const alive = child.exitCode === null && child.signalCode === null &&
    (child.pid === undefined ? false : isProcessAlive(child.pid));
  return `${alive ? "alive" : "exited"} (pid=${child.pid ?? "unknown"}, exitCode=${child.exitCode ?? "null"}, signalCode=${child.signalCode ?? "null"})`;
}

function formatTimeoutDiagnostics(timeoutMs: number, context: WaitContext): string {
  const logPath = context.logPath ?? DAEMON_LOG;
  // daemon-manager spawns the child with stdio "ignore", so nothing in this
  // repo ever writes daemon.log — say so instead of letting "(missing)" read
  // like a second failure on top of the timeout.
  return [
    `daemon.json not created in time (waited ${timeoutMs}ms)`,
    `child: ${describeChild(context.child)}`,
    `--- stdout tail ---\n${formatTail(redactSecrets(context.output?.stdout ?? ""))}`,
    `--- stderr tail ---\n${formatTail(redactSecrets(context.output?.stderr ?? ""))}`,
    `--- ${logPath} tail (if present; usually absent) ---\n${redactSecrets(readDaemonLogTail(logPath))}`,
  ].join("\n");
}

function readDaemonJson(): DaemonInfo | null {
  try {
    return JSON.parse(readFileSync(DAEMON_JSON, "utf8"));
  } catch {
    return null;
  }
}

function cleanupDaemonJson(): void {
  try { unlinkSync(DAEMON_JSON); } catch {}
}

function cleanupDaemonLog(): void {
  try { unlinkSync(DAEMON_LOG); } catch {}
}

function cleanupManagedPortFile(): void {
  try { unlinkSync(MANAGED_PORT_FILE); } catch {}
}

function cleanupDevToolsActivePortFile(): void {
  try { unlinkSync(DEVTOOLS_ACTIVE_PORT_FILE); } catch {}
}

/**
 * Wait for daemon.json to appear (or timeout).
 *
 * 20s, not 8s: the child is `node tsx <entry>`, and on a cold CI runner the
 * first transform of the daemon entry costs several seconds before the process
 * even starts listening. The assertion is "it eventually shows up", not "it is
 * fast", so the budget should absorb that. On timeout, include whatever the
 * child and daemon.log left behind so the next failure doesn't need a rerun to
 * learn whether the daemon died or was merely slow.
 */
async function waitForDaemonJson(timeoutMs = 20000, context: WaitContext = {}): Promise<DaemonInfo> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const info = readDaemonJson();
    if (info) return info;
    await new Promise(r => setTimeout(r, 200));
  }
  throw new Error(formatTimeoutDiagnostics(timeoutMs, context));
}

/** Start a fake CDP server that responds to /json/version */
function startFakeCdpServer(port: number): Promise<http.Server> {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      if (req.url === "/json/version") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          Browser: "FakeChrome/1.0",
          "Protocol-Version": "1.3",
          webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/fake`,
        }));
      } else if (req.url === "/json/list" || req.url === "/json") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify([{
          id: "DEADBEEF1234",
          type: "page",
          title: "Test Page",
          url: "about:blank",
          webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/DEADBEEF1234`,
        }]));
      } else {
        res.writeHead(404);
        res.end();
      }
    });
    server.on("error", reject);
    server.listen(port, "127.0.0.1", () => resolve(server));
  });
}

function startFakeBrowserWebSocket(port: number): Promise<any> {
  return new Promise((resolve, reject) => {
    const wss = new WebSocketServer({
      host: "127.0.0.1",
      port,
      path: "/devtools/browser/fake",
    });
    wss.on("connection", (socket: any) => {
      socket.on("message", (raw: any) => {
        const message = JSON.parse(String(raw)) as { id?: number; method?: string };
        if (!message.id) return;
        const result = message.method === "Target.getTargets" ? { targetInfos: [] } : {};
        socket.send(JSON.stringify({ id: message.id, result }));
      });
    });
    wss.on("error", reject);
    wss.on("listening", () => resolve(wss));
  });
}

function waitForStatus(
  host: string,
  port: number,
  token: string,
  predicate: (status: Record<string, unknown>) => boolean,
  timeoutMs = 8000,
): Promise<Record<string, unknown>> {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const tick = async () => {
      try {
        const status = await new Promise<Record<string, unknown>>((innerResolve, innerReject) => {
          const req = http.request({
            hostname: host,
            port,
            path: "/status",
            method: "GET",
            headers: { Authorization: `Bearer ${token}` },
            timeout: 1000,
          }, res => {
            const chunks: Buffer[] = [];
            res.on("data", (c: Buffer) => chunks.push(c));
            res.on("end", () => {
              try {
                innerResolve(JSON.parse(Buffer.concat(chunks).toString()) as Record<string, unknown>);
              } catch (e) {
                innerReject(e);
              }
            });
          });
          req.on("error", innerReject);
          req.end();
        });
        if (predicate(status)) {
          resolve(status);
          return;
        }
      } catch {}

      if (Date.now() >= deadline) {
        reject(new Error("status predicate not met in time"));
        return;
      }
      setTimeout(tick, 200);
    };
    tick();
  });
}

function killProcess(pid: number): void {
  try { process.kill(pid, "SIGTERM"); } catch {}
}

function isProcessAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

/**
 * A port that is free *right now*, obtained the way the OS hands one out.
 *
 * Tests that need "nothing is listening here" must not name a port (9222 is
 * empty on some machines and taken on others), because a hard-coded port makes
 * the test's precondition depend on the host.
 */
function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.on("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const port = (probe.address() as net.AddressInfo).port;
      probe.close(() => resolve(port));
    });
  });
}

/**
 * Wait for the child to exit; the timeout is a guard, not a schedule.
 *
 * "Sleep 3s then look at a file" cannot tell "exited immediately" from "still
 * starting up on a cold runner", so it proves nothing about a daemon that is
 * supposed to terminate.
 */
function waitForExit(
  child: ChildProcess,
  timeoutMs: number,
): Promise<{ code: number | null; stderr: string }> {
  return new Promise((resolve, reject) => {
    let stderr = "";
    child.stderr?.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`daemon did not exit within ${timeoutMs}ms\n--- stderr ---\n${stderr}`));
    }, timeoutMs);
    child.on("exit", code => {
      clearTimeout(timer);
      resolve({ code, stderr });
    });
  });
}

// ---------------------------------------------------------------------------
// Test: Daemon with no Chrome — reproduces #136, #143
// ---------------------------------------------------------------------------

describe("daemon startup without Chrome", () => {
  beforeEach(() => {
    cleanupDaemonJson();
    cleanupManagedPortFile();
    cleanupDevToolsActivePortFile();
  });

  it("daemon exits with error when no CDP is available", async () => {
    // Spawn daemon with a port that nothing is listening on.
    // `--no-chrome` matters: the daemon can now find and launch a system Chrome
    // on every platform we support (#81). Without it, this spawn would start a
    // real browser on the "unused" port and then sit there serving it, instead
    // of exercising the no-CDP exit path.
    const unusedPort = 18012;
    const child = spawn(process.execPath, [TSX_CLI, DAEMON_ENTRY, "--no-chrome", "--cdp-port", String(unusedPort)], {
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });

    const exitCode = await new Promise<number | null>(resolve => {
      child.on("exit", resolve);
    });

    assert.notEqual(exitCode, 0, "daemon should exit with non-zero when no Chrome");
    assert.match(stderr, /Cannot connect to Chrome CDP/, "should report CDP connection failure");
    assert.equal(readDaemonJson(), null, "daemon.json should NOT be written on failure");
  });

  it("ensureDaemon flow fails within 5s when daemon cannot start (current bug)", async () => {
    // This reproduces what users see: CLI spawns daemon, daemon can't find Chrome, exits
    // CLI waits 5 seconds, never sees daemon.json, throws "Daemon did not start in time"
    // `--no-chrome` pins "cannot find Chrome" now that system discovery works on
    // win32 too (#81); otherwise this detached spawn would outlive the test.
    const unusedPort = 18012;
    const child = spawn(process.execPath, [TSX_CLI, DAEMON_ENTRY, "--no-chrome", "--cdp-port", String(unusedPort)], {
      detached: true,
      stdio: "ignore",
    });
    child.unref();

    // daemon should exit quickly — daemon.json should never appear
    await new Promise(r => setTimeout(r, 3000));
    assert.equal(readDaemonJson(), null, "daemon.json should not exist — daemon exited");
  });
});

// ---------------------------------------------------------------------------
// Test: waitForDaemonJson diagnostics (#43)
// ---------------------------------------------------------------------------

describe("waitForDaemonJson diagnostics", () => {
  beforeEach(() => {
    cleanupDaemonJson();
    cleanupDaemonLog();
  });

  afterEach(() => {
    cleanupDaemonJson();
    cleanupDaemonLog();
  });

  it("reports child state, output tails and daemon.log tail on startup failure", async () => {
    writeFileSync(DAEMON_LOG, "old line\nDAEMON-LOG-SENTINEL\n");
    // A tiny stub for "daemon died before writing daemon.json": no tsx
    // transform, no CDP, deterministic exit code and output markers.
    const child = spawn(process.execPath, [
      "-e",
      "process.stdout.write('STDOUT-SENTINEL\\n'); process.stderr.write('STDERR-SENTINEL\\n'); process.exit(7)",
    ], { stdio: ["ignore", "pipe", "pipe"] });
    const output = captureChildOutput(child);

    await assert.rejects(
      () => waitForDaemonJson(1500, { child, output }),
      (err: unknown) => {
        const message = (err as Error).message;
        assert.match(message, /daemon\.json not created in time/);
        assert.match(message, /child: exited \(pid=\d+, exitCode=7/);
        assert.match(message, /STDOUT-SENTINEL/);
        assert.match(message, /STDERR-SENTINEL/);
        assert.match(message, /DAEMON-LOG-SENTINEL/);
        return true;
      },
    );
  });

  it("reports a still-running child instead of claiming it exited", async () => {
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      stdio: "ignore",
    });
    try {
      await assert.rejects(
        () => waitForDaemonJson(600, { child }),
        /child: alive \(pid=\d+/,
      );
    } finally {
      child.kill("SIGKILL");
    }
  });

  /**
   * The daemon echoes its bearer token on stderr at startup, so the diagnostics
   * that exist to help debug a timeout are also a token leak into CI logs.
   * Sentinels are long and unique: a short one like "abc" would match ordinary
   * text and make the assertion pass (or fail) for the wrong reason.
   */
  it("redacts auth tokens from child output and daemon.log, keeping the line", () => {
    const authToken = "s3cr3t-token-value-9f2a";
    const queryToken = "s3cr3t-query-token-7d1e";
    const jsonToken = "s3cr3t-json-token-4c8b";
    const bearerToken = "s3cr3t-bearer-token-5e0c";
    writeFileSync(DAEMON_LOG, `[Daemon] Auth token: ${authToken}\nready\n`);
    const output: CapturedOutput = {
      stdout: `booting\n[Daemon] Auth token: ${authToken}\nlistening\n`,
      stderr: [
        `[Daemon] Auth token: ${authToken}`,
        `GET /status?token=${queryToken}`,
        `{"token": "${jsonToken}"}`,
        `Authorization: Bearer ${bearerToken}`,
      ].join("\n"),
    };

    const message = formatTimeoutDiagnostics(1500, { output });

    for (const secret of [authToken, queryToken, jsonToken, bearerToken]) {
      assert.ok(
        !message.includes(secret),
        `diagnostics must not leak "${secret}", got:\n${message}`,
      );
    }
    // The redaction must stay informative: the label survives, the value doesn't.
    assert.match(message, /\[Daemon\] Auth token: <redacted>/);
    assert.match(message, /token=<redacted>/);
    assert.match(message, /"token": "<redacted>"/);
    assert.match(message, /Authorization: <redacted>/);
    assert.match(message, /daemon\.log tail \(if present/, "missing daemon.log must not read as a failure");
  });
});

// ---------------------------------------------------------------------------
// Test: Daemon with fake Chrome — proves fix works
// ---------------------------------------------------------------------------

describe("daemon startup with CDP available", () => {
  let fakeCdp: http.Server | null = null;
  const cdpPort = 18011;
  let daemonPid: number | null = null;

  beforeEach(async () => {
    cleanupDaemonJson();
    cleanupManagedPortFile();
    fakeCdp = await startFakeCdpServer(cdpPort);
  });

  afterEach(async () => {
    if (daemonPid && isProcessAlive(daemonPid)) {
      killProcess(daemonPid);
      await new Promise(r => setTimeout(r, 500));
    }
    daemonPid = null;
    cleanupDaemonJson();
    cleanupDevToolsActivePortFile();
    if (fakeCdp) {
      await new Promise<void>(resolve => fakeCdp!.close(() => resolve()));
      fakeCdp = null;
    }
  });

  it("daemon starts successfully when CDP port is reachable", async () => {
    const child = spawn(process.execPath, [TSX_CLI, DAEMON_ENTRY, "--cdp-port", String(cdpPort), "--port", "18010"], {
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const output = captureChildOutput(child);
    child.unref();

    const info = await waitForDaemonJson(20000, { child, output });
    daemonPid = info.pid;

    assert.equal(typeof info.pid, "number");
    assert.equal(typeof info.token, "string");
    assert.ok(info.token.length > 0, "token should be generated");
    assert.ok(isProcessAlive(info.pid), "daemon process should be alive");
  });

  it("daemon writes correct host/port in daemon.json", async () => {
    const child = spawn(process.execPath, [TSX_CLI, DAEMON_ENTRY, "--cdp-port", String(cdpPort), "--host", "127.0.0.1", "--port", "18009"], {
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const output = captureChildOutput(child);
    child.unref();

    const info = await waitForDaemonJson(20000, { child, output });
    daemonPid = info.pid;

    assert.equal(info.host, "127.0.0.1");
    assert.equal(info.port, 18009);
  });

  it("daemon HTTP /status responds when CDP is connected", async () => {
    const child = spawn(process.execPath, [TSX_CLI, DAEMON_ENTRY, "--cdp-port", String(cdpPort), "--port", "18008"], {
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const output = captureChildOutput(child);
    child.unref();

    const info = await waitForDaemonJson(20000, { child, output });
    daemonPid = info.pid;

    // Wait a bit for CDP connection
    await new Promise(r => setTimeout(r, 1000));

    const status = await new Promise<Record<string, unknown>>((resolve, reject) => {
      const req = http.request({
        hostname: info.host,
        port: info.port,
        path: "/status",
        method: "GET",
        headers: { Authorization: `Bearer ${info.token}` },
        timeout: 3000,
      }, res => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString()));
          } catch (e) {
            reject(e);
          }
        });
      });
      req.on("error", reject);
      req.end();
    });

    assert.equal(status.running, true, "/status should report running");
  });

  it("daemon connects via DevToolsActivePort browser WebSocket when /json/version is unavailable", async () => {
    const wsPort = 18001;
    const daemonPort = 18000;
    const browserWs = await startFakeBrowserWebSocket(wsPort);
    writeFileSync(DEVTOOLS_ACTIVE_PORT_FILE, `${wsPort}\n/devtools/browser/fake\n`);

    try {
      const child = spawn(process.execPath, [TSX_CLI,
        DAEMON_ENTRY,
        "--cdp-port", String(wsPort),
        "--port", String(daemonPort),
        "--no-chrome",
      ], {
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
        env: {
          ...process.env,
          BB_BROWSER_DEVTOOLS_ACTIVE_PORT_FILE: DEVTOOLS_ACTIVE_PORT_FILE,
        },
      });
      const output = captureChildOutput(child);
      child.unref();

      const info = await waitForDaemonJson(20000, { child, output });
      daemonPid = info.pid;

      assert.equal((info as Record<string, unknown>).cdpWsUrl, `ws://127.0.0.1:${wsPort}/devtools/browser/fake`);
      const status = await waitForStatus(info.host, info.port, info.token, (s) => s.cdpConnected === true);
      assert.equal(status.cdpConnected, true);
    } finally {
      browserWs.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Test: CLI ensureDaemon should pass CDP info to daemon
// ---------------------------------------------------------------------------

describe("ensureDaemon passes CDP info to daemon", () => {
  let fakeCdp: http.Server | null = null;
  const cdpPort = 18007;

  beforeEach(async () => {
    cleanupDaemonJson();
    cleanupManagedPortFile();
    // Write managed port file pointing to our fake CDP
    mkdirSync(path.dirname(MANAGED_PORT_FILE), { recursive: true });
    writeFileSync(MANAGED_PORT_FILE, String(cdpPort));
    fakeCdp = await startFakeCdpServer(cdpPort);
  });

  afterEach(async () => {
    cleanupDaemonJson();
    cleanupManagedPortFile();
    // Kill any daemon we spawned
    const info = readDaemonJson();
    if (info && isProcessAlive(info.pid)) {
      killProcess(info.pid);
    }
    if (fakeCdp) {
      await new Promise<void>(resolve => fakeCdp!.close(() => resolve()));
      fakeCdp = null;
    }
  });

  it("daemon discovers CDP via managed port file", async () => {
    // Daemon should read ~/.bb-browser/browser/cdp-port and find our fake CDP.
    // `--no-chrome` matters: GitHub runners ship a real google-chrome, so
    // without it the daemon spends 15s trying to launch one (and dies on a
    // display-less runner) before it ever looks at the port file.
    const child = spawn(process.execPath, [TSX_CLI, DAEMON_ENTRY, "--port", "18006", "--no-chrome"], {
      detached: true,
      // Keep the child's output: waitForDaemonJson folds it into timeout
      // diagnostics for every call site, not just this one.
      stdio: ["ignore", "pipe", "pipe"],
    });
    const output = captureChildOutput(child);
    child.unref();

    const info = await waitForDaemonJson(20000, { child, output });
    assert.ok(isProcessAlive(info.pid), "daemon should be running");

    // Cleanup
    killProcess(info.pid);
  });
});

// ---------------------------------------------------------------------------
// Test: The core bug — daemon spawned without CDP info
// ---------------------------------------------------------------------------

describe("core bug: daemon spawned without --cdp-port fails silently (#136)", () => {
  beforeEach(() => {
    cleanupDaemonJson();
    cleanupManagedPortFile();
  });

  afterEach(() => {
    cleanupDaemonJson();
  });

  it("does not write daemon.json when the external CDP endpoint is unreachable", async () => {
    // The precondition is "no CDP anywhere", and the daemon itself would break
    // it: without --no-chrome it calls chrome.ensureBinary() → chrome.launch()
    // → waitForCdp(), which succeeds on any machine that has Chrome installed.
    // The old version spawned with no arguments and hard-coded 9222, so on a
    // dev machine it asserted "this host has no Chrome" and failed for a reason
    // unrelated to the bug. --no-chrome + a freshly freed port pins it.
    const cdpPort = await findFreePort();
    const child = spawn(process.execPath, [TSX_CLI, DAEMON_ENTRY, "--no-chrome", "--cdp-port", String(cdpPort)], {
      stdio: ["ignore", "pipe", "pipe"],
    });

    // Exiting is deterministic here: discoverCdpPort() throws and the entry
    // point calls process.exit(1) before the HTTP server (and therefore
    // daemon.json) exists.
    const { code, stderr } = await waitForExit(child, 30000);

    assert.notEqual(code, 0, `daemon must exit when no CDP is reachable, got code ${code}\n${stderr}`);
    assert.match(
      stderr,
      /Cannot connect to Chrome CDP/,
      `daemon should report the real reason, got:\n${stderr}`,
    );
    assert.equal(readDaemonJson(), null, "daemon.json must never appear for a daemon that cannot connect");
  });

  it("daemon with explicit --cdp-port pointing to fake CDP → starts successfully", async () => {
    // This proves the fix: if CLI passes --cdp-port to daemon, it works
    const cdpPort = 18005;
    const fakeCdp = await startFakeCdpServer(cdpPort);

    try {
      const child = spawn(process.execPath, [TSX_CLI, DAEMON_ENTRY, "--cdp-port", String(cdpPort), "--port", "18004"], {
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
      const output = captureChildOutput(child);
      child.unref();

      const info = await waitForDaemonJson(20000, { child, output });
      assert.ok(isProcessAlive(info.pid), "daemon should be running when given correct CDP port");
      killProcess(info.pid);
    } finally {
      await new Promise<void>(resolve => fakeCdp.close(() => resolve()));
    }
  });
});

// ---------------------------------------------------------------------------
// Test: 503 error includes diagnostics
// ---------------------------------------------------------------------------

describe("CDP 503 error includes diagnostics", () => {
  let daemonPid: number | null = null;

  afterEach(async () => {
    if (daemonPid && isProcessAlive(daemonPid)) {
      killProcess(daemonPid);
      await new Promise(r => setTimeout(r, 500));
    }
    daemonPid = null;
    cleanupDaemonJson();
  });

  it("503 response includes CDP target, reason, and hint — responds immediately not 30s", async () => {
    const cdpPort = 18003;
    const daemonPort = 18002;
    const fakeCdp = await startFakeCdpServer(cdpPort);

    try {
      const child = spawn(process.execPath, [TSX_CLI, DAEMON_ENTRY, "--cdp-port", String(cdpPort), "--port", String(daemonPort)], {
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
      const output = captureChildOutput(child);
      child.unref();

      const info = await waitForDaemonJson(20000, { child, output });
      daemonPid = info.pid;

      // Wait for daemon to try and fail CDP WebSocket
      await new Promise(r => setTimeout(r, 2000));

      const start = Date.now();
      const response = await new Promise<Record<string, unknown>>((resolve, reject) => {
        const req = http.request({
          hostname: info.host,
          port: info.port,
          path: "/command",
          method: "POST",
          headers: {
            Authorization: `Bearer ${info.token}`,
            "Content-Type": "application/json",
          },
          timeout: 10000,
        }, res => {
          const chunks: Buffer[] = [];
          res.on("data", (c: Buffer) => chunks.push(c));
          res.on("end", () => {
            try { resolve(JSON.parse(Buffer.concat(chunks).toString())); }
            catch (e) { reject(e); }
          });
        });
        req.on("error", reject);
        req.write(JSON.stringify({ id: "diag-test", action: "tab_list" }));
        req.end();
      });
      const elapsed = Date.now() - start;

      // Must not wait 30s
      assert.ok(elapsed < 10000, `should respond quickly, not wait 30s (took ${elapsed}ms)`);

      // Must have diagnostics (new protocol: error is {message, hint})
      assert.ok(response.error, "should have error");
      const err = response.error as { message: string; hint?: string };
      assert.match(err.message, /Chrome not connected/, "error should mention Chrome");
      assert.ok(typeof err.hint === "string", "should include hint");
    } finally {
      await new Promise<void>(resolve => fakeCdp.close(() => resolve()));
    }
  });
});

// ---------------------------------------------------------------------------
// Port conflict pre-check — detect orphaned daemon holding the port (#217)
// ---------------------------------------------------------------------------

describe("port conflict pre-check (#217 variant)", () => {
  it("isPortInUse returns false for a free port", async () => {
    // Pick a high port unlikely to be bound; listen(0) would give us a free one,
    // but isPortInUse must report false on something we know is free.
    const tester = net.createServer();
    const port: number = await new Promise((resolve, reject) => {
      tester.once("error", reject);
      tester.listen(0, "127.0.0.1", () => {
        const p = (tester.address() as net.AddressInfo).port;
        tester.close(() => resolve(p));
      });
    });
    // port is now free again
    assert.equal(await isPortInUse("127.0.0.1", port), false, "free port should report not in use");
  });

  it("isPortInUse returns true when port is held by an orphan (no daemon.json, no HTTP)", async () => {
    // A bare net server simulates an orphaned daemon: it holds the port but
    // writes no daemon.json and exposes no HTTP /status.
    const holder = net.createServer();
    const port: number = await new Promise((resolve, reject) => {
      holder.once("error", reject);
      holder.listen(0, "127.0.0.1", () => resolve((holder.address() as net.AddressInfo).port));
    });
    try {
      assert.equal(await isPortInUse("127.0.0.1", port), true, "held port should report in use");
    } finally {
      holder.close();
    }
  });

  it("isDaemonAnswered tells our own daemon apart from a foreign port holder", async () => {
    // A foreign holder (plain HTTP, 404) must not be mistaken for a daemon —
    // that is the Windows iphlpsvc case that should fall back, not fail.
    const foreign = http.createServer((_req, res) => { res.writeHead(404); res.end(); });
    const port: number = await new Promise((resolve, reject) => {
      foreign.once("error", reject);
      foreign.listen(0, "127.0.0.1", () => resolve((foreign.address() as net.AddressInfo).port));
    });
    try {
      assert.equal(await isDaemonAnswered("127.0.0.1", port), false, "404 holder is not a daemon");
    } finally {
      foreign.close();
    }

    // A 401 is only ours when the body matches — an unrelated 401 is not.
    const fake401 = http.createServer((_req, res) => {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "nope" }));
    });
    const port3: number = await new Promise((resolve, reject) => {
      fake401.once("error", reject);
      fake401.listen(0, "127.0.0.1", () => resolve((fake401.address() as net.AddressInfo).port));
    });
    try {
      assert.equal(await isDaemonAnswered("127.0.0.1", port3), false, "unrelated 401 is not a daemon");
    } finally {
      fake401.close();
    }

    const daemonish = http.createServer((_req, res) => {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "Unauthorized" }));
    });
    const port2: number = await new Promise((resolve, reject) => {
      daemonish.once("error", reject);
      daemonish.listen(0, "127.0.0.1", () => resolve((daemonish.address() as net.AddressInfo).port));
    });
    try {
      assert.equal(await isDaemonAnswered("127.0.0.1", port2), true, "401 with the daemon body owns the port");
    } finally {
      daemonish.close();
    }

    const tokenless = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ running: true, tabs: [] }));
    });
    const port4: number = await new Promise((resolve, reject) => {
      tokenless.once("error", reject);
      tokenless.listen(0, "127.0.0.1", () => resolve((tokenless.address() as net.AddressInfo).port));
    });
    try {
      assert.equal(await isDaemonAnswered("127.0.0.1", port4), true, "200 running:true is a tokenless daemon");
    } finally {
      tokenless.close();
    }
  });

  it("findPortOccupant reports occupant + kill hint instead of waiting 10s (#217)", async () => {
    const holder = net.createServer();
    const port: number = await new Promise((resolve, reject) => {
      holder.once("error", reject);
      holder.listen(0, "127.0.0.1", () => resolve((holder.address() as net.AddressInfo).port));
    });
    try {
      const occ = await findPortOccupant("127.0.0.1", port);
      assert.ok(occ, "should detect the occupant");
      // PID may or may not resolve depending on platform permissions; the
      // critical contract is the actionable kill hint so the user isn't stuck
      // with a generic "did not start in time".
      assert.ok(
        /Stop-Process|kill|lsof|netstat/.test(occ.killHint),
        `killHint should be actionable, got: ${occ.killHint}`,
      );
    } finally {
      holder.close();
    }
  });
});

// ---------------------------------------------------------------------------
// DevToolsActivePort default paths (no env override)
// ---------------------------------------------------------------------------

describe("default DevToolsActivePort locations", () => {
  /**
   * The win32 branch reads LOCALAPPDATA and filters out whatever comes back
   * non-absolute. Under turbo's strict env mode LOCALAPPDATA is not forwarded,
   * so the list collapsed to [] and this suite failed on every Windows box
   * while passing on Linux CI — the flake was in the ambient environment, not
   * in the code under test. Pin the input instead of inheriting it.
   */
  it("returns absolute paths for the current platform", async () => {
    const savedLocalAppData = process.env.LOCALAPPDATA;
    const savedOverride = process.env.BB_BROWSER_DEVTOOLS_ACTIVE_PORT_FILE;
    // The override short-circuits the whole function on its first line, so
    // leaving it set would test the override, not the default paths.
    delete process.env.BB_BROWSER_DEVTOOLS_ACTIVE_PORT_FILE;
    process.env.LOCALAPPDATA = path.join(os.tmpdir(), "bb-test-localappdata");
    try {
      const { defaultDevToolsActivePortFiles } = await import("../cdp-discovery.js");
      const files = defaultDevToolsActivePortFiles();
      assert.ok(files.length > 0, "must not be empty — the filter used to invert this and return []");
      for (const file of files) {
        assert.ok(path.isAbsolute(file), `expected an absolute path, got ${file}`);
        assert.ok(file.endsWith("DevToolsActivePort"), `unexpected file name: ${file}`);
      }
    } finally {
      if (savedLocalAppData === undefined) delete process.env.LOCALAPPDATA;
      else process.env.LOCALAPPDATA = savedLocalAppData;
      if (savedOverride !== undefined) process.env.BB_BROWSER_DEVTOOLS_ACTIVE_PORT_FILE = savedOverride;
    }
  });

  it("drops relative paths when LOCALAPPDATA is missing on win32", async (t) => {
    if (process.platform !== "win32") {
      t.skip("win32-only branch");
      return;
    }
    const savedLocalAppData = process.env.LOCALAPPDATA;
    const savedOverride = process.env.BB_BROWSER_DEVTOOLS_ACTIVE_PORT_FILE;
    delete process.env.LOCALAPPDATA;
    delete process.env.BB_BROWSER_DEVTOOLS_ACTIVE_PORT_FILE;
    try {
      const { defaultDevToolsActivePortFiles } = await import("../cdp-discovery.js");
      assert.deepEqual(defaultDevToolsActivePortFiles(), [], "no absolute paths exist without LOCALAPPDATA");
    } finally {
      if (savedLocalAppData !== undefined) process.env.LOCALAPPDATA = savedLocalAppData;
      if (savedOverride !== undefined) process.env.BB_BROWSER_DEVTOOLS_ACTIVE_PORT_FILE = savedOverride;
    }
  });
});
