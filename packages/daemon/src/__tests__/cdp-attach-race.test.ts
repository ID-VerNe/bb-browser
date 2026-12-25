/**
 * Concurrent attachAndEnable callers must wait for domains to be enabled (#150).
 *
 * Target.createTarget triggers a Target.targetCreated auto-attach while the
 * `open` command explicitly calls ensurePageTarget(created.targetId). Both end
 * up in attachAndEnable for the same target. Previously the second caller saw
 * the session in `sessions` (populated before Page/Runtime/Network.enable
 * finished) and returned immediately, so Page.navigate was sent before
 * Network.enable and the initial requests never reached the network buffer.
 *
 * Drives a local fake browser over real sockets.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { CdpConnection } from "../cdp-connection.js";
import { TabStateManager } from "../tab-state.js";

const { WebSocketServer } = createRequire(import.meta.url)("ws") as any;

const TARGET_ID = "target-race";
// Below the Linux ephemeral range 32768–60999; see cdp-session-disconnect.
// Band registered in port-range-guard.test.ts PORT_BANDS.
const PORT = 18800 + (process.pid % 100);

interface HeldCommand {
  message: Record<string, any>;
  socket: any;
}

interface FakeCdp {
  port: number;
  attachCount: number;
  held: HeldCommand[];
  holdMethods: Set<string>;
  release(method: string): void;
  /** Emit Target.detachedFromTarget and treat that session as unknown. */
  detach(sessionId: string): void;
  /** Push an unsolicited CDP event to the connected client(s). */
  emit(message: Record<string, unknown>): void;
  close(): Promise<void>;
}

