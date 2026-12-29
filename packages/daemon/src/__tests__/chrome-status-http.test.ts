import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { request } from "node:http";

import { HttpServer } from "../http-server.js";
import type { CdpConnection } from "../cdp-connection.js";
import type { ManagedChromeStatus } from "../chrome-supervisor.js";

function readJson(res: { on: (event: string, listener: (chunk?: Buffer) => void) => void }): Promise<any> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    res.on("data", (chunk?: Buffer) => chunks.push(chunk ?? Buffer.alloc(0)));
    res.on("end", () => resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))));
    res.on("error", reject);
  });
}

async function getJson(port: number, path: string): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, method: "GET", path }, async (res) => {
      try {
        const body = await readJson(res);
        resolve({ status: res.statusCode ?? 0, body });
      } catch (error) {
        reject(error);
      }
    });
    req.on("error", reject);
    req.end();
  });
}

async function postJson(port: number, payload: unknown): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(payload);
    const req = request(
      {
        host: "127.0.0.1",
        port,
        method: "POST",
        path: "/command",
        headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data) },
      },
      async (res) => {
        try {
          const body = await readJson(res);
          resolve({ status: res.statusCode ?? 0, body });
        } catch (error) {
          reject(error);
        }
      },
    );
    req.on("error", reject);
    req.end(data);
  });
}

describe("Chrome recovery HTTP diagnostics", () => {
  it("exposes managed restart state in /status and 503 errors", async () => {
    const chrome: ManagedChromeStatus = {
      managed: true,
      ownership: "child",
      state: "backoff",
      launchAttempts: 2,
      restartAttempts: 1,
      consecutiveCdpFailures: 0,
      lastError: "ECONNREFUSED",
      lastExit: { code: 0, signal: null, at: "2026-12-24T00:00:00.000Z" },
      nextAttemptAt: 1_766_500_000_000,
      userDataDir: "C:\\Users\\test\\.bb-browser\\browser\\user-data",
      binaryPath: "C:\\chrome\\chrome.exe",
      launchCommand: '& "C:\\chrome\\chrome.exe" --remote-debugging-port=9222',
    };

    const cdp = {
      connected: false,
      waitForCommandWindow: async () => {
        throw new Error("CDP unavailable");
      },
      describeUnavailable: () => ({
        context: "127.0.0.1:9222",
        hint: "Managed Chrome exited; daemon is restarting it.",
        connectionState: "lost",
        chromeState: "backoff",
        launchCommand: chrome.launchCommand,
      }),
      tabManager: { allTabs: () => [], currentSeq: () => 0 },
    } as unknown as CdpConnection;

    const server = new HttpServer({
      host: "127.0.0.1",
      port: 0,
      cdp,
      portFallback: false,
      chromeStatus: () => chrome,
    });
    await server.start();
    const port = server.boundPort;

    try {
      const status = await getJson(port, "/status");
      assert.equal(status.status, 200);
      assert.equal(status.body.chrome.state, "backoff");
      assert.equal(status.body.chrome.restartAttempts, 1);
      assert.match(status.body.chrome.launchCommand, /--remote-debugging-port=9222/);

      const command = await postJson(port, { method: "tab_list" });
      assert.equal(command.status, 503);
      assert.equal(command.body.error.connectionState, "lost");
      assert.equal(command.body.error.chromeState, "backoff");
      assert.equal(command.body.error.launchCommand, chrome.launchCommand);
      assert.match(command.body.error.message, /Managed Chrome exited/);
    } finally {
      await server.stop();
    }
  });

  it("exposes allowedDomains and contentBoundaries boolean without leaking contentBoundaryNonce in /status", async () => {
    const cdp = {
      connected: true,
      tabManager: { allTabs: () => [], currentSeq: () => 0 },
    } as unknown as CdpConnection;

    const serverWithPolicy = new HttpServer({
      host: "127.0.0.1",
      port: 0,
      cdp,
      portFallback: false,
      allowedDomains: ["example.com", "*.github.com"],
      contentBoundaryNonce: "super-secret-boundary-nonce",
    });
    await serverWithPolicy.start();

    const serverDefault = new HttpServer({
      host: "127.0.0.1",
      port: 0,
      cdp,
      portFallback: false,
    });
    await serverDefault.start();

    try {
      const policyStatus = await getJson(serverWithPolicy.boundPort, "/status");
      assert.equal(policyStatus.status, 200);
      assert.deepEqual(policyStatus.body.allowedDomains, ["example.com", "*.github.com"]);
      assert.equal(policyStatus.body.contentBoundaries, true);
      assert.equal("contentBoundaryNonce" in policyStatus.body, false);
      assert.equal(JSON.stringify(policyStatus.body).includes("super-secret-boundary-nonce"), false);

      const defaultStatus = await getJson(serverDefault.boundPort, "/status");
      assert.equal(defaultStatus.status, 200);
      assert.deepEqual(defaultStatus.body.allowedDomains, []);
      assert.equal(defaultStatus.body.contentBoundaries, false);
    } finally {
      await serverWithPolicy.stop();
      await serverDefault.stop();
    }
  });
});
