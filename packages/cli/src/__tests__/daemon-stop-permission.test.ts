import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const home = mkdtempSync(path.join(os.tmpdir(), "bb-browser-stop-eperm-"));
process.env.BB_BROWSER_HOME = home;
const daemonJson = path.join(home, "daemon.json");

let server: http.Server | null = null;
let dummyPid = 0;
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
  const dummy = spawn(process.execPath, ["-e", "setTimeout(() => process.exit(0), 60000)"], {
    stdio: "ignore",
    windowsHide: true,
  });
  if (!dummy.pid) throw new Error("failed to start dummy daemon process");
  dummyPid = dummy.pid;
  dummy.unref();

  server = http.createServer((req, res) => {
    if (req.method === "POST" && req.url === "/shutdown") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end("{}");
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
    }),
  );

  manager = await import("../daemon-manager.js");
});

after(async () => {
  if (server) {
    await new Promise<void>((resolve) => server?.close(() => resolve()));
  }
  try {
    process.kill(dummyPid, "SIGKILL");
  } catch {}
  try {
    rmSync(home, { recursive: true, force: true });
  } catch {}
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
});
