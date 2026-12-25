/**
 * Managed Chrome lifecycle supervisor (#201 item 1).
 *
 * The daemon owns one dedicated Chrome process only when it launched it.
 * When that process exits, or the CDP endpoint stays unreachable after a
 * live connection, this supervisor backs off and relaunches the same
 * dedicated profile. It never kills a Chrome it did not spawn: an already
 * running CDP endpoint is treated as an external browser, and EADDRINUSE /
 * missing-binary startup failures stop the crash loop and ask for a manual
 * launch instead.
 */

import type { ChildProcess } from "node:child_process";
import type { DaemonStartupPhase } from "@bb-browser/shared";
import {
  defaultChromeUserDataDir,
  type ChromeManager,
} from "./chrome.js";
import { isLocalHost } from "./chrome-management.js";

export type ChromeSupervisorState =
  | "disabled"
  | "external"
  | "downloading"
  | "starting"
  | "running"
  | "backoff"
  | "stopping"
  | "stopped"
  | "failed";

/**
 * `child`: daemon spawned and can terminate the process.
 * `detached`: CLI/older launch path started a dedicated profile detached from
 * the daemon; the daemon may recover it but must not kill the original process.
 * `external`/`disabled`: user-provided or explicitly disabled browser.
 */
export type ChromeOwnership = "child" | "detached" | "external" | "disabled";

export interface ChromeExitInfo {
  code: number | null;
  signal: NodeJS.Signals | null;
  at: string;
}

export interface ManagedChromeStatus {
  managed: boolean;
  ownership: ChromeOwnership;
  state: ChromeSupervisorState;
  phase?: DaemonStartupPhase;
  launchAttempts: number;
  restartAttempts: number;
  consecutiveCdpFailures: number;
  lastError: string | null;
  lastExit: ChromeExitInfo | null;
  nextAttemptAt: number | null;
  userDataDir: string;
  binaryPath: string | null;
  launchCommand: string | null;
}

export interface ChromeSupervisorDeps {
  manager: ChromeManager;
  host: string;
  port: number;
  userDataDir?: string;
  /** False for --no-chrome, remote CDP, or an explicit CDP WebSocket URL. */
  managed?: boolean;
  ownership?: ChromeOwnership;
  binaryPath?: string | null;
  startupTimeoutMs?: number;
  initialBackoffMs?: number;
  maxBackoffMs?: number;
  cdpFailureThreshold?: number;
  /** A connection that stays healthy for this long resets crash-backoff history. */
  stableResetMs?: number;
  /** Grace period after SIGTERM before escalating to SIGKILL in terminateChild. */
  killGraceMs?: number;
  now?: () => number;
  setTimeout?: (callback: () => void, delayMs: number) => ReturnType<typeof setTimeout>;
  clearTimeout?: (timer: ReturnType<typeof setTimeout>) => void;
  setKillTimeout?: (callback: () => void, delayMs: number) => ReturnType<typeof setTimeout>;
  clearKillTimeout?: (timer: ReturnType<typeof setTimeout>) => void;
  log?: (message: string) => void;
}

export interface ChromeUnavailableCopy {
  connectionState: "never-connected" | "lost";
  chromeState: ChromeSupervisorState | null;
  launchCommand: string | null;
  hint: string;
}

export interface DescribeChromeUnavailableInput {
  everConnected: boolean;
  reconnecting: boolean;
  reconnectAttempts?: number;
  chrome?: ManagedChromeStatus | null;
  host: string;
  port: number;
  lastError?: string | null;
}

/** Quote a shell argument for the current platform. */
export function quoteShellArg(arg: string, platform: NodeJS.Platform = process.platform): string {
  if (platform === "win32") {
    return `"${arg.replace(/"/g, '\\"')}"`;
  }
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

/**
 * A copy-pasteable command for the dedicated profile. This intentionally uses
 * the same profile/port contract as ChromeManager.launch(), but omits
 * automation-only flags so the manual fallback matches the issue report.
 */
export function buildChromeLaunchCommand(options: {
  binaryPath?: string | null;
  port: number;
  userDataDir: string;
  platform?: NodeJS.Platform;
}): string {
  const platform = options.platform ?? process.platform;
  const binary = options.binaryPath?.trim() || (platform === "win32" ? "chrome.exe" : "google-chrome");
  const args = [
    `--remote-debugging-port=${options.port}`,
    `--user-data-dir=${quoteShellArg(options.userDataDir, platform)}`,
    "--no-first-run",
    "--no-default-browser-check",
  ];
  const command = `${quoteShellArg(binary, platform)} ${args.join(" ")}`;
  return platform === "win32" ? `& ${command}` : command;
}

function isFatalLaunchError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === "ENOENT" || code === "EACCES" || code === "EADDRINUSE";
}

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Build the user-facing distinction between "never reached Chrome" and
 * "connected once, then the managed process died / CDP became unreachable".
 */
