import { after, before, beforeEach, afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawn } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";

const home = mkdtempSync(path.join(os.tmpdir(), "bb-browser-stop-eperm-"));
const savedCdpUrl = process.env.BB_BROWSER_CDP_URL;
const savedNoChrome = process.env.BB_BROWSER_NO_CHROME;
process.env.BB_BROWSER_HOME = home;
const daemonJson = path.join(home, "daemon.json");

let server: http.Server | null = null;
let cdpServer: http.Server | null = null;
let cdpPort = 0;
let dummyPid = 0;
let protocolVersion = 0;
let manager: typeof import("../daemon-manager.js") | null = null;
let shutdownCommand:
  | typeof import("../commands/daemon.js").shutdownCommand
  | null = null;

const originalExitCode = process.exitCode;

function writeDaemonRecord(): void {
  const address = server?.address();
  const daemonPort =
    typeof address === "object" && address ? address.port : 0;
  writeFileSync(
    daemonJson,
    JSON.stringify({
      pid: dummyPid,
      host: "127.0.0.1",
      port: daemonPort,
      token: "test-token",
      cdpPort,
      cdpHost: "127.0.0.1",
    }),
  );
}

/** Mock process.kill so SIGKILL throws `code`; other signals pass through. */
function mockSigkillError(code: string): () => void {
  const originalKill = process.kill;
  process.kill = ((pid: number, signal?: NodeJS.Signals | number) => {
    if (signal === "SIGKILL") {
      const error = new Error(`kill ${code}: ${pid}`) as NodeJS.ErrnoException;
      error.code = code;
      throw error;
    }
    return originalKill(pid, signal);
  }) as unknown as typeof process.kill;
  return () => {
    process.kill = originalKill;
  };
}

async function captureOutput(
  fn: () => Promise<void>,
): Promise<{ logs: string[]; errors: string[] }> {
  const logs: string[] = [];
  const errors: string[] = [];
  const originalLog = console.log;
  const originalError = console.error;
  console.log = (...args: unknown[]) => {
    logs.push(args.map((arg) => String(arg)).join(" "));
  };
  console.error = (...args: unknown[]) => {
    errors.push(args.map((arg) => String(arg)).join(" "));
  };
  try {
    await fn();
  } finally {
    console.log = originalLog;
    console.error = originalError;
  }
  return { logs, errors };
}

beforeEach(() => {
  process.exitCode = undefined;
});

afterEach(() => {
  process.exitCode = originalExitCode;
});

function listen(server: http.Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        reject(new Error("expected a TCP address"));
        return;
      }
      resolve(address.port);
    });
  });
}

