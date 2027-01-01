import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

import {
  BB_VIEWER_COS_BASE,
  BB_VIEWER_MANIFEST,
  BB_VIEWER_VERSION,
  getExpectedStreamerSha256,
  type StreamerReleaseManifest,
} from "../streamer-manifest.js";
import { EventEmitter } from "node:events";
import {
  classifyHubErrorCode,
  downloadStreamerBinary,
  ensureStreamer,
  ensureStreamerBinary,
  getStreamerStatus,
  isStreamerDownloadDisabled,
  prepareStreamer,
  stopStreamer,
} from "../hub-bridge.js";
import { DaemonError } from "../security.js";

function sha256Hex(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

function makeManifest(sha256: Partial<StreamerReleaseManifest["sha256"]>): StreamerReleaseManifest {
  return {
    version: "test-1.0.0",
    baseUrl: "https://example.invalid/releases/bb-viewer/test-1.0.0",
    sha256: {
      "darwin-arm64": sha256["darwin-arm64"] ?? null,
      "darwin-x64": sha256["darwin-x64"] ?? null,
      "linux-amd64": sha256["linux-amd64"] ?? null,
    },
  };
}

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

const originalFetch = globalThis.fetch;
const originalNoDownloadEnv = process.env.BB_NO_STREAMER_DOWNLOAD;

afterEach(() => {
  stopStreamer();
  globalThis.fetch = originalFetch;
  if (originalNoDownloadEnv === undefined) {
    delete process.env.BB_NO_STREAMER_DOWNLOAD;
  } else {
    process.env.BB_NO_STREAMER_DOWNLOAD = originalNoDownloadEnv;
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("bb-viewer release manifest", () => {
  it("pins an immutable versioned release URL instead of /latest", () => {
    assert.ok(BB_VIEWER_VERSION.length > 0);
    assert.notEqual(BB_VIEWER_VERSION, "latest");
    assert.ok(BB_VIEWER_COS_BASE.endsWith(`/releases/bb-viewer/${BB_VIEWER_VERSION}`));
    assert.equal(BB_VIEWER_COS_BASE.includes("/latest"), false);
    assert.equal(BB_VIEWER_MANIFEST.version, BB_VIEWER_VERSION);
    assert.equal(BB_VIEWER_MANIFEST.baseUrl, BB_VIEWER_COS_BASE);
  });

  it("covers darwin-arm64, darwin-x64, and linux-amd64", () => {
    assert.deepEqual(
      Object.keys(BB_VIEWER_MANIFEST.sha256).sort(),
      ["darwin-arm64", "darwin-x64", "linux-amd64"],
    );
    assert.match(getExpectedStreamerSha256("darwin-arm64"), /^[0-9a-f]{64}$/);
    assert.match(getExpectedStreamerSha256("linux-amd64"), /^[0-9a-f]{64}$/);
  });

  it("fails closed when a platform checksum is missing or invalid", () => {
    const missingManifest = makeManifest({ "darwin-x64": null });
    assert.throws(
      () => getExpectedStreamerSha256("darwin-x64", missingManifest),
      /No pinned SHA-256 checksum/,
    );

    const malformedManifest = makeManifest({ "linux-amd64": "not-a-valid-sha256" });
    assert.throws(
      () => getExpectedStreamerSha256("linux-amd64", malformedManifest),
      /No pinned SHA-256 checksum/,
    );
  });
});

describe("downloadStreamerBinary", () => {
  it("verifies SHA-256, installs with mode 0o755, and cleans up temp files", async () => {
    const dir = makeTempDir("bb-streamer-ok-");
    const destPath = path.join(dir, "bin", "bb-viewer");
    const payload = Buffer.from("#!/bin/sh\necho fake-bb-viewer\n");
    const digest = sha256Hex(payload);
    const manifest = makeManifest({ "linux-amd64": digest });

    const requestedUrls: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      requestedUrls.push(String(input));
      return new Response(payload, { status: 200 });
    }) as typeof fetch;

    await downloadStreamerBinary(destPath, {
      platformKey: "linux-amd64",
      manifest,
    });

    assert.deepEqual(requestedUrls, [
      "https://example.invalid/releases/bb-viewer/test-1.0.0/bb-viewer-linux-amd64",
    ]);
    assert.equal(existsSync(destPath), true);
    assert.deepEqual(readFileSync(destPath), payload);
    assert.equal(statSync(destPath).mode & 0o777, 0o755);
    assert.deepEqual(readdirSync(path.dirname(destPath)), ["bb-viewer"]);
  });

  it("rejects a tampered payload, removes the temp file, and does not write destPath", async () => {
    const dir = makeTempDir("bb-streamer-tampered-");
    const destPath = path.join(dir, "bin", "bb-viewer");
    const expectedPayload = Buffer.from("expected-binary");
    const tamperedPayload = Buffer.from("tampered-binary");
    const manifest = makeManifest({ "linux-amd64": sha256Hex(expectedPayload) });

    globalThis.fetch = (async () => new Response(tamperedPayload, { status: 200 })) as typeof fetch;

    await assert.rejects(
      downloadStreamerBinary(destPath, {
        platformKey: "linux-amd64",
        manifest,
      }),
      /SHA-256 mismatch/,
    );

    assert.equal(existsSync(destPath), false);
    assert.deepEqual(readdirSync(path.dirname(destPath)), []);
  });

  it("refuses to fetch when no checksum is pinned for the platform", async () => {
    const dir = makeTempDir("bb-streamer-missing-sha-");
    const destPath = path.join(dir, "bin", "bb-viewer");
    const manifest = makeManifest({ "darwin-x64": null });

    let fetchCalls = 0;
    globalThis.fetch = (async () => {
      fetchCalls += 1;
      return new Response(Buffer.from("should-not-download"), { status: 200 });
    }) as typeof fetch;

    await assert.rejects(
      downloadStreamerBinary(destPath, {
        platformKey: "darwin-x64",
        manifest,
      }),
      /No pinned SHA-256 checksum/,
    );

    assert.equal(fetchCalls, 0);
    assert.equal(existsSync(destPath), false);
  });

  it("cleans up the temp file when the download stream fails mid-transfer", async () => {
    const dir = makeTempDir("bb-streamer-stream-err-");
    const destPath = path.join(dir, "bin", "bb-viewer");
    const manifest = makeManifest({ "linux-amd64": sha256Hex("valid") });

    globalThis.fetch = (async () => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("partial-bytes"));
          controller.error(new Error("connection reset"));
        },
      });
      return new Response(stream, { status: 200 });
    }) as typeof fetch;

    await assert.rejects(
      downloadStreamerBinary(destPath, {
        platformKey: "linux-amd64",
        manifest,
      }),
      /connection reset/,
    );

    assert.equal(existsSync(destPath), false);
    assert.deepEqual(readdirSync(path.dirname(destPath)), []);
  });
});

