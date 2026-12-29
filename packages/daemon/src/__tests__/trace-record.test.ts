import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";
import type { ChildProcess } from "node:child_process";
import { unzipSync, strFromU8 } from "fflate";
import { TabStateManager } from "../tab-state.js";
import { exportTraceBundle, resolveSafeArtifactPath, spillTraceAsset } from "../trace-export.js";
import {
  ScreencastRecorder,
  type FfmpegRunner,
  type ScreencastSessionSender,
} from "../screencast-recorder.js";
import { dispatchRequest } from "../command-dispatch.js";
import type { CdpConnection } from "../cdp-connection.js";

describe("trace persistence, navigation/console/error events, and export", () => {
  it("exports trace session with spilled screenshots/snapshots into a portable ZIP and JSON", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "bb-trace-exp-"));
    try {
      const tm = new TabStateManager();
      const targetId = "target-trace-1";
      const tab = tm.addTab(targetId);
      const session = tm.traceStart(targetId, { screenshots: true, snapshots: true });

      const actSeq = tab.recordAction({ action: "click", ref: 3, text: "Submit" });
      const shotPath = await spillTraceAsset(session, "step", "png", Buffer.from([0x89, 0x50, 0x4e, 0x47]));
      const snapPath = await spillTraceAsset(session, "snapshot", "txt", "- button \"Submit\" [ref=3]");
      const actEntry = session.timeline.find((e) => e.type === "action" && e.seq === actSeq);
      assert.ok(actEntry && actEntry.type === "action");
      actEntry.screenshot = shotPath;
      actEntry.snapshot = snapPath;

      tm.tracePush({
        type: "navigation",
        seq: tm.nextSeq(),
        ts: Date.now(),
        tab: tab.shortId,
        url: "https://example.com/next",
        from: "https://example.com/",
      });
      tm.tracePush({
        type: "console",
        seq: tm.nextSeq(),
        ts: Date.now(),
        tab: tab.shortId,
        level: "warn",
        text: "deprecated api",
      });
      tm.tracePush({
        type: "error",
        seq: tm.nextSeq(),
        ts: Date.now(),
        tab: tab.shortId,
        message: "TypeError: boom",
      });

      const zipOut = path.join(tmpDir, "bundle.zip");
      const zipRes = await exportTraceBundle(session, zipOut, [tab.shortId]);
      assert.equal(zipRes.format, "zip");
      const zipBytes = await readFile(zipOut);
      const unpacked = unzipSync(new Uint8Array(zipBytes));
      assert.ok(unpacked["trace.json"]);
      assert.ok(shotPath && unpacked[shotPath]);
      assert.ok(snapPath && unpacked[snapPath]);

      const parsed = JSON.parse(strFromU8(unpacked["trace.json"]));
      assert.equal(parsed.metadata.eventCount, 4);
      assert.equal(parsed.metadata.screenshots, true);
      assert.equal(parsed.metadata.snapshots, true);
      assert.equal(parsed.events.filter((e: { type: string }) => e.type === "navigation").length, 1);
      assert.equal(parsed.events.filter((e: { type: string }) => e.type === "console").length, 1);
      assert.equal(parsed.events.filter((e: { type: string }) => e.type === "error").length, 1);

      const jsonOut = path.join(tmpDir, "bundle.json");
      const jsonRes = await exportTraceBundle(session, jsonOut, [tab.shortId]);
      assert.equal(jsonRes.format, "json");
      const jsonParsed = JSON.parse(await readFile(jsonOut, "utf8"));
      assert.equal(jsonParsed.events.length, 4);

      tm.cleanupTraceTempDir();
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("enforces path safety for BB_BROWSER_HOME and remote Hub callers", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "bb-trace-safe-"));
    const prevHome = process.env.BB_BROWSER_HOME;
    try {
      process.env.BB_BROWSER_HOME = tmpDir;
      await assert.rejects(
        resolveSafeArtifactPath(path.join(tmpDir, "trace.zip"), "traces", "default.zip", "cli"),
        /Refusing to write inside daemon home/,
      );
      await assert.rejects(
        resolveSafeArtifactPath("/tmp/escape.zip", "traces", "default.zip", "hub"),
        /Absolute output paths are not allowed/,
      );
      await assert.rejects(
        resolveSafeArtifactPath("../../escape.zip", "traces", "default.zip", "hub"),
        /escapes|outside|traversal/i,
      );
    } finally {
      if (prevHome === undefined) delete process.env.BB_BROWSER_HOME;
      else process.env.BB_BROWSER_HOME = prevHome;
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("stores PNG assets uncompressed (STORE) while deflating trace.json and text assets", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "bb-trace-store-"));
    try {
      const tm = new TabStateManager();
      const tab = tm.addTab("target-store-1");
      const session = tm.traceStart("target-store-1", { screenshots: true, snapshots: true });

      const pngBytes = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), randomBytes(64 * 1024)]);
      const txtContent = "hello world ".repeat(2000);
      const shotPath = await spillTraceAsset(session, "step", "png", pngBytes);
      const snapPath = await spillTraceAsset(session, "snapshot", "txt", txtContent);
      assert.ok(shotPath && snapPath);

      const zipOut = path.join(tmpDir, "stored.zip");
      const res = await exportTraceBundle(session, zipOut, [tab.shortId]);
      const zipBuf = await readFile(zipOut);
      assert.equal(res.bytes, zipBuf.byteLength);

      // Verify round-trip byte-for-byte integrity
      const unpacked = unzipSync(new Uint8Array(zipBuf));
      assert.deepEqual(Buffer.from(unpacked[shotPath]), pngBytes);
      assert.equal(strFromU8(unpacked[snapPath]), txtContent);

      // Parse ZIP central directory entries (signature 0x02014b50) to inspect compression method
      const methods = new Map<string, number>();
      for (let i = 0; i <= zipBuf.length - 46; i++) {
        if (zipBuf.readUInt32LE(i) === 0x02014b50) {
          const method = zipBuf.readUInt16LE(i + 10);
          const nameLen = zipBuf.readUInt16LE(i + 28);
          const name = zipBuf.subarray(i + 46, i + 46 + nameLen).toString("utf8");
          methods.set(name, method);
        }
      }

      assert.equal(methods.get(shotPath), 0, "PNG asset must be stored uncompressed (method 0 / STORE)");
      assert.equal(methods.get("trace.json"), 8, "trace.json must be deflated (method 8 / DEFLATE)");
      assert.equal(methods.get(snapPath), 8, "text snapshot must be deflated (method 8 / DEFLATE)");

      tm.cleanupTraceTempDir();
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("cleans up temporary files on export error and rejects BB_BROWSER_HOME before writing", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "bb-trace-err-"));
    const prevHome = process.env.BB_BROWSER_HOME;
    try {
      const tm = new TabStateManager();
      const tab = tm.addTab("target-err-1");
      const session = tm.traceStart("target-err-1", { screenshots: false, snapshots: false });

      // 1. Writing inside BB_BROWSER_HOME fails fast without leaving temp files
      const homeDir = path.join(tmpDir, "home");
      await mkdir(homeDir, { recursive: true });
      process.env.BB_BROWSER_HOME = homeDir;
      await assert.rejects(
        exportTraceBundle(session, path.join(homeDir, "bad.zip"), [tab.shortId]),
        /Refusing to write inside daemon home/,
      );
      assert.deepEqual(await readdir(homeDir), []);

      // 2. Rename error (outputPath is an existing directory) unlinks tmpPath
      const outDir = path.join(tmpDir, "out");
      const targetAsDir = path.join(outDir, "existing-dir.zip");
      await mkdir(targetAsDir, { recursive: true });
      await assert.rejects(exportTraceBundle(session, targetAsDir, [tab.shortId]));
      const remaining = await readdir(outDir);
      assert.deepEqual(remaining, ["existing-dir.zip"], "temp file must be unlinked on rename error");

      tm.cleanupTraceTempDir();
    } finally {
      if (prevHome === undefined) delete process.env.BB_BROWSER_HOME;
      else process.env.BB_BROWSER_HOME = prevHome;
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("keeps the event loop responsive during multi-megabyte trace zip export", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "bb-trace-el-"));
    try {
      const tm = new TabStateManager();
      const tab = tm.addTab("target-el-1");
      const session = tm.traceStart("target-el-1", { screenshots: true, snapshots: false });

      // 16 x 512 KiB = 8 MiB of incompressible random PNG bytes
      for (let i = 0; i < 16; i++) {
        await spillTraceAsset(session, "step", "png", randomBytes(512 * 1024));
      }

      const histogram = monitorEventLoopDelay({ resolution: 1 });
      histogram.enable();
      let heartbeatTicks = 0;
      const timer = setInterval(() => {
        heartbeatTicks++;
      }, 10);

      const zipOut = path.join(tmpDir, "large.zip");
      try {
        const res = await exportTraceBundle(session, zipOut, [tab.shortId]);
        assert.ok(res.bytes >= 8 * 1024 * 1024);
      } finally {
        clearInterval(timer);
        histogram.disable();
      }

      const maxDelayMs = histogram.max / 1e6;
      assert.ok(
        maxDelayMs < 50,
        `expected max event-loop delay < 50ms during 8 MiB zip export, got ${maxDelayMs.toFixed(2)}ms (heartbeats=${heartbeatTicks})`,
      );

      tm.cleanupTraceTempDir();
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("ScreencastRecorder", () => {
  it("fails fast with install instructions when ffmpeg is unavailable", async () => {
    const missingRunner: FfmpegRunner = {
      checkAvailable: () => false,
      spawn: () => {
        throw new Error("should not spawn");
      },
    };
    const recorder = new ScreencastRecorder(missingRunner);
    const sender: ScreencastSessionSender = {
      sessionCommand: async <T = unknown>() => ({}) as T,
      evaluate: async <T = unknown>() => ({}) as T,
    };

    await assert.rejects(
      recorder.start(sender, {
        targetId: "t1",
        tabShortId: "tab1",
        outputPath: path.join(os.tmpdir(), "test-missing-ffmpeg.webm"),
      }),
      /ffmpeg is required/i,
    );
    assert.equal(recorder.getStatus().recording, false);
  });

  it("acks frames immediately, pipes JPEG bytes to ffmpeg, and stops cleanly", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "bb-rec-test-"));
    try {
      const stdinChunks: Buffer[] = [];
      const spawnedArgs: string[][] = [];

      const mockRunner: FfmpegRunner = {
        checkAvailable: () => true,
        spawn: (args) => {
          spawnedArgs.push(args);
          const proc = new EventEmitter() as unknown as ChildProcess;
          const stdin = new PassThrough();
          const stderr = new PassThrough();
          stdin.on("data", (chunk: Buffer) => stdinChunks.push(chunk));
          stdin.on("finish", () => {
            setImmediate(() => proc.emit("exit", 0, null));
          });
          (proc as unknown as { stdin: PassThrough; stderr: PassThrough; kill: () => boolean }).stdin = stdin;
          (proc as unknown as { stdin: PassThrough; stderr: PassThrough; kill: () => boolean }).stderr = stderr;
          (proc as unknown as { stdin: PassThrough; stderr: PassThrough; kill: () => boolean }).kill = () => {
            setImmediate(() => proc.emit("exit", 0, "SIGTERM"));
            return true;
          };
          return proc;
        },
      };

      const cdpCalls: Array<{ method: string; params?: Record<string, unknown> }> = [];
      const sender: ScreencastSessionSender = {
        sessionCommand: async <T = unknown>(_tid: string, method: string, params?: Record<string, unknown>) => {
          cdpCalls.push({ method, params });
          return {} as T;
        },
        evaluate: async <T = unknown>() => ({}) as T,
      };

      const recorder = new ScreencastRecorder(mockRunner);
      const outPath = path.join(tmpDir, "demo.webm");
      const started = await recorder.start(sender, {
        targetId: "t1",
        tabShortId: "tab1",
        outputPath: outPath,
        cursor: true,
      });

      assert.equal(started.recording, true);
      assert.equal(started.format, "webm");
      assert.equal(started.cursor, true);
      assert.ok(cdpCalls.some((c) => c.method === "Page.startScreencast"));
      assert.ok(spawnedArgs[0].includes("libvpx"));

      const jpegData = Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString("base64");
      recorder.handleFrame(sender, "t1", { data: jpegData, sessionId: 42 });

      // Frame must be acked immediately
      const ackCall = cdpCalls.find((c) => c.method === "Page.screencastFrameAck");
      assert.ok(ackCall);
      assert.equal(ackCall.params?.sessionId, 42);

      const stopped = await recorder.stop(sender);
      assert.equal(stopped.recording, false);
      assert.equal(stopped.frames, 1);
      assert.ok(cdpCalls.some((c) => c.method === "Page.stopScreencast"));
      assert.ok(Buffer.concat(stdinChunks).equals(Buffer.from([0xff, 0xd8, 0xff, 0xd9])));
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("dispatches record status cleanly via command-dispatch", async () => {
    const tabManager = new TabStateManager();
    const targetId = "t-rec-dispatch";
    tabManager.addTab(targetId);
    const recorder = new ScreencastRecorder({
      checkAvailable: () => false,
      spawn: () => {
        throw new Error("unused");
      },
    });
    const cdp = {
      tabManager,
      recorder,
      ensurePageTarget: async () => ({ id: targetId, url: "https://example.com", title: "Example" }),
    } as unknown as CdpConnection;

    const statusRes = await dispatchRequest(cdp, { method: "record", action: "status" });
    assert.equal(statusRes.error, undefined);
    assert.equal(statusRes.result?.recordStatus?.recording, false);
  });

  it("serializes overlapping start/stop/abortForTab calls without leaking ffmpeg or Chrome screencast streams", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "bb-rec-race-"));
    try {
      let spawnCount = 0;

      const mockRunner: FfmpegRunner = {
        checkAvailable: () => true,
        spawn: () => {
          spawnCount += 1;
          const proc = new EventEmitter() as unknown as ChildProcess;
          const stdin = new PassThrough();
          const stderr = new PassThrough();
          let exited = false;
          const emitExit = () => {
            if (exited) return;
            exited = true;
            proc.emit("exit", 0, null);
          };
          stdin.on("finish", () => {
            // Defer exit slightly to test overlapping stop awaiting exit
            setTimeout(emitExit, 20);
          });
          (proc as unknown as { stdin: PassThrough; stderr: PassThrough; kill: () => boolean }).stdin = stdin;
          (proc as unknown as { stdin: PassThrough; stderr: PassThrough; kill: () => boolean }).stderr = stderr;
          (proc as unknown as { stdin: PassThrough; stderr: PassThrough; kill: () => boolean }).kill = () => {
            setImmediate(emitExit);
            return true;
          };
          return proc;
        },
      };

      let releaseStartScreencast!: () => void;
      let notifyStartScreencastHeld: (() => void) | null = null;
      let startScreencastHeld = Promise.resolve();
      const armHoldStartScreencast = () => {
        startScreencastHeld = new Promise<void>((resolve) => {
          notifyStartScreencastHeld = resolve;
        });
      };
      const cdpCalls: Array<{ targetId: string; method: string }> = [];
      const sender: ScreencastSessionSender = {
        sessionCommand: async <T = unknown>(targetId: string, method: string) => {
          cdpCalls.push({ targetId, method });
          if (method === "Page.startScreencast" && notifyStartScreencastHeld) {
            const notify = notifyStartScreencastHeld;
            notifyStartScreencastHeld = null;
            await new Promise<void>((resolve) => {
              releaseStartScreencast = resolve;
              notify();
            });
          }
          return {} as T;
        },
        evaluate: async <T = unknown>() => ({}) as T,
      };

      const recorder = new ScreencastRecorder(mockRunner);

      // 1. Overlapping start calls: second must fail with "already active" and spawn only once
      armHoldStartScreencast();
      const start1 = recorder.start(sender, {
        targetId: "t1",
        tabShortId: "tab1",
        outputPath: path.join(tmpDir, "one.webm"),
      });
      await startScreencastHeld;
      const start2 = recorder.start(sender, {
        targetId: "t1",
        tabShortId: "tab1",
        outputPath: path.join(tmpDir, "two.webm"),
      });
      releaseStartScreencast();

      const res1 = await start1;
      assert.equal(res1.recording, true);
      await assert.rejects(start2, /already active/i);
      assert.equal(spawnCount, 1);

      // 2. Overlapping stop calls: first stops cleanly, second is serialized and returns recording: false
      const stop1 = recorder.stop(sender);
      const stop2 = recorder.stop(sender);
      const stopped = await stop1;
      assert.equal(stopped.recording, false);
      const stopped2 = await stop2;
      assert.equal(stopped2.recording, false);

      // 3. Early stop called while start is still awaiting Page.startScreencast
      armHoldStartScreencast();
      const start3 = recorder.start(sender, {
        targetId: "t1",
        tabShortId: "tab1",
        outputPath: path.join(tmpDir, "three.webm"),
      });
      await startScreencastHeld;
      const earlyStop = recorder.stop(sender);
      releaseStartScreencast();

      await start3;
      const earlyStopped = await earlyStop;
      assert.equal(earlyStopped.recording, false);
      assert.equal(recorder.getStatus().recording, false);

      // 4. abortForTab called while start is still in flight
      armHoldStartScreencast();
      const start4 = recorder.start(sender, {
        targetId: "t1",
        tabShortId: "tab1",
        outputPath: path.join(tmpDir, "four.webm"),
      });
      await startScreencastHeld;
      const aborting = recorder.abortForTab("t1");
      releaseStartScreencast();

      await start4;
      await aborting;
      assert.equal(recorder.getStatus().recording, false);
      assert.equal(cdpCalls.filter((c) => c.method === "Page.stopScreencast").length, 2);
      assert.equal(spawnCount, 3);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("isolates recordings per session, enforces maxConcurrentRecordings, and releases mutex after start error", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "bb-rec-sess-"));
    try {
      let failNextStart = true;
      const mockRunner: FfmpegRunner = {
        checkAvailable: () => true,
        spawn: () => {
          const proc = new EventEmitter() as unknown as ChildProcess;
          const stdin = new PassThrough();
          const stderr = new PassThrough();
          stdin.on("finish", () => setImmediate(() => proc.emit("exit", 0, null)));
          (proc as unknown as { stdin: PassThrough; stderr: PassThrough; kill: () => boolean }).stdin = stdin;
          (proc as unknown as { stdin: PassThrough; stderr: PassThrough; kill: () => boolean }).stderr = stderr;
          (proc as unknown as { stdin: PassThrough; stderr: PassThrough; kill: () => boolean }).kill = () => {
            setImmediate(() => proc.emit("exit", 0, "SIGTERM"));
            return true;
          };
          return proc;
        },
      };

      const sender: ScreencastSessionSender = {
        sessionCommand: async <T = unknown>(_tid: string, method: string) => {
          if (method === "Page.startScreencast" && failNextStart) {
            failNextStart = false;
            throw new Error("simulated CDP start failure");
          }
          return {} as T;
        },
        evaluate: async <T = unknown>() => ({}) as T,
      };

      const recorder = new ScreencastRecorder(mockRunner, { maxConcurrentRecordings: 2 });

      // Start error releases mutex so a subsequent start succeeds
      await assert.rejects(
        recorder.start(sender, {
          targetId: "t-def",
          tabShortId: "tab0",
          outputPath: path.join(tmpDir, "fail.webm"),
        }),
        /simulated CDP start failure/,
      );
      assert.equal(recorder.getStatus().recording, false);

      // Concurrent recordings in default and "alpha" sessions are isolated
      await recorder.start(sender, {
        targetId: "t-def",
        tabShortId: "tab0",
        outputPath: path.join(tmpDir, "def.webm"),
      });
      await recorder.start(sender, {
        targetId: "t-alpha",
        tabShortId: "tab1",
        outputPath: path.join(tmpDir, "alpha.webm"),
        sessionName: "alpha",
      });

      assert.equal(recorder.getStatus().recording, true);
      assert.equal(recorder.getStatus("alpha").recording, true);
      assert.equal(recorder.getStatus("beta").recording, false);

      // Exceeding maxConcurrentRecordings (2) fails closed
      await assert.rejects(
        recorder.start(sender, {
          targetId: "t-beta",
          tabShortId: "tab2",
          outputPath: path.join(tmpDir, "beta.webm"),
          sessionName: "beta",
        }),
        /Maximum concurrent recordings \(2\) reached/,
      );

      // Stopping "alpha" leaves default session recording intact
      await recorder.stopForSession("alpha", sender);
      assert.equal(recorder.getStatus("alpha").recording, false);
      assert.equal(recorder.getStatus().recording, true);

      await recorder.shutdown(sender);
      assert.equal(recorder.getStatus().recording, false);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});
