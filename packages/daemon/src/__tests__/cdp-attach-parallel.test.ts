/**
 * Regression tests for parallel CDP tab attachment and domain enables:
 * - doConnect() attaches multiple page targets concurrently within the
 *   bounded-concurrency pool (default 6), dispatches all five domain enables
 *   in parallel per tab, and sends zero Browser.getVersion commands.
 * - A dialog-blocked tab whose five domain enables all hang stalls for ~1x
 *   attachEnableTimeoutMs instead of 5x.
 * - An abandoned connect attempt stops scheduling remaining tabs in the worker
 *   pool when attemptSeq advances.
 *
 * Drives a local fake browser over real sockets using listen(0).
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createRequire } from "node:module";
import { performance } from "node:perf_hooks";
import { CdpConnection, DEFAULT_ATTACH_CONCURRENCY } from "../cdp-connection.js";
import { TabStateManager } from "../tab-state.js";

const { WebSocketServer } = createRequire(import.meta.url)("ws") as any;

const ENABLE_METHODS = new Set([
  "Page.enable",
  "Runtime.enable",
  "Network.enable",
  "DOM.enable",
]);

interface TargetInfo {
  targetId: string;
  type: string;
  title: string;
  url: string;
}

interface HeldCommand {
  message: Record<string, any>;
  socket: any;
}

interface FakeCdp {
  port: number;
  attachTargets: string[];
  allMethods: string[];
  getVersionCount: number;
  maxConcurrentAttaches: number;
  maxConcurrentEnablesPerSession: number;
  enablesBySession: Map<string, string[]>;
  held: HeldCommand[];
  releaseAll(method?: string): void;
  close(): Promise<void>;
}

async function startFakeCdp(options: {
  targets: TargetInfo[];
  attachDelayMs?: number;
  enableDelayMs?: number;
  holdMethods?: Set<string>;
  blockEnablesForSession?: string;
}): Promise<FakeCdp> {
  const sockets = new Set<any>();
  const held: HeldCommand[] = [];
  const attachTargets: string[] = [];
  const allMethods: string[] = [];
  const enablesBySession = new Map<string, string[]>();
  const inFlightEnablesBySession = new Map<string, number>();
  let inFlightAttaches = 0;

  const state: FakeCdp = {
    port: 0,
    attachTargets,
    allMethods,
    getVersionCount: 0,
    maxConcurrentAttaches: 0,
    maxConcurrentEnablesPerSession: 0,
    enablesBySession,
    held,
    releaseAll(method?: string) {
      for (let i = held.length - 1; i >= 0; i -= 1) {
        if (method && held[i].message.method !== method) continue;
        const { message, socket } = held.splice(i, 1)[0];
        if (socket.readyState !== 1) continue;
        const result =
          message.method === "Target.attachToTarget"
            ? { sessionId: `session-${message.params?.targetId}` }
            : {};
        socket.send(JSON.stringify({ id: message.id, sessionId: message.sessionId, result }));
      }
    },
    async close() {
      for (const socket of sockets) socket.terminate();
      sockets.clear();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    },
  };

  const httpServer: Server = createServer((req, res) => {
    if (req.url === "/json/version") {
      res.writeHead(200, { "Content-Type": "application/json", Connection: "close" });
      res.end(JSON.stringify({ Browser: "FakeChrome/0.0", webSocketDebuggerUrl: "" }));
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
      if (typeof message.method === "string") {
        allMethods.push(message.method);
      }
      if (message.method === "Browser.getVersion") {
        state.getVersionCount += 1;
      }

      if (message.method === "Target.attachToTarget") {
        attachTargets.push(String(message.params?.targetId ?? ""));
      }

      if (message.sessionId && ENABLE_METHODS.has(message.method)) {
        const list = enablesBySession.get(message.sessionId) ?? [];
        list.push(message.method);
        enablesBySession.set(message.sessionId, list);
      }

      if (
        options.blockEnablesForSession &&
        message.sessionId === options.blockEnablesForSession &&
        ENABLE_METHODS.has(message.method)
      ) {
        held.push({ message, socket });
        return;
      }

      if (options.holdMethods?.has(message.method)) {
        held.push({ message, socket });
        return;
      }

      const sendReply = (result: Record<string, unknown>) => {
        if (socket.readyState !== 1) return;
        socket.send(JSON.stringify({ id: message.id, sessionId: message.sessionId, result }));
      };

      if (message.method === "Target.getTargets") {
        sendReply({ targetInfos: options.targets });
        return;
      }

      if (message.method === "Target.attachToTarget") {
        inFlightAttaches += 1;
        state.maxConcurrentAttaches = Math.max(state.maxConcurrentAttaches, inFlightAttaches);
        const sessionId = `session-${message.params?.targetId}`;
        const finish = () => {
          inFlightAttaches -= 1;
          sendReply({ sessionId });
        };
        if (options.attachDelayMs) {
          setTimeout(finish, options.attachDelayMs);
        } else {
          finish();
        }
        return;
      }

      if (message.sessionId && ENABLE_METHODS.has(message.method)) {
        const count = (inFlightEnablesBySession.get(message.sessionId) ?? 0) + 1;
        inFlightEnablesBySession.set(message.sessionId, count);
        state.maxConcurrentEnablesPerSession = Math.max(
          state.maxConcurrentEnablesPerSession,
          count,
        );
        const finish = () => {
          inFlightEnablesBySession.set(
            message.sessionId,
            Math.max(0, (inFlightEnablesBySession.get(message.sessionId) ?? 1) - 1),
          );
          sendReply({});
        };
        if (options.enableDelayMs) {
          setTimeout(finish, options.enableDelayMs);
        } else {
          finish();
        }
        return;
      }

      sendReply({});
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

function makePages(count: number): TargetInfo[] {
  return Array.from({ length: count }, (_, i) => ({
    targetId: `target-${i + 1}`,
    type: "page",
    title: `Page ${i + 1}`,
    url: `https://example.com/${i + 1}`,
  }));
}

async function until(predicate: () => boolean, label: string, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for ${label}`);
}

describe("CdpConnection parallel tab attach and domain enables", () => {
  it("attaches page targets concurrently within the default concurrency bound, enables all 4 domains in parallel, and sends zero Browser.getVersion or Accessibility.enable commands", async () => {
    const targets = makePages(14);
    const fake = await startFakeCdp({
      targets,
      attachDelayMs: 25,
      enableDelayMs: 25,
    });
    const tabManager = new TabStateManager();
    const cdp = new CdpConnection(
      "127.0.0.1",
      fake.port,
      tabManager,
      `ws://127.0.0.1:${fake.port}/devtools/browser/fake`,
      { autoReconnect: false },
    );

    try {
      await cdp.connect();

      assert.equal(fake.getVersionCount, 0, "Browser.getVersion must not be called during attach");
      assert.ok(
        fake.maxConcurrentAttaches > 1,
        `expected concurrent tab attaches (> 1), got ${fake.maxConcurrentAttaches}`,
      );
      assert.ok(
        fake.maxConcurrentAttaches <= DEFAULT_ATTACH_CONCURRENCY,
        `concurrent tab attaches (${fake.maxConcurrentAttaches}) must not exceed ${DEFAULT_ATTACH_CONCURRENCY}`,
      );
      assert.equal(
        fake.maxConcurrentEnablesPerSession,
        4,
        "all four domain enables must be dispatched in parallel per tab",
      );
      assert.equal(
        fake.allMethods.includes("Accessibility.enable"),
        false,
        "Accessibility.enable must never be sent during tab attach",
      );

      for (const target of targets) {
        assert.equal(cdp.hasSession(target.targetId), true, `missing session for ${target.targetId}`);
        assert.ok(tabManager.getTab(target.targetId), `missing tab state for ${target.targetId}`);
        const enabled = new Set(fake.enablesBySession.get(`session-${target.targetId}`) ?? []);
        for (const method of ENABLE_METHODS) {
          assert.ok(enabled.has(method), `${method} must be requested for ${target.targetId}`);
        }
      }
    } finally {
      cdp.disconnect();
      await fake.close();
    }
  });

  it("caps a dialog-blocked tab to ~1x attachEnableTimeoutMs instead of 5x", async () => {
    const targets = makePages(1);
    const fake = await startFakeCdp({
      targets,
      blockEnablesForSession: "session-target-1",
    });
    const tabManager = new TabStateManager();
    const attachEnableTimeoutMs = 120;
    const cdp = new CdpConnection(
      "127.0.0.1",
      fake.port,
      tabManager,
      `ws://127.0.0.1:${fake.port}/devtools/browser/fake`,
      {
        autoReconnect: false,
        attachEnableTimeoutMs,
        connectAttemptTimeoutMs: 500,
      },
    );
    const rejections: unknown[] = [];
    const onReject = (reason: unknown) => rejections.push(reason);
    process.on("unhandledRejection", onReject);

    try {
      const start = performance.now();
      await cdp.connect();
      const elapsedMs = performance.now() - start;

      assert.equal(cdp.hasSession("target-1"), true);
      assert.equal(fake.getVersionCount, 0);
      assert.equal(fake.held.length, 4, "all four blocked domain enables must be in flight");
      assert.equal(
        fake.allMethods.includes("Accessibility.enable"),
        false,
        "Accessibility.enable must never be sent",
      );
      assert.ok(
        elapsedMs < attachEnableTimeoutMs * 3,
        `expected ~1x attachEnableTimeoutMs (${attachEnableTimeoutMs}ms), took ${elapsedMs.toFixed(1)}ms`,
      );
      assert.equal(rejections.length, 0, "no unhandled rejection may surface");
    } finally {
      process.removeListener("unhandledRejection", onReject);
      cdp.disconnect();
      await fake.close();
    }
  });

  it("stops scheduling remaining tabs in the worker pool when attemptSeq advances", async () => {
    const targets = makePages(12);
    const concurrency = 3;
    const holdMethods = new Set(["Target.attachToTarget"]);
    const fake = await startFakeCdp({
      targets,
      holdMethods,
    });
    const tabManager = new TabStateManager();
    const cdp = new CdpConnection(
      "127.0.0.1",
      fake.port,
      tabManager,
      `ws://127.0.0.1:${fake.port}/devtools/browser/fake`,
      {
        autoReconnect: false,
        attachConcurrency: concurrency,
      },
    );

    try {
      const connectPromise = cdp.connect();
      // Wait for the initial bounded batch of workers to issue Target.attachToTarget.
      await until(
        () => fake.held.length === concurrency,
        `initial ${concurrency} Target.attachToTarget calls to be held`,
      );
      // Give the event loop a tick to verify no extra tabs were scheduled beyond the bound.
      await new Promise((resolve) => setTimeout(resolve, 30));
      assert.equal(
        fake.attachTargets.length,
        concurrency,
        "worker pool must not schedule more than attachConcurrency tabs at once",
      );

      // Abandon the in-flight connect attempt before releasing the held replies.
      (cdp as any).attemptSeq += 1;
      holdMethods.clear();
      fake.releaseAll("Target.attachToTarget");

      await assert.rejects(connectPromise, /abandoned/i);
      // Allow any microtasks/timers to settle before checking total attaches.
      await new Promise((resolve) => setTimeout(resolve, 30));

      assert.equal(
        fake.attachTargets.length,
        concurrency,
        "abandoned connect attempt must stop scheduling remaining tabs in the worker pool",
      );
    } finally {
      cdp.disconnect();
      await fake.close();
    }
  });
});