export function describeChromeUnavailable(input: DescribeChromeUnavailableInput): ChromeUnavailableCopy {
  const { everConnected, reconnecting, host, port } = input;
  const chrome = input.chrome ?? null;
  const managed = chrome?.managed === true;
  const state = chrome?.state ?? null;
  const launchAttempts = chrome?.launchAttempts ?? 0;
  const restartAttempts = chrome?.restartAttempts ?? 0;
  const attempt = input.reconnectAttempts ?? 0;
  const lastError = input.lastError ?? chrome?.lastError ?? null;

  const launchCommand =
    chrome?.launchCommand ??
    (isLocalHost(host)
      ? buildChromeLaunchCommand({ port, userDataDir: defaultChromeUserDataDir() })
      : null);

  let hint: string;

  if (managed && state === "downloading") {
    hint = "The daemon is downloading Chrome for Testing. Retry in a moment or check 'bb-browser daemon status'.";
  } else if (managed && (state === "backoff" || state === "starting" || state === "stopping")) {
    const action = everConnected
      ? `Managed Chrome exited or became unreachable; the daemon is automatically restarting it (restart ${Math.max(restartAttempts, 1)}).`
      : `The daemon is starting its dedicated Chrome profile (launch attempt ${Math.max(launchAttempts, 1)}).`;
    hint = launchCommand
      ? `${action} If it does not recover, start it persistently with: ${launchCommand}`
      : action;
  } else if (state === "failed") {
    const reason = lastError ? ` Reason: ${lastError}.` : "";
    const action = everConnected
      ? `The managed Chrome could not be restarted.${reason}`
      : `The daemon could not start its dedicated Chrome.${reason}`;
    hint = launchCommand
      ? `${action} Start it manually with a persistent background process: ${launchCommand}`
      : action;
  } else if (everConnected) {
    if (reconnecting) {
      hint =
        `A Chrome restart was detected; the daemon keeps reconnecting (attempt ${attempt}). ` +
        "Retry in a moment, or check 'bb-browser daemon status'." +
        (launchCommand
          ? ` If it does not recover, start the dedicated profile persistently with: ${launchCommand}`
          : "");
    } else {
      hint =
        "Chrome connection was lost. If Chrome was started from a temporary shell, it may have exited when that shell closed. " +
        (launchCommand
          ? `Start the dedicated profile persistently with: ${launchCommand}`
          : "Restart Chrome with the same remote-debugging port and profile.");
    }
  } else if (reconnecting) {
    hint =
      `Chrome has not answered yet; still trying (attempt ${attempt}). Retry in a moment.` +
      (launchCommand
        ? ` If it does not start, run the dedicated profile persistently with: ${launchCommand}`
        : "");
  } else {
    hint = launchCommand
      ? `Chrome has not started or its remote-debugging port is unavailable. Start it with: ${launchCommand}`
      : "Make sure Chrome is running with remote debugging enabled.";
  }

  return {
    connectionState: everConnected ? "lost" : "never-connected",
    chromeState: state,
    launchCommand,
    hint,
  };
}

export class ManagedChromeSupervisor {
  private readonly manager: ChromeManager;
  private readonly host: string;
  private readonly port: number;
  private readonly userDataDir: string;
  private readonly startupTimeoutMs: number;
  private readonly initialBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly cdpFailureThreshold: number;
  private readonly stableResetMs: number;
  private readonly killGraceMs: number;
  private readonly now: () => number;
  private readonly setTimeoutImpl: (
    callback: () => void,
    delayMs: number,
  ) => ReturnType<typeof setTimeout>;
  private readonly clearTimeoutImpl: (timer: ReturnType<typeof setTimeout>) => void;
  private readonly setKillTimeoutImpl: (
    callback: () => void,
    delayMs: number,
  ) => ReturnType<typeof setTimeout>;
  private readonly clearKillTimeoutImpl: (timer: ReturnType<typeof setTimeout>) => void;
  private readonly log: (message: string) => void;
  private readonly terminatingChildren = new WeakSet<ChildProcess>();

