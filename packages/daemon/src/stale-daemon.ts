/**
 * Stale-daemon cleanup before startup.
 *
 * If `daemon.json` exists and the recorded PID is alive, we ask the old daemon
 * to shut down gracefully, wait for it to exit, and force-kill it as a last
 * resort. The record is removed only once the process is confirmed dead:
 *
 * - A denied signal (EPERM) or a process that survives SIGKILL means the old
 *   daemon may still hold the port. Keeping `daemon.json` lets the next CLI
 *   command report the orphan instead of spawning a competing daemon, and
 *   startup aborts with a non-zero exit code and a manual-stop hint (#216).
 * - `ESRCH` from `process.kill` is the narrow race where the process exited on
 *   its own between the liveness check and the signal; it is treated as dead.
 */

import { existsSync, readFileSync, unlinkSync } from "node:fs";
import { request as httpRequest } from "node:http";
import {
  DAEMON_JSON,
  isProcessAlive,
  type DaemonInfo,
} from "@bb-browser/shared";

/** Graceful shutdown wait before falling back to SIGKILL. */
const GRACEFUL_SHUTDOWN_TIMEOUT_MS = 5000;
/** How long to confirm the force-killed process has actually exited. */
const FORCE_KILL_CONFIRM_TIMEOUT_MS = 1000;
const POLL_INTERVAL_MS = 200;

export interface CleanupStaleDaemonDeps {
  gracefulTimeoutMs?: number;
  forceKillConfirmMs?: number;
  pollIntervalMs?: number;
  sleep?: (ms: number) => Promise<void>;
  isAlive?: (pid: number) => boolean;
  kill?: (pid: number, signal: NodeJS.Signals | number) => void;
  readInfo?: () => DaemonInfo | null;
  requestGracefulShutdown?: (info: DaemonInfo) => Promise<void>;
  cleanupJson?: () => void;
  /** Terminate startup. Production default is `process.exit`; tests throw. */
  exit?: (code: number) => void;
}

function readStaleDaemonJson(): DaemonInfo | null {
  try {
    const raw = readFileSync(DAEMON_JSON, "utf8");
    const info = JSON.parse(raw) as DaemonInfo;
    if (
      typeof info.pid === "number" &&
      typeof info.host === "string" &&
      typeof info.port === "number" &&
      typeof info.token === "string"
    ) {
      return info;
    }
    return null;
  } catch {
    return null;
  }
}

function cleanupDaemonJson(): void {
  if (existsSync(DAEMON_JSON)) {
    try {
      unlinkSync(DAEMON_JSON);
    } catch {
      // ignore
    }
  }
}

async function defaultRequestGracefulShutdown(info: DaemonInfo): Promise<void> {
  await new Promise<void>((resolve, _reject) => {
    const req = httpRequest(
      {
        hostname: info.host,
        port: info.port,
        path: "/shutdown",
        method: "POST",
        headers: { Authorization: `Bearer ${info.token}` },
        timeout: 3000,
      },
      (res) => {
        res.resume();
        res.on("end", () => resolve());
      },
    );
    req.on("error", () => resolve()); // Ignore errors, we'll force-kill if needed
    req.on("timeout", () => {
      req.destroy();
      resolve();
    });
    req.end();
  });
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Poll liveness until the process exits or the deadline elapses.
 * `ESRCH` is handled inside {@link isProcessAlive}, so a dead PID returns false.
 */
async function waitUntilDead(
  pid: number,
  timeoutMs: number,
  intervalMs: number,
  isAlive: (pid: number) => boolean,
  sleep: (ms: number) => Promise<void>,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isAlive(pid)) return true;
    await sleep(intervalMs);
  }
  return !isAlive(pid);
}

/**
 * Shut down any existing stale daemon before we start.
 * If daemon.json exists and the PID is alive (and it's not us), ask it to
 * shut down via HTTP, then wait for it to exit. Force-kill as last resort.
 *
 * The record is deleted only after the old process is confirmed gone. If it
 * survives SIGKILL or the signal is denied, the record is kept and the process
 * exits non-zero so a competing daemon is not started.
 */
export async function cleanupStaleDaemon(
  deps: CleanupStaleDaemonDeps = {},
): Promise<void> {
  const {
    gracefulTimeoutMs = GRACEFUL_SHUTDOWN_TIMEOUT_MS,
    forceKillConfirmMs = FORCE_KILL_CONFIRM_TIMEOUT_MS,
    pollIntervalMs = POLL_INTERVAL_MS,
    sleep = defaultSleep,
    isAlive = isProcessAlive,
    kill = (pid, signal) => process.kill(pid, signal),
    readInfo = readStaleDaemonJson,
    requestGracefulShutdown = defaultRequestGracefulShutdown,
    cleanupJson = cleanupDaemonJson,
    exit = (code) => process.exit(code),
  } = deps;

  const info = readInfo();
  if (!info) return;

  // If the PID is us, ignore (shouldn't happen, but be safe)
  if (info.pid === process.pid) return;

  // If the process is dead, just clean up the stale file
  if (!isAlive(info.pid)) {
    cleanupJson();
    return;
  }

  console.error(
    `[Daemon] Found stale daemon (pid ${info.pid}), requesting shutdown...`,
  );

  // Try graceful shutdown via HTTP POST /shutdown
  try {
    await requestGracefulShutdown(info);
  } catch {}

  // Wait for old daemon to exit
  const gracefulDeadline = Date.now() + gracefulTimeoutMs;
  while (Date.now() < gracefulDeadline) {
    if (!isAlive(info.pid)) {
      cleanupJson();
      console.error("[Daemon] Old daemon exited cleanly");
      return;
    }
    await sleep(pollIntervalMs);
  }

  // Force kill. A thrown ESRCH is the self-exit race and is confirmed below;
  // other errors (e.g. EPERM) are reported and treated as "still alive".
  console.error(`[Daemon] Force-killing stale daemon (pid ${info.pid})`);
  let killError: NodeJS.ErrnoException | null = null;
  try {
    kill(info.pid, "SIGKILL");
  } catch (error) {
    killError = error as NodeJS.ErrnoException;
  }

  const exited = await waitUntilDead(
    info.pid,
    forceKillConfirmMs,
    pollIntervalMs,
    isAlive,
    sleep,
  );

  if (exited) {
    cleanupJson();
    if (killError) {
      console.error(
        `[Daemon] Old daemon exited (SIGKILL reported ${killError.code ?? "an error"})`,
      );
    } else {
      console.error("[Daemon] Old daemon exited after force-kill");
    }
    return;
  }

  // The process is still alive (denied signal / hung after SIGKILL). Keep the
  // record so the next CLI command can diagnose the orphan, and do not start a
  // new daemon that would fight for the same port.
  const code = killError?.code;
  const detail =
    killError instanceof Error ? killError.message : String(killError ?? "");
  const reason = code
    ? `${code}: ${detail}`
    : "process still alive after SIGKILL";
  const manualStop =
    process.platform === "win32"
      ? `Stop-Process -Id ${info.pid} -Force`
      : `kill -9 ${info.pid}`;

  console.error(
    `[Daemon] Failed to stop stale daemon PID ${info.pid} (${reason}). ` +
      `The daemon record was kept at ${DAEMON_JSON}; stop the process manually ` +
      `(for example: ${manualStop}) or run from the same user/permission context ` +
      "that started it.",
  );
  exit(1);
}
