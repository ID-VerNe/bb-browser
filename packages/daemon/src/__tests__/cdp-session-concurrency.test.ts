/**
 * Concurrent flat-session CDP commands share one socket dispatcher (#155).
 *
 * `sendSessionCommand()` used to attach a `message` listener per in-flight
 * command and JSON.parse every frame once per waiter. With more than 10
 * concurrent commands Node emitted MaxListenersExceededWarning and a missed
 * cleanup leaked a listener. The connection now parses each frame once in its
 * single `message` listener and routes by id/sessionId/socket.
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

const TARGET_ID = "target-concurrent";
// Below the Linux ephemeral range 32768–60999; see cdp-session-disconnect.
// Band registered in port-range-guard.test.ts PORT_BANDS.
const PORT = 19000 + (process.pid % 100);

interface FakeCdp {
  port: number;
  attachCount: number;
  /** Every command message received, in arrival order. */
  received: any[];
  /** Messages whose method was in `holdMethods` and await a manual reply. */
  held: any[];
  holdMethods: Set<string>;
  /** Push an unsolicited CDP message to the connected client(s). */
  emit(message: Record<string, unknown>): void;
  close(): Promise<void>;
}

async function startFakeCdp(port: number): Promise<FakeCdp> {
  const sockets = new Set<any>();
  const held: any[] = [];
  const received: any[] = [];
  const holdMethods = new Set<string>();

  const state: FakeCdp = {
    port,
    attachCount: 0,
    received,
    held,
    holdMethods,
    emit(message: Record<string, unknown>) {
      for (const socket of sockets) socket.send(JSON.stringify(message));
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

  wss.on("connection", (socket: any) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    socket.on("message", (raw: any) => {
      const message = JSON.parse(String(raw));
      received.push(message);
      if (holdMethods.has(message.method)) {
        held.push(message);
        return;
      }
      const reply = (result: Record<string, unknown>): void => {
        socket.send(JSON.stringify({ id: message.id, sessionId: message.sessionId, result }));
      };
      switch (message.method) {
        case "Target.getTargets":
          // No pre-existing targets: the test attaches explicitly below.
          reply({ targetInfos: [] });
          break;
        case "Target.attachToTarget": {
          state.attachCount += 1;
          const sessionId = `session-${message.params?.targetId ?? TARGET_ID}-${state.attachCount}`;
          socket.send(
            JSON.stringify({
              method: "Target.attachedToTarget",
              params: {
                sessionId,
                targetInfo: {
                  targetId: message.params?.targetId ?? TARGET_ID,
                  type: "page",
                  title: "",
                  url: "about:blank",
                },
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

/** Fail the test instead of hanging if a promise never settles. */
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

function makeConnection(port: number, commandTimeoutMs?: number): CdpConnection {
  return new CdpConnection("127.0.0.1", port, new TabStateManager(), undefined, {
    autoReconnect: false,
    reconnectDelaysMs: [10000],
    ...(commandTimeoutMs !== undefined ? { commandTimeoutMs } : {}),
  });
}

function clientSocket(cdp: CdpConnection): any {
  return (cdp as any).socket;
}

describe("CdpConnection session-command dispatcher", () => {
  it("resolves 25 concurrent session commands without adding listeners or warnings", async () => {
    const fake = await startFakeCdp(PORT);
    const cdp = makeConnection(PORT);
    const warnings: string[] = [];
    const onWarning = (warning: { name?: string }): void => {
      warnings.push(warning.name ?? "");
    };
    process.on("warning", onWarning);
    try {
      await cdp.connect();
      const socket = clientSocket(cdp);
      await cdp.attachAndEnable(TARGET_ID);
      const baseline = socket.listenerCount("message");
      assert.equal(baseline, 1, "one shared message listener on the socket");
      fake.holdMethods.add("Runtime.evaluate");

      const pending = Array.from({ length: 25 }, (_, index) =>
        cdp.sessionCommand<{ type: string; value: number }>(TARGET_ID, "Runtime.evaluate", {
          expression: String(index),
        }),
      );
      await until(() => fake.held.length === 25, "all 25 commands to arrive");
      assert.equal(cdp.inFlightSessionCommands, 25);
      assert.equal(
        socket.listenerCount("message"),
        baseline,
        "in-flight commands must not add socket listeners",
      );

      // Reply in reverse order so misrouted ids/sessions show up.
      for (let i = fake.held.length - 1; i >= 0; i -= 1) {
        const message = fake.held[i];
        const value = Number(message.params.expression) * 10;
        fake.emit({
          id: message.id,
          sessionId: message.sessionId,
          result: { type: "number", value },
        });
      }

      const results = await bounded(
        Promise.all(pending),
        "all 25 concurrent session commands",
      );
      results.forEach((result, index) => {
        assert.deepEqual(result, { type: "number", value: index * 10 });
      });
      assert.equal(cdp.inFlightSessionCommands, 0);

      // Let process.emitWarning deliver anything queued during the burst.
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(
        warnings.includes("MaxListenersExceededWarning"),
        false,
        `unexpected warnings: ${warnings.join(", ")}`,
      );
      assert.equal(socket.listenerCount("message"), baseline);
    } finally {
      process.off("warning", onWarning);
      cdp.disconnect();
      await fake.close();
    }
  });

  it("rejects with '<method>: <error message>' on error replies, including unknown-session replies without sessionId", async () => {
    const fake = await startFakeCdp(PORT + 1);
    const cdp = makeConnection(PORT + 1);
    try {
      await cdp.connect();
      await cdp.attachAndEnable(TARGET_ID);
      fake.holdMethods.add("Runtime.evaluate");

      const failed = cdp
        .sessionCommand(TARGET_ID, "Runtime.evaluate", { expression: "1" })
        .then(() => "resolved", (error: Error) => error.message);
      await until(() => fake.held.length === 1, "the first command to arrive");
      const first = fake.held[0];
      fake.emit({
        id: first.id,
        sessionId: first.sessionId,
        error: { code: -32000, message: "boom" },
      });
      assert.equal(await bounded(failed, "error reply rejection"), "Runtime.evaluate: boom");
      assert.equal(cdp.inFlightSessionCommands, 0);

      // Chrome omits sessionId on error replies for an unknown session
      // (e.g. after Target.detachedFromTarget); the id still routes it.
      const unknown = cdp
        .sessionCommand(TARGET_ID, "Runtime.evaluate", { expression: "2" })
        .then(() => "resolved", (error: Error) => error.message);
      await until(() => fake.held.length === 2, "the second command to arrive");
      const second = fake.held[1];
      fake.emit({
        id: second.id,
        error: { code: -32001, message: "Session with given id not found." },
      });
      assert.equal(
        await bounded(unknown, "unknown-session reply rejection"),
        "Runtime.evaluate: Session with given id not found.",
      );
      assert.equal(cdp.inFlightSessionCommands, 0);
      assert.equal(clientSocket(cdp).listenerCount("message"), 1);
    } finally {
      cdp.disconnect();
      await fake.close();
    }
  });

  it("ignores a response with a mismatched sessionId and settles on the matching reply", async () => {
    const fake = await startFakeCdp(PORT + 2);
    const cdp = makeConnection(PORT + 2);
    try {
      await cdp.connect();
      await cdp.attachAndEnable(TARGET_ID);
      fake.holdMethods.add("Runtime.evaluate");

      let settled = false;
      const outcome = cdp
        .sessionCommand<{ type: string; value: number }>(TARGET_ID, "Runtime.evaluate", {
          expression: "7",
        })
        .then(
          (value) => {
            settled = true;
            return { ok: true as const, value };
          },
          (error: Error) => {
            settled = true;
            return { ok: false as const, error: error.message };
          },
        );
      await until(() => fake.held.length === 1, "the command to arrive");
      const message = fake.held[0];

      fake.emit({
        id: message.id,
        sessionId: "some-other-session",
        result: { type: "number", value: 999 },
      });
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.equal(settled, false, "a mismatched sessionId must not settle the waiter");
      assert.equal(cdp.inFlightSessionCommands, 1);

      fake.emit({
        id: message.id,
        sessionId: message.sessionId,
        result: { type: "number", value: 7 },
      });
      assert.deepEqual(await bounded(outcome, "matching session reply"), {
        ok: true,
        value: { type: "number", value: 7 },
      });
      assert.equal(cdp.inFlightSessionCommands, 0);
      assert.equal(clientSocket(cdp).listenerCount("message"), 1);
    } finally {
      cdp.disconnect();
      await fake.close();
    }
  });

  it("rejects on timeout, cleans up the waiter, and ignores a late reply", async () => {
    const port = PORT + 3;
    const fake = await startFakeCdp(port);
    const cdp = makeConnection(port, 100);
    try {
      await cdp.connect();
      const socket = clientSocket(cdp);
      await cdp.attachAndEnable(TARGET_ID);
      fake.holdMethods.add("Runtime.evaluate");

      const outcome = cdp
        .sessionCommand(TARGET_ID, "Runtime.evaluate", { expression: "1" })
        .then(() => "resolved", (error: Error) => error.message);
      const started = Date.now();
      const message = await bounded(outcome, "timeout rejection", 1000);
      assert.equal(message, "Runtime.evaluate: timed out after 100ms");
      assert.ok(Date.now() - started < 1000, "timeout must honor the configured budget");
      assert.equal(cdp.inFlightSessionCommands, 0);
      assert.equal(socket.listenerCount("message"), 1);

      // A reply after the timeout must not throw or resurrect the entry.
      const held = fake.held[0];
      fake.emit({
        id: held.id,
        sessionId: held.sessionId,
        result: { type: "number", value: 1 },
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
      assert.equal(cdp.inFlightSessionCommands, 0);
      assert.equal(socket.listenerCount("message"), 1);
    } finally {
      cdp.disconnect();
      await fake.close();
    }
  });

  it("honors a per-command timeout override longer than the connection default (#183)", async () => {
    const port = PORT + 4;
    const fake = await startFakeCdp(port);
    const cdp = makeConnection(port, 100);
    try {
      await cdp.connect();
      await cdp.attachAndEnable(TARGET_ID);
      fake.holdMethods.add("Runtime.evaluate");

      let settled = false;
      const outcome = cdp
        .sessionCommand<{ type: string; value: number }>(
          TARGET_ID,
          "Runtime.evaluate",
          { expression: "7" },
          500,
        )
        .then(
          (value) => {
            settled = true;
            return { ok: true as const, value };
          },
          (error: Error) => {
            settled = true;
            return { ok: false as const, error: error.message };
          },
        );
      await until(() => fake.held.length === 1, "the command to arrive");
      await new Promise((resolve) => setTimeout(resolve, 200));
      assert.equal(settled, false, "must not time out at the 100ms connection default");

      const message = fake.held[0];
      fake.emit({
        id: message.id,
        sessionId: message.sessionId,
        result: { type: "number", value: 7 },
      });
      assert.deepEqual(await bounded(outcome, "override timeout result"), {
        ok: true,
        value: { type: "number", value: 7 },
      });
    } finally {
      cdp.disconnect();
      await fake.close();
    }
  });

  it("applies a shorter override through evaluateJsonSafe and reports the override budget (#183)", async () => {
    const port = PORT + 5;
    const fake = await startFakeCdp(port);
    const cdp = makeConnection(port, 5000);
    try {
      await cdp.connect();
      await cdp.attachAndEnable(TARGET_ID);
      fake.holdMethods.add("Runtime.evaluate");

      const started = Date.now();
      const message = await bounded(
        cdp
          .evaluateJsonSafe(TARGET_ID, "new Promise(() => {})", undefined, 80)
          .then(
            () => "resolved",
            (error: Error) => error.message,
          ),
        "short override rejection",
        1000,
      );
      assert.equal(message, "Runtime.evaluate: timed out after 80ms");
      assert.ok(Date.now() - started < 1000, "override must be shorter than the 5000ms default");
    } finally {
      cdp.disconnect();
      await fake.close();
    }
  });

  it("gates concurrent sessionCommand calls until all five domain enables finish", async () => {
    const port = PORT + 6;
    const fake = await startFakeCdp(port);
    const cdp = makeConnection(port);
    try {
      await cdp.connect();
      fake.holdMethods.add("Network.enable");

      // Kick off an attach that will pause at Network.enable (even though
      // Target.attachedToTarget has already arrived from FakeCdp).
      const attach = cdp.attachAndEnable(TARGET_ID);
      await until(
        () => fake.held.some((entry) => entry.method === "Network.enable"),
        "Network.enable to be held",
      );

      // Concurrent sessionCommand calls must wait for all domain enables to
      // complete before dispatching their own commands over the socket.
      const evalA = cdp.sessionCommand(TARGET_ID, "Runtime.evaluate", { expression: "1" });
      const evalB = cdp.sessionCommand(TARGET_ID, "Runtime.evaluate", { expression: "2" });

      await new Promise((resolve) => setTimeout(resolve, 60));
      assert.equal(
        fake.received.some((entry) => entry.method === "Runtime.evaluate"),
        false,
        "sessionCommand must not dispatch before domain enables finish",
      );

      // Release Network.enable so DOM.enable can finish.
      const heldNetwork = fake.held.find((entry) => entry.method === "Network.enable");
      assert.ok(heldNetwork, "Network.enable must be held");
      fake.holdMethods.delete("Network.enable");
      fake.emit({ id: heldNetwork.id, sessionId: heldNetwork.sessionId, result: {} });

      await bounded(Promise.all([attach, evalA, evalB]), "attach and concurrent commands");

      const firstEvalIndex = fake.received.findIndex(
        (entry) => entry.method === "Runtime.evaluate",
      );
      assert.ok(firstEvalIndex >= 0, "Runtime.evaluate must have been sent");
      for (const domain of [
        "Page.enable",
        "Runtime.enable",
        "Network.enable",
        "DOM.enable",
      ]) {
        const enableIndex = fake.received.findIndex((entry) => entry.method === domain);
        assert.ok(enableIndex >= 0, `${domain} must have been sent`);
        assert.ok(
          enableIndex < firstEvalIndex,
          `${domain} (index ${enableIndex}) must precede Runtime.evaluate (index ${firstEvalIndex})`,
        );
      }
      assert.equal(
        fake.received.some((entry) => entry.method === "Accessibility.enable"),
        false,
        "Accessibility.enable must never be sent on attach",
      );
      assert.equal(fake.attachCount, 1, "concurrent commands must share a single attach");

      // Simulate a cross-origin Target.attachedToTarget re-attach on the existing tab
      // and confirm the 4 domains are re-enabled without Accessibility.enable.
      const beforeReattachCount = fake.received.length;
      fake.emit({
        method: "Target.attachedToTarget",
        params: {
          sessionId: `session-${TARGET_ID}-reattach`,
          targetInfo: {
            targetId: TARGET_ID,
            type: "page",
            title: "Cross-Origin",
            url: "https://other.example",
          },
          waitingForDebugger: false,
        },
      });
      await until(
        () =>
          fake.received
            .slice(beforeReattachCount)
            .filter((entry) => entry.sessionId === `session-${TARGET_ID}-reattach`)
            .length >= 4,
        "re-attach domain enables",
      );
      const reattachMethods = fake.received
        .slice(beforeReattachCount)
        .filter((entry) => entry.sessionId === `session-${TARGET_ID}-reattach`)
        .map((entry) => entry.method);
      for (const domain of ["Page.enable", "Runtime.enable", "Network.enable", "DOM.enable"]) {
        assert.ok(reattachMethods.includes(domain), `${domain} must be sent on re-attach`);
      }
      assert.equal(
        reattachMethods.includes("Accessibility.enable"),
        false,
        "Accessibility.enable must never be sent on Target.attachedToTarget re-attach",
      );
    } finally {
      cdp.disconnect();
      await fake.close();
    }
  });
});
