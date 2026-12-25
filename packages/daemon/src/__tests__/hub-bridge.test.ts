import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { create } from "@bufbuild/protobuf";
import {
  HubMessageSchema,
  type HubMessage,
  type ProviderMessage,
} from "@pinixai/hub-client";
import { HubBridge } from "../hub-bridge.js";
import type { CdpConnection } from "../cdp-connection.js";

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 6; i++) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

interface MockQueue extends AsyncIterable<ProviderMessage> {
  readonly isClosed: boolean;
  push(value: ProviderMessage): void;
  close(): void;
}

interface HubBridgeInternals {
  createProviderClient: () => {
    providerStream: (
      request: AsyncIterable<ProviderMessage>,
      options?: { signal?: AbortSignal },
    ) => AsyncIterable<HubMessage>;
  };
  readWebFile: (fullPath: string) => Promise<Buffer>;
  handleInvoke: (queue: MockQueue, inv: unknown) => Promise<void>;
  handleData: (queue: MockQueue, cmd: unknown) => Promise<void>;
  handleGetClipWeb: (queue: MockQueue, cmd: {
    requestId?: string;
    path?: string;
    ifNoneMatch?: string;
    offset?: bigint;
    length?: bigint;
  }) => Promise<void>;
  scheduleReconnect: () => void;
  reconnectTimer: ReturnType<typeof setTimeout> | null;
}

function createBridge(): { bridge: HubBridge; internals: HubBridgeInternals } {
  const bridge = new HubBridge({
    hubUrl: "https://127.0.0.1:1/none",
    cdp: undefined as unknown as CdpConnection,
  });
  return { bridge, internals: bridge as unknown as HubBridgeInternals };
}

function makeRegisterAcceptedMessage(): HubMessage {
  return create(HubMessageSchema, {
    payload: {
      case: "registerResponse",
      value: { accepted: true, message: "" },
    },
  });
}

function makeGetClipWebMessage(requestId: string, path = "view.html"): HubMessage {
  return create(HubMessageSchema, {
    payload: {
      case: "getClipWebCommand",
      value: { requestId, path },
    },
  });
}

async function collectOutboundMessages(queue: AsyncIterable<ProviderMessage>): Promise<ProviderMessage[]> {
  const messages: ProviderMessage[] = [];
  for await (const msg of queue) {
    messages.push(msg);
  }
  return messages;
}

