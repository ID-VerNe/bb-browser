/**
 * #142 — A JS dialog already open before attach blocks the renderer:
 * `Page.enable` never gets a reply until the dialog is answered via
 * `Page.handleJavaScriptDialog`. attach must not hang on the full command
 * budget; the short attach timeout lets it proceed to the other domains, and a
 * later `dialog` command must still reach the CDP.
 *
 * Drives a local fake browser over real sockets; no real Chrome involved.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createRequire } from "node:module";
import { CdpConnection } from "../cdp-connection.js";
import { TabStateManager } from "../tab-state.js";
import { dispatchRequest } from "../command-dispatch.js";

const { WebSocketServer } = createRequire(import.meta.url)("ws") as any;

const TARGET_ID = "target-142";
const SESSION_ID = `session-${TARGET_ID}`;

interface HeldCommand {
  message: Record<string, any>;
  socket: any;
}

interface FakeCdp {
  port: number;
  requestedMethods: string[];
  sessionCalls: Array<{ method: string; params: any }>;
  held: HeldCommand[];
  holdMethods: Set<string>;
  setTargets(targets: Array<{ targetId: string; type: string; title: string; url: string }>): void;
  release(method: string): void;
  close(): Promise<void>;
}

async function startFakeCdp(): Promise<FakeCdp> {
  const sockets = new Set<any>();
  const held: HeldCommand[] = [];
  const holdMethods = new Set<string>();
  const requestedMethods: string[] = [];
  const sessionCalls: FakeCdp["sessionCalls"] = [];
  let targets: Array<{ targetId: string; type: string; title: string; url: string }> = [];

  const httpServer: Server = createServer((req, res) => {
    if (req.url === "/json/version") {
      res.writeHead(200, { "Content-Type": "application/json", Connection: "close" });
      res.end(JSON.stringify({ Browser: "FakeChrome/0.0", webSocketDebuggerUrl: "" }));
      return;
    }
    res.writeHead(404).end();
  });
  const wss = new WebSocketServer({ server: httpServer });

  const state: FakeCdp = {
    port: 0,
    requestedMethods,
    sessionCalls,
    held,
    holdMethods,
    setTargets(next) {
      targets = next;
    },
    release(method: string) {
      for (let i = held.length - 1; i >= 0; i -= 1) {
        if (held[i].message.method !== method) continue;
        const { message, socket } = held.splice(i, 1)[0];
        socket.send(
          JSON.stringify({ id: message.id, sessionId: message.sessionId, result: {} }),
        );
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
      requestedMethods.push(message.method);
      if (message.sessionId) {
        sessionCalls.push({ method: message.method, params: message.params });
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
          // connect() discovers no targets; the attached target is exposed to
          // ensurePageTarget only after attach has registered it.
          reply({ targetInfos: targets });
          break;
        case "Target.attachToTarget": {
          socket.send(
            JSON.stringify({
              method: "Target.attachedToTarget",
              params: {
                sessionId: SESSION_ID,
                targetInfo: { targetId: TARGET_ID, type: "page", title: "", url: "about:blank" },
                waitingForDebugger: false,
              },
            }),
          );
          reply({ sessionId: SESSION_ID });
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
    httpServer.listen(0, "127.0.0.1", () => {
      state.port = (httpServer.address() as AddressInfo).port;
      resolve();
    });
  });
  return state;
}

function makeConnection(port: number, tabManager: TabStateManager): CdpConnection {
  return new CdpConnection(
    "127.0.0.1",
    port,
    tabManager,
    `ws://127.0.0.1:${port}/devtools/browser/fake`,
    {
      autoReconnect: false,
      reconnectDelaysMs: [10000],
      // Short budget so the test does not wait seconds for the blocked enable.
      attachEnableTimeoutMs: 50,
    },
  );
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

const ENABLE_DOMAINS = [
  "Runtime.enable",
  "Network.enable",
  "DOM.enable",
];

describe("CdpConnection attach with a blocked Page.enable (#142)", () => {
  it("resolves attach without hanging, still enables the other domains, and keeps dialog commands reachable", async () => {
    const fake = await startFakeCdp();
    const tabManager = new TabStateManager();
    const cdp = makeConnection(fake.port, tabManager);
    const rejections: unknown[] = [];
    const onReject = (reason: unknown) => rejections.push(reason);
    process.on("unhandledRejection", onReject);

    try {
      await cdp.connect();
      fake.holdMethods.add("Page.enable");

      const attach = cdp.attachAndEnable(TARGET_ID);
      await until(
        () => fake.held.some((entry) => entry.message.method === "Page.enable"),
        "Page.enable to be requested",
      );

      // Attach must settle within the short attach budget instead of hanging on
      // the 30s command budget.
      const session = await bounded(attach, "attachAndEnable to settle");
      assert.equal(session, SESSION_ID);

      // The blocked enable was never answered; the other domains were still
      // requested after Page.enable gave way.
      assert.equal(
        fake.held.some((entry) => entry.message.method === "Page.enable"),
        true,
        "Page.enable must still be held by the fake CDP",
      );
      for (const domain of ENABLE_DOMAINS) {
        assert.ok(
          fake.requestedMethods.includes(domain),
          `${domain} must still be requested after Page.enable timed out`,
        );
      }
      assert.equal(
        fake.requestedMethods.includes("Accessibility.enable"),
        false,
        "Accessibility.enable must never be requested",
      );

      // An already-open dialog is recorded as pending; the daemon must still
      // answer it directly instead of being stuck behind attach.
      fake.setTargets([{ targetId: TARGET_ID, type: "page", title: "", url: "about:blank" }]);
      const tab = tabManager.getTab(TARGET_ID);
      assert.ok(tab, "tab state must exist after attach");
      tab!.pendingDialog = { type: "alert", message: "cert alert" };

      const res = await dispatchRequest(cdp, {
        method: "dialog",
        dialogResponse: "accept",
        tabId: TARGET_ID,
      });
      assert.ifError(res.error);
      assert.equal(res.result?.dialogInfo?.handled, true);
      const handleCall = fake.sessionCalls.find(
        (call) => call.method === "Page.handleJavaScriptDialog",
      );
      assert.deepEqual(handleCall?.params, { accept: true });
      assert.equal(tab!.pendingDialog, null);
      assert.equal(rejections.length, 0, "no unhandled rejection may surface");
    } finally {
      process.removeListener("unhandledRejection", onReject);
      cdp.disconnect();
      await fake.close();
    }
  });

  it("enables every domain on the happy path and resolves with the session", async () => {
    const fake = await startFakeCdp();
    const tabManager = new TabStateManager();
    const cdp = makeConnection(fake.port, tabManager);

    try {
      await cdp.connect();
      const session = await bounded(cdp.attachAndEnable(TARGET_ID), "attachAndEnable to settle");
      assert.equal(session, SESSION_ID);
      for (const domain of ["Page.enable", ...ENABLE_DOMAINS]) {
        assert.ok(
          fake.requestedMethods.includes(domain),
          `${domain} must be requested on a normal attach`,
        );
      }
      assert.equal(fake.held.length, 0);
    } finally {
      cdp.disconnect();
      await fake.close();
    }
  });

  it("ignores a late reply from a timed-out enable without corrupting session state", async () => {
    const fake = await startFakeCdp();
    const tabManager = new TabStateManager();
    const cdp = makeConnection(fake.port, tabManager);
    const rejections: unknown[] = [];
    const onReject = (reason: unknown) => rejections.push(reason);
    process.on("unhandledRejection", onReject);

    try {
      await cdp.connect();
      fake.holdMethods.add("Page.enable");

      const attach = cdp.attachAndEnable(TARGET_ID);
      await until(
        () => fake.held.some((entry) => entry.message.method === "Page.enable"),
        "Page.enable to be requested",
      );
      await bounded(attach, "attachAndEnable to settle after timeout");

      // The blocked enable replies late, after attach has finished.
      fake.release("Page.enable");
      await new Promise((resolve) => setTimeout(resolve, 20));

      assert.equal(cdp.hasSession(TARGET_ID), true);
      assert.equal(
        (cdp as any).attachedTargets.get(SESSION_ID),
        TARGET_ID,
        "attachedTargets must still map the session to the target",
      );
      assert.equal(
        (cdp as any).sessions.get(TARGET_ID),
        SESSION_ID,
        "sessions must still map the target to the session",
      );
      assert.equal(rejections.length, 0, "no unhandled rejection may surface");
    } finally {
      process.removeListener("unhandledRejection", onReject);
      cdp.disconnect();
      await fake.close();
    }
  });
});
