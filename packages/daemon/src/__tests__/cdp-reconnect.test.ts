/**
 * CDP auto-reconnect (upstream #180).
 *
 * A Chrome restart used to turn every command into
 * "503 CDP WebSocket closed unexpectedly" until the daemon was restarted by
 * hand: nothing outside the boot path ever called connect() again, and
 * waitUntilReady() rejected immediately because the close had already set
 * lastError.
 *
 * These tests drive a fake browser endpoint over real sockets, so the
 * interesting parts (close handling, backoff scheduling, waiter semantics, tab
 * reconciliation) are exercised end to end without a browser.
 */

import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { createRequire } from "node:module";
import { CdpConnection, nextReconnectDelay } from "../cdp-connection.js";
import { TabStateManager } from "../tab-state.js";

// `ws` ships without types in this package's devDeps.
const { WebSocketServer } = createRequire(import.meta.url)("ws") as any;

type TargetInfo = { targetId: string; type: string; title: string; url: string };

interface FakeCdp {
  port: number;
  /** Replace the target list the fake browser reports. */
  setTargets(targets: TargetInfo[]): void;
  /** Drop every live socket, as a Chrome exit would. */
  killSockets(): void;
  /** Stop listening and drop sockets. */
  close(): Promise<void>;
}

async function startFakeCdp(port: number, targets: TargetInfo[]): Promise<FakeCdp> {
  let targetInfos = targets;
  const sockets = new Set<any>();

  const httpServer: Server = createServer((req, res) => {
    if (req.url === "/json/version") {
      const body = JSON.stringify({
        Browser: "FakeChrome/0.0",
        webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/fake`,
      });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(body);
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const wss = new WebSocketServer({ server: httpServer });
  wss.on("connection", (socket: any) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("message", (raw: any) => {
      const message = JSON.parse(String(raw));
      // Echo sessionId: replies to session-scoped commands carry it, and the
      // connection routes flat-protocol messages by it.
      const reply = (result: Record<string, unknown>): void => {
        socket.send(JSON.stringify({ id: message.id, sessionId: message.sessionId, result }));
      };
      switch (message.method) {
        case "Target.setDiscoverTargets":
          reply({});
          break;
        case "Target.getTargets":
          reply({ targetInfos });
          break;
        case "Target.attachToTarget":
          reply({ sessionId: `session-${message.params?.targetId ?? "x"}` });
          break;
        default:
          // Domain enables and anything else: an empty result is enough.
          reply({});
          break;
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    httpServer.on("error", reject);
    httpServer.listen(port, "127.0.0.1", () => resolve());
  });

  return {
    port,
    setTargets(next) {
      targetInfos = next;
    },
    killSockets() {
      for (const socket of sockets) socket.terminate();
      sockets.clear();
    },
    async close() {
      for (const socket of sockets) socket.terminate();
      sockets.clear();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    },
  };
}

const page = (id: string): TargetInfo => ({
  targetId: id,
  type: "page",
  title: id,
  url: `https://example.com/${id}`,
});

/** Wait until `predicate` holds, polling every 20ms. */
async function until(predicate: () => boolean, label: string, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`timed out waiting for ${label}`);
}

const PORT = 49400 + (process.pid % 500);

describe("nextReconnectDelay", () => {
  it("walks the backoff sequence and then repeats the cap", () => {
    assert.equal(nextReconnectDelay(1), 250);
    assert.equal(nextReconnectDelay(2), 500);
    assert.equal(nextReconnectDelay(3), 1000);
    assert.equal(nextReconnectDelay(4), 2000);
    assert.equal(nextReconnectDelay(5), 5000);
    assert.equal(nextReconnectDelay(9), 5000);
  });

  it("treats attempt 0 as the first attempt and honours an injected schedule", () => {
    assert.equal(nextReconnectDelay(0, [10, 20]), 10);
    assert.equal(nextReconnectDelay(3, [10, 20]), 20);
    assert.equal(nextReconnectDelay(1, []), 0);
  });
});

describe("CdpConnection auto-reconnect", () => {
  const fakes: FakeCdp[] = [];
  const connections: CdpConnection[] = [];

  after(async () => {
    for (const connection of connections) connection.disconnect();
    for (const fake of fakes) await fake.close();
  });

  function track(fake: FakeCdp): FakeCdp {
    fakes.push(fake);
    return fake;
  }

  function makeConnection(): { cdp: CdpConnection; tabManager: TabStateManager } {
    const tabManager = new TabStateManager();
    const cdp = new CdpConnection("127.0.0.1", PORT, tabManager, undefined, {
      reconnectDelaysMs: [20, 40],
    });
    connections.push(cdp);
    return { cdp, tabManager };
  }

  it("reconnects after Chrome restarts and lets queued requests wait for it", async () => {
    const first = track(await startFakeCdp(PORT, [page("target-one")]));
    const { cdp, tabManager } = makeConnection();
    await cdp.connect();
    assert.equal(cdp.connected, true);
    assert.equal(tabManager.tabCount, 1);

    // Chrome exits: the endpoint is gone, which is the reported scenario.
    await first.close();
    await until(() => cdp.reconnectAttempts >= 1, "first reconnect attempt to fail");

    // A request that arrives while Chrome is down must wait, not answer 503.
    let settled = false;
    const pending = cdp.waitUntilReady().then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(settled, false, "waitUntilReady must not settle while reconnecting");

    // Chrome comes back with a different target id, as after a restart.
    const second = track(await startFakeCdp(PORT, [page("target-two")]));
    await until(() => cdp.connected, "reconnect to succeed");
    await pending;
    assert.equal(settled, true);
    assert.equal(cdp.reconnectAttempts, 0, "a successful connect resets the counter");

    // Stale tab state must not survive: the old target is gone from Chrome.
    const targetIds = tabManager.allTabs().map((tab) => tab.targetId);
    assert.deepEqual(targetIds, ["target-two"]);
    await second.close();
  });

  it("keeps retrying while Chrome stays down, and reports attempts", async () => {
    // Fresh endpoint for this case so the previous test's state cannot leak.
    const port = PORT + 1;
    const localFake = track(await startFakeCdp(port, [page("target-a")]));
    const tabManager = new TabStateManager();
    const cdp = new CdpConnection("127.0.0.1", port, tabManager, undefined, {
      reconnectDelaysMs: [20],
    });
    connections.push(cdp);
    await cdp.connect();
    assert.equal(cdp.connected, true);

    await localFake.close();
    await until(() => cdp.reconnectAttempts >= 2, "at least two failed attempts");
    assert.equal(cdp.connected, false);
    assert.match(cdp.lastError ?? "", /ECONNREFUSED|closed/);

    cdp.disconnect();
  });

  it("does not reconnect after an explicit disconnect", async () => {
    const port = PORT + 2;
    const localFake = track(await startFakeCdp(port, [page("target-b")]));
    const cdp = new CdpConnection("127.0.0.1", port, new TabStateManager(), undefined, {
      reconnectDelaysMs: [20],
    });
    connections.push(cdp);
    await cdp.connect();

    cdp.disconnect();
    assert.equal(cdp.connected, false);
    await localFake.close();
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.equal(cdp.reconnecting, false, "disconnect() must stop the retry loop");
  });

  it("fails fast when nothing was ever connected", async () => {
    const port = PORT + 3;
    const cdp = new CdpConnection("127.0.0.1", port, new TabStateManager(), undefined, {
      autoReconnect: false,
    });
    connections.push(cdp);

    await assert.rejects(cdp.connect(), /ECONNREFUSED/);
    // Without a prior success the boot-time contract stays: a clear error, so
    // the HTTP layer can answer 503 immediately instead of hanging.
    await assert.rejects(cdp.waitUntilReady(), /ECONNREFUSED/);
  });

  it("gives a reconnect a short grace window, then lets the request fail", async () => {
    const port = PORT + 4;
    const localFake = track(await startFakeCdp(port, [page("target-c")]));
    const cdp = new CdpConnection("127.0.0.1", port, new TabStateManager(), undefined, {
      reconnectDelaysMs: [20],
    });
    connections.push(cdp);
    await cdp.connect();

    // Chrome is gone for good. waitUntilReady() parks forever by design, so a
    // request that trusted it would sit until COMMAND_TIMEOUT — the same budget
    // the CLI aborts on, which is why the caller never saw the 503 hint.
    await localFake.close();
    await until(() => cdp.reconnectAttempts >= 1, "a failed reconnect attempt");

    const started = Date.now();
    await assert.rejects(cdp.waitForCommandWindow(80), /CDP connection timeout/);
    const elapsed = Date.now() - started;

    assert.ok(elapsed >= 70, `waited at least the grace window, got ${elapsed}ms`);
    assert.ok(elapsed < 1500, `must not wait for the whole command budget, got ${elapsed}ms`);
  });

  it("serves a request that arrives during a reconnect once Chrome is back within the grace", async () => {
    const port = PORT + 5;
    const first = track(await startFakeCdp(port, [page("target-d")]));
    const cdp = new CdpConnection("127.0.0.1", port, new TabStateManager(), undefined, {
      reconnectDelaysMs: [20],
    });
    connections.push(cdp);
    await cdp.connect();

    await first.close();
    await until(() => cdp.reconnectAttempts >= 1, "a failed reconnect attempt");

    // Restart inside the grace window: the command should never see the outage.
    const second = track(await startFakeCdp(port, [page("target-e")]));
    await cdp.waitForCommandWindow(2000);
    assert.equal(cdp.connected, true);
    await second.close();
  });
});

before(async () => {
  // Nothing to set up globally; kept so the file reads like its siblings.
});