  private managed: boolean;
  private ownership: ChromeOwnership;
  private state: ChromeSupervisorState;
  private phase: DaemonStartupPhase;
  private child: ChildProcess | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private stopRequested = false;
  private launchAttempts = 0;
  private restartAttempts = 0;
  private consecutiveCdpFailures = 0;
  private lastError: string | null = null;
  private lastReadyAt: number | null = null;
  private lastExit: ChromeExitInfo | null = null;
  private nextAttemptAt: number | null = null;
  private binaryPath: string | null;
  private launchCommand: string | null;

  constructor(deps: ChromeSupervisorDeps) {
    this.manager = deps.manager;
    this.host = deps.host;
    this.port = deps.port;
    this.userDataDir = deps.userDataDir ?? defaultChromeUserDataDir();
    this.startupTimeoutMs = deps.startupTimeoutMs ?? 15_000;
    this.initialBackoffMs = deps.initialBackoffMs ?? 1_000;
    this.maxBackoffMs = deps.maxBackoffMs ?? 30_000;
    this.cdpFailureThreshold = deps.cdpFailureThreshold ?? 3;
    this.stableResetMs = deps.stableResetMs ?? 30_000;
    this.killGraceMs = deps.killGraceMs ?? 5_000;
    this.now = deps.now ?? Date.now;
    this.setTimeoutImpl = deps.setTimeout ?? setTimeout;
    this.clearTimeoutImpl = deps.clearTimeout ?? clearTimeout;
    this.setKillTimeoutImpl = deps.setKillTimeout ?? setTimeout;
    this.clearKillTimeoutImpl = deps.clearKillTimeout ?? clearTimeout;
    this.log = deps.log ?? ((message) => console.error(message));
    this.managed = deps.managed ?? true;
    this.ownership =
      deps.ownership ?? (this.managed ? "child" : deps.managed === false ? "disabled" : "external");
    this.binaryPath = deps.binaryPath ?? null;
    this.launchCommand = buildChromeLaunchCommand({
      binaryPath: this.binaryPath,
      port: this.port,
      userDataDir: this.userDataDir,
    });
    this.state = this.managed
      ? this.ownership === "detached"
        ? "running"
        : "starting"
      : this.ownership === "disabled"
        ? "disabled"
        : "external";
    this.phase = this.managed && this.ownership !== "detached" ? "launching" : "connecting";
  }

  get status(): ManagedChromeStatus {
    return {
      managed: this.managed,
      ownership: this.ownership,
      state: this.state,
      phase: this.phase,
      launchAttempts: this.launchAttempts,
      restartAttempts: this.restartAttempts,
      consecutiveCdpFailures: this.consecutiveCdpFailures,
      lastError: this.lastError,
      lastExit: this.lastExit,
      nextAttemptAt: this.nextAttemptAt,
      userDataDir: this.userDataDir,
      binaryPath: this.binaryPath,
      launchCommand: this.launchCommand,
    };
  }

  async ensureBinary(): Promise<string> {
    this.state = "downloading";
    this.phase = "downloading";
    this.lastError = null;
    try {
      const binary = await this.manager.ensureBinary();
      this.binaryPath = binary;
      this.launchCommand = buildChromeLaunchCommand({
        binaryPath: this.binaryPath,
        port: this.port,
        userDataDir: this.userDataDir,
      });
      this.state = "starting";
      this.phase = "launching";
      return binary;
    } catch (error) {
      this.lastError = formatError(error);
      this.state = "failed";
      this.phase = "failed";
      this.nextAttemptAt = null;
      throw error;
    }
  }

  /** Mark an already-running CDP Chrome as external so it is never killed. */
  markExternal(): void {
    if (this.child || this.timer) return;
    this.managed = false;
    this.ownership = "external";
    this.state = "external";
    this.phase = "connecting";
    this.nextAttemptAt = null;
  }

  /**
   * Mark a dedicated bb-browser profile launched by the CLI as detached.
   * The daemon can recover it after ECONNREFUSED, but does not own/kill the
   * original process because it was spawned outside the daemon.
   */
  markDetached(): void {
    if (this.child || this.timer) return;
    this.managed = true;
    this.ownership = "detached";
    this.state = "running";
    this.phase = "connecting";
    this.nextAttemptAt = null;
  }