describe("ensureStreamerBinary and ensureStreamer opt-out / fail-closed", () => {
  it("makes zero network requests when BB_NO_STREAMER_DOWNLOAD=1 and bb-viewer is absent", async () => {
    const dir = makeTempDir("bb-streamer-optout-env-");
    const localPath = path.join(dir, "bin", "bb-viewer");
    process.env.BB_NO_STREAMER_DOWNLOAD = "1";

    let fetchCalls = 0;
    globalThis.fetch = (async () => {
      fetchCalls += 1;
      return new Response("unexpected", { status: 200 });
    }) as typeof fetch;

    assert.equal(isStreamerDownloadDisabled(false), true);
    await assert.rejects(
      ensureStreamerBinary({
        localPath,
        findInPath: () => null,
      }),
      /automatic download is disabled.*--no-streamer-download.*BB_NO_STREAMER_DOWNLOAD=1/i,
    );
    assert.equal(fetchCalls, 0);
  });

  it("makes zero network requests when --no-streamer-download flag is set and bb-viewer is absent", async () => {
    const dir = makeTempDir("bb-streamer-optout-flag-");
    const localPath = path.join(dir, "bin", "bb-viewer");
    delete process.env.BB_NO_STREAMER_DOWNLOAD;

    let fetchCalls = 0;
    globalThis.fetch = (async () => {
      fetchCalls += 1;
      return new Response("unexpected", { status: 200 });
    }) as typeof fetch;

    assert.equal(isStreamerDownloadDisabled(true), true);
    await assert.rejects(
      ensureStreamerBinary({
        noStreamerDownload: true,
        localPath,
        findInPath: () => null,
      }),
      /Install bb-viewer manually/,
    );
    assert.equal(fetchCalls, 0);
  });

  it("uses an existing local binary even when automatic download is disabled", async () => {
    const dir = makeTempDir("bb-streamer-local-");
    const localPath = path.join(dir, "bin", "bb-viewer");
    mkdirSync(path.dirname(localPath), { recursive: true });
    writeFileSync(localPath, "#!/bin/sh\n", { mode: 0o755 });

    const resolved = await ensureStreamerBinary({
      noStreamerDownload: true,
      localPath,
      findInPath: () => null,
    });
    assert.equal(resolved, localPath);
  });

  it("never calls spawn in ensureStreamer when SHA-256 verification fails", async () => {
    const dir = makeTempDir("bb-streamer-no-spawn-");
    const localPath = path.join(dir, "bin", "bb-viewer");
    const manifest = makeManifest({ "linux-amd64": sha256Hex("good-binary") });

    globalThis.fetch = (async () => new Response(Buffer.from("bad-binary"), { status: 200 })) as typeof fetch;

    let spawnCalls = 0;
    const fakeSpawn = (() => {
      spawnCalls += 1;
      throw new Error("spawn must not be called on failed checksum");
    }) as unknown as typeof import("node:child_process").spawn;

    await assert.rejects(
      ensureStreamer({
        localPath,
        findInPath: () => null,
        downloadOptions: {
          platformKey: "linux-amd64",
          manifest,
        },
        spawnImpl: fakeSpawn,
      }),
      /SHA-256 mismatch/,
    );

    assert.equal(spawnCalls, 0);
    assert.equal(existsSync(localPath), false);
    assert.deepEqual(readdirSync(path.dirname(localPath)), []);
  });

  it("advertises --no-streamer-download in daemon --help output", () => {
    const daemonEntry = path.resolve(import.meta.dirname, "../index.ts");
    const tsxBin = path.resolve(import.meta.dirname, "../../node_modules/.bin/tsx");
    const res = spawnSync(tsxBin, [daemonEntry, "--help"], {
      encoding: "utf8",
    });
    assert.equal(res.status, 0);
    assert.match(res.stderr, /--no-streamer-download/);
    assert.match(res.stderr, /BB_NO_STREAMER_DOWNLOAD=1/);
  });
});

