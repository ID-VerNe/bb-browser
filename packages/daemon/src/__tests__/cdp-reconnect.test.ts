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
 *
 * Ports are handed out by listen(0): no test pins a number, so nothing here can
 * collide with a resident service or with another suite's fixed band (#100). The
 * old pid-derived 18800 block overlapped tab-bridge/browser-bridge on dev hosts.
 */

import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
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

async function startFakeCdp(
  port: number,
  targets: TargetInfo[],
  options: { ignoreCommands?: boolean } = {},
): Promise<FakeCdp> {
  let targetInfos = targets;
  const sockets = new Set<any>();
  // Callers pass 0 to let the kernel pick; the /json/version body and the
  // returned port need the real value, never the 0 we asked with.
  let boundPort = port;

  const httpServer: Server = createServer((req, res) => {
    if (req.url === "/json/version") {
      const body = JSON.stringify({
        Browser: "FakeChrome/0.0",
        webSocketDebuggerUrl: `ws://127.0.0.1:${boundPort}/devtools/browser/fake`,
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
      // Wedged Chrome: the handshake completed, nothing is ever answered.
      if (options.ignoreCommands) return;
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
    httpServer.listen(port, "127.0.0.1", () => {
      boundPort = (httpServer.address() as AddressInfo).port;
      resolve();
    });
  });

  return {
    port: boundPort,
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

/** A server that accepts connections and never writes a byte. */
async function startSilentServer(port: number): Promise<FakeCdp> {
  const sockets = new Set<any>();
  const httpServer: Server = createServer((_req, res) => {
    // Accepted, and deliberately never answered.
    res.shouldKeepAlive = true;
  });
  httpServer.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  let boundPort = port;
  await new Promise<void>((resolve, reject) => {
    httpServer.on("error", reject);
    httpServer.listen(port, "127.0.0.1", () => {
      boundPort = (httpServer.address() as AddressInfo).port;
      resolve();
    });
  });
  return {
    port: boundPort,
    setTargets() {},
    killSockets() {
      for (const socket of sockets) socket.destroy();
    },
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    },
  };
}

/** Answers /json/version, then accepts the upgrade and stays silent. */
async function startHandshakeStall(port: number): Promise<FakeCdp> {
  const sockets = new Set<any>();
  let boundPort = port;
  const httpServer: Server = createServer((req, res) => {
    if (req.url === "/json/version") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          Browser: "FakeChrome/0.0",
          webSocketDebuggerUrl: `ws://127.0.0.1:${boundPort}/devtools/browser/fake`,
        }),
      );
      return;
    }
    res.writeHead(404).end();
  });
  // Accept the TCP connection behind an upgrade request and never answer the
  // handshake: `ws` waits for the 101 until handshakeTimeout fires.
  httpServer.on("upgrade", (req, socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => sockets.delete(socket));
  });
  await new Promise<void>((resolve, reject) => {
    httpServer.on("error", reject);
    httpServer.listen(port, "127.0.0.1", () => {
      boundPort = (httpServer.address() as AddressInfo).port;
      resolve();
    });
  });
  return {
    port: boundPort,
    setTargets() {},
    killSockets() {
      for (const raw of sockets) raw.destroy();
    },
    async close() {
      for (const raw of sockets) raw.destroy();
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

/**
 * Hand back a port the kernel just freed, for the cases that need "nothing is
 * listening". bind→close leaves a microsecond TOCTOU window, but the port comes
 * from the ephemeral range and no resident service holds it, so the collision
 * odds are far below the old pid-derived fixed band (#100).
 */
async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve, reject) => {
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => resolve());
  });
  const address = probe.address();
  if (address === null || typeof address === "string") {
    throw new Error("listen(0) did not assign a port");
  }
  const port = address.port;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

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

  function makeConnection(port: number): { cdp: CdpConnection; tabManager: TabStateManager } {
    const tabManager = new TabStateManager();
    const cdp = new CdpConnection("127.0.0.1", port, tabManager, undefined, {
      reconnectDelaysMs: [20, 40],
    });
    connections.push(cdp);
    return { cdp, tabManager };
  }

  it("reconnects after Chrome restarts and lets queued requests wait for it", async () => {
    const first = track(await startFakeCdp(0, [page("target-one")]));
    const { cdp, tabManager } = makeConnection(first.port);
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
    const second = track(await startFakeCdp(first.port, [page("target-two")]));
    await until(() => cdp.connected, "reconnect to succeed");
    await pending;
    assert.equal(settled, true);
    // Poll: `connected` flips inside doConnect, a moment before connect() resets
    // the counter.
    await until(() => cdp.reconnectAttempts === 0, "a successful connect to reset the counter");

    // Stale tab state must not survive: the old target is gone from Chrome.
    const targetIds = tabManager.allTabs().map((tab) => tab.targetId);
    assert.deepEqual(targetIds, ["target-two"]);
    await second.close();
  });

  it("keeps retrying while Chrome stays down, and reports attempts", async () => {
    // Fresh endpoint for this case so the previous test's state cannot leak.
    const localFake = track(await startFakeCdp(0, [page("target-a")]));
    const port = localFake.port;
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

  it("gives up on a discovery request that is accepted but never answered", async () => {
    // Chrome right after a restart: the port is bound, the DevTools handler is
    // not ready yet, so the socket is accepted and nothing comes back. Without a
    // timeout the attempt would stay pending forever and no retry would ever be
    // scheduled.
    const silent = track(await startSilentServer(0));
    const port = silent.port;
    const cdp = new CdpConnection("127.0.0.1", port, new TabStateManager(), undefined, {
      reconnectDelaysMs: [20],
      connectAttemptTimeoutMs: 80,
    });
    connections.push(cdp);

    const started = Date.now();
    // The transport-level timeout has to be the one that fires: if only the
    // overall attempt budget caught this, the message would be the budget's.
    await assert.rejects(cdp.connect(), /Timed out after 80ms talking to/);
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 1500, `must not hang, waited ${elapsed}ms`);
    assert.equal(cdp.connected, false);
    await until(() => cdp.reconnectAttempts >= 1, "a retry to be scheduled after the timeout");
    cdp.disconnect();
    await silent.close();
  });

  it("gives up on a WebSocket handshake that never completes", async () => {
    // The endpoint answers /json/version but accepts the upgrade and then says
    // nothing: `ws` would wait forever without a handshake timeout.
    const halfOpen = track(await startHandshakeStall(0));
    const port = halfOpen.port;
    const cdp = new CdpConnection("127.0.0.1", port, new TabStateManager(), undefined, {
      reconnectDelaysMs: [20],
      connectAttemptTimeoutMs: 80,
    });
    connections.push(cdp);

    const started = Date.now();
    // Same reasoning as above: the handshake timeout, not the attempt budget.
    await assert.rejects(cdp.connect(), /Opening handshake has timed out|handshake/i);
    assert.ok(Date.now() - started < 2000, "handshake must be bounded");
    assert.equal(cdp.connected, false);

    // The abandoned attempt must not have leaked a queued command: the retry
    // reuses this connection, and only the state of the newest attempt counts.
    await until(() => cdp.reconnectAttempts >= 1, "a retry to be scheduled after the timeout");
    cdp.disconnect();
    await halfOpen.close();
  });

  it("clears in-flight commands when a connect attempt is abandoned", async () => {
    // Chrome that completes the WebSocket handshake and then ignores every CDP
    // command. The attempt budget fires; the abandoned attempt must not leave the
    // discovery commands queued forever — that used to leak one pending entry per
    // attempt, unbounded, on a wedged daemon.
    const deaf = track(await startFakeCdp(0, [page("target-h")], { ignoreCommands: true }));
    const port = deaf.port;
    const cdp = new CdpConnection("127.0.0.1", port, new TabStateManager(), undefined, {
      reconnectDelaysMs: [20],
      connectAttemptTimeoutMs: 80,
    });
    connections.push(cdp);

    await assert.rejects(cdp.connect(), /timed out after 240ms/);
    assert.equal(cdp.inFlightCommands, 0, "an abandoned attempt must not leave commands behind");
    // Sessions and attached targets belong to the socket that created them.
    // Nothing else asserts on them, and dropping just one of the clears leaves
    // the suite green — so pin them here, where an abandoned attempt is the
    // only thing that could have left them behind.
    assert.equal(cdp.sessionCount, 0, "an abandoned attempt must not leave sessions behind");
    assert.equal(cdp.attachedTargetCount, 0, "an abandoned attempt must not leave attachments behind");
    assert.equal(cdp.connected, false);
    cdp.disconnect();
    await deaf.close();
  });

  it("drops target sessions and attachments when the socket dies", async () => {
    // Sessions and attached targets belong to the socket that created them.
    // Nothing else asserts on them, and dropping just one of the clears from
    // teardownSocket leaves the suite green — so pin them on the path where they
    // are actually non-zero: a live connection that then dies.
    const fake = track(await startFakeCdp(0, [page("target-i")]));
    const port = fake.port;
    const cdp = new CdpConnection("127.0.0.1", port, new TabStateManager(), undefined, {
      // Long enough that no retry runs inside the assertion window: a reconnect
      // would rebuild a session and the counts would be 1 for a legitimate
      // reason, hiding a teardown that never happened.
      reconnectDelaysMs: [10000],
    });
    connections.push(cdp);

    await cdp.connect();
    assert.ok(cdp.sessionCount >= 1, "a connected tab must have a session to lose");
    assert.ok(cdp.attachedTargetCount >= 1, "a connected tab must be attached");

    fake.killSockets();
    // Wait on the retry, not on `connected`: that getter also inspects the
    // socket's readyState, which flips before the close handler runs, so it can
    // report "disconnected" while the teardown has not happened yet.
    await until(() => cdp.reconnecting, "the close handler to run and schedule a retry");
    assert.equal(cdp.sessionCount, 0, "sessions died with the socket");
    assert.equal(cdp.attachedTargetCount, 0, "attachments died with the socket");

    cdp.disconnect();
    await fake.close();
  });

  it("leaves no request waiting after a budget expires", async () => {
    const first = track(await startFakeCdp(0, [page("target-g")]));
    const port = first.port;
    const cdp = new CdpConnection("127.0.0.1", port, new TabStateManager(), undefined, {
      reconnectDelaysMs: [20],
      connectAttemptTimeoutMs: 80,
    });
    connections.push(cdp);
    await cdp.connect();
    await first.close();
    await until(() => cdp.reconnectAttempts >= 1, "a failed reconnect attempt");

    await assert.rejects(cdp.waitForCommandWindow(80), /CDP connection timeout/);
    // A timed-out request used to stay in readyWaiters forever, to be resolved by
    // some later connect.
    assert.equal(cdp.waitingRequests, 0);
  });

  it("does not reconnect after an explicit disconnect", async () => {
    const localFake = track(await startFakeCdp(0, [page("target-b")]));
    const port = localFake.port;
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
    const port = await freePort();
    const cdp = new CdpConnection("127.0.0.1", port, new TabStateManager(), undefined, {
      autoReconnect: false,
    });
    connections.push(cdp);

    await assert.rejects(cdp.connect(), /ECONNREFUSED/);
    // Without a prior success the boot-time contract stays: a clear error, so
    // the HTTP layer can answer 503 immediately instead of hanging.
    await assert.rejects(cdp.waitUntilReady(), /ECONNREFUSED/);
  });

  it("does not hand a boot-time failure the reconnect grace window", async () => {
    // Default options: auto-reconnect is on, so `reconnecting` is true while the
    // very first attempt is still in flight. Only a reconnect *after* a live
    // connection may use the short window — otherwise the 503 for a daemon that
    // never reached Chrome claims a restart that never happened, and the caller
    // is told to "retry in a moment" for a state that will not resolve.
    const port = await freePort();
    const cdp = new CdpConnection("127.0.0.1", port, new TabStateManager());
    connections.push(cdp);

    // Boot: the daemon starts HTTP before awaiting connect(), so a request can
    // land while the first attempt is still running.
    const connecting = cdp.connect().catch((error: Error) => error);
    assert.equal(cdp.reconnecting, true, "the first attempt counts as a pending connection");
    assert.equal(cdp.everConnected, false);

    const started = Date.now();
    await assert.rejects(cdp.waitForCommandWindow(60_000), /ECONNREFUSED/);
    const elapsed = Date.now() - started;
    await connecting;

    // It must reject because the attempt failed, not sit until the 60s budget it
    // was given: a boot failure is not something a grace window can absorb.
    assert.ok(elapsed < 5000, `boot failure should not wait for the budget, waited ${elapsed}ms`);
    assert.equal(cdp.everConnected, false);

    // The wording must not send the caller looking for a restart that never
    // happened: only a reconnect after a live connection may claim one.
    const boot = cdp.describeUnavailable();
    assert.match(boot.hint, /has not answered yet/);
    assert.doesNotMatch(boot.hint, /restart/i);
    assert.match(boot.context, /ECONNREFUSED/);
  });

  it("describes a lost connection as a restart, and boot as something else", async () => {
    const localFake = track(await startFakeCdp(0, [page("target-f")]));
    const port = localFake.port;
    const cdp = new CdpConnection("127.0.0.1", port, new TabStateManager(), undefined, {
      reconnectDelaysMs: [20],
    });
    connections.push(cdp);

    // Before any attempt succeeded there is nothing to call a restart.
    assert.doesNotMatch(cdp.describeUnavailable().hint, /restart/i);

    await cdp.connect();
    await localFake.close();
    await until(() => cdp.reconnectAttempts >= 1, "a failed reconnect attempt");

    const lost = cdp.describeUnavailable();
    assert.match(lost.hint, /restart was detected/);
    assert.match(lost.hint, /attempt \d+/);
  });

  it("gives a reconnect a short grace window, then lets the request fail", async () => {
    const localFake = track(await startFakeCdp(0, [page("target-c")]));
    const port = localFake.port;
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
    const first = track(await startFakeCdp(0, [page("target-d")]));
    const port = first.port;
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

  it("wakes a pending long reconnect immediately when a command arrives", async () => {
    const first = track(await startFakeCdp(0, [page("target-w")]));
    const port = first.port;
    const cdp = new CdpConnection("127.0.0.1", port, new TabStateManager(), undefined, {
      // Long enough that the timer cannot fire within the grace window: only
      // an explicit wake-up can serve this request in time.
      reconnectDelaysMs: [60_000],
    });
    connections.push(cdp);
    await cdp.connect();

    await first.close();
    await until(() => cdp.reconnectAttempts >= 1, "a reconnect timer to be scheduled");

    // A fresh Chrome comes up while the reconnect timer still has most of its
    // 60s delay left (for example the CLI launched a new window after the
    // previous one was closed). A command arriving now must trigger an
    // immediate attempt instead of waiting out the timer.
    const second = track(await startFakeCdp(port, [page("target-w2")]));
    const started = Date.now();
    await cdp.waitForCommandWindow(3000);
    const elapsed = Date.now() - started;
    assert.equal(cdp.connected, true);
    assert.ok(elapsed < 1000, `command window should be served immediately, took ${elapsed}ms`);
    await second.close();
  });

  it("retries immediately when an in-flight attempt fails while a command waiter is registered", async () => {
    const first = track(await startFakeCdp(0, [page("target-inflight")]));
    const port = first.port;
    const cdp = new CdpConnection("127.0.0.1", port, new TabStateManager(), undefined, {
      reconnectDelaysMs: [60_000],
    });
    connections.push(cdp);
    await cdp.connect();

    first.killSockets();
    await until(() => cdp.reconnecting, "a reconnect timer to be scheduled");

    const internals = cdp as unknown as {
      attemptConnect: () => Promise<void>;
    };
    const originalAttempt = internals.attemptConnect.bind(cdp);
    let rejectFirstAttempt: ((error: Error) => void) | undefined;
    let attemptCount = 0;
    internals.attemptConnect = () => {
      attemptCount += 1;
      if (attemptCount === 1) {
        return new Promise<void>((_resolve, reject) => {
          rejectFirstAttempt = reject;
        });
      }
      return originalAttempt();
    };

    const started = Date.now();
    const command = cdp.waitForCommandWindow(3000);
    await until(() => cdp.waitingRequests === 1, "the command waiter to register");
    assert.equal(attemptCount, 1);

    rejectFirstAttempt?.(new Error("in-flight reconnect failed"));
    await command;

    assert.equal(cdp.connected, true);
    assert.ok(attemptCount >= 2, "a waiter-triggered retry should start immediately");
    assert.ok(
      Date.now() - started < 1500,
      `the failed in-flight attempt should not wait for backoff, took ${Date.now() - started}ms`,
    );

    cdp.disconnect();
    await first.close();
  });
});

before(async () => {
  // Nothing to set up globally; kept so the file reads like its siblings.
});
