/**
 * Hardening tests for CdpConnection.browserCommand() and attachAndEnableNow():
 * - Immediate rejection when socket is missing or not WebSocket.OPEN
 * - Per-command timeout budget with zero leaked entries in `this.pending`
 * - Synchronous `socket.send()` error cleanup in `this.pending`
 * - Stale WebSocket replies ignored in `handleCommandResponse()`
 * - Stalled `Target.attachToTarget` times out and clears `this.attaching` so retry succeeds
 * - `attachAndEnableNow()` no longer issues unused `Browser.getVersion`
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createRequire } from "node:module";
import WebSocket from "ws";
import { CdpConnection } from "../cdp-connection.js";
import { TabStateManager } from "../tab-state.js";

const { WebSocketServer } = createRequire(import.meta.url)("ws") as any;

const TARGET_ID = "target-hardening";

interface FakeCdp {
  port: number;
  attachCount: number;
  holdMethods: Set<string>;
  received: Array<{ id?: number; method?: string; params?: Record<string, unknown>; sessionId?: string }>;
  close(): Promise<void>;
}

async function startFakeCdp(): Promise<FakeCdp> {
  const sockets = new Set<any>();
  const holdMethods = new Set<string>();
  const received: FakeCdp["received"] = [];

  const httpServer = createServer((req, res) => {
    if (req.url === "/json/version") {
      res.writeHead(200, { "Content-Type": "application/json", Connection: "close" });
      res.end(
        JSON.stringify({
          Browser: "FakeChrome/0.0",
          webSocketDebuggerUrl: `ws://127.0.0.1:${state.port}/devtools/browser/fake`,
        }),
      );
      return;
    }
    res.writeHead(404).end();
  });
  const wss = new WebSocketServer({ server: httpServer });

  const state: FakeCdp = {
    port: 0,
    attachCount: 0,
    holdMethods,
    received,
    async close() {
      for (const socket of sockets) socket.terminate();
      sockets.clear();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    },
  };

  wss.on("connection", (socket: any) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    socket.on("message", (raw: any) => {
      const message = JSON.parse(String(raw));
      received.push(message);
      if (holdMethods.has(message.method)) return;
      const reply = (result: Record<string, unknown>): void => {
        socket.send(JSON.stringify({ id: message.id, sessionId: message.sessionId, result }));
      };
      switch (message.method) {
        case "Target.getTargets":
          reply({ targetInfos: [] });
          break;
        case "Target.attachToTarget":
          state.attachCount += 1;
          reply({ sessionId: `session-${message.params?.targetId ?? TARGET_ID}-${state.attachCount}` });
          break;
        default:
          reply({});
          break;
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    httpServer.on("error", reject);
    httpServer.listen(0, "127.0.0.1", () => resolve());
  });
  state.port = (httpServer.address() as AddressInfo).port;
  return state;
}

describe("CdpConnection.browserCommand() hardening", () => {
  it("rejects immediately when disconnected or socket is not WebSocket.OPEN", async () => {
    const cdp = new CdpConnection("127.0.0.1", 1, new TabStateManager(), undefined, {
      autoReconnect: false,
      commandTimeoutMs: 500,
    });

    await assert.rejects(
      () => cdp.browserCommand("Target.getTargets"),
      /CDP connection closed/,
    );
    assert.equal(cdp.inFlightCommands, 0);

    // Simulate a socket in CLOSING state
    (cdp as any).socket = { readyState: WebSocket.CLOSING, send() { throw new Error("should not send"); } };
    await assert.rejects(
      () => cdp.browserCommand("Target.getTargets"),
      /CDP connection closed/,
    );
    assert.equal(cdp.inFlightCommands, 0);
  });

  it("rejects after the timeout budget and leaves inFlightCommands === 0", async () => {
    const fake = await startFakeCdp();
    const cdp = new CdpConnection("127.0.0.1", fake.port, new TabStateManager(), undefined, {
      autoReconnect: false,
      commandTimeoutMs: 80,
    });
    try {
      await cdp.connect();
      fake.holdMethods.add("Target.getTargets");

      const started = Date.now();
      await assert.rejects(
        () => cdp.browserCommand("Target.getTargets"),
        /Target\.getTargets: timed out after 80ms/,
      );
      assert.ok(Date.now() - started < 1000, "command should settle promptly at timeout budget");
      assert.equal(cdp.inFlightCommands, 0, "this.pending must have zero leaked entries after timeout");
    } finally {
      cdp.disconnect();
      await fake.close();
    }
  });

  it("cleans up this.pending on synchronous socket.send() failure", async () => {
    const cdp = new CdpConnection("127.0.0.1", 1, new TabStateManager(), undefined, {
      autoReconnect: false,
      commandTimeoutMs: 500,
    });
    (cdp as any).socket = {
      readyState: WebSocket.OPEN,
      send() {
        throw new Error("sync send boom");
      },
    };

    await assert.rejects(
      () => cdp.browserCommand("Target.getTargets"),
      /sync send boom/,
    );
    assert.equal(cdp.inFlightCommands, 0, "this.pending must be cleaned up on synchronous send error");
  });

  it("ignores stale command replies from a replaced WebSocket instance", async () => {
    const cdp = new CdpConnection("127.0.0.1", 1, new TabStateManager(), undefined, {
      autoReconnect: false,
      commandTimeoutMs: 200,
    });
    const currentSocket = {
      readyState: WebSocket.OPEN,
      send() {},
    } as unknown as WebSocket;
    const staleSocket = {
      readyState: WebSocket.OPEN,
      send() {},
    } as unknown as WebSocket;
    (cdp as any).socket = currentSocket;

    const promise = cdp.browserCommand<{ ok: boolean }>("Target.getTargets");
    assert.equal(cdp.inFlightCommands, 1);

    // Reply arriving on a stale socket must be ignored
    (cdp as any).handleCommandResponse(staleSocket, { id: 1, result: { ok: false } });
    assert.equal(cdp.inFlightCommands, 1, "stale socket reply must not settle active command");

    // Reply arriving on the active socket settles the command
    (cdp as any).handleCommandResponse(currentSocket, { id: 1, result: { ok: true } });
    const result = await promise;
    assert.deepEqual(result, { ok: true });
    assert.equal(cdp.inFlightCommands, 0);
  });

  it("clears this.attaching on stalled Target.attachToTarget so subsequent attachAndEnable() succeeds, and omits Browser.getVersion", async () => {
    const fake = await startFakeCdp();
    const cdp = new CdpConnection("127.0.0.1", fake.port, new TabStateManager(), undefined, {
      autoReconnect: false,
      commandTimeoutMs: 80,
    });
    try {
      await cdp.connect();
      fake.holdMethods.add("Target.attachToTarget");

      await assert.rejects(
        () => cdp.attachAndEnable(TARGET_ID),
        /Target\.attachToTarget: timed out after 80ms/,
      );
      assert.equal(cdp.inFlightCommands, 0, "pending attach command must be cleaned up");
      assert.equal((cdp as any).attaching.size, 0, "this.attaching must be cleared on failure");

      // Unblock Target.attachToTarget and retry
      fake.holdMethods.delete("Target.attachToTarget");
      const sessionId = await cdp.attachAndEnable(TARGET_ID);
      assert.match(sessionId, /^session-target-hardening-/);
      assert.equal(cdp.inFlightCommands, 0);

      // Verify unused Browser.getVersion was never sent
      const versionCalls = fake.received.filter((m) => m.method === "Browser.getVersion");
      assert.equal(versionCalls.length, 0, "attachAndEnableNow() must not send unused Browser.getVersion");
    } finally {
      cdp.disconnect();
      await fake.close();
    }
  });
});
