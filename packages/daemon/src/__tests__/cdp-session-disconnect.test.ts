/**
 * Session-command teardown on disconnect (issues #40 and #41).
 *
 * `sessionCommand()` used to attach a `message` listener per command and only
 * remove it on a matching reply. A socket that closed first left both the
 * promise and the listener behind. `disconnect()` also left the target ->
 * session map populated, so reusing the instance sent commands with a stale
 * session id. These tests drive a local fake browser over real sockets.
 *
 * Ports use the 18500 block: below the Linux ephemeral range 32768–60999, so
 * they cannot collide with ports handed out by listen(0).
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { CdpConnection } from "../cdp-connection.js";
import { TabStateManager } from "../tab-state.js";

const { WebSocketServer } = createRequire(import.meta.url)("ws") as any;

const TARGET_ID = "target-a";
// Below the Linux ephemeral range 32768–60999; see file header.
const PORT = 18500 + (process.pid % 200);

interface FakeCdp {
  port: number;
  /** Number of Target.attachToTarget replies sent so far. */
  attachCount: number;
  /** Methods the fake browser deliberately never answers. */
  holdMethods: Set<string>;
  /** Every command message received, in arrival order. */
  received: any[];
  /** Push an unsolicited CDP event to the connected client(s). */
  emit(message: Record<string, unknown>): void;
  killSockets(): void;
  close(): Promise<void>;
}

