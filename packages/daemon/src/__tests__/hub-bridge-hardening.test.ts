/**
 * Hardening tests for HubBridge, AsyncMessageQueue, executeBrowserCommand(),
 * and ensureStreamer() / stopStreamer().
 */

import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import { create } from "@bufbuild/protobuf";
import {
  HubMessageSchema,
  RegisterResponseSchema,
  HeartbeatSchema,
  type HubMessage,
} from "@pinixai/hub-client";
import {
  AsyncMessageQueue,
  HubBridge,
  ensureStreamer,
  stopStreamer,
  __streamerTestHooks,
  type ProviderClient,
} from "../hub-bridge.js";
import type { CdpConnection } from "../cdp-connection.js";

function createFakeChild(): ChildProcess & { killCalls: number; emitExit(code: number | null): void } {
  const emitter = new EventEmitter() as ChildProcess & {
    killCalls: number;
    emitExit(code: number | null): void;
  };
  (emitter as any).killed = false;
  (emitter as any).stdout = new EventEmitter();
  (emitter as any).stderr = new EventEmitter();
  emitter.killCalls = 0;
  emitter.kill = (() => {
    emitter.killCalls += 1;
    (emitter as any).killed = true;
    return true;
  }) as ChildProcess["kill"];
  emitter.emitExit = (code: number | null) => {
    emitter.emit("exit", code, null);
  };
  return emitter;
}

async function until(predicate: () => boolean, label: string, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`timed out waiting for ${label}`);
}

describe("AsyncMessageQueue bounds", () => {
  it("enforces maxSize and refuses unbounded growth past its cap", async () => {
    const queue = new AsyncMessageQueue<number>(3);
    queue.push(1);
    queue.push(2);
    queue.push(3);
    assert.equal(queue.size, 3);

    assert.throws(() => queue.push(4), /queue is full/i);
    assert.equal(queue.size, 3, "queue size must not grow past cap");

    // Draining an item allows pushing again
    const first = await queue.next();
    assert.deepEqual(first, { done: false, value: 1 });
    assert.equal(queue.size, 2);

    queue.push(4);
    assert.equal(queue.size, 3);
    queue.close();
  });

  it("delivers directly to a waiting consumer without buffering", async () => {
    const queue = new AsyncMessageQueue<string>(1);
    const waiting = queue.next();
    queue.push("direct");
    assert.equal(queue.size, 0);
    assert.deepEqual(await waiting, { done: false, value: "direct" });
    queue.close();
  });
});

describe("HubBridge heartbeat liveness & reconnect", () => {
  it("stays alive while pongs arrive, then aborts and schedules reconnect when pongs stop", async () => {
    let connectCount = 0;
    let sendPongs = true;
    const abortedStreams: number[] = [];

    const clientFactory = (): ProviderClient => ({
      providerStream(request, options) {
        const streamId = ++connectCount;
        const incoming = new AsyncMessageQueue<HubMessage>(64);

        // Immediately acknowledge registration
        incoming.push(create(HubMessageSchema, {
          payload: {
            case: "registerResponse",
            value: create(RegisterResponseSchema, { accepted: true }),
          },
        }));

        // Consume outgoing provider messages (register + pings)
        void (async () => {
          try {
            for await (const msg of request) {
              if (msg.payload.case === "ping" && sendPongs) {
                incoming.push(create(HubMessageSchema, {
                  payload: {
                    case: "pong",
                    value: create(HeartbeatSchema, { sentAtUnixMs: msg.payload.value.sentAtUnixMs }),
                  },
                }));
              }
            }
          } catch {
            // Expected when queue fails or closes on abort
          }
        })();

        const onAbort = () => {
          abortedStreams.push(streamId);
          incoming.fail(options?.signal?.reason ?? new Error("aborted"));
        };
        options?.signal?.addEventListener("abort", onAbort, { once: true });

        return incoming;
      },
    });

    const bridge = new HubBridge({
      hubUrl: "http://127.0.0.1:1",
      cdp: {} as CdpConnection,
      heartbeatIntervalMs: 25,
      heartbeatTimeoutMs: 75,
      reconnectDelayMs: 30,
      clientFactory,
    });

    try {
      bridge.start();
      await until(() => connectCount === 1, "initial stream connect");

      // Let several ping/pong cycles run while pongs are enabled
      await new Promise((r) => setTimeout(r, 120));
      assert.equal(connectCount, 1, "stream must stay alive while pongs arrive");
      assert.equal(abortedStreams.length, 0);

      // Stop replying with pongs — stream must abort and reconnect
      sendPongs = false;
      await until(() => connectCount >= 2, "reconnect after missing pongs", 2000);
      assert.ok(abortedStreams.includes(1), "first stream must have been aborted on pong timeout");
    } finally {
      bridge.stop();
    }
  });
});

