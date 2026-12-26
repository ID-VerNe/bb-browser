/**
 * Screencast video recorder — CDP `Page.startScreencast` piped to host `ffmpeg`.
 *
 * Keeps `ffmpeg` as an optional host dependency (never bundled). Fails fast with
 * actionable install guidance when `ffmpeg` is missing on PATH, throttles frame
 * rate and resolution (default 1280x720 @ max 25 fps), always acknowledges every
 * `Page.screencastFrame` immediately, and cleans up cleanly on stop, tab close,
 * or daemon shutdown.
 */

import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import type { RecordStatus } from "@bb-browser/shared";

export const DEFAULT_RECORD_MAX_WIDTH = 1280;
export const DEFAULT_RECORD_MAX_HEIGHT = 720;
export const DEFAULT_RECORD_FPS = 25;
export const MAX_RECORD_FPS = 30;

export type VideoFormat = "webm" | "mp4";

export interface ScreencastSessionSender {
  sessionCommand<T = unknown>(
    targetId: string,
    method: string,
    params?: Record<string, unknown>,
  ): Promise<T>;
  evaluate<T = unknown>(targetId: string, expression: string, returnByValue?: boolean): Promise<T>;
}

export interface FfmpegRunner {
  checkAvailable(): boolean;
  spawn(args: string[]): ChildProcess;
}

const defaultFfmpegRunner: FfmpegRunner = {
  checkAvailable(): boolean {
    const probe = spawnSync("ffmpeg", ["-version"], {
      stdio: "ignore",
      timeout: 5_000,
    });
    return !probe.error && probe.status === 0;
  },
  spawn(args: string[]): ChildProcess {
    return spawn("ffmpeg", args, {
      stdio: ["pipe", "ignore", "pipe"],
    });
  },
};

export function detectVideoFormat(outputPath: string): VideoFormat {
  const ext = path.extname(outputPath).toLowerCase();
  if (ext === ".webm") return "webm";
  if (ext === ".mp4") return "mp4";
  throw new Error(
    `Unsupported recording format "${ext || "(none)"}". Use a .webm or .mp4 output path.`,
  );
}

export function buildFfmpegArgs(outputPath: string, format: VideoFormat, fps: number): string[] {
  const inputArgs = [
    "-y",
    "-loglevel",
    "error",
    "-f",
    "image2pipe",
    "-vcodec",
    "mjpeg",
    "-r",
    String(fps),
    "-i",
    "pipe:0",
  ];
  if (format === "webm") {
    return [
      ...inputArgs,
      "-c:v",
      "libvpx",
      "-b:v",
      "1M",
      "-pix_fmt",
      "yuv420p",
      outputPath,
    ];
  }
  return [
    ...inputArgs,
    "-c:v",
    "libx264",
    "-preset",
    "veryfast",
    "-pix_fmt",
    "yuv420p",
    "-movflags",
    "+faststart",
    outputPath,
  ];
}

const INSTALL_CURSOR_OVERLAY_SCRIPT = `(function() {
  if (window.__bb_record_cursor_installed) return;
  window.__bb_record_cursor_installed = true;
  const dot = document.createElement('div');
  dot.id = '__bb_record_cursor';
  Object.assign(dot.style, {
    position: 'fixed',
    width: '16px',
    height: '16px',
    borderRadius: '50%',
    background: 'rgba(255, 64, 64, 0.75)',
    border: '2px solid rgba(255, 255, 255, 0.95)',
    boxShadow: '0 0 6px rgba(0,0,0,0.4)',
    pointerEvents: 'none',
    zIndex: '2147483647',
    transform: 'translate(-50%, -50%)',
    left: '-100px',
    top: '-100px',
    transition: 'transform 60ms ease-out',
  });
  document.documentElement.appendChild(dot);
  const onMove = (e) => {
    dot.style.left = e.clientX + 'px';
    dot.style.top = e.clientY + 'px';
  };
  const onDown = (e) => {
    onMove(e);
    dot.style.transform = 'translate(-50%, -50%) scale(1.6)';
  };
  const onUp = () => {
    dot.style.transform = 'translate(-50%, -50%) scale(1)';
  };
  window.addEventListener('mousemove', onMove, true);
  window.addEventListener('mousedown', onDown, true);
  window.addEventListener('mouseup', onUp, true);
  window.__bb_record_cursor_cleanup = () => {
    window.removeEventListener('mousemove', onMove, true);
    window.removeEventListener('mousedown', onDown, true);
    window.removeEventListener('mouseup', onUp, true);
    dot.remove();
    window.__bb_record_cursor_installed = false;
  };
})();`;