async function startFakeCdp(port: number, targets: string[] = [TARGET_ID]): Promise<FakeCdp> {
  const sockets = new Set<any>();
  const holdMethods = new Set<string>();
  const received: any[] = [];
  const state = {
    port,
    attachCount: 0,
    holdMethods,
    received,
    emit(message: Record<string, unknown>) {
      for (const socket of sockets) socket.send(JSON.stringify(message));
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

  const httpServer = createServer((req, res) => {
    if (req.url === "/json/version") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          Browser: "FakeChrome/0.0",
          webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/fake`,
        }),
      );
      return;
    }
    res.writeHead(404).end();
  });
  const wss = new WebSocketServer({ server: httpServer });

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
        case "Target.setDiscoverTargets":
          reply({});
          break;
        case "Target.getTargets":
          reply({
            targetInfos: targets.map((targetId) => ({
              targetId,
              type: "page",
              title: targetId,
              url: "about:blank",
            })),
          });
          break;
        case "Target.attachToTarget":
          state.attachCount += 1;
          reply({ sessionId: `session-${message.params?.targetId ?? TARGET_ID}-${state.attachCount}` });
          break;
        case "Runtime.evaluate":
          reply({ type: "number", value: 2 });
          break;
        default:
          reply({});
          break;
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    httpServer.on("error", reject);
    httpServer.listen(port, "127.0.0.1", () => resolve());
  });
  return state;
}

function clientSocket(cdp: CdpConnection): any {
  return (cdp as any).socket;
}

/** Wait until `predicate` holds, polling every 10ms. */
async function until(predicate: () => boolean, label: string, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for ${label}`);
}

/** Fail the test instead of hanging if a promise never settles. */
function bounded<T>(promise: Promise<T>, label: string, timeoutMs = 1000): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out waiting for ${label}`)), timeoutMs);
    timer.unref?.();
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function makeConnection(port: number): CdpConnection {
  return new CdpConnection("127.0.0.1", port, new TabStateManager(), undefined, {
    // No background retries: an unexpected close must settle the command
    // without a reconnect racing the listener-count assertions.
    autoReconnect: false,
    reconnectDelaysMs: [10000],
  });
}

describe("CdpConnection session-command teardown", () => {
  it("rejects an in-flight session command when the socket closes without adding a listener", async () => {
    const port = PORT;
    const fake = await startFakeCdp(port);
    const cdp = makeConnection(port);
    try {
      await cdp.connect();
      const socket = clientSocket(cdp);
      const baseline = socket.listenerCount("message");
      assert.equal(baseline, 1, "one shared message listener on the socket");
      fake.holdMethods.add("Runtime.evaluate");

      const outcome = cdp
        .sessionCommand(TARGET_ID, "Runtime.evaluate", { expression: "1+1" })
        .then(() => "resolved", (error: Error) => String(error.message));
      await until(
        () => cdp.inFlightSessionCommands === 1,
        "the session command to be registered",
      );
      assert.equal(
        socket.listenerCount("message"),
        baseline,
        "a session command must not add a socket listener",
      );

      fake.killSockets();
      const started = Date.now();
      const message = await bounded(outcome, "session command rejection");
      assert.match(message, /closed/i, `unexpected outcome: ${message}`);
      assert.ok(Date.now() - started < 1000, "the promise must settle immediately on close");
      assert.equal(socket.listenerCount("message"), baseline);
      assert.equal(cdp.inFlightSessionCommands, 0, "no session command may remain registered");
    } finally {
      cdp.disconnect();
      await fake.close();
    }
  });

  it("settles an in-flight session command on explicit disconnect and clears session state", async () => {
    const port = PORT + 1;
    const fake = await startFakeCdp(port);
    const cdp = makeConnection(port);
    try {
      await cdp.connect();
      const socket = clientSocket(cdp);
      const baseline = socket.listenerCount("message");
      fake.holdMethods.add("Runtime.evaluate");

      const outcome = cdp
        .sessionCommand(TARGET_ID, "Runtime.evaluate", { expression: "1+1" })
        .then(() => "resolved", (error: Error) => String(error.message));
      await until(
        () => cdp.inFlightSessionCommands === 1,
        "the session command to be registered",
      );
      assert.equal(socket.listenerCount("message"), baseline);

      cdp.disconnect();
      const message = await bounded(outcome, "session command rejection on disconnect");
      assert.match(message, /closed/i, `unexpected outcome: ${message}`);
      assert.equal(socket.listenerCount("message"), baseline);
      assert.equal(cdp.inFlightSessionCommands, 0);
      assert.equal(cdp.sessionCount, 0, "#41: sessions must not survive disconnect");
      assert.equal(cdp.attachedTargetCount, 0);
    } finally {
      cdp.disconnect();
      await fake.close();
    }
  });

  it("reattaches a target after disconnect + reconnect instead of reusing a stale session id", async () => {
    const port = PORT + 2;
    const fake = await startFakeCdp(port);
    const cdp = makeConnection(port);
    try {
      await cdp.connect();
      const first = await cdp.attachAndEnable(TARGET_ID);
      assert.equal(fake.attachCount, 1);
      assert.equal(cdp.sessionCount, 1);
      assert.equal(cdp.hasSession(TARGET_ID), true);

      cdp.disconnect();
      assert.equal(cdp.sessionCount, 0, "#41: disconnect must drop target -> session entries");
      assert.equal(cdp.hasSession(TARGET_ID), false);

      await cdp.connect();
      assert.equal(fake.attachCount, 2, "reconnect must attach the same target again");
      const second = await cdp.attachAndEnable(TARGET_ID);
      assert.notEqual(second, first, "a stale session id must not be reused");
      assert.equal(cdp.hasSession(TARGET_ID), true);
    } finally {
      cdp.disconnect();
      await fake.close();
    }
  });

  it("keeps the normal session-command path intact and removes its listener on reply", async () => {
    const port = PORT + 3;
    const fake = await startFakeCdp(port);
    const cdp = makeConnection(port);
    try {
      await cdp.connect();
      const socket = clientSocket(cdp);
      const baseline = socket.listenerCount("message");

      const result = await bounded(
        cdp.sessionCommand<{ type: string; value: number }>(TARGET_ID, "Runtime.evaluate", {
          expression: "1+1",
        }),
        "normal session command",
      );
      assert.deepEqual(result, { type: "number", value: 2 });
      assert.equal(socket.listenerCount("message"), baseline, "single shared listener remains");
      assert.equal(cdp.inFlightSessionCommands, 0);
      assert.equal(cdp.inFlightCommands, 0);
      assert.equal(cdp.connected, true);
    } finally {
      cdp.disconnect();
      await fake.close();
    }
  });

  it("rejects an in-flight session command when the target is destroyed (#151)", async () => {
    const port = PORT + 4;
    const fake = await startFakeCdp(port);
    const cdp = makeConnection(port);
    try {
      await cdp.connect();
      const socket = clientSocket(cdp);
      const baseline = socket.listenerCount("message");
      await cdp.attachAndEnable(TARGET_ID);
      fake.holdMethods.add("Runtime.evaluate");

      const outcome = cdp
        .sessionCommand(TARGET_ID, "Runtime.evaluate", { expression: "1+1" })
        .then(() => "resolved", (error: Error) => String(error.message));
      await until(
        () => cdp.inFlightSessionCommands === 1,
        "the session command to be registered",
      );
      assert.equal(socket.listenerCount("message"), baseline);

      const started = Date.now();
      fake.emit({ method: "Target.targetDestroyed", params: { targetId: TARGET_ID } });
      const message = await bounded(outcome, "session command rejection on target destroyed");
      assert.match(message, /Runtime\.evaluate: Target closed/);
      assert.ok(Date.now() - started < 1000, "the promise must settle immediately");
      assert.equal(socket.listenerCount("message"), baseline);
      assert.equal(cdp.inFlightSessionCommands, 0);
      assert.equal(cdp.hasSession(TARGET_ID), false);
    } finally {
      cdp.disconnect();
      await fake.close();
    }
  });

  it("rejects only commands of the detached session, leaving other sessions pending (#151)", async () => {
    const port = PORT + 5;
    const targetB = "target-b";
    const fake = await startFakeCdp(port, [TARGET_ID, targetB]);
    const cdp = makeConnection(port);
    try {
      await cdp.connect();
      const socket = clientSocket(cdp);
      const baseline = socket.listenerCount("message");
      await cdp.attachAndEnable(TARGET_ID);
      await cdp.attachAndEnable(targetB);
      const sessionA = (cdp as any).sessions.get(TARGET_ID) as string;
      const sessionB = (cdp as any).sessions.get(targetB) as string;
      assert.ok(sessionA && sessionB && sessionA !== sessionB);
      fake.holdMethods.add("Runtime.evaluate");

      const outcomeA = cdp
        .sessionCommand(TARGET_ID, "Runtime.evaluate", { expression: "1+1" })
        .then(() => "resolved", (error: Error) => String(error.message));
      const outcomeB = cdp
        .sessionCommand<{ type: string; value: number }>(targetB, "Runtime.evaluate", {
          expression: "2+2",
        });
      await until(
        () => cdp.inFlightSessionCommands === 2,
        "both session commands to be registered",
      );
      assert.equal(socket.listenerCount("message"), baseline);
      assert.equal(cdp.inFlightSessionCommands, 2);

      fake.emit({ method: "Target.detachedFromTarget", params: { sessionId: sessionA, targetId: TARGET_ID } });
      const messageA = await bounded(outcomeA, "detached session rejection");
      assert.match(messageA, /Runtime\.evaluate: Session closed/);
      assert.equal(socket.listenerCount("message"), baseline);
      assert.equal(cdp.inFlightSessionCommands, 1);

      // The other session's pending command still resolves when its reply arrives.
      await until(
        () => fake.received.some(
          (message) => message.sessionId === sessionB && message.method === "Runtime.evaluate",
        ),
        "the second session command to reach the browser",
      );
      const pendingB = fake.received.find(
        (message) => message.sessionId === sessionB && message.method === "Runtime.evaluate",
      );
      assert.ok(pendingB, "second session command must have been sent");
      fake.emit({
        id: pendingB.id,
        sessionId: sessionB,
        result: { type: "number", value: 4 },
      });
      assert.deepEqual(await bounded(outcomeB, "other session reply"), { type: "number", value: 4 });
      assert.equal(socket.listenerCount("message"), baseline);
      assert.equal(cdp.inFlightSessionCommands, 0);
    } finally {
      cdp.disconnect();
      await fake.close();
    }
  });
});
