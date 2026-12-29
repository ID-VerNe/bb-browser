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

export const MAX_CONCURRENT_RECORDINGS = 4;

type RecorderPhase = "idle" | "starting" | "recording" | "stopping";

const DEFAULT_SESSION_KEY = "";

function toSessionKey(sessionName?: string): string {
  return sessionName ?? DEFAULT_SESSION_KEY;
}

interface ActiveRecording {
  sessionKey: string;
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

interface SessionRecorderSlot {
  phase: RecorderPhase;
  active: ActiveRecording | null;
  lock: Promise<unknown>;
}

export class ScreencastRecorder {
  private readonly sessions = new Map<string, SessionRecorderSlot>();
  private readonly ffmpeg: FfmpegRunner;
  private readonly maxConcurrentRecordings: number;

  constructor(
    ffmpeg: FfmpegRunner = defaultFfmpegRunner,
    options: { maxConcurrentRecordings?: number } = {},
  ) {
    this.ffmpeg = ffmpeg;
    this.maxConcurrentRecordings = Math.max(
      1,
      Math.trunc(options.maxConcurrentRecordings ?? MAX_CONCURRENT_RECORDINGS),
    );
  }

  private getOrCreateSlot(key: string): SessionRecorderSlot {
    let slot = this.sessions.get(key);
    if (!slot) {
      slot = {
        phase: "idle",
        active: null,
        lock: Promise.resolve(),
      };
      this.sessions.set(key, slot);
    }
    return slot;
  }

  /**
   * Serialize lifecycle transitions for a session key following the
   * promise-chain mutex pattern (`withRouteLock` in network-routes.ts).
   * Always releases the mutex even when `fn` throws.
   */
  private withSessionLock<T>(
    key: string,
    fn: (slot: SessionRecorderSlot) => Promise<T>,
  ): Promise<T> {
    const slot = this.getOrCreateSlot(key);
    const run = () => fn(slot);
    const next = slot.lock.then(run, run);
    slot.lock = next.catch(() => {});
    return next;
  }

  private countActiveSlots(): number {
    let count = 0;
    for (const slot of this.sessions.values()) {
      if (slot.phase !== "idle") count += 1;
    }
    return count;
  }