describe("HubBridge disconnect queue guards and rejection handling", () => {
  it("exits cleanly when Hub stream closes while readFileAsync is pending and still schedules reconnect", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on("unhandledRejection", onUnhandled);

    const { bridge, internals } = createBridge();
    const fileReadStarted = createDeferred<void>();
    const fileReadDeferred = createDeferred<Buffer>();
    const streamEndDeferred = createDeferred<void>();
    const reconnectCalled = createDeferred<void>();
    const queueCaptured = createDeferred<MockQueue>();

    let outboundMessagesPromise: Promise<ProviderMessage[]> | null = null;
    let reconnectCount = 0;

    const origScheduleReconnect = internals.scheduleReconnect.bind(bridge);
    internals.scheduleReconnect = () => {
      reconnectCount++;
      origScheduleReconnect();
      reconnectCalled.resolve();
    };

    internals.readWebFile = () => {
      fileReadStarted.resolve();
      return fileReadDeferred.promise;
    };

    internals.createProviderClient = () => ({
      providerStream(request: AsyncIterable<ProviderMessage>): AsyncIterable<HubMessage> {
        queueCaptured.resolve(request as MockQueue);
        outboundMessagesPromise = collectOutboundMessages(request);
        return {
          async *[Symbol.asyncIterator]() {
            yield makeRegisterAcceptedMessage();
            yield makeGetClipWebMessage("req-disconnect-resolve");
            await fileReadStarted.promise;
            await streamEndDeferred.promise;
          },
        };
      },
    });

    try {
      bridge.start();
      await fileReadStarted.promise;

      const capturedQueue = await queueCaptured.promise;
      assert.equal(capturedQueue.isClosed, false, "queue should be open while stream is active");

      // Simulate Hub stream dropping while readFileAsync is still pending.
      streamEndDeferred.resolve();
      await reconnectCalled.promise;

      assert.equal(capturedQueue.isClosed, true, "queue should be closed in runStream finally block");
      assert.equal(reconnectCount, 1, "scheduleReconnect should run after stream closes");
      assert.ok(internals.reconnectTimer !== null, "reconnect timer should be armed");

      // Now resolve the in-flight file read after the queue is already closed.
      fileReadDeferred.resolve(Buffer.from("<!DOCTYPE html><html></html>", "utf8"));
      await flushMicrotasks();

      const outbound = await outboundMessagesPromise!;
      assert.equal(unhandled.length, 0, `expected no unhandled rejections, got: ${String(unhandled[0])}`);
      assert.equal(outbound.length, 1, "only the initial register message should be sent");
      assert.equal(outbound[0].payload.case, "register");
    } finally {
      bridge.stop();
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("drops ENOENT error frames silently when Hub stream closes before readFileAsync rejects", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on("unhandledRejection", onUnhandled);

    const { bridge, internals } = createBridge();
    const fileReadStarted = createDeferred<void>();
    const fileReadDeferred = createDeferred<Buffer>();
    const streamEndDeferred = createDeferred<void>();
    const reconnectCalled = createDeferred<void>();
    const queueCaptured = createDeferred<MockQueue>();

    let outboundMessagesPromise: Promise<ProviderMessage[]> | null = null;

    const origScheduleReconnect = internals.scheduleReconnect.bind(bridge);
    internals.scheduleReconnect = () => {
      origScheduleReconnect();
      reconnectCalled.resolve();
    };

    internals.readWebFile = () => {
      fileReadStarted.resolve();
      return fileReadDeferred.promise;
    };

    internals.createProviderClient = () => ({
      providerStream(request: AsyncIterable<ProviderMessage>): AsyncIterable<HubMessage> {
        queueCaptured.resolve(request as MockQueue);
        outboundMessagesPromise = collectOutboundMessages(request);
        return {
          async *[Symbol.asyncIterator]() {
            yield makeRegisterAcceptedMessage();
            yield makeGetClipWebMessage("req-disconnect-enoent");
            await fileReadStarted.promise;
            await streamEndDeferred.promise;
          },
        };
      },
    });

    try {
      bridge.start();
      await fileReadStarted.promise;

      const capturedQueue = await queueCaptured.promise;
      streamEndDeferred.resolve();
      await reconnectCalled.promise;
      assert.equal(capturedQueue.isClosed, true);

      const enoent = Object.assign(new Error("ENOENT: no such file or directory"), { code: "ENOENT" });
      fileReadDeferred.reject(enoent);
      await flushMicrotasks();

      const outbound = await outboundMessagesPromise!;
      assert.equal(unhandled.length, 0, "closed-queue ENOENT must not emit an unhandled rejection");
      assert.equal(outbound.length, 1, "no not_found error frame should be pushed after disconnect");
      assert.equal(outbound[0].payload.case, "register");
    } finally {
      bridge.stop();
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("treats closed-queue push errors as benign disconnects without sending not_found", async () => {
    const { internals } = createBridge();
    const pushed: ProviderMessage[] = [];
    let pushAttempts = 0;

    // Queue without an `isClosed` property that throws the AsyncMessageQueue closed error.
    const throwingQueue = {
      push(msg: ProviderMessage): void {
        pushAttempts++;
        pushed.push(msg);
        throw new Error("queue is closed");
      },
    } as unknown as MockQueue;

    await internals.handleGetClipWeb(throwingQueue, { requestId: "req-closed-throw", path: "view.html" });

    assert.equal(pushAttempts, 1, "catch block must not attempt a second not_found push");
    assert.equal(pushed.length, 1);
    assert.equal(pushed[0].payload.case, "getClipWebResult");
    assert.equal(pushed[0].payload.value.error, undefined);
  });

  it("catches unexpected rejections from fire-and-forget command handlers in runStream and respects stopped", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on("unhandledRejection", onUnhandled);

    const errors: string[] = [];
    const origConsoleError = console.error;
    console.error = (...args: unknown[]) => {
      errors.push(args.map(String).join(" "));
    };

    const { bridge, internals } = createBridge();
    const dispatched = createDeferred<void>();
    const streamEndDeferred = createDeferred<void>();

    internals.handleInvoke = async () => {
      throw new Error("boom invoke");
    };
    internals.handleData = async () => {
      throw new Error("boom data");
    };
    internals.handleGetClipWeb = async () => {
      dispatched.resolve();
      throw new Error("boom getClipWeb");
    };

    internals.createProviderClient = () => ({
      providerStream(request: AsyncIterable<ProviderMessage>): AsyncIterable<HubMessage> {
        void collectOutboundMessages(request);
        return {
          async *[Symbol.asyncIterator]() {
            yield makeRegisterAcceptedMessage();
            yield create(HubMessageSchema, {
              payload: {
                case: "invokeCommand",
                value: { requestId: "inv-1", clipName: "browser", command: "tab_list" },
              },
            });
            yield create(HubMessageSchema, {
              payload: {
                case: "dataCommand",
                value: { requestId: "data-1", clipName: "browser", operation: "list" },
              },
            });
            yield makeGetClipWebMessage("web-1");
            await dispatched.promise;
            await streamEndDeferred.promise;
          },
        };
      },
    });

    try {
      bridge.start();
      await dispatched.promise;
      await flushMicrotasks();

      assert.equal(unhandled.length, 0, "fire-and-forget handler rejections must be caught");
      assert.ok(errors.some((line) => line.includes("boom invoke")), "should log invokeCommand rejection");
      assert.ok(errors.some((line) => line.includes("boom data")), "should log dataCommand rejection");
      assert.ok(errors.some((line) => line.includes("boom getClipWeb")), "should log getClipWebCommand rejection");

      streamEndDeferred.resolve();
    } finally {
      bridge.stop();
      console.error = origConsoleError;
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("suppresses handler rejection logs after HubBridge.stop()", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on("unhandledRejection", onUnhandled);

    const errors: string[] = [];
    const origConsoleError = console.error;
    console.error = (...args: unknown[]) => {
      errors.push(args.map(String).join(" "));
    };

    const { bridge, internals } = createBridge();
    const handlerStarted = createDeferred<void>();
    const handlerReject = createDeferred<void>();

    internals.handleGetClipWeb = async () => {
      handlerStarted.resolve();
      await handlerReject.promise;
      throw new Error("suppressed after stop");
    };

    internals.createProviderClient = () => ({
      providerStream(
        request: AsyncIterable<ProviderMessage>,
        options?: { signal?: AbortSignal },
      ): AsyncIterable<HubMessage> {
        void collectOutboundMessages(request);
        return {
          async *[Symbol.asyncIterator]() {
            yield makeRegisterAcceptedMessage();
            yield makeGetClipWebMessage("web-stop");
            await handlerStarted.promise;
            await new Promise<void>((resolve) => {
              if (options?.signal?.aborted) { resolve(); return; }
              options?.signal?.addEventListener("abort", () => resolve(), { once: true });
            });
          },
        };
      },
    });

    try {
      bridge.start();
      await handlerStarted.promise;

      bridge.stop();
      errors.length = 0;

      handlerReject.resolve();
      await flushMicrotasks();

      assert.equal(unhandled.length, 0, "rejection after stop must still be caught");
      assert.equal(
        errors.some((line) => line.includes("suppressed after stop")),
        false,
        "rejection logs should be suppressed when bridge is stopped",
      );
    } finally {
      bridge.stop();
      console.error = origConsoleError;
      process.off("unhandledRejection", onUnhandled);
    }
  });
});