const REMOVE_CURSOR_OVERLAY_SCRIPT = `(function() {
  if (typeof window.__bb_record_cursor_cleanup === 'function') {
    window.__bb_record_cursor_cleanup();
  }
})();`;

interface ActiveRecording {
  targetId: string;
  tabShortId: string;
  outputPath: string;
  format: VideoFormat;
  fps: number;
  minFrameIntervalMs: number;
  cursor: boolean;
  startedAt: number;
  frames: number;
  lastWrittenAt: number;
  process: ChildProcess;
  stderrChunks: string[];
  exited: boolean;
  exitPromise: Promise<number | null>;
}

export class ScreencastRecorder {
  private active: ActiveRecording | null = null;
  private readonly ffmpeg: FfmpegRunner;

  constructor(ffmpeg: FfmpegRunner = defaultFfmpegRunner) {
    this.ffmpeg = ffmpeg;
  }

  getStatus(): RecordStatus {
    if (!this.active) {
      return { recording: false };
    }
    return {
      recording: true,
      path: this.active.outputPath,
      format: this.active.format,
      tab: this.active.tabShortId,
      frames: this.active.frames,
      durationMs: Date.now() - this.active.startedAt,
      cursor: this.active.cursor,
    };
  }

  async start(
    cdp: ScreencastSessionSender,
    options: {
      targetId: string;
      tabShortId: string;
      outputPath: string;
      cursor?: boolean;
      fps?: number;
      maxWidth?: number;
      maxHeight?: number;
    },
  ): Promise<RecordStatus> {
    if (this.active) {
      throw new Error(
        `A recording is already active (${this.active.outputPath} on tab ${this.active.tabShortId}). Stop it first with 'bb-browser record stop'.`,
      );
    }

    const format = detectVideoFormat(options.outputPath);

    // Fail fast before touching CDP if ffmpeg is not installed.
    if (!this.ffmpeg.checkAvailable()) {
      throw new Error(
        "ffmpeg is required for video recording but was not found on PATH. " +
          "Install ffmpeg (e.g. 'brew install ffmpeg' on macOS or 'apt install ffmpeg' on Ubuntu/Debian) and try again.",
      );
    }

    const fps = Math.max(1, Math.min(MAX_RECORD_FPS, Math.trunc(options.fps ?? DEFAULT_RECORD_FPS)));
    const maxWidth = Math.max(64, Math.min(3840, Math.trunc(options.maxWidth ?? DEFAULT_RECORD_MAX_WIDTH)));
    const maxHeight = Math.max(64, Math.min(2160, Math.trunc(options.maxHeight ?? DEFAULT_RECORD_MAX_HEIGHT)));

    await mkdir(path.dirname(options.outputPath), { recursive: true });

    const ffmpegArgs = buildFfmpegArgs(options.outputPath, format, fps);
    const proc = this.ffmpeg.spawn(ffmpegArgs);
    const stderrChunks: string[] = [];
    proc.stderr?.on("data", (chunk: Buffer | string) => {
      if (stderrChunks.length < 20) stderrChunks.push(String(chunk));
    });
    proc.stdin?.on("error", () => {
      // Ignore EPIPE when ffmpeg exits early; exitPromise reports the error.
    });

    const exitPromise = new Promise<number | null>((resolve) => {
      proc.once("exit", (code) => {
        if (this.active?.process === proc) {
          this.active.exited = true;
        }
        resolve(code);
      });
      proc.once("error", () => {
        if (this.active?.process === proc) {
          this.active.exited = true;
        }
        resolve(1);
      });
    });

    const recording: ActiveRecording = {
      targetId: options.targetId,
      tabShortId: options.tabShortId,
      outputPath: options.outputPath,
      format,
      fps,
      minFrameIntervalMs: Math.floor(1000 / fps),
      cursor: Boolean(options.cursor),
      startedAt: Date.now(),
      frames: 0,
      lastWrittenAt: 0,
      process: proc,
      stderrChunks,
      exited: false,
      exitPromise,
    };

    this.active = recording;

    try {
      if (recording.cursor) {
        await cdp.evaluate(options.targetId, INSTALL_CURSOR_OVERLAY_SCRIPT, false).catch(() => {});
      }
      await cdp.sessionCommand(options.targetId, "Page.startScreencast", {
        format: "jpeg",
        quality: 80,
        maxWidth,
        maxHeight,
        everyNthFrame: 1,
      });
    } catch (error) {
      this.active = null;
      try {
        proc.stdin?.end();
        proc.kill("SIGTERM");
      } catch {
        // best effort cleanup
      }
      throw error;
    }

    return this.getStatus();
  }