  getStatus(sessionName?: string): RecordStatus {
    const slot = this.sessions.get(toSessionKey(sessionName));
    const rec = slot?.active;
    if (!rec || (slot?.phase !== "recording" && slot?.phase !== "starting")) {
      return { recording: false };
    }
    return {
      recording: true,
      path: rec.outputPath,
      format: rec.format,
      tab: rec.tabShortId,
      frames: rec.frames,
      durationMs: Date.now() - rec.startedAt,
      cursor: rec.cursor,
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
      sessionName?: string;
    },
  ): Promise<RecordStatus> {
    const key = toSessionKey(options.sessionName);
    return this.withSessionLock(key, async (slot) => {
      if (slot.phase !== "idle") {
        const current = slot.active;
        const details = current
          ? ` (${current.outputPath} on tab ${current.tabShortId})`
          : "";
        throw new Error(
          `A recording is already active${details}. Stop it first with 'bb-browser record stop'.`,
        );
      }

      if (this.countActiveSlots() >= this.maxConcurrentRecordings) {
        throw new Error(
          `Maximum concurrent recordings (${this.maxConcurrentRecordings}) reached. Stop an active recording first.`,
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

      slot.phase = "starting";
      let proc: ChildProcess | null = null;
      let cursorInstalled = false;
      try {
        await mkdir(path.dirname(options.outputPath), { recursive: true });

        const ffmpegArgs = buildFfmpegArgs(options.outputPath, format, fps);
        proc = this.ffmpeg.spawn(ffmpegArgs);
        const spawnedProc = proc;
        const stderrChunks: string[] = [];
        spawnedProc.stderr?.on("data", (chunk: Buffer | string) => {
          if (stderrChunks.length < 20) stderrChunks.push(String(chunk));
        });
        spawnedProc.stdin?.on("error", () => {
          // Ignore EPIPE when ffmpeg exits early; exitPromise reports the error.
        });

        const exitPromise = new Promise<number | null>((resolve) => {
          spawnedProc.once("exit", (code) => {
            if (slot.active?.process === spawnedProc) {
              slot.active.exited = true;
            }
            resolve(code);
          });
          spawnedProc.once("error", () => {
            if (slot.active?.process === spawnedProc) {
              slot.active.exited = true;
            }
            resolve(1);
          });
        });

        const recording: ActiveRecording = {
          sessionKey: key,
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
          process: spawnedProc,
          stderrChunks,
          exited: false,
          exitPromise,
        };

        slot.active = recording;

        if (recording.cursor) {
          await cdp.evaluate(options.targetId, INSTALL_CURSOR_OVERLAY_SCRIPT, false).catch(() => {});
          cursorInstalled = true;
        }
        await cdp.sessionCommand(options.targetId, "Page.startScreencast", {
          format: "jpeg",
          quality: 80,
          maxWidth,
          maxHeight,
          everyNthFrame: 1,
        });

        slot.phase = "recording";
        return this.getStatus(options.sessionName);
      } catch (error) {
        const failedRecording = slot.active;
        slot.active = null;
        slot.phase = "idle";
        if (cursorInstalled) {
          await cdp.evaluate(options.targetId, REMOVE_CURSOR_OVERLAY_SCRIPT, false).catch(() => {});
        }
        if (proc) {
          try {
            proc.stdin?.end();
            proc.kill("SIGTERM");
          } catch {
            // best effort cleanup
          }
          if (failedRecording) {
            await this.awaitProcessExit(failedRecording);
          }
        }
        throw error;
      }
    });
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

    let rec: ActiveRecording | null = null;
    for (const slot of this.sessions.values()) {
      if (slot.active && slot.active.targetId === targetId) {
        rec = slot.active;
        break;
      }
    }
    if (!rec || rec.exited) return;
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

  private async awaitProcessExit(rec: ActiveRecording): Promise<number | null> {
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
    return exitCode;
  }

  private async stopLocked(
    slot: SessionRecorderSlot,
    cdp?: ScreencastSessionSender,
  ): Promise<RecordStatus> {
    const rec = slot.active;
    if (!rec || slot.phase === "idle") {
      slot.active = null;
      slot.phase = "idle";
      return { recording: false };
    }

    slot.phase = "stopping";
    slot.active = null;

    try {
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

      const exitCode = await this.awaitProcessExit(rec);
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
    } finally {
      slot.phase = "idle";
    }
  }

  async stop(cdp?: ScreencastSessionSender, sessionName?: string): Promise<RecordStatus> {
    const key = toSessionKey(sessionName);
    return this.withSessionLock(key, (slot) => this.stopLocked(slot, cdp));
  }

  /** Cleanly stop recording if the recorded tab was closed. */
  async abortForTab(targetId: string): Promise<void> {
    const keys = Array.from(this.sessions.keys());
    await Promise.all(
      keys.map((key) =>
        this.withSessionLock(key, async (slot) => {
          if (slot.active?.targetId !== targetId) return;
          await this.stopLocked(slot, undefined).catch(() => {});
        }),
      ),
    );
  }

  /** Cleanly stop and clean up any active recording for a disposed named session. */
  async stopForSession(sessionName: string, cdp?: ScreencastSessionSender): Promise<void> {
    const key = toSessionKey(sessionName);
    if (!this.sessions.has(key)) return;
    await this.withSessionLock(key, async (slot) => {
      await this.stopLocked(slot, cdp).catch(() => {});
    });
    const slot = this.sessions.get(key);
    if (slot && slot.phase === "idle" && !slot.active) {
      this.sessions.delete(key);
    }
  }

  /** Cleanly stop all active recordings on daemon shutdown or CDP disconnect. */
  async shutdown(cdp?: ScreencastSessionSender): Promise<void> {
    const keys = Array.from(this.sessions.keys());
    await Promise.all(
      keys.map((key) =>
        this.withSessionLock(key, async (slot) => {
          await this.stopLocked(slot, cdp).catch(() => {});
        }),
      ),
    );
  }
}