describe("streamer readiness state machine and concurrent deduplication", () => {
  it("deduplicates concurrent downloadStreamerBinary calls for the same destination", async () => {
    const dir = makeTempDir("bb-streamer-dedup-dl-");
    const destPath = path.join(dir, "bin", "bb-viewer");
    const payload = Buffer.from("#!/bin/sh\necho dedup-viewer\n");
    const manifest = makeManifest({ "linux-amd64": sha256Hex(payload) });

    let fetchCalls = 0;
    let releaseDownload!: () => void;
    const gate = new Promise<void>((r) => { releaseDownload = r; });

    globalThis.fetch = (async () => {
      fetchCalls += 1;
      await gate;
      return new Response(payload, { status: 200 });
    }) as typeof fetch;

    const p1 = downloadStreamerBinary(destPath, { platformKey: "linux-amd64", manifest });
    const p2 = downloadStreamerBinary(destPath, { platformKey: "linux-amd64", manifest });
    releaseDownload();
    await Promise.all([p1, p2]);

    assert.equal(fetchCalls, 1, "overlapping downloads for same destPath must share a single fetch");
    assert.equal(existsSync(destPath), true);
  });

  it("tracks idle -> downloading -> starting -> ready states and deduplicates concurrent ensureStreamer calls", async () => {
    stopStreamer();
    assert.deepEqual(getStreamerStatus(), { state: "idle" });

    const dir = makeTempDir("bb-streamer-fsm-");
    const localPath = path.join(dir, "bin", "bb-viewer");
    const payload = Buffer.from("#!/bin/sh\necho fsm-viewer\n");
    const manifest = makeManifest({ "linux-amd64": sha256Hex(payload) });

    let downloadFetches = 0;
    let healthChecks = 0;
    let spawnCalls = 0;
    let releaseDownload!: () => void;
    const downloadGate = new Promise<void>((r) => { releaseDownload = r; });
    const observedStates: string[] = [];

    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("/bb-viewer-")) {
        downloadFetches += 1;
        observedStates.push(getStreamerStatus().state);
        await downloadGate;
        return new Response(payload, { status: 200 });
      }
      if (url.endsWith("/health")) {
        healthChecks += 1;
        observedStates.push(getStreamerStatus().state);
        return new Response("ok", { status: 200 });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const fakeSpawn = (() => {
      spawnCalls += 1;
      const fakeChild = Object.assign(new EventEmitter(), {
        killed: false,
        stdout: new EventEmitter(),
        stderr: new EventEmitter(),
        kill() {
          this.killed = true;
          return true;
        },
      });
      return fakeChild;
    }) as unknown as typeof import("node:child_process").spawn;

    const opts = {
      localPath,
      findInPath: () => null,
      downloadOptions: { platformKey: "linux-amd64" as const, manifest },
      spawnImpl: fakeSpawn,
    };

    const p1 = ensureStreamer(opts);
    const p2 = ensureStreamer(opts);
    const prepStatus = prepareStreamer(opts);
    assert.ok(
      prepStatus.state === "downloading" || prepStatus.state === "starting",
      `prepareStreamer during in-flight setup should report active state, got ${prepStatus.state}`,
    );

    releaseDownload();
    await Promise.all([p1, p2]);

    assert.equal(downloadFetches, 1, "concurrent ensureStreamer must download only once");
    assert.equal(spawnCalls, 1, "concurrent ensureStreamer must spawn only once");
    assert.ok(healthChecks >= 1);
    assert.equal(observedStates[0], "downloading");
    assert.ok(observedStates.includes("starting"));
    assert.deepEqual(getStreamerStatus(), { state: "ready" });

    stopStreamer();
    assert.deepEqual(getStreamerStatus(), { state: "idle" });
  });

  it("records error state when ensureStreamer fails", async () => {
    stopStreamer();
    const dir = makeTempDir("bb-streamer-err-state-");
    const localPath = path.join(dir, "bin", "bb-viewer");

    await assert.rejects(
      ensureStreamer({
        noStreamerDownload: true,
        localPath,
        findInPath: () => null,
      }),
      /automatic download is disabled/i,
    );

    const status = getStreamerStatus();
    assert.equal(status.state, "error");
    assert.equal(status.error_code, "streamer_opt_out");
    assert.match(status.error ?? "", /automatic download is disabled/i);
  });

  it("reports downloadedBytes and totalBytes via onProgress when Content-Length is present", async () => {
    const dir = makeTempDir("bb-streamer-progress-");
    const destPath = path.join(dir, "bin", "bb-viewer");
    const payload = Buffer.from("chunk-one-chunk-two-chunk-three");
    const manifest = makeManifest({ "linux-amd64": sha256Hex(payload) });

    globalThis.fetch = (async () => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(payload.subarray(0, 10));
          controller.enqueue(payload.subarray(10));
          controller.close();
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { "Content-Length": String(payload.length) },
      });
    }) as typeof fetch;

    const updates: Array<{ downloadedBytes: number; totalBytes?: number }> = [];
    await downloadStreamerBinary(destPath, {
      platformKey: "linux-amd64",
      manifest,
      onProgress: (downloadedBytes, totalBytes) => {
        updates.push({ downloadedBytes, totalBytes });
      },
    });

    assert.ok(updates.length >= 2, "expected multiple progress updates");
    assert.equal(updates[0].totalBytes, payload.length);
    assert.equal(updates[updates.length - 1].downloadedBytes, payload.length);
    assert.equal(updates[updates.length - 1].totalBytes, payload.length);
  });

  it("omits totalBytes when Content-Length header is absent", async () => {
    const dir = makeTempDir("bb-streamer-progress-unknown-");
    const destPath = path.join(dir, "bin", "bb-viewer");
    const payload = Buffer.from("unknown-length-binary");
    const manifest = makeManifest({ "linux-amd64": sha256Hex(payload) });

    globalThis.fetch = (async () => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(payload);
          controller.close();
        },
      });
      return new Response(stream, { status: 200 });
    }) as typeof fetch;

    const updates: Array<{ downloadedBytes: number; totalBytes?: number }> = [];
    await downloadStreamerBinary(destPath, {
      platformKey: "linux-amd64",
      manifest,
      onProgress: (downloadedBytes, totalBytes) => {
        updates.push({ downloadedBytes, totalBytes });
      },
    });

    assert.ok(updates.length >= 1);
    assert.equal(updates[updates.length - 1].downloadedBytes, payload.length);
    assert.equal(updates[updates.length - 1].totalBytes, undefined);
  });

  it("records streamer_checksum_mismatch error_code on getStreamerStatus()", async () => {
    stopStreamer();
    const dir = makeTempDir("bb-streamer-checksum-code-");
    const localPath = path.join(dir, "bin", "bb-viewer");
    const manifest = makeManifest({ "linux-amd64": sha256Hex("expected") });
    globalThis.fetch = (async () => new Response(Buffer.from("tampered"), { status: 200 })) as typeof fetch;

    await assert.rejects(
      ensureStreamer({
        localPath,
        findInPath: () => null,
        downloadOptions: { platformKey: "linux-amd64", manifest },
      }),
      /SHA-256 mismatch/,
    );

    const status = getStreamerStatus();
    assert.equal(status.state, "error");
    assert.equal(status.error_code, "streamer_checksum_mismatch");
  });

  it("classifies DaemonError and fallback error messages into structured HubError codes", () => {
    assert.equal(classifyHubErrorCode(new DaemonError("bad token", "unauthenticated")), "unauthenticated");
    assert.equal(classifyHubErrorCode(new DaemonError("blocked", "domain_blocked")), "domain_blocked");
    assert.equal(classifyHubErrorCode(new DaemonError("missing tab", "tab_not_found")), "tab_not_found");
    assert.equal(classifyHubErrorCode(new DaemonError("no chrome", "chrome_disconnected")), "chrome_disconnected");
    assert.equal(classifyHubErrorCode(new DaemonError("opt out", "streamer_opt_out")), "streamer_opt_out");
    assert.equal(classifyHubErrorCode(new DaemonError("win32", "streamer_unsupported_platform")), "streamer_unsupported_platform");
    assert.equal(classifyHubErrorCode(new DaemonError("sha", "streamer_checksum_mismatch")), "streamer_checksum_mismatch");
    assert.equal(classifyHubErrorCode(new Error("Invalid clip token")), "unauthenticated");
    assert.equal(classifyHubErrorCode(new Error("Tab not found: xyz")), "tab_not_found");
    assert.equal(classifyHubErrorCode(new Error("Domain blocked by policy")), "domain_blocked");
    assert.equal(classifyHubErrorCode(new Error("Chrome not connected")), "chrome_disconnected");
    assert.equal(classifyHubErrorCode(new Error("some unexpected failure")), "internal");
  });
});
