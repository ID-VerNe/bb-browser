/**
 * Managed Chrome lifecycle supervisor (#201 item 1, #329).
 *
 * The daemon owns one dedicated Chrome process only when it launched it.
 * When that process crashes (non-zero exit / signal), or the CDP endpoint
 * stays unreachable after a live connection to a daemon-owned child, this
 * supervisor backs off and relaunches the same dedicated profile.
 *
 * Closing the dedicated Chrome window is an intentional user action, not a
 * crash: a clean exit (`code === 0`, no signal) stops the supervisor, and a
 * detached CLI-launched profile that stays unreachable after a live connection
 * is also left stopped. In both cases the daemon keeps the window closed until
 * the next bb-browser command (or a fresh CDP connection) starts a new one.
 *
 * It never kills a Chrome it did not spawn: an already running CDP endpoint
 * is treated as an external browser, and EADDRINUSE / missing-binary startup
 * failures stop the crash loop and ask for a manual launch instead.
 */

import type { ChildProcess } from "node:child_process";
import { redactCdpUrl, validateExecutablePath } from "@bb-browser/shared";
import {
  defaultChromeUserDataDir,
  type ChromeManager,
} from "./chrome.js";
import { isLocalHost } from "./chrome-management.js";

export type ChromeSupervisorState =
  | "disabled"
  | "external"
  | "starting"
  | "running"
  | "backoff"
  | "stopping"
  | "stopped"
  | "failed";

