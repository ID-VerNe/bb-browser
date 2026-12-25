/**
 * Regression tests for daemon credential hygiene:
 * - Daemon startup stderr must not print the daemon.json Bearer token.
 * - Daemon Hub mode must read Hub tokens from env fallbacks without --hub-token in argv.
 * - Streamer spawn log redaction must scrub --turn-user and --turn-cred values.
 */

import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import http2 from "node:http2";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { redactStreamerArgs } from "../hub-bridge.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DAEMON_ENTRY = path.resolve(__dirname, "../index.ts");
const TSX_CLI = path.resolve(__dirname, "../../../../node_modules/tsx/dist/cli.mjs");

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      server.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

function startFakeCdp(port: number): Promise<Server> {
  return new Promise((resolve, reject) => {
    const server = createServer((req, res) => {
      if (req.url === "/json/version" && req.method === "GET") {
        const body = JSON.stringify({
          Browser: "FakeChrome/0.0",
          webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/fake`,
        });
        res.writeHead(200, {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(body),
        });
        res.end(body);
      } else {
        res.writeHead(404);
        res.end();
      }
    });
    server.on("error", reject);
    server.listen(port, "127.0.0.1", () => resolve(server));
  });
}

async function waitForDaemonJson(daemonJsonPath: string, timeoutMs = 30_000): Promise<{ token: string; port: number; host: string }> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const raw = await readFile(daemonJsonPath, "utf8");
      return JSON.parse(raw) as { token: string; port: number; host: string };
    } catch {
      await new Promise((r) => setTimeout(r, 150));
    }
  }
  throw new Error(`daemon.json not created in time at ${daemonJsonPath}`);
}

async function waitForStderrMatch(getStderr: () => string, pattern: RegExp, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pattern.test(getStderr())) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Expected stderr to match ${pattern}, got:\n${getStderr()}`);
}

describe("redactStreamerArgs", () => {
  it("redacts --turn-user and --turn-cred values while preserving non-secret flags", () => {
    const args = [
      "--api-only",
      "--port",
      "3334",
      "--turn-url",
      "turn:relay.example.com:3478",
      "--turn-user",
      "1799999999:bbviewer",
      "--turn-cred",
      "s3cr3tTurnCredValue==",
    ];

    const redacted = redactStreamerArgs(args);

    assert.deepEqual(redacted, [
      "--api-only",
      "--port",
      "3334",
      "--turn-url",
      "turn:relay.example.com:3478",
      "--turn-user",
      "<redacted>",
      "--turn-cred",
      "<redacted>",
    ]);
    assert.ok(!redacted.join(" ").includes("1799999999:bbviewer"));
    assert.ok(!redacted.join(" ").includes("s3cr3tTurnCredValue=="));
  });

  it("redacts --turn-user= and --turn-cred= inline forms and handles trailing flags safely", () => {
    const redacted = redactStreamerArgs([
      "--turn-user=inline-user-secret",
      "--turn-cred=inline-cred-secret",
      "--turn-cred",
    ]);

    assert.deepEqual(redacted, [
      "--turn-user=<redacted>",
      "--turn-cred=<redacted>",
      "--turn-cred",
    ]);
    assert.ok(!redacted.join(" ").includes("inline-user-secret"));
    assert.ok(!redacted.join(" ").includes("inline-cred-secret"));
  });
});

describe("daemon credential hygiene", () => {
  let child: ChildProcess | null = null;
  let fakeCdp: Server | null = null;
  let fakeHub: http2.Http2Server | null = null;
  const hubSessions = new Set<http2.ServerHttp2Session>();
  let tempHome: string | null = null;

  afterEach(async () => {
    if (child) {
      const pid = child.pid;
      child.stdout?.destroy();
      child.stderr?.destroy();
      if (pid) {
        try {
          process.kill(-pid, "SIGKILL");
        } catch {
          try { child.kill("SIGKILL"); } catch {}
        }
      }
      child = null;
      await new Promise((r) => setTimeout(r, 150));
    }

    if (fakeCdp) {
      fakeCdp.closeAllConnections();
      await new Promise<void>((resolve) => fakeCdp!.close(() => resolve()));
      fakeCdp = null;
    }
    if (fakeHub) {
      for (const session of hubSessions) {
        session.destroy();
      }
      hubSessions.clear();
      await new Promise<void>((resolve) => fakeHub!.close(() => resolve()));
      fakeHub = null;
    }
    if (tempHome) {
      rmSync(tempHome, { recursive: true, force: true });
      tempHome = null;
    }
  });

  it("does not print the daemon.json Bearer token to stderr or stdout on startup", async () => {
    tempHome = mkdtempSync(path.join(os.tmpdir(), "bb-cred-hygiene-"));
    const daemonPort = await getFreePort();
    const cdpPort = await getFreePort();
    fakeCdp = await startFakeCdp(cdpPort);

    let stdout = "";
    let stderr = "";
    child = spawn(
      process.execPath,
      [
        TSX_CLI,
        DAEMON_ENTRY,
        "--host",
        "127.0.0.1",
        "--port",
        String(daemonPort),
        "--cdp-port",
        String(cdpPort),
        "--no-chrome",
      ],
      {
        detached: true,
        stdio: "pipe",
        env: {
          ...process.env,
          BB_BROWSER_HOME: tempHome,
          BB_BROWSER_NO_CHROME: "1",
        },
      },
    );
    child.stdout?.on("data", (chunk: Buffer) => { stdout += chunk.toString(); });
    child.stderr?.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });

    const daemonJson = await waitForDaemonJson(path.join(tempHome, "daemon.json"));
    assert.ok(daemonJson.token.length >= 16, "daemon.json should contain a generated bearer token");

    await waitForStderrMatch(() => stderr, /\[Daemon\] HTTP server listening on/);

    assert.ok(
      !stderr.includes(daemonJson.token),
      `daemon stderr must not contain bearer token, got:\n${stderr}`,
    );
    assert.ok(
      !stdout.includes(daemonJson.token),
      `daemon stdout must not contain bearer token, got:\n${stdout}`,
    );

    // Verify the token from daemon.json still authenticates /status
    const statusRes = await fetch(`http://${daemonJson.host}:${daemonJson.port}/status`, {
      headers: { Authorization: `Bearer ${daemonJson.token}` },
    });
    assert.equal(statusRes.status, 200);
  });

  it("reads BB_BROWSER_HUB_TOKEN from environment without requiring --hub-token in argv", async () => {
    tempHome = mkdtempSync(path.join(os.tmpdir(), "bb-cred-hub-env-"));
    const daemonPort = await getFreePort();
    const cdpPort = await getFreePort();
    const hubPort = await getFreePort();
    const hubSecret = "hub-env-secret-token-9d4e2f1a";

    fakeCdp = await startFakeCdp(cdpPort);

    let observedAuthHeader: string | undefined;
    const authObserved = new Promise<void>((resolve) => {
      fakeHub = http2.createServer();
      fakeHub.on("session", (session) => {
        hubSessions.add(session);
        session.on("close", () => hubSessions.delete(session));
      });
      fakeHub.on("stream", (stream, headers) => {
        const auth = headers.authorization;
        if (typeof auth === "string") {
          observedAuthHeader = auth;
          resolve();
        }
        stream.respond({ ":status": 401 });
        stream.end();
      });
    });
    await new Promise<void>((resolve, reject) => {
      fakeHub!.once("error", reject);
      fakeHub!.listen(hubPort, "127.0.0.1", () => resolve());
    });

    let stderr = "";
    child = spawn(
      process.execPath,
      [
        TSX_CLI,
        DAEMON_ENTRY,
        "--host",
        "127.0.0.1",
        "--port",
        String(daemonPort),
        "--cdp-port",
        String(cdpPort),
        "--no-chrome",
        "--hub",
        `http://127.0.0.1:${hubPort}`,
      ],
      {
        detached: true,
        stdio: "pipe",
        env: {
          ...process.env,
          BB_BROWSER_HOME: tempHome,
          BB_BROWSER_NO_CHROME: "1",
          BB_BROWSER_HUB_TOKEN: hubSecret,
        },
      },
    );
    child.stderr?.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });

    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        authObserved,
        new Promise<never>((_, reject) => {
          timeoutId = setTimeout(
            () => reject(new Error(`Timed out waiting for Hub Authorization header.\nstderr:\n${stderr}`)),
            15_000,
          );
        }),
      ]);
    } finally {
      if (timeoutId) clearTimeout(timeoutId);
    }

    assert.equal(observedAuthHeader, `Bearer ${hubSecret}`);
    assert.ok(!stderr.includes(hubSecret), "daemon stderr must not leak hub token");
  });
});