async function startFakeCdp(port: number): Promise<FakeCdp> {
  const sockets = new Set<any>();
  const held: HeldCommand[] = [];
  const holdMethods = new Set<string>();
  const detachedSessions = new Set<string>();

  const httpServer = createServer((req, res) => {
    if (req.url === "/json/version") {
      // Connection: close so Node's keep-alive global agent (Node 19+) does not
      // pool a socket that this short-lived fake server closes on shutdown;
      // reusing it on the next listen of the same host:port gives ECONNRESET.
      res.writeHead(200, { "Content-Type": "application/json", Connection: "close" });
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

  const state: FakeCdp = {
    port,
    attachCount: 0,
    held,
    holdMethods,
    release(method: string) {
      for (let i = held.length - 1; i >= 0; i -= 1) {
        if (held[i].message.method !== method) continue;
        const { message, socket } = held.splice(i, 1)[0];
        socket.send(
          JSON.stringify({ id: message.id, sessionId: message.sessionId, result: {} }),
        );
      }
    },
    detach(sessionId: string) {
      detachedSessions.add(sessionId);
      for (const socket of sockets) {
        socket.send(
          JSON.stringify({
            method: "Target.detachedFromTarget",
            params: { sessionId },
          }),
        );
      }
    },
    emit(message: Record<string, unknown>) {
      for (const socket of sockets) {
        socket.send(JSON.stringify(message));
      }
    },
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
      if (message.sessionId && detachedSessions.has(message.sessionId)) {
        // Like Chrome: an unknown session gets an error reply WITHOUT a
        // sessionId field.
        socket.send(
          JSON.stringify({
            id: message.id,
            error: { code: -32001, message: "Session with given id not found." },
          }),
        );
        return;
      }
      if (holdMethods.has(message.method)) {
        held.push({ message, socket });
        return;
      }
      const reply = (result: Record<string, unknown>): void => {
        socket.send(JSON.stringify({ id: message.id, sessionId: message.sessionId, result }));
      };
      switch (message.method) {
        case "Target.getTargets":
          // No pre-existing targets: connect() must not attach before the test.
          reply({ targetInfos: [] });
          break;
        case "Target.attachToTarget": {
          state.attachCount += 1;
          const sessionId = `session-${TARGET_ID}-${state.attachCount}`;
          // Chrome emits attachedToTarget alongside the command reply, which
          // populates `sessions` before the enables below finish.
          socket.send(
            JSON.stringify({
              method: "Target.attachedToTarget",
              params: {
                sessionId,
                targetInfo: { targetId: TARGET_ID, type: "page", title: "", url: "about:blank" },
                waitingForDebugger: false,
              },
            }),
          );
          reply({ sessionId });
          break;
        }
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

async function until(predicate: () => boolean, label: string, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for ${label}`);
}

function bounded<T>(promise: Promise<T>, label: string, timeoutMs = 1500): Promise<T> {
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
    autoReconnect: false,
    reconnectDelaysMs: [10000],
  });
}

describe("CdpConnection attach deduplication", () => {
  it("makes a concurrent caller wait until domains are enabled (#150)", async () => {
    const fake = await startFakeCdp(PORT);
    const cdp = makeConnection(PORT);
    try {
      await cdp.connect();
      fake.holdMethods.add("Network.enable");

      const first = cdp.attachAndEnable(TARGET_ID);
      await until(
        () => fake.held.some((entry) => entry.message.method === "Network.enable"),
        "Network.enable to be requested",
      );

      let secondResolved = false;
      const second = cdp.attachAndEnable(TARGET_ID).then((session) => {
        secondResolved = true;
        return session;
      });
      await new Promise((resolve) => setTimeout(resolve, 80));
      assert.equal(
        secondResolved,
        false,
        "the second caller must not resolve while Network.enable is in flight",
      );
      assert.equal(fake.attachCount, 1, "concurrent callers must share one attach");

      fake.release("Network.enable");
      const [sessionA, sessionB] = await bounded(
        Promise.all([first, second]),
        "both attachAndEnable callers to resolve",
      );
      assert.equal(sessionA, sessionB);
      assert.equal(fake.attachCount, 1);
    } finally {
      cdp.disconnect();
      await fake.close();
    }
  });

  it("fails promptly instead of self-waiting when the session detaches mid-enable (#150)", async () => {
    const port = PORT + 1;
    const fake = await startFakeCdp(port);
    const cdp = makeConnection(port);
    try {
      await cdp.connect();
      fake.holdMethods.add("Page.enable");

      const attach = cdp.attachAndEnable(TARGET_ID);
      await until(
        () => fake.held.some((entry) => entry.message.method === "Page.enable"),
        "Page.enable to be requested",
      );

      // Detach while the first enable is in flight: the event handler clears
      // sessions[targetId]. The next enable must NOT bounce back into this
      // in-flight attachAndEnable and wait on itself.
      fake.holdMethods.delete("Page.enable");
      fake.detach(`session-${TARGET_ID}-1`);
      fake.release("Page.enable");

      const outcome = await bounded(
        attach.then(
          () => "resolved",
          (error: Error) => `rejected: ${error.message}`,
        ),
        "attachAndEnable to settle after detach",
      );
      assert.match(outcome, /^rejected: Session detached while attaching/);
      assert.equal(
        (cdp as any).attaching.size,
        0,
        "the failed attach must not stay in the attaching map",
      );

      // A later attach for the same target must not be wedged behind the
      // failed one.
      const session = await bounded(cdp.attachAndEnable(TARGET_ID), "fresh attach after detach");
      assert.equal(session, `session-${TARGET_ID}-2`);
    } finally {
      cdp.disconnect();
      await fake.close();
    }
  });

  it("keeps a replacement session and its execution contexts intact on a late detach for an old session", async () => {
    const port = PORT + 2;
    const fake = await startFakeCdp(port);
    const cdp = makeConnection(port);
    try {
      await cdp.connect();
      const oldSessionId = await bounded(cdp.attachAndEnable(TARGET_ID), "initial attach");
      assert.equal(oldSessionId, `session-${TARGET_ID}-1`);

      // Start a command on the old session that stays in flight across the swap.
      fake.holdMethods.add("Runtime.evaluate");
      const staleCommand = cdp
        .sessionCommand(TARGET_ID, "Runtime.evaluate", { expression: "1+1" })
        .then(
          () => "resolved",
          (error: Error) => error.message,
        );
      await until(
        () => fake.held.some((entry) => entry.message.method === "Runtime.evaluate"),
        "stale command to be in flight on old session",
      );

      // Cross-origin navigation: Chrome attaches a replacement session BEFORE
      // delivering Target.detachedFromTarget for the old session.
      const newSessionId = `session-${TARGET_ID}-replacement`;
      fake.emit({
        method: "Target.attachedToTarget",
        params: {
          sessionId: newSessionId,
          targetInfo: {
            targetId: TARGET_ID,
            type: "page",
            title: "Other Origin",
            url: "https://other.example/",
          },
          waitingForDebugger: false,
        },
      });
      await until(
        () => (cdp as any).sessions.get(TARGET_ID) === newSessionId,
        "replacement session to become active",
      );

      // Populate an execution context on the replacement session.
      fake.emit({
        sessionId: newSessionId,
        method: "Runtime.executionContextCreated",
        params: {
          context: {
            id: 42,
            auxData: { frameId: "frame-main", isDefault: true },
          },
        },
      });
      await until(
        () => (cdp as any).frameExecutionContexts.get(TARGET_ID)?.get("frame-main") === 42,
        "replacement execution context to be recorded",
      );

      // Now the late detach for the OLD session arrives.
      fake.detach(oldSessionId);

      // Pending command on the stale session must still be rejected.
      const staleOutcome = await bounded(staleCommand, "stale session command rejection");
      assert.match(staleOutcome, new RegExp(`Session closed: ${oldSessionId}`));

      // Stale session is removed from attachedTargets, but the replacement
      // session and its execution contexts remain intact.
      assert.equal(
        (cdp as any).attachedTargets.has(oldSessionId),
        false,
        "stale sessionId must be removed from attachedTargets",
      );
      assert.equal(
        (cdp as any).attachedTargets.get(newSessionId),
        TARGET_ID,
        "replacement sessionId must remain in attachedTargets",
      );
      assert.equal(
        (cdp as any).sessions.get(TARGET_ID),
        newSessionId,
        "replacement session must not be deleted by a stale detach",
      );
      assert.equal(
        (cdp as any).frameExecutionContexts.get(TARGET_ID)?.get("frame-main"),
        42,
        "replacement session execution contexts must not be deleted by a stale detach",
      );
    } finally {
      cdp.disconnect();
      await fake.close();
    }
  });
});
