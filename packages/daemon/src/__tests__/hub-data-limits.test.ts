/**
 * Regression tests for Hub DataCommand size limits, per-clip storage quotas,
 * gRPC readMaxBytes enforcement, and direct binary DataResult encoding.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createServer as createHttp2Server, type ServerHttp2Session } from "node:http2";
import type { AddressInfo } from "node:net";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { create } from "@bufbuild/protobuf";
import { connectNodeAdapter } from "@connectrpc/connect-node";
import {
  HubMessageSchema,
  HubService,
  RegisterResponseSchema,
  type DataCommand,
  type HubMessage,
  type ProviderMessage,
} from "@pinixai/hub-client";
import type { CdpConnection } from "../cdp-connection.js";
import {
  DEFAULT_MAX_CLIP_DATA_BYTES,
  DEFAULT_MAX_DATA_FILE_BYTES,
  GRPC_FRAME_OVERHEAD_BYTES,
  HubBridge,
  getGrpcReadMaxBytes,
  getMaxClipDataBytes,
  getMaxDataFileBytes,
  handleDataCommand,
} from "../hub-bridge.js";

function withTempPinixHome<T>(fn: (pinixHome: string, clipDir: string) => Promise<T>): Promise<T> {
  const pinixHome = mkdtempSync(join(tmpdir(), "bb-hub-data-limits-"));
  const clipDir = join(pinixHome, "data", "browser");
  const prevHome = process.env.PINIX_HOME;
  const prevToken = process.env.BB_CLIP_TOKEN;
  const prevPinixToken = process.env.PINIX_CLIP_TOKEN;
  process.env.PINIX_HOME = pinixHome;
  delete process.env.BB_CLIP_TOKEN;
  delete process.env.PINIX_CLIP_TOKEN;
  return fn(pinixHome, clipDir).finally(() => {
    if (prevHome === undefined) delete process.env.PINIX_HOME;
    else process.env.PINIX_HOME = prevHome;
    if (prevToken === undefined) delete process.env.BB_CLIP_TOKEN;
    else process.env.BB_CLIP_TOKEN = prevToken;
    if (prevPinixToken === undefined) delete process.env.PINIX_CLIP_TOKEN;
    else process.env.PINIX_CLIP_TOKEN = prevPinixToken;
    rmSync(pinixHome, { recursive: true, force: true });
  });
}

async function withEnv<T>(overrides: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> {
  const previous = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(overrides)) {
    previous.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return await fn();
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

type DataCmdFields = Partial<Pick<DataCommand, "requestId" | "clipName" | "operation" | "path" | "content" | "mime">>;

function makeDataCmd(fields: DataCmdFields): DataCommand {
  const msg = create(HubMessageSchema, {
    payload: {
      case: "dataCommand",
      value: {
        requestId: "req-1",
        clipName: "browser",
        operation: "read",
        path: "",
        ...fields,
      },
    },
  });
  assert.equal(msg.payload.case, "dataCommand");
  return msg.payload.value;
}

async function driveHandleData(cmd: DataCmdFields): Promise<ProviderMessage["payload"]> {
  const bridge = new HubBridge({
    hubUrl: "http://127.0.0.1:1",
    cdp: undefined as unknown as CdpConnection,
  });
  const internals = bridge as unknown as {
    handleData(queue: { push(msg: ProviderMessage): void }, c: DataCommand): Promise<void>;
  };
  const sent: ProviderMessage[] = [];
  await internals.handleData({ push: (m) => { sent.push(m); } }, makeDataCmd(cmd));
  assert.equal(sent.length, 1, "expected exactly one dataResult per request");
  return sent[0].payload;
}

describe("DataCommand size limit env parsing", () => {
  it("uses safe defaults when env vars are unset", () => {
    assert.equal(getMaxDataFileBytes({}), DEFAULT_MAX_DATA_FILE_BYTES);
    assert.equal(getMaxClipDataBytes({}), DEFAULT_MAX_CLIP_DATA_BYTES);
    assert.equal(getGrpcReadMaxBytes({}), DEFAULT_MAX_DATA_FILE_BYTES + GRPC_FRAME_OVERHEAD_BYTES);
  });

  it("accepts valid positive integer env overrides", () => {
    assert.equal(getMaxDataFileBytes({ BB_MAX_DATA_FILE_BYTES: "4096" }), 4096);
    assert.equal(getMaxDataFileBytes({ BB_MAX_DATA_FILE_BYTES: "  8192  " }), 8192);
    assert.equal(getMaxClipDataBytes({ BB_MAX_CLIP_DATA_BYTES: "65536" }), 65536);
    assert.equal(
      getGrpcReadMaxBytes({ BB_MAX_DATA_FILE_BYTES: "4096" }),
      4096 + GRPC_FRAME_OVERHEAD_BYTES,
    );
  });

  it("falls back to safe defaults on negative, zero, non-numeric, float, or overflow values", () => {
    const invalidValues = ["", "   ", "0", "-1", "-1024", "1.5", "10mb", "abc", "NaN", "Infinity", "1e6", "99999999999999999999"];
    for (const raw of invalidValues) {
      assert.equal(
        getMaxDataFileBytes({ BB_MAX_DATA_FILE_BYTES: raw }),
        DEFAULT_MAX_DATA_FILE_BYTES,
        `expected default for BB_MAX_DATA_FILE_BYTES=${JSON.stringify(raw)}`,
      );
      assert.equal(
        getMaxClipDataBytes({ BB_MAX_CLIP_DATA_BYTES: raw }),
        DEFAULT_MAX_CLIP_DATA_BYTES,
        `expected default for BB_MAX_CLIP_DATA_BYTES=${JSON.stringify(raw)}`,
      );
    }
  });

  it("clamps gRPC readMaxBytes to 32-bit unsigned max", () => {
    assert.equal(
      getGrpcReadMaxBytes({ BB_MAX_DATA_FILE_BYTES: String(0xffffffff) }),
      0xffffffff,
    );
  });
});

describe("handleDataCommand size limits and async I/O", () => {
  it("writes and reads payloads up to the single-file limit and preserves binary bytes", async () => {
    await withTempPinixHome(async (pinixHome, clipDir) => {
      const env = { PINIX_HOME: pinixHome, BB_MAX_DATA_FILE_BYTES: "256", BB_MAX_CLIP_DATA_BYTES: "512" };
      const payload = new Uint8Array(256);
      for (let i = 0; i < payload.length; i++) payload[i] = i;

      const writeRes = await handleDataCommand(
        makeDataCmd({ operation: "write", path: "nested/all-bytes.bin", content: payload }),
        env,
      );
      assert.equal(writeRes.uri, "pinix://browser/nested/all-bytes.bin");
      assert.equal(existsSync(join(clipDir, "nested", "all-bytes.bin")), true);

      const readRes = await handleDataCommand(
        makeDataCmd({ operation: "read", path: "nested/all-bytes.bin" }),
        env,
      );
      assert.ok(readRes.content instanceof Uint8Array);
      assert.deepEqual(Array.from(readRes.content), Array.from(payload));
    });
  });

  it("rejects oversized writes without creating or modifying files on disk", async () => {
    await withTempPinixHome(async (pinixHome, clipDir) => {
      const env = { PINIX_HOME: pinixHome, BB_MAX_DATA_FILE_BYTES: "64", BB_MAX_CLIP_DATA_BYTES: "512" };
      const oversized = new Uint8Array(65).fill(0x41);

      await assert.rejects(
        () => handleDataCommand(makeDataCmd({ operation: "write", path: "too-big.bin", content: oversized }), env),
        /Data payload too large \(65 bytes exceeds limit of 64 bytes\)/,
      );
      assert.equal(existsSync(join(clipDir, "too-big.bin")), false, "oversized file must not be written");
    });
  });

  it("enforces per-clip quota and accounts for existing file size on overwrite", async () => {
    await withTempPinixHome(async (pinixHome, clipDir) => {
      const env = { PINIX_HOME: pinixHome, BB_MAX_DATA_FILE_BYTES: "100", BB_MAX_CLIP_DATA_BYTES: "120" };

      await handleDataCommand(
        makeDataCmd({ operation: "write", path: "a.bin", content: new Uint8Array(60).fill(0x61) }),
        env,
      );
      await handleDataCommand(
        makeDataCmd({ operation: "write", path: "b.bin", content: new Uint8Array(60).fill(0x62) }),
        env,
      );

      // Total is now 120 / 120 bytes. A new file of 1 byte must be rejected.
      await assert.rejects(
        () => handleDataCommand(makeDataCmd({ operation: "write", path: "c.bin", content: new Uint8Array([0x63]) }), env),
        /Clip data quota exceeded/,
      );
      assert.equal(existsSync(join(clipDir, "c.bin")), false);

      // Overwriting a.bin with 60 bytes stays at 120 / 120 and must succeed.
      const replacement = new Uint8Array(60).fill(0x7a);
      await handleDataCommand(
        makeDataCmd({ operation: "write", path: "a.bin", content: replacement }),
        env,
      );
      assert.deepEqual(Array.from(readFileSync(join(clipDir, "a.bin"))), Array.from(replacement));

      // Overwriting a.bin with 61 bytes would bring total to 121 > 120: must fail and preserve a.bin.
      await assert.rejects(
        () => handleDataCommand(makeDataCmd({ operation: "write", path: "a.bin", content: new Uint8Array(61).fill(0x78) }), env),
        /Clip data quota exceeded/,
      );
      assert.deepEqual(Array.from(readFileSync(join(clipDir, "a.bin"))), Array.from(replacement));
    });
  });

  it("updates cached clip bytes on delete and allows subsequent writes within quota", async () => {
    await withTempPinixHome(async (pinixHome, clipDir) => {
      const env = { PINIX_HOME: pinixHome, BB_MAX_DATA_FILE_BYTES: "100", BB_MAX_CLIP_DATA_BYTES: "120" };

      await handleDataCommand(
        makeDataCmd({ operation: "write", path: "a.bin", content: new Uint8Array(60).fill(0x61) }),
        env,
      );
      await handleDataCommand(
        makeDataCmd({ operation: "write", path: "b.bin", content: new Uint8Array(60).fill(0x62) }),
        env,
      );
      await assert.rejects(
        () => handleDataCommand(makeDataCmd({ operation: "write", path: "c.bin", content: new Uint8Array(10) }), env),
        /Clip data quota exceeded/,
      );

      // Deleting a.bin frees 60 bytes so writing a 60-byte c.bin succeeds.
      await handleDataCommand(makeDataCmd({ operation: "delete", path: "a.bin" }), env);
      assert.equal(existsSync(join(clipDir, "a.bin")), false);

      await handleDataCommand(
        makeDataCmd({ operation: "write", path: "c.bin", content: new Uint8Array(60).fill(0x63) }),
        env,
      );
      assert.equal(existsSync(join(clipDir, "c.bin")), true);

      // Deleting a missing file still throws ENOENT.
      await assert.rejects(
        () => handleDataCommand(makeDataCmd({ operation: "delete", path: "missing.bin" }), env),
        /ENOENT/,
      );
    });
  });

  it("enforces exact quota across concurrent writes and reconciles external additions and removals", async () => {
    await withTempPinixHome(async (pinixHome, clipDir) => {
      const env = { PINIX_HOME: pinixHome, BB_MAX_DATA_FILE_BYTES: "50", BB_MAX_CLIP_DATA_BYTES: "100" };

      // 4 concurrent 40-byte writes against a 100-byte quota: exactly 2 must succeed and 2 must fail.
      const results = await Promise.allSettled(
        [0, 1, 2, 3].map((i) =>
          handleDataCommand(
            makeDataCmd({ operation: "write", path: `concurrent-${i}.bin`, content: new Uint8Array(40).fill(i) }),
            env,
          ),
        ),
      );
      const fulfilled = results.filter((r) => r.status === "fulfilled");
      const rejected = results.filter((r) => r.status === "rejected");
      assert.equal(fulfilled.length, 2, "exactly two 40-byte writes fit in 100-byte quota");
      assert.equal(rejected.length, 2, "remaining two writes must be rejected");

      // External file addition (simulating daemon screenshot bypassing withClipWriteLock):
      // total on disk is now 80 + 20 = 100 bytes; next 1-byte write must reconcile and fail.
      writeFileSync(join(clipDir, "external-shot.png"), Buffer.alloc(20, 0xaa));
      await assert.rejects(
        () => handleDataCommand(makeDataCmd({ operation: "write", path: "over.bin", content: new Uint8Array(1) }), env),
        /Clip data quota exceeded/,
      );

      // External file removal: removing external-shot.png frees 20 bytes; reconciling allows a 20-byte write.
      rmSync(join(clipDir, "external-shot.png"));
      await handleDataCommand(
        makeDataCmd({ operation: "write", path: "fits.bin", content: new Uint8Array(20).fill(0x55) }),
        env,
      );
      assert.equal(existsSync(join(clipDir, "fits.bin")), true);
    });
  });

  it("handles 2,000 files quickly with parallel directory scanning and cached steady-state writes", async () => {
    await withTempPinixHome(async (pinixHome, clipDir) => {
      const shotsDir = join(clipDir, "screenshots");
      mkdirSync(shotsDir, { recursive: true });
      const payload = Buffer.alloc(16, 0x11);
      for (let i = 0; i < 2000; i++) {
        writeFileSync(join(shotsDir, `shot-${i}.png`), payload);
      }

      const env = {
        PINIX_HOME: pinixHome,
        BB_MAX_DATA_FILE_BYTES: String(1024 * 1024),
        BB_MAX_CLIP_DATA_BYTES: String(50 * 1024 * 1024),
      };

      // Cold write triggers parallel directory scan (2,000 * 16 = 32,000 bytes).
      await handleDataCommand(
        makeDataCmd({ operation: "write", path: "warm-0.bin", content: new Uint8Array(100) }),
        env,
      );

      // Subsequent steady-state writes hit the cache without rescanning 2,000 files.
      const start = performance.now();
      for (let i = 1; i <= 10; i++) {
        await handleDataCommand(
          makeDataCmd({ operation: "write", path: `warm-${i}.bin`, content: new Uint8Array(100) }),
          env,
        );
      }
      const elapsedMs = performance.now() - start;
      assert.ok(elapsedMs < 2000, `10 cached writes across 2,000-file clip took ${elapsedMs.toFixed(1)}ms`);
    });
  });

  it("rejects reading a file on disk that exceeds the single-file limit via stat precheck", async () => {
    await withTempPinixHome(async (pinixHome, clipDir) => {
      mkdirSync(clipDir, { recursive: true });
      writeFileSync(join(clipDir, "preexisting-large.bin"), Buffer.alloc(1025, 0x42));

      const env = { PINIX_HOME: pinixHome, BB_MAX_DATA_FILE_BYTES: "1024" };
      await assert.rejects(
        () => handleDataCommand(makeDataCmd({ operation: "read", path: "preexisting-large.bin" }), env),
        /Data file too large to read \(1025 bytes exceeds limit of 1024 bytes\)/,
      );
    });
  });

  it("delivers raw binary content, list, stat, delete, and errors through HubBridge.handleData", async () => {
    await withTempPinixHome(async (_pinixHome, clipDir) => {
      await withEnv({ BB_MAX_DATA_FILE_BYTES: "128", BB_MAX_CLIP_DATA_BYTES: "256" }, async () => {
        const binary = new Uint8Array([0x00, 0xff, 0x7f, 0x80, 0x10]);

        const writePayload = await driveHandleData({ operation: "write", path: "bin.dat", content: binary });
        assert.equal(writePayload.case, "dataResult");
        assert.equal(writePayload.value.error, undefined);
        assert.equal(writePayload.value.uri, "pinix://browser/bin.dat");

        const readPayload = await driveHandleData({ operation: "read", path: "bin.dat" });
        assert.equal(readPayload.case, "dataResult");
        assert.equal(readPayload.value.error, undefined);
        assert.deepEqual(Array.from(readPayload.value.content), Array.from(binary));

        const statPayload = await driveHandleData({ operation: "stat", path: "bin.dat" });
        assert.equal(statPayload.case, "dataResult");
        assert.equal(statPayload.value.error, undefined);
        assert.equal(statPayload.value.stat?.size, 5n);

        const listPayload = await driveHandleData({ operation: "list", path: "" });
        assert.equal(listPayload.case, "dataResult");
        assert.equal(listPayload.value.error, undefined);
        assert.equal(listPayload.value.entries.length, 1);
        assert.equal(listPayload.value.entries[0].name, "bin.dat");
        assert.equal(listPayload.value.entries[0].size, 5n);

        // Oversized write returns HubError in dataResult without writing
        const errPayload = await driveHandleData({
          operation: "write",
          path: "over.dat",
          content: new Uint8Array(129).fill(0x55),
        });
        assert.equal(errPayload.case, "dataResult");
        assert.match(errPayload.value.error?.message ?? "", /Data payload too large/);
        assert.equal(existsSync(join(clipDir, "over.dat")), false);

        const delPayload = await driveHandleData({ operation: "delete", path: "bin.dat" });
        assert.equal(delPayload.case, "dataResult");
        assert.equal(delPayload.value.error, undefined);
        assert.equal(existsSync(join(clipDir, "bin.dat")), false);
      });
    });
  });
});

describe("HubBridge gRPC ProviderStream size enforcement", () => {
  it("rejects oversized DataCommand writes and reads over HTTP/2 gRPC without writing to disk", async () => {
    await withTempPinixHome(async (_pinixHome, clipDir) => {
      await withEnv({ BB_MAX_DATA_FILE_BYTES: "1024", BB_MAX_CLIP_DATA_BYTES: "4096" }, async () => {
        const results = new Map<string, Extract<ProviderMessage["payload"], { case: "dataResult" }>["value"]>();
        let resolveDone!: () => void;
        const done = new Promise<void>((r) => { resolveDone = r; });

        // Pre-create an oversized file on disk to test `read` rejection over gRPC.
        mkdirSync(clipDir, { recursive: true });
        writeFileSync(join(clipDir, "disk-oversized.bin"), Buffer.alloc(2048, 0x43));

        const handler = connectNodeAdapter({
          routes: (router) => {
            router.service(HubService, {
              async *providerStream(req): AsyncIterable<HubMessage> {
                const outgoing: HubMessage[] = [];
                let wake: (() => void) | null = null;
                let ended = false;
                const notify = () => {
                  const w = wake;
                  wake = null;
                  if (w) w();
                };
                const push = (m: HubMessage) => {
                  outgoing.push(m);
                  notify();
                };

                void (async () => {
                  try {
                    for await (const msg of req) {
                      if (msg.payload.case === "register") {
                        push(create(HubMessageSchema, {
                          payload: {
                            case: "registerResponse",
                            value: create(RegisterResponseSchema, { accepted: true, message: "ok" }),
                          },
                        }));
                        // 1. Valid write within limit
                        push(create(HubMessageSchema, {
                          payload: {
                            case: "dataCommand",
                            value: {
                              requestId: "req-ok-write",
                              clipName: "browser",
                              operation: "write",
                              path: "small.bin",
                              content: new Uint8Array([1, 2, 3, 4]),
                            },
                          },
                        }));
                        // 2. Oversized write (> BB_MAX_DATA_FILE_BYTES, within readMaxBytes)
                        push(create(HubMessageSchema, {
                          payload: {
                            case: "dataCommand",
                            value: {
                              requestId: "req-over-write",
                              clipName: "browser",
                              operation: "write",
                              path: "oversized.bin",
                              content: new Uint8Array(2048).fill(0x41),
                            },
                          },
                        }));
                        // 3. Oversized read from disk
                        push(create(HubMessageSchema, {
                          payload: {
                            case: "dataCommand",
                            value: {
                              requestId: "req-over-read",
                              clipName: "browser",
                              operation: "read",
                              path: "disk-oversized.bin",
                            },
                          },
                        }));
                      } else if (msg.payload.case === "dataResult") {
                        results.set(msg.payload.value.requestId, msg.payload.value);
                        if (results.size === 3) {
                          ended = true;
                          notify();
                          resolveDone();
                        }
                      }
                    }
                  } catch {
                    // Expected when the test tears down the HTTP/2 session.
                  } finally {
                    ended = true;
                    notify();
                  }
                })();

                while (!ended || outgoing.length > 0) {
                  if (outgoing.length > 0) {
                    yield outgoing.shift()!;
                  } else {
                    await new Promise<void>((r) => { wake = r; });
                  }
                }
              },
            });
          },
        });

        const server = createHttp2Server(handler);
        const sessions = new Set<ServerHttp2Session>();
        server.on("session", (session) => {
          sessions.add(session);
          session.on("close", () => sessions.delete(session));
        });
        await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
        const port = (server.address() as AddressInfo).port;
        const bridge = new HubBridge({
          hubUrl: `http://127.0.0.1:${port}`,
          cdp: undefined as unknown as CdpConnection,
        });

        try {
          bridge.start();
          await Promise.race([
            done,
            new Promise<never>((_, reject) => setTimeout(() => reject(new Error("timed out waiting for gRPC dataResults")), 10000)),
          ]);

          const okWrite = results.get("req-ok-write");
          assert.ok(okWrite);
          assert.equal(okWrite.error, undefined);
          assert.equal(okWrite.uri, "pinix://browser/small.bin");
          assert.deepEqual(Array.from(readFileSync(join(clipDir, "small.bin"))), [1, 2, 3, 4]);

          const overWrite = results.get("req-over-write");
          assert.ok(overWrite);
          assert.match(overWrite.error?.message ?? "", /Data payload too large/);
          assert.equal(existsSync(join(clipDir, "oversized.bin")), false);

          const overRead = results.get("req-over-read");
          assert.ok(overRead);
          assert.match(overRead.error?.message ?? "", /Data file too large to read/);
          assert.equal(overRead.content.length, 0);
        } finally {
          bridge.stop();
          for (const session of sessions) session.destroy();
          await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
        }
      });
    });
  });

  it("drops incoming gRPC frames exceeding readMaxBytes before invoking handleDataCommand", async () => {
    await withTempPinixHome(async (_pinixHome, clipDir) => {
      await withEnv({ BB_MAX_DATA_FILE_BYTES: "1024", BB_MAX_CLIP_DATA_BYTES: "2048" }, async () => {
        let streamClosed = false;
        let resolveClosed!: () => void;
        const closed = new Promise<void>((r) => { resolveClosed = r; });

        const overGrpcLimitBytes = getGrpcReadMaxBytes() + 64 * 1024;
        const handler = connectNodeAdapter({
          routes: (router) => {
            router.service(HubService, {
              async *providerStream(req): AsyncIterable<HubMessage> {
                for await (const msg of req) {
                  if (msg.payload.case === "register") {
                    yield create(HubMessageSchema, {
                      payload: {
                        case: "registerResponse",
                        value: create(RegisterResponseSchema, { accepted: true, message: "ok" }),
                      },
                    });
                    // Send a frame exceeding createGrpcTransport's readMaxBytes.
                    yield create(HubMessageSchema, {
                      payload: {
                        case: "dataCommand",
                        value: {
                          requestId: "req-grpc-oversized",
                          clipName: "browser",
                          operation: "write",
                          path: "grpc-oversized.bin",
                          content: new Uint8Array(overGrpcLimitBytes).fill(0x41),
                        },
                      },
                    });
                  }
                }
                streamClosed = true;
                resolveClosed();
              },
            });
          },
        });

        const server = createHttp2Server(handler);
        const sessions = new Set<ServerHttp2Session>();
        server.on("session", (session) => {
          sessions.add(session);
          session.on("close", () => sessions.delete(session));
        });
        await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
        const port = (server.address() as AddressInfo).port;
        const bridge = new HubBridge({
          hubUrl: `http://127.0.0.1:${port}`,
          cdp: undefined as unknown as CdpConnection,
        });

        try {
          bridge.start();
          await Promise.race([
            closed,
            new Promise<never>((_, reject) => setTimeout(() => reject(new Error("timed out waiting for stream rejection")), 10000)),
          ]);

          assert.equal(streamClosed, true);
          assert.equal(
            existsSync(join(clipDir, "grpc-oversized.bin")),
            false,
            "oversized gRPC frame must be rejected before writing to disk",
          );
        } finally {
          bridge.stop();
          for (const session of sessions) session.destroy();
          await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
        }
      });
    });
  });
});

describe("handleDataCommand state-snapshots isolation", () => {
  it("rejects list, read, write, stat, and delete on state-snapshots and omits it from root list", async () => {
    await withTempPinixHome(async (pinixHome, clipDir) => {
      const env = { PINIX_HOME: pinixHome };
      const legacySnapshotsDir = join(clipDir, "state-snapshots");
      mkdirSync(legacySnapshotsDir, { recursive: true });
      const canaryPath = join(legacySnapshotsDir, "canary.json");
      writeFileSync(canaryPath, JSON.stringify({ version: 1, cookies: [{ name: "bb_canary", value: "secret" }] }));
      mkdirSync(join(clipDir, "screenshots"), { recursive: true });
      writeFileSync(join(clipDir, "screenshots", "ok.png"), Buffer.from([1, 2, 3]));
      symlinkSync(legacySnapshotsDir, join(clipDir, "snap-alias"));

      // Root list must omit state-snapshots (and symlinks pointing to it) while keeping screenshots.
      const rootList = await handleDataCommand(makeDataCmd({ operation: "list", path: "" }), env);
      const names = (rootList.entries ?? []).map((e) => e.name);
      assert.ok(names.includes("screenshots"));
      assert.equal(names.includes("state-snapshots"), false);
      assert.equal(names.includes("snap-alias"), false);

      // Every operation against state-snapshots, nested paths, ./ prefixes, and symlinks must be rejected.
      const blockedCases: Array<DataCmdFields> = [
        { operation: "list", path: "state-snapshots" },
        { operation: "list", path: "./state-snapshots" },
        { operation: "list", path: "snap-alias" },
        { operation: "read", path: "state-snapshots/canary.json" },
        { operation: "read", path: "./state-snapshots/canary.json" },
        { operation: "read", path: "screenshots/../state-snapshots/canary.json" },
        { operation: "read", path: "snap-alias/canary.json" },
        { operation: "stat", path: "state-snapshots/canary.json" },
        { operation: "write", path: "state-snapshots/injected.json", content: new Uint8Array([123, 125]) },
        { operation: "write", path: "snap-alias/injected.json", content: new Uint8Array([123, 125]) },
        { operation: "delete", path: "state-snapshots/canary.json" },
        { operation: "delete", path: "snap-alias/canary.json" },
      ];

      for (const fields of blockedCases) {
        await assert.rejects(
          () => handleDataCommand(makeDataCmd(fields), env),
          /state-snapshots.*forbidden/i,
          `expected rejection for ${fields.operation} ${fields.path}`,
        );
      }

      // Canary file must remain untouched and injected file must not exist.
      assert.equal(existsSync(canaryPath), true);
      assert.equal(existsSync(join(legacySnapshotsDir, "injected.json")), false);
    });
  });
});