/**
 * `child`: daemon spawned and can terminate the process.
 * `detached`: a dedicated profile started outside the daemon (CLI/older launch
 * path); the daemon does not own or kill that process. After CDP becomes
 * unreachable it stays stopped until a later command reconnects or launches
 * a fresh window.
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
  launchAttempts: number;
  restartAttempts: number;
  consecutiveCdpFailures: number;
  lastError: string | null;
  lastExit: ChromeExitInfo | null;
  nextAttemptAt: number | null;
  userDataDir: string;
  profileDirectory?: string;
  binaryPath: string | null;
  launchCommand: string | null;
}

export interface ChromeSupervisorDeps {
  manager: ChromeManager;
  host: string;
  port: number;
  userDataDir?: string;
  /** Optional Chrome `--profile-directory` name (for named profile snapshots). */
  profileDirectory?: string;
  /** Optional explicit browser executable matched to a discovered profile or --executable-path. */
  executablePath?: string | null;
  /** Run managed Chrome in new headless mode (`--headless=new`). */
  headless?: boolean;
  /** Outbound proxy server URL (`--proxy-server=<proxy>`). */
  proxy?: string;
  /** Proxy bypass rules (`--proxy-bypass-list=<bypass>`). */
  proxyBypass?: string;
  /** False for --no-chrome, remote CDP, or an explicit CDP WebSocket URL. */
  managed?: boolean;
  ownership?: ChromeOwnership;
  binaryPath?: string | null;
  startupTimeoutMs?: number;
  initialBackoffMs?: number;
  maxBackoffMs?: number;
  cdpFailureThreshold?: number;
  /** Wait for a natural child exit before terminating an unreachable child. */
  childExitGraceMs?: number;
  /**
   * After SIGTERM, escalate to SIGKILL if the owned Chrome process has not
   * exited within this many ms (#295). Defaults to 5000; set to 0 to disable.
   */
  killEscalationMs?: number;
  /** A connection that stays healthy for this long resets crash-backoff history. */
  stableResetMs?: number;
  now?: () => number;
  setTimeout?: (callback: () => void, delayMs: number) => ReturnType<typeof setTimeout>;
  clearTimeout?: (timer: ReturnType<typeof setTimeout>) => void;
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
  profileDirectory?: string;
  headless?: boolean;
  proxy?: string;
  proxyBypass?: string;
  platform?: NodeJS.Platform;
}): string {
  const platform = options.platform ?? process.platform;
  const binary = options.binaryPath?.trim() || (platform === "win32" ? "chrome.exe" : "google-chrome");
  const args = [
    `--remote-debugging-port=${options.port}`,
    `--user-data-dir=${quoteShellArg(options.userDataDir, platform)}`,
    ...(options.profileDirectory
      ? [`--profile-directory=${quoteShellArg(options.profileDirectory, platform)}`]
      : []),
    ...(options.headless ? ["--headless=new"] : []),
    ...(options.proxy
      ? [`--proxy-server=${quoteShellArg(redactCdpUrl(options.proxy), platform)}`]
      : []),
    ...(options.proxyBypass
      ? [`--proxy-bypass-list=${quoteShellArg(options.proxyBypass, platform)}`]
      : []),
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

/**
 * Give a child that is already closing its window a short chance to emit its
 * natural exit event before CDP recovery sends SIGTERM and schedules a restart.
 */
const DEFAULT_CHILD_EXIT_GRACE_MS = 500;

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
  const intentionalClose =
    chrome?.lastExit?.code === 0 && chrome.lastExit.signal === null;

  const launchCommand =
    chrome?.launchCommand ??
    (isLocalHost(host)
      ? buildChromeLaunchCommand({ port, userDataDir: defaultChromeUserDataDir() })
      : null);

  let hint: string;

  if (managed && (state === "backoff" || state === "starting" || state === "stopping")) {
    const action = everConnected
      ? `Managed Chrome exited or became unreachable; the daemon is automatically restarting it (restart ${Math.max(restartAttempts, 1)}).`
      : `The daemon is starting its dedicated Chrome profile (launch attempt ${Math.max(launchAttempts, 1)}).`;
    hint = launchCommand
      ? `${action} If it does not recover, start it persistently with: ${launchCommand}`
      : action;
  } else if (managed && state === "stopped") {
    const closedReason = intentionalClose
      ? "The bb-browser Chrome window was closed"
      : "The bb-browser Chrome profile is closed or no longer reachable";
    const base =
      `${closedReason}; the daemon will not reopen it automatically. ` +
      "Run any bb-browser command (for example: bb-browser open about:blank) to launch a new window.";
    hint = launchCommand ? `${base} To start it manually: ${launchCommand}` : base;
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
  private readonly profileDirectory?: string;
  private readonly executablePath: string | null;
  private readonly headless: boolean;
  private readonly proxy?: string;
  private readonly proxyBypass?: string;
  private readonly startupTimeoutMs: number;
  private readonly initialBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly cdpFailureThreshold: number;
  private readonly childExitGraceMs: number;
  private readonly killEscalationMs: number;
  private readonly stableResetMs: number;
  private readonly now: () => number;
  private readonly setTimeoutImpl: (
    callback: () => void,
    delayMs: number,
  ) => ReturnType<typeof setTimeout>;
  private readonly clearTimeoutImpl: (timer: ReturnType<typeof setTimeout>) => void;
  private readonly log: (message: string) => void;

  private managed: boolean;
  private ownership: ChromeOwnership;
  private state: ChromeSupervisorState;
  private child: ChildProcess | null = null;
  private waitController: AbortController | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private exitGraceTimer: ReturnType<typeof setTimeout> | null = null;
  private killEscalationTimer: ReturnType<typeof setTimeout> | null = null;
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
    this.profileDirectory = deps.profileDirectory;
    this.executablePath = deps.executablePath?.trim() || null;
    this.headless = deps.headless === true;
    this.proxy = deps.proxy?.trim() || undefined;
    this.proxyBypass = deps.proxyBypass?.trim() || undefined;
    this.startupTimeoutMs = deps.startupTimeoutMs ?? 15_000;
    this.initialBackoffMs = deps.initialBackoffMs ?? 1_000;
    this.maxBackoffMs = deps.maxBackoffMs ?? 30_000;
    this.cdpFailureThreshold = deps.cdpFailureThreshold ?? 3;
    this.childExitGraceMs = deps.childExitGraceMs ?? DEFAULT_CHILD_EXIT_GRACE_MS;
    this.killEscalationMs = deps.killEscalationMs ?? 5_000;
    this.stableResetMs = deps.stableResetMs ?? 30_000;
    this.now = deps.now ?? Date.now;
    this.setTimeoutImpl = deps.setTimeout ?? setTimeout;
    this.clearTimeoutImpl = deps.clearTimeout ?? clearTimeout;
    this.log = deps.log ?? ((message) => console.error(message));
    this.managed = deps.managed ?? true;
    this.ownership =
      deps.ownership ?? (this.managed ? "child" : deps.managed === false ? "disabled" : "external");
    this.binaryPath = this.executablePath ?? deps.binaryPath ?? null;
    this.launchCommand = buildChromeLaunchCommand({
      binaryPath: this.binaryPath,
      port: this.port,
      userDataDir: this.userDataDir,
      profileDirectory: this.profileDirectory,
      headless: this.headless,
      proxy: this.proxy,
      proxyBypass: this.proxyBypass,
    });
    this.state = this.managed
      ? this.ownership === "detached"
        ? "running"
        : "starting"
      : this.ownership === "disabled"
        ? "disabled"
        : "external";
  }

  get status(): ManagedChromeStatus {
    return {
      managed: this.managed,
      ownership: this.ownership,
      state: this.state,
      launchAttempts: this.launchAttempts,
      restartAttempts: this.restartAttempts,
      consecutiveCdpFailures: this.consecutiveCdpFailures,
      lastError: this.lastError,
      lastExit: this.lastExit,
      nextAttemptAt: this.nextAttemptAt,
      userDataDir: this.userDataDir,
      ...(this.profileDirectory ? { profileDirectory: this.profileDirectory } : {}),
      binaryPath: this.binaryPath,
      launchCommand: this.launchCommand,
    };
  }

  async ensureBinary(): Promise<string> {
    const binary = this.executablePath
      ? validateExecutablePath(this.executablePath)
      : await this.manager.ensureBinary();
    this.binaryPath = binary;
    this.launchCommand = buildChromeLaunchCommand({
      binaryPath: this.binaryPath,
      port: this.port,
      userDataDir: this.userDataDir,
      profileDirectory: this.profileDirectory,
      headless: this.headless,
      proxy: this.proxy,
      proxyBypass: this.proxyBypass,
    });
    return binary;
  }

  /** Mark an already-running CDP Chrome as external so it is never killed. */
  markExternal(): void {
    if (this.child || this.timer || this.exitGraceTimer) return;
    this.managed = false;
    this.ownership = "external";
    this.state = "external";
    this.nextAttemptAt = null;
  }

  /**
   * Mark a dedicated bb-browser profile launched outside the daemon as detached.
   * The daemon does not own or kill that process. Repeated CDP failures leave
   * the supervisor stopped until a later command reconnects or launches a
   * fresh window.
   */
  markDetached(): void {
    if (this.child || this.timer || this.exitGraceTimer) return;
    this.managed = true;
    this.ownership = "detached";
    this.state = "running";
    this.nextAttemptAt = null;
  }

  /** Initial launch. Runtime exits and CDP failures schedule their own retries. */
  async start(): Promise<boolean> {
    if (!this.managed || this.stopRequested) return false;
    if (this.child || this.timer) return true;
    return this.launchOnce();
  }

  /**
   * CDP connected after a launch/reconnect.
   *
   * A ready CDP endpoint also revives a `stopped` supervisor (the window was
   * closed earlier and a new bb-browser command launched a fresh one), unless
   * the daemon itself is shutting down.
   */
  noteCdpReady(): void {
    if (this.stopRequested) return;
    this.consecutiveCdpFailures = 0;
    this.clearExitGraceTimer();
    if ((this.state === "backoff" || this.state === "stopped") && this.timer) {
      this.clearTimeoutImpl(this.timer);
      this.timer = null;
      this.nextAttemptAt = null;
    }
    if (this.state === "running" || this.state === "backoff" || this.state === "stopped") {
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

    this.consecutiveCdpFailures = 0;
    this.lastError = formatError(error);

    // A detached CLI-launched browser was spawned outside the daemon (the CLI
    // launch path) and usually means the user closed that dedicated window.
    // Do not relaunch it behind the user's back: stay stopped until the next
    // bb-browser command opens a fresh window. A hung child is terminated only
    // in child mode below.
    if (this.ownership === "detached") {
      this.state = "stopped";
      this.nextAttemptAt = null;
      this.log(
        `[Chrome] Detached managed Chrome stayed unreachable after ${this.cdpFailureThreshold} CDP failures; not restarting (the next bb-browser command will launch a new window)`,
      );
      return;
    }

    this.resetBackoffAfterStableRun();
    this.log(`[Chrome] CDP remained unavailable; recovering managed Chrome after ${this.cdpFailureThreshold} failures`);
    this.state = "backoff";
    if (this.child) {
      this.scheduleChildExitGrace(this.child);
    } else {
      this.scheduleRestart("cdp-unreachable");
    }
  }

  /** Graceful daemon shutdown. The exit listener must not schedule a restart. */
  stop(): void {
    this.stopRequested = true;
    this.state = "stopping";
    this.nextAttemptAt = null;
    this.abortActiveWait("stop");
    this.clearExitGraceTimer();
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

  /**
   * Stop the supervisor and wait briefly for the owned Chrome child to exit
   * so temporary snapshot directories can be removed cleanly on shutdown.
   */
  async stopAndWait(timeoutMs = 2500): Promise<void> {
    const child = this.ownership === "child" ? this.child : null;
    this.stop();
    if (!child || child.exitCode !== null || child.signalCode !== null) {
      return;
    }
    await new Promise<void>((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        child.removeListener("exit", finish);
        resolve();
      };
      const timer = setTimeout(finish, timeoutMs);
      child.once("exit", finish);
    });
  }

  private async launchOnce(): Promise<boolean> {
    if (!this.managed || this.stopRequested) return false;

    this.clearExitGraceTimer();
    this.state = "starting";
    this.lastError = null;
    this.nextAttemptAt = null;
    this.launchAttempts += 1;

    let child: ChildProcess;
    try {
      child = this.manager.launch(this.port, {
        userDataDir: this.userDataDir,
        ...(this.profileDirectory ? { profileDirectory: this.profileDirectory } : {}),
        ...(this.executablePath ? { executablePath: this.executablePath } : {}),
        ...(this.headless ? { headless: true } : {}),
        ...(this.proxy ? { proxy: this.proxy } : {}),
        ...(this.proxyBypass ? { proxyBypass: this.proxyBypass } : {}),
      });
    } catch (error) {
      this.lastError = formatError(error);
      if (isFatalLaunchError(error)) {
        this.state = "failed";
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
    this.abortActiveWait("superseded");
    const waitController = new AbortController();
    this.waitController = waitController;
    child.on("error", (error) => this.handleChildError(child, waitController, error));
    child.once("exit", (code, signal) => this.handleExit(child, waitController, code, signal));

    try {
      await this.manager.waitForCdp(
        this.host,
        this.port,
        this.startupTimeoutMs,
        waitController.signal,
      );
      if (this.stopRequested || this.child !== child || waitController.signal.aborted) {
        this.terminateChild(child);
        return false;
      }
      this.state = "running";
      this.lastError = null;
      this.consecutiveCdpFailures = 0;
      return true;
    } catch (error) {
      if (this.stopRequested || this.child !== child || waitController.signal.aborted) {
        return false;
      }
      this.lastError = formatError(error);
      this.log(`[Chrome] Startup did not become ready: ${this.lastError}`);

      if (this.child === child && !child.killed) {
        this.terminateChild(child);
      }
      this.scheduleRestart("startup-timeout");
      return false;
    } finally {
      if (this.waitController === waitController) {
        this.waitController = null;
      }
    }
  }

  private abortActiveWait(reason: unknown): void {
    const controller = this.waitController;
    this.waitController = null;
    if (controller && !controller.signal.aborted) {
      controller.abort(reason);
    }
  }

  private handleChildError(
    child: ChildProcess,
    waitController: AbortController,
    error: unknown,
  ): void {
    if (this.child !== child) return;
    this.child = null;
    this.clearExitGraceTimer();
    this.clearKillEscalationTimer();
    if (this.waitController === waitController) {
      this.waitController = null;
    }
    if (!waitController.signal.aborted) {
      waitController.abort(error);
    }

    if (this.stopRequested || this.state === "stopping") {
      this.state = "stopped";
      this.nextAttemptAt = null;
      return;
    }

    this.lastError = formatError(error);
    if (isFatalLaunchError(error)) {
      this.state = "failed";
      this.nextAttemptAt = null;
      this.log(`[Chrome] Not retrying launch after fatal error: ${this.lastError}`);
      return;
    }

    this.log(`[Chrome] Managed process error: ${this.lastError}; scheduling restart`);
    this.scheduleRestart("launch-error");
  }

  private handleExit(
    child: ChildProcess,
    waitController: AbortController,
    code: number | null,
    signal: NodeJS.Signals | null,
  ): void {
    if (this.child !== child) return;
    this.child = null;
    this.clearExitGraceTimer();
    this.clearKillEscalationTimer();
    if (this.waitController === waitController) {
      this.waitController = null;
    }
    if (!waitController.signal.aborted) {
      waitController.abort("child-exit");
    }
    this.lastExit = { code, signal, at: new Date(this.now()).toISOString() };

    if (this.stopRequested || this.state === "stopping") {
      this.clearRestartTimer();
      this.state = "stopped";
      this.nextAttemptAt = null;
      return;
    }

    // A clean exit with no signal means the window was closed on purpose
    // (for example the user closed the dedicated bb-browser Chrome window).
    // Respect that choice and stay stopped: the next bb-browser command (or a
    // fresh CDP connection) launches a new window. A restart scheduled before
    // this late exit must be cancelled, otherwise the timer could reopen the
    // window even though status already says stopped.
    if (code === 0 && signal === null) {
      this.clearRestartTimer();
      this.consecutiveCdpFailures = 0;
      this.restartAttempts = 0;
      this.lastReadyAt = null;
      this.state = "stopped";
      this.nextAttemptAt = null;
      this.log(
        "[Chrome] Managed Chrome exited cleanly (code=0); treating it as an intentional close and not restarting",
      );
      return;
    }

    this.resetBackoffAfterStableRun();
    this.state = "backoff";
    this.log(`[Chrome] Managed process exited (code=${code}, signal=${signal})`);
    this.scheduleRestart("process-exit");
  }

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

  private clearRestartTimer(): void {
    if (this.timer) {
      this.clearTimeoutImpl(this.timer);
      this.timer = null;
    }
    this.nextAttemptAt = null;
  }

  private clearExitGraceTimer(): void {
    if (!this.exitGraceTimer) return;
    this.clearTimeoutImpl(this.exitGraceTimer);
    this.exitGraceTimer = null;
  }

  /**
   * A user closing the window can take a moment to exit after CDP starts
   * failing. Wait briefly for that natural exit before sending SIGTERM and
   * scheduling a replacement.
   */
  private scheduleChildExitGrace(child: ChildProcess): void {
    if (
      !this.managed ||
      this.stopRequested ||
      this.timer ||
      this.exitGraceTimer ||
      this.child !== child
    ) {
      return;
    }

    this.state = "backoff";
    this.exitGraceTimer = this.setTimeoutImpl(() => {
      this.exitGraceTimer = null;
      if (this.stopRequested || this.child !== child) return;

      // The process has already exited; its exit event is imminent. Do not
      // signal it again, but still have a recovery path if the event is delayed.
      if (child.exitCode === null && child.signalCode === null) {
        this.terminateChild(child);
      }
      this.scheduleRestart("cdp-unreachable");
    }, this.childExitGraceMs);
    this.exitGraceTimer.unref?.();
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

  private clearKillEscalationTimer(): void {
    if (!this.killEscalationTimer) return;
    // The escalation watchdog uses the real wall-clock timer (not the
    // injectable deterministic scheduler used for backoff), so clearing it
    // must use the global clearTimeout.
    clearTimeout(this.killEscalationTimer);
    this.killEscalationTimer = null;
  }

  private terminateChild(child: ChildProcess): void {
    const stillAlive = child.exitCode === null && child.signalCode === null;

    // Escalate SIGTERM -> SIGKILL if the owned process ignores the graceful
    // signal and has not exited within the budget (#295). Arm the timer on the
    // first termination attempt even when `child.killed` is already true
    // (SIGTERM was sent but the process is still alive). This is a wall-clock
    // watchdog, intentionally independent of the injectable backoff clock so
    // deterministic timer-count tests are not perturbed.
    if (stillAlive && this.killEscalationMs > 0 && !this.killEscalationTimer) {
      const escalation = setTimeout(() => {
        this.killEscalationTimer = null;
        if (child.exitCode === null && child.signalCode === null) {
          try {
            child.kill("SIGKILL");
          } catch {
            // Already gone; the exit event performs cleanup.
          }
        }
      }, this.killEscalationMs);
      escalation.unref?.();
      this.killEscalationTimer = escalation;
    }

    if (child.killed) return;
    try {
      child.kill("SIGTERM");
    } catch {
      // The process may already be gone; the exit event performs cleanup.
    }
  }
}