  /** Initial launch. Runtime exits and CDP failures schedule their own retries. */
  async start(): Promise<boolean> {
    if (!this.managed || this.stopRequested) return false;
    if (this.child || this.timer) return true;
    return this.launchOnce();
  }

  /** CDP connected after a launch/reconnect. */
  noteCdpReady(): void {
    this.consecutiveCdpFailures = 0;
    if (this.state === "backoff" && this.timer) {
      this.clearTimeoutImpl(this.timer);
      this.timer = null;
      this.nextAttemptAt = null;
    }
    if (this.state === "running" || this.state === "backoff") {
      this.state = "running";
      this.lastError = null;

      // The daemon's child may have exited while a detached/CLI-launched
      // browser still owns the CDP endpoint. A ready endpoint means the daemon
      // no longer owns a killable process; converge ownership instead of
      // keeping a stale `child` handle that suppresses later recovery.
      if (this.ownership === "child" && !this.child) {
        this.ownership = "detached";
      }
    }
    this.phase = "ready";
    this.lastReadyAt = this.now();
  }

  /**
   * A CDP attempt failed. Only a failure after a live connection can justify
   * killing a hung managed process; boot-time startup is handled by waitForCdp.
   */
  noteCdpFailure(error: unknown, everConnected: boolean): void {
    if (!this.managed || this.stopRequested || !everConnected) return;
    if (this.ownership === "external" || this.ownership === "disabled") return;
    if (this.state !== "running" || this.timer) return;

    this.consecutiveCdpFailures += 1;
    if (this.consecutiveCdpFailures < this.cdpFailureThreshold) return;

    this.resetBackoffAfterStableRun();
    this.consecutiveCdpFailures = 0;
    this.lastError = formatError(error);
    this.log(`[Chrome] CDP remained unavailable; recovering managed Chrome after ${this.cdpFailureThreshold} failures`);
    this.state = "backoff";
    // A detached CLI-launched browser has no daemon child handle. Do not guess
    // a PID or kill a process we did not spawn; a dead browser leaves the port
    // free for the relaunch. A hung child is terminated only in child mode.
    if (this.child) this.terminateChild(this.child);
    this.scheduleRestart("cdp-unreachable");
  }

  /** Graceful daemon shutdown. The exit listener must not schedule a restart. */
  stop(): void {
    this.stopRequested = true;
    this.state = "stopping";
    this.nextAttemptAt = null;
    if (this.timer) {
      this.clearTimeoutImpl(this.timer);
      this.timer = null;
    }
    // Preserve the existing detached-browser shutdown behavior: a CLI-spawned
    // Chrome is intentionally left running when the daemon exits.
    if (this.ownership === "child" && this.child && !this.child.killed) {
      this.terminateChild(this.child);
    }
  }