describe("HubBridge.executeBrowserCommand() outer timeout", () => {
  it("returns a timeout error when dispatchRequest() stalls past the outer timeout budget", async () => {
    const stalledCdp = {
      connected: true,
      getTargets: () => new Promise(() => {}), // never resolves
      ensurePageTarget: () => new Promise(() => {}), // never resolves
      waitForCommandWindow: async () => {},
    } as unknown as CdpConnection;

    const bridge = new HubBridge({
      hubUrl: "http://127.0.0.1:1",
      cdp: stalledCdp,
      commandTimeoutMs: 60,
    });

    const internals = bridge as unknown as {
      executeBrowserCommand(cmdName: string, input: Record<string, unknown>): Promise<unknown>;
    };

    const started = Date.now();
    // commandTimer is intentionally unref'd and the mock CDP holds no real
    // socket handle, so keep the event loop alive for the bounded test window.
    const keepAlive = setTimeout(() => {}, 1000);
    try {
      await assert.rejects(
        () => internals.executeBrowserCommand("tab_list", {}),
        /Command timeout/,
      );
      assert.ok(Date.now() - started < 1000, "remote command must settle at outer timeout budget");
    } finally {
      clearTimeout(keepAlive);
    }
  });
});

describe("ensureStreamer() singleflight locking & cleanup", () => {
  afterEach(() => {
    __streamerTestHooks.reset();
  });

  it("serializes concurrent ensureStreamer() calls and spawns only one child process", async () => {
    let spawnCount = 0;
    let healthChecks = 0;
    const child = createFakeChild();

    __streamerTestHooks.setDeps({
      ensureBinary: async () => {
        await new Promise((r) => setTimeout(r, 30));
        return "/fake/bb-viewer";
      },
      fetchTurnCredentials: async () => {
        await new Promise((r) => setTimeout(r, 30));
        return null;
      },
      spawn: () => {
        spawnCount += 1;
        return child;
      },
      fetchHealth: async () => {
        healthChecks += 1;
        return { ok: healthChecks >= 2 };
      },
      healthTimeoutMs: 1000,
      healthPollMs: 15,
    });

    await Promise.all([ensureStreamer(), ensureStreamer(), ensureStreamer()]);
    assert.equal(spawnCount, 1, "concurrent ensureStreamer() calls must spawn at most one child");
    assert.equal(__streamerTestHooks.getProcess(), child);
  });

  it("kills the spawned child and resets streamerProcess to null on /health timeout", async () => {
    const child = createFakeChild();

    __streamerTestHooks.setDeps({
      ensureBinary: async () => "/fake/bb-viewer",
      fetchTurnCredentials: async () => null,
      spawn: () => child,
      fetchHealth: async () => ({ ok: false }),
      healthTimeoutMs: 70,
      healthPollMs: 15,
    });

    await assert.rejects(
      () => ensureStreamer(),
      /Streamer did not become healthy/,
    );
    assert.equal(child.killCalls, 1, "timed-out child must be killed");
    assert.equal(__streamerTestHooks.getProcess(), null, "streamerProcess must be reset to null");
  });

  it("stops polling early when the spawned child exits during startup", async () => {
    const child = createFakeChild();
    let healthChecks = 0;

    __streamerTestHooks.setDeps({
      ensureBinary: async () => "/fake/bb-viewer",
      fetchTurnCredentials: async () => null,
      spawn: () => {
        setTimeout(() => child.emitExit(1), 25);
        return child;
      },
      fetchHealth: async () => {
        healthChecks += 1;
        return { ok: false };
      },
      healthTimeoutMs: 5000,
      healthPollMs: 500,
    });

    const started = Date.now();
    await assert.rejects(
      () => ensureStreamer(),
      /Streamer exited during startup/,
    );
    assert.ok(Date.now() - started < 500, "must abort immediately when child exits instead of waiting for 5s timeout");
    assert.equal(healthChecks, 0, "should not keep polling after child exit");
    assert.equal(__streamerTestHooks.getProcess(), null);
  });

  it("kills the spawned child and resets streamerProcess when stopStreamer() runs during startup", async () => {
    const child = createFakeChild();

    __streamerTestHooks.setDeps({
      ensureBinary: async () => "/fake/bb-viewer",
      fetchTurnCredentials: async () => null,
      spawn: () => {
        setTimeout(() => stopStreamer(), 25);
        return child;
      },
      fetchHealth: async () => ({ ok: false }),
      healthTimeoutMs: 5000,
      healthPollMs: 500,
    });

    const started = Date.now();
    await assert.rejects(
      () => ensureStreamer(),
      /Streamer stopped during startup/,
    );
    assert.ok(Date.now() - started < 500, "must abort promptly when stopStreamer() runs");
    assert.ok(child.killCalls >= 1, "child must be killed by stopStreamer()");
    assert.equal(__streamerTestHooks.getProcess(), null);
  });
});