  /**
   * Handle an incoming CDP `Page.screencastFrame` event.
   * Always sends `Page.screencastFrameAck` immediately so Chrome never stalls.
   */
  handleFrame(
    cdp: ScreencastSessionSender,
    targetId: string,
    params: { data?: string; sessionId?: number },
  ): void {
    const sessionId = params.sessionId;
    if (typeof sessionId === "number") {
      void cdp
        .sessionCommand(targetId, "Page.screencastFrameAck", { sessionId })
        .catch(() => {});
    }

    const rec = this.active;
    if (!rec || rec.targetId !== targetId || rec.exited) return;
    if (typeof params.data !== "string" || params.data.length === 0) return;

    const now = Date.now();
    if (rec.lastWrittenAt > 0 && now - rec.lastWrittenAt < rec.minFrameIntervalMs) {
      return;
    }

    const stdin = rec.process.stdin;
    if (!stdin || stdin.destroyed || !stdin.writable) return;
    if (stdin.writableNeedDrain) return;

    try {
      const frameBytes = Buffer.from(params.data, "base64");
      stdin.write(frameBytes);
      rec.frames += 1;
      rec.lastWrittenAt = now;
    } catch {
      // Ignore write errors; stop() will surface any ffmpeg failure.
    }
  }

  async stop(cdp?: ScreencastSessionSender): Promise<RecordStatus> {
    const rec = this.active;
    if (!rec) {
      return { recording: false };
    }
    this.active = null;

    if (cdp) {
      await cdp.sessionCommand(rec.targetId, "Page.stopScreencast", {}).catch(() => {});
      if (rec.cursor) {
        await cdp.evaluate(rec.targetId, REMOVE_CURSOR_OVERLAY_SCRIPT, false).catch(() => {});
      }
    }

    try {
      rec.process.stdin?.end();
    } catch {
      // best effort
    }

    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const exitCode = await Promise.race([
      rec.exitPromise,
      new Promise<number | null>((resolve) => {
        killTimer = setTimeout(() => {
          try {
            rec.process.kill("SIGKILL");
          } catch {
            // ignore
          }
          resolve(null);
        }, 10_000);
        killTimer.unref?.();
      }),
    ]);
    if (killTimer) clearTimeout(killTimer);

    const durationMs = Date.now() - rec.startedAt;
    if (exitCode !== 0 && exitCode !== null && rec.frames > 0) {
      const stderr = rec.stderrChunks.join("").trim();
      throw new Error(
        `ffmpeg exited with code ${exitCode}${stderr ? `: ${stderr}` : ""}`,
      );
    }

    return {
      recording: false,
      path: rec.outputPath,
      format: rec.format,
      tab: rec.tabShortId,
      frames: rec.frames,
      durationMs,
      cursor: rec.cursor,
    };
  }

  /** Cleanly stop recording if the recorded tab was closed. */
  async abortForTab(targetId: string): Promise<void> {
    if (this.active?.targetId !== targetId) return;
    await this.stop().catch(() => {});
  }

  /** Cleanly stop any active recording on daemon shutdown. */
  async shutdown(cdp?: ScreencastSessionSender): Promise<void> {
    if (!this.active) return;
    await this.stop(cdp).catch(() => {});
  }
}