  private async launchOnce(): Promise<boolean> {
    if (!this.managed || this.stopRequested) return false;

    this.state = "starting";
    this.phase = "launching";
    this.lastError = null;
    this.nextAttemptAt = null;
    this.launchAttempts += 1;

    let child: ChildProcess;
    try {
      child = this.manager.launch(this.port, { userDataDir: this.userDataDir });
    } catch (error) {
      this.lastError = formatError(error);
      if (isFatalLaunchError(error)) {
        this.state = "failed";
        this.phase = "failed";
        this.nextAttemptAt = null;
        this.log(`[Chrome] Not retrying launch after fatal error: ${this.lastError}`);
        return false;
      }
      this.scheduleRestart("launch-error");
      return false;
    }

    this.child = child;
    // Once the daemon itself spawns the replacement, it owns that process.
    this.ownership = "child";

    let rejectStartup: ((error: Error) => void) | null = null;
    const startupAbort = new Promise<never>((_resolve, reject) => {
      rejectStartup = reject;
    });
    // Prevent unhandled rejection if startupAbort rejects after waitForCdp settles.
    startupAbort.catch(() => {});

    const onChildError = (error: Error): void => {
      if (this.child === child) {
        this.child = null;
      }
      if (this.stopRequested) return;
      this.lastError = formatError(error);
      this.log(`[Chrome] Managed process error: ${this.lastError}`);
      if (rejectStartup) {
        const reject = rejectStartup;
        rejectStartup = null;
        reject(error);
        return;
      }
      if (isFatalLaunchError(error)) {
        this.state = "failed";
        this.phase = "failed";
        this.nextAttemptAt = null;
        return;
      }
      this.scheduleRestart("spawn-error");
    };

    const onStartupExit = (code: number | null, signal: NodeJS.Signals | null): void => {
      if (rejectStartup) {
        const reject = rejectStartup;
        rejectStartup = null;
        reject(new Error(`Chrome exited before CDP became ready (code=${code}, signal=${signal})`));
      }
    };

    child.on("error", onChildError);
    child.once("exit", onStartupExit);
    child.once("exit", this.handleExit);

    try {
      await Promise.race([
        this.manager.waitForCdp(this.host, this.port, this.startupTimeoutMs),
        startupAbort,
      ]);
      rejectStartup = null;
      child.off("exit", onStartupExit);
      if (this.stopRequested || this.child !== child) {
        this.terminateChild(child);
        return false;
      }
      this.state = "running";
      this.phase = "connecting";
      this.lastError = null;
      this.consecutiveCdpFailures = 0;
      return true;
    } catch (error) {
      rejectStartup = null;
      child.off("exit", onStartupExit);
      if (this.stopRequested) return false;
      this.lastError = formatError(error);

      if (isFatalLaunchError(error)) {
        this.state = "failed";
        this.phase = "failed";
        this.nextAttemptAt = null;
        this.log(`[Chrome] Not retrying launch after fatal error: ${this.lastError}`);
        return false;
      }

      this.log(`[Chrome] Startup did not become ready: ${this.lastError}`);

      if (this.child === child && child.exitCode == null && child.signalCode == null) {
        this.terminateChild(child);
      }
      this.scheduleRestart("startup-timeout");
      return false;
    }
  }

  private readonly handleExit = (code: number | null, signal: NodeJS.Signals | null): void => {
    const exited = this.child;
    if (!exited) return;
    this.child = null;
    this.lastExit = { code, signal, at: new Date(this.now()).toISOString() };

    if (this.stopRequested || this.state === "stopping") {
      this.state = "stopped";
      this.nextAttemptAt = null;
      return;
    }

    this.resetBackoffAfterStableRun();
    this.state = "backoff";
    this.log(`[Chrome] Managed process exited (code=${code}, signal=${signal}); scheduling restart`);
    this.scheduleRestart("process-exit");
  };

  private resetBackoffAfterStableRun(): void {
    if (
      this.restartAttempts > 0 &&
      this.lastReadyAt !== null &&
      this.now() - this.lastReadyAt >= this.stableResetMs
    ) {
      this.restartAttempts = 0;
      this.consecutiveCdpFailures = 0;
    }
  }

  private scheduleRestart(reason: string): void {
    if (!this.managed || this.stopRequested || this.timer) return;

    this.restartAttempts += 1;
    const delay = Math.min(
      this.maxBackoffMs,
      this.initialBackoffMs * 2 ** Math.max(0, this.restartAttempts - 1),
    );
    this.state = "backoff";
    this.nextAttemptAt = this.now() + delay;
    this.log(`[Chrome] Restart attempt ${this.restartAttempts} in ${delay}ms (${reason})`);

    this.timer = this.setTimeoutImpl(() => {
      this.timer = null;
      this.nextAttemptAt = null;
      void this.launchOnce();
    }, delay);
    this.timer.unref?.();
  }

  private terminateChild(child: ChildProcess): void {
    if (child.exitCode != null || child.signalCode != null) return;
    if (this.terminatingChildren.has(child)) return;
    this.terminatingChildren.add(child);

    try {
      child.kill("SIGTERM");
    } catch {
      // The process may already be gone; the exit event performs cleanup.
      return;
    }

    let escalated = false;
    const killTimer = this.setKillTimeoutImpl(() => {
      escalated = true;
      if (child.exitCode != null || child.signalCode != null) return;
      this.log(`[Chrome] Managed process did not exit after SIGTERM (${this.killGraceMs}ms); escalating to SIGKILL`);
      try {
        child.kill("SIGKILL");
      } catch {
        // Already exited.
      }
    }, this.killGraceMs);
    killTimer.unref?.();

    child.once("exit", () => {
      if (!escalated) {
        this.clearKillTimeoutImpl(killTimer);
      }
    });
  }
}
