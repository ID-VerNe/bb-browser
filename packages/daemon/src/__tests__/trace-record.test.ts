import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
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
});