before(async () => {
  const shared = await import("@bb-browser/shared");
  protocolVersion = shared.PROTOCOL_VERSION;

  const dummy = spawn(process.execPath, ["-e", "setTimeout(() => process.exit(0), 60000)"], {
    stdio: "ignore",
    windowsHide: true,
  });
  if (!dummy.pid) throw new Error("failed to start dummy daemon process");
  dummyPid = dummy.pid;
  dummy.unref();

  cdpServer = http.createServer((req, res) => {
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
  cdpPort = await listen(cdpServer);
  process.env.BB_BROWSER_CDP_URL = `http://127.0.0.1:${cdpPort}`;
  process.env.BB_BROWSER_NO_CHROME = "1";

  server = http.createServer((req, res) => {
    if (req.method === "POST" && req.url === "/shutdown") {
      // Intentionally leave daemon.json in place: the forced-kill fallback is
      // reached after the shutdown wait.
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end("{}");
      return;
    }
    if (req.method === "GET" && req.url === "/status") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        running: true,
        protocolVersion,
        version: "2026.1201.1",
        cdpConnected: true,
      }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  const port = await listen(server);

  writeFileSync(
    daemonJson,
    JSON.stringify({
      pid: dummyPid,
      host: "127.0.0.1",
      port,
      token: "test-token",
      cdpPort,
      cdpHost: "127.0.0.1",
    }),
  );

  manager = await import("../daemon-manager.js");
  const daemonCommands = await import("../commands/daemon.js");
  shutdownCommand = daemonCommands.shutdownCommand;
});

after(async () => {
  if (server) {
    await new Promise<void>((resolve) => server?.close(() => resolve()));
  }
  if (cdpServer) {
    await new Promise<void>((resolve) => cdpServer?.close(() => resolve()));
  }
  try {
    process.kill(dummyPid, "SIGKILL");
  } catch {}
  try {
    rmSync(home, { recursive: true, force: true });
  } catch {}
  if (savedCdpUrl === undefined) delete process.env.BB_BROWSER_CDP_URL;
  else process.env.BB_BROWSER_CDP_URL = savedCdpUrl;
  if (savedNoChrome === undefined) delete process.env.BB_BROWSER_NO_CHROME;
  else process.env.BB_BROWSER_NO_CHROME = savedNoChrome;
});

describe("stopDaemon permission failure (#206)", () => {
  it("keeps daemon.json and reports the force-kill error when SIGKILL is denied", async () => {
    assert.ok(manager);
    const originalKill = process.kill;
    process.kill = ((pid: number, signal?: NodeJS.Signals | number) => {
      if (signal === "SIGKILL") {
        const error = new Error(`kill EPERM: ${pid}`) as NodeJS.ErrnoException;
        error.code = "EPERM";
        throw error;
      }
      return originalKill(pid, signal);
    }) as unknown as typeof process.kill;

    const errors: string[] = [];
    const originalConsoleError = console.error;
    console.error = (...args: unknown[]) => {
      errors.push(args.map((arg) => String(arg)).join(" "));
    };

    let result: boolean;
    try {
      result = await manager.stopDaemon();
    } finally {
      process.kill = originalKill;
      console.error = originalConsoleError;
    }

    assert.equal(result, false);
    assert.ok(existsSync(daemonJson), "the daemon record must survive a denied force kill");
    const output = errors.join("\n");
    assert.match(output, /failed to force-stop daemon PID/);
    assert.match(output, /EPERM/);
    assert.match(output, /daemon\.json/);
  });

  it("aborts respawn instead of reporting an orphan daemon when force stop is denied", async () => {
    const currentManager = manager;
    assert.ok(currentManager);
    currentManager.resetDaemonCacheForTests();
    const address = server?.address();
    const daemonPort = typeof address === "object" && address ? address.port : 0;
    writeFileSync(daemonJson, JSON.stringify({
      pid: dummyPid,
      host: "127.0.0.1",
      port: daemonPort,
      token: "test-token",
      cdpPort,
      cdpHost: "127.0.0.1",
    }));

    const originalKill = process.kill;
    process.kill = ((pid: number, signal?: NodeJS.Signals | number) => {
      if (signal === "SIGKILL") {
        const error = new Error(`kill EPERM: ${pid}`) as NodeJS.ErrnoException;
        error.code = "EPERM";
        throw error;
      }
      return originalKill(pid, signal);
    }) as unknown as typeof process.kill;

    try {
      await assert.rejects(
        () => currentManager.ensureDaemon(),
        /failed to stop daemon PID/,
      );
    } finally {
      process.kill = originalKill;
    }

    assert.ok(
      existsSync(daemonJson),
      "ensureDaemon must not delete the record after a denied force kill",
    );
  });

  it("treats ESRCH from SIGKILL as a clean stop and removes the record (#216)", async () => {
    assert.ok(manager);
    manager.resetDaemonCacheForTests();
    writeDaemonRecord();

    const restoreKill = mockSigkillError("ESRCH");
    const errors: string[] = [];
    const originalConsoleError = console.error;
    console.error = (...args: unknown[]) => {
      errors.push(args.map((arg) => String(arg)).join(" "));
    };

    let result: boolean;
    try {
      result = await manager.stopDaemon({ gracefulTimeoutMs: 20 });
    } finally {
      restoreKill();
      console.error = originalConsoleError;
    }

    assert.equal(result, true);
    assert.ok(!existsSync(daemonJson), "ESRCH means the process already exited");
    assert.ok(
      !errors.some((line) => /failed to force-stop/i.test(line)),
      "an ESRCH race must not be reported as a force-kill failure",
    );
  });

  it("sets exit code 1 in text mode when force-kill fails and the record remains", async () => {
    const shutdown = shutdownCommand;
    assert.ok(shutdown);
    assert.ok(manager);
    manager.resetDaemonCacheForTests();
    writeDaemonRecord();

    const restoreKill = mockSigkillError("EPERM");
    const { logs, errors } = await captureOutput(async () => {
      try {
        await shutdown({ json: false }, { gracefulTimeoutMs: 20 });
      } finally {
        restoreKill();
      }
    });

    assert.equal(process.exitCode, 1);
    assert.ok(existsSync(daemonJson), "the record must survive the failure");
    const all = [...logs, ...errors].join("\n");
    assert.match(all, /停止守护进程失败|Daemon stop failed/);
    assert.match(errors.join("\n"), /EPERM/);
    assert.match(errors.join("\n"), /failed to force-stop daemon PID/);
  });

  it("sets exit code 1 and emits stopped:false with diagnostics in --json mode", async () => {
    const shutdown = shutdownCommand;
    assert.ok(shutdown);
    assert.ok(manager);
    manager.resetDaemonCacheForTests();
    writeDaemonRecord();

    const restoreKill = mockSigkillError("EPERM");
    const { logs } = await captureOutput(async () => {
      try {
        await shutdown({ json: true }, { gracefulTimeoutMs: 20 });
      } finally {
        restoreKill();
      }
    });

    assert.equal(process.exitCode, 1);
    assert.ok(existsSync(daemonJson));

    const payload = JSON.parse(logs[logs.length - 1]) as Record<string, unknown>;
    assert.equal(payload.stopped, false);
    assert.equal(payload.reason, "force-kill-failed");
    assert.equal(payload.errorCode, "EPERM");
    assert.equal(payload.pid, dummyPid);
    assert.ok(typeof payload.message === "string");
  });

  it("keeps exit code 0 and the original text when no daemon record exists", async () => {
    const shutdown = shutdownCommand;
    assert.ok(shutdown);
    assert.ok(manager);
    manager.resetDaemonCacheForTests();
    try {
      unlinkSync(daemonJson);
    } catch {}

    const { logs } = await captureOutput(() =>
      shutdown({ json: false }, { gracefulTimeoutMs: 20 }),
    );

    assert.notEqual(process.exitCode, 1);
    assert.match(logs.join("\n"), /守护进程未在运行|Daemon was not running/);
  });

  it("emits the historical {stopped:false} JSON and exits 0 with no record", async () => {
    const shutdown = shutdownCommand;
    assert.ok(shutdown);
    assert.ok(manager);
    manager.resetDaemonCacheForTests();
    try {
      unlinkSync(daemonJson);
    } catch {}

    const { logs } = await captureOutput(() =>
      shutdown({ json: true }, { gracefulTimeoutMs: 20 }),
    );

    assert.notEqual(process.exitCode, 1);
    assert.equal(logs[logs.length - 1].trim(), JSON.stringify({ stopped: false }));
  });
});
