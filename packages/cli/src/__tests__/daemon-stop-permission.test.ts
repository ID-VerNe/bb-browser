import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
});
