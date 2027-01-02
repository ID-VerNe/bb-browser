/**
 * Daemon manager - spawn, health-check, and communicate with the daemon process
 */

import { spawn, type ChildProcess } from "node:child_process";
import { execSync } from "node:child_process";
import { createServer } from "node:net";
import { mkdir, unlink } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { existsSync } from "node:fs";
import type { BatchRequest, BatchResponse, Request, Response } from "@bb-browser/shared";
import {
  BUILD_VERSION,
  COMMAND_TIMEOUT,
  DAEMON_HOST,
  DAEMON_JSON,
  DAEMON_LOG,
  DAEMON_PORT,
  PROTOCOL_VERSION,
  DaemonHttpError,
  DaemonTimeoutError,
  computeCdpAuthHash,
  createProfileSnapshot,
  hasManagedLaunchFlags,
  isDaemonStartupInProgress,
  redactCdpUrl,
  redactSensitiveText,
  type DaemonInfo,
  type DaemonStartupPhase,
  type ResolvedProfileSpec,
  readDaemonJson,
  isProcessAlive,
  httpJson,
} from "@bb-browser/shared";
import {
  DEFAULT_CDP_PORT,
  discoverCdpPort,
  findFreeLoopbackPort,
  getConfiguredCdpEndpoint,
  hasExplicitCdpOverride,
  type CdpEndpoint,
  type DiscoverCdpOptions,
} from "./cdp-discovery.js";
import {
  closeLogFd,
  openDaemonLogFd,
  readDaemonLogTail,
  redactLogLine,
} from "./daemon-log.js";
import { getCliLocale, pickLocale, type Locale } from "./i18n.js";

// ---------------------------------------------------------------------------
// Cached state
// ---------------------------------------------------------------------------

export interface DaemonLaunchOptions {
  headless?: boolean;
  proxy?: string;
  proxyBypass?: string;
  executablePath?: string;
  cdpUrl?: string;
  cdpHeaders?: Record<string, string>;
}

/**
 * Resolved daemon configuration defaults from layered config files / env / CLI.
 * Only keys that were explicitly configured (non-default) should be populated
 * so unset defaults never trigger spurious mismatch warnings or override flags.
 */
export interface DaemonConfigDefaults {
  cdpHost?: string;
  cdpPort?: number;
  cdpWsUrl?: string;
  allowedDomains?: string[];
  contentBoundaries?: boolean;
  noChrome?: boolean;
  noAutoDialog?: boolean;
  noStreamerDownload?: boolean;
}

let cachedInfo: DaemonInfo | null = null;
let daemonReady = false;
let defaultCdpOptions: Pick<DiscoverCdpOptions, "host" | "port" | "quiet"> = {};
let defaultProfileSpec: ResolvedProfileSpec | null = null;
let defaultLaunchOptions: DaemonLaunchOptions = {};
let defaultDaemonConfigOptions: DaemonConfigDefaults = {};
let defaultCommandTimeoutMs: number | undefined;

export function setDefaultCdpOptions(
  options: Pick<DiscoverCdpOptions, "host" | "port" | "quiet">,
): void {
  defaultCdpOptions = { ...options };
}

export function getDefaultCdpOptions(): Pick<DiscoverCdpOptions, "host" | "port" | "quiet"> {
  return { ...defaultCdpOptions };
}

export function setDefaultProfileOptions(spec: ResolvedProfileSpec | null): void {
  defaultProfileSpec = spec;
}

export function setDefaultDaemonConfigOptions(options: DaemonConfigDefaults): void {
  defaultDaemonConfigOptions = {
    ...(options.cdpHost !== undefined ? { cdpHost: options.cdpHost } : {}),
    ...(options.cdpPort !== undefined ? { cdpPort: options.cdpPort } : {}),
    ...(options.cdpWsUrl !== undefined ? { cdpWsUrl: options.cdpWsUrl } : {}),
    ...(options.allowedDomains !== undefined
      ? { allowedDomains: [...options.allowedDomains] }
      : {}),
    ...(options.contentBoundaries !== undefined
      ? { contentBoundaries: options.contentBoundaries }
      : {}),
    ...(options.noChrome !== undefined ? { noChrome: options.noChrome } : {}),
    ...(options.noAutoDialog !== undefined ? { noAutoDialog: options.noAutoDialog } : {}),
    ...(options.noStreamerDownload !== undefined
      ? { noStreamerDownload: options.noStreamerDownload }
      : {}),
  };
}

export function getDefaultDaemonConfigOptions(): DaemonConfigDefaults {
  return {
    ...defaultDaemonConfigOptions,
    ...(defaultDaemonConfigOptions.allowedDomains !== undefined
      ? { allowedDomains: [...defaultDaemonConfigOptions.allowedDomains] }
      : {}),
  };
}

export function setDefaultCommandTimeout(timeoutMs: number | undefined): void {
  defaultCommandTimeoutMs = timeoutMs;
}

export function getDefaultCommandTimeout(): number | undefined {
  return defaultCommandTimeoutMs;
}

export function setDefaultLaunchOptions(options: DaemonLaunchOptions): void {
  defaultLaunchOptions = {
    ...(options.headless !== undefined ? { headless: options.headless } : {}),
    ...(options.proxy ? { proxy: options.proxy } : {}),
    ...(options.proxyBypass ? { proxyBypass: options.proxyBypass } : {}),
    ...(options.executablePath ? { executablePath: options.executablePath } : {}),
    ...(options.cdpUrl ? { cdpUrl: options.cdpUrl } : {}),
    ...(options.cdpHeaders && Object.keys(options.cdpHeaders).length > 0
      ? { cdpHeaders: { ...options.cdpHeaders } }
      : {}),
  };
}

/** Test-only deterministic cold-cache reset. */
export function resetDaemonCacheForTests(): void {
  cachedInfo = null;
  daemonReady = false;
  defaultCdpOptions = {};
  defaultProfileSpec = null;
  defaultLaunchOptions = {};
  defaultDaemonConfigOptions = {};
  defaultCommandTimeoutMs = undefined;
  warnedContainmentMismatches.clear();
}

function hasConfiguredContainment(config: DaemonConfigDefaults): boolean {
  return (
    config.allowedDomains !== undefined ||
    config.contentBoundaries !== undefined
  );
}

function isProfileMatch(
  info: Pick<DaemonInfo, "profileKey"> | null,
  requestedProfileKey?: string,
): boolean {
  // Omitted `--profile` inherits the running daemon's active profile.
  if (requestedProfileKey === undefined) return true;
  return (info?.profileKey ?? undefined) === requestedProfileKey;
}

function isLaunchOptionsMatch(
  info: Pick<DaemonInfo, "headless" | "proxy" | "proxyBypass" | "executablePath"> | null,
  launch: DaemonLaunchOptions,
): boolean {
  if (!info) return false;
  if (launch.headless !== undefined && Boolean(info.headless) !== launch.headless) {
    return false;
  }
  if (launch.proxy !== undefined) {
    const expectedProxy = redactCdpUrl(launch.proxy);
    if ((info.proxy ?? undefined) !== expectedProxy) return false;
  }
  if (launch.proxyBypass !== undefined && (info.proxyBypass ?? undefined) !== launch.proxyBypass) {
    return false;
  }
  if (
    launch.executablePath !== undefined &&
    (info.executablePath ?? undefined) !== launch.executablePath
  ) {
    return false;
  }
  return true;
}

/**
 * Fail closed when explicit profile or managed launch flags conflict with an
 * already-running daemon instead of silently killing it and destroying open
 * tabs or profile snapshots. Omitted flags inherit the running daemon's config.
 */
export function assertDaemonLaunchConfigMatch(
  info: Pick<DaemonInfo, "profileKey" | "headless" | "proxy" | "proxyBypass" | "executablePath"> | null,
  requestedProfileKey?: string,
  launch?: DaemonLaunchOptions,
): void {
  if (!info) return;
  const mismatches: string[] = [];

  if (requestedProfileKey !== undefined && (info.profileKey ?? undefined) !== requestedProfileKey) {
    mismatches.push(
      `profile (running: ${info.profileKey ?? "default"}, requested: ${requestedProfileKey})`,
    );
  }
  if (launch?.headless !== undefined && Boolean(info.headless) !== launch.headless) {
    mismatches.push(
      `headless (running: ${Boolean(info.headless)}, requested: ${launch.headless})`,
    );
  }
  if (launch?.proxy !== undefined) {
    const requestedProxy = redactCdpUrl(launch.proxy);
    const activeProxy = info.proxy ? redactCdpUrl(info.proxy) : undefined;
    if (activeProxy !== requestedProxy) {
      mismatches.push(
        `proxy (running: ${activeProxy ?? "(none)"}, requested: ${requestedProxy})`,
      );
    }
  }
  if (launch?.proxyBypass !== undefined && (info.proxyBypass ?? undefined) !== launch.proxyBypass) {
    mismatches.push(
      `proxyBypass (running: ${info.proxyBypass ?? "(none)"}, requested: ${launch.proxyBypass})`,
    );
  }
  if (
    launch?.executablePath !== undefined &&
    (info.executablePath ?? undefined) !== launch.executablePath
  ) {
    mismatches.push(
      `executablePath (running: ${info.executablePath ?? "(default)"}, requested: ${launch.executablePath})`,
    );
  }

  if (mismatches.length > 0) {
    throw new Error(
      `bb-browser: running daemon has a different launch configuration: ${mismatches.join("; ")}.\n` +
        "Stop the running daemon first to switch configuration:\n" +
        "  bb-browser daemon stop",
    );
  }
}

function hasExplicitLaunchOverride(launch: DaemonLaunchOptions): boolean {
  return Boolean(
    launch.cdpUrl ||
      (launch.cdpHeaders && Object.keys(launch.cdpHeaders).length > 0),
  );
}

/**
 * Drop the in-process daemon record after a dispatch-level recovery failure.
 * Unlike {@link resetDaemonCacheForTests} this keeps user/MCP-injected CDP
 * options, which are independent of the cached daemon record.
 */
export function clearDaemonCache(): void {
  cachedInfo = null;
  daemonReady = false;
}

/**
 * Thrown when no daemon.json record exists for a command dispatch. The request
 * was never sent, so the caller may recover by starting a daemon and retrying.
 * The message is unchanged from the historical plain `Error`.
 */
export class DaemonRecordMissingError extends Error {
  constructor() {
    super("No daemon.json found. Is the daemon running?");
    this.name = "DaemonRecordMissingError";
  }
}

/**
 * Whether the CLI can trust a file-only warm record without any HTTP probe or
 * CDP discovery. A live PID, matching build version, no explicit CDP override
 * and no policy-checking `daemon start` args are all required.
 *
 * Protocol mismatch intentionally does NOT disqualify the record: the daemon
 * is reused and the mismatch is warned once (see {@link warnIfProtocolMismatch}).
 */
export function canUseFileWarmPath(
  info: DaemonInfo | null,
  options: EnsureDaemonOptions = {},
): boolean {
  if (!info) return false;
  if (options.forceFullHealthCheck) return false;
  if (options.daemonArgs && options.daemonArgs.length > 0) return false;
  if (hasExplicitCdpOverride()) return false;
  if (hasExplicitLaunchOverride(defaultLaunchOptions)) return false;
  if (defaultCdpOptions.host || defaultCdpOptions.port) return false;
  if (hasConfiguredContainment(defaultDaemonConfigOptions)) return false;
  if (!isProcessAlive(info.pid)) return false;
  if (!isDaemonVersionMatch({ version: info.version })) return false;
  if (!isProfileMatch(info, defaultProfileSpec?.profileKey)) return false;
  if (!isLaunchOptionsMatch(info, defaultLaunchOptions)) return false;
  return true;
}

export interface ResolveWarmDaemonInfoOptions {
  expectedVersion?: string;
  /** Test seam: override explicit-CDP detection. */
  explicitCdpOverride?: boolean;
  /** Test seam: inject a record instead of the cache/daemon.json. */
  info?: DaemonInfo | null;
  /** Test seam: override active profile key check. */
  profileKey?: string;
}

/**
 * File-only warm-daemon resolution for optimistic command dispatch (#293).
 *
 * Returns the daemon record when it is alive, version-matched and not subject
 * to an explicit CDP override; otherwise `null`, meaning the caller should run
 * the full {@link ensureDaemon} path (cold start, dead PID, version upgrade,
 * `--cdp-host`/`BB_BROWSER_CDP_URL`, or policy flags).
 *
 * This performs no network I/O: the POST itself is the liveness probe, and a
 * connection-level failure is recovered once by the caller.
 */
export async function resolveWarmDaemonInfo(
  options: ResolveWarmDaemonInfoOptions = {},
): Promise<DaemonInfo | null> {
  const explicit =
    options.explicitCdpOverride ??
    (hasExplicitCdpOverride() ||
      hasExplicitLaunchOverride(defaultLaunchOptions) ||
      Boolean(defaultCdpOptions.host || defaultCdpOptions.port) ||
      hasConfiguredContainment(defaultDaemonConfigOptions));
  if (explicit) return null;

  const info = options.info ?? cachedInfo ?? (await readDaemonJson());
  if (!info) return null;
  if (!isProcessAlive(info.pid)) return null;
  if (!isDaemonVersionMatch({ version: info.version }, options.expectedVersion)) {
    return null;
  }
  const requestedProfileKey =
    options.profileKey !== undefined ? options.profileKey : defaultProfileSpec?.profileKey;
  if (!isProfileMatch(info, requestedProfileKey)) {
    return null;
  }
  if (!isLaunchOptionsMatch(info, defaultLaunchOptions)) {
    return null;
  }
  return info;
}

/**
 * Node socket error codes that mean the TCP connection was never established
 * (DNS failure, routing/unreachable, refused). The request bytes never reached
 * the daemon's command handler, so re-dispatching is safe even for non-idempotent
 * commands such as `click`/`press`/`upload`.
 *
 * Ambiguous codes (`ECONNRESET`, `EPIPE`, socket hang-up) are deliberately
 * excluded: they can occur after the request body was written and the command
 * may already have executed, so retrying could duplicate a side effect.
 */
const PRE_EXECUTION_SOCKET_CODES = new Set([
  "ECONNREFUSED",
  "ENETUNREACH",
  "EHOSTUNREACH",
  "ENOTFOUND",
  "EAI_AGAIN",
]);

/**
 * Whether a `POST /command` (or `/batch`) failure is recoverable by clearing
 * the cache, running full daemon readiness and retrying the same request once.
 *
 * Retryable: pre-connection socket errors, HTTP 401 (rejected by the auth
 * middleware before command dispatch; a restart rotates the token) and a
 * missing daemon record (nothing was sent).
 *
 * Never retry: transport timeouts ({@link DaemonTimeoutError}, the command may
 * still be running), HTTP 400/413/503 and every other non-401 status, ambiguous
 * post-write socket errors, and application error payloads (which resolve as
 * HTTP 200 envelopes and are handled by the command layer).
 */
export function isRecoverableWarmDispatchError(error: unknown): boolean {
  if (error instanceof DaemonHttpError) {
    return error.statusCode === 401;
  }
  if (error instanceof DaemonTimeoutError) {
    return false;
  }
  if (error instanceof DaemonRecordMissingError) {
    return true;
  }
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return Boolean(code && PRE_EXECUTION_SOCKET_CODES.has(code));
}

// ---------------------------------------------------------------------------
// daemon.json helpers
// ---------------------------------------------------------------------------

async function deleteDaemonJson(): Promise<void> {
  try {
    await unlink(DAEMON_JSON);
  } catch {}
}

/**
 * Stop a known daemon and abort the respawn path when the record survives a
 * denied force-kill. Continuing would leave the old process holding the port
 * while the CLI reports a misleading orphan-daemon error.
 */
async function stopExistingDaemon(pid?: number): Promise<void> {
  const stopped = await stopDaemon();
  if (!stopped && typeof pid === "number" && existsSync(DAEMON_JSON)) {
    const manualStop = process.platform === "win32"
      ? `Stop-Process -Id ${pid} -Force`
      : `kill -9 ${pid}`;
    throw new Error(
      `bb-browser: failed to stop daemon PID ${pid}; its record was kept at ${DAEMON_JSON}. ` +
        `Stop it manually (for example: ${manualStop}) or run the command ` +
        "from the same user/permission context that started it.",
    );
  }
}

// ---------------------------------------------------------------------------
// Port conflict pre-check — detect orphaned daemon holding the port
// ---------------------------------------------------------------------------

export interface PortOccupant {
  pid: number;
  name?: string;
  killHint: string;
}

/**
 * Probe whether a TCP port is already bound by trying to listen on it.
 * EADDRINUSE (or any listen error) means the port is occupied.
 */
export async function isPortInUse(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const tester = createServer();
    tester.once("error", () => resolve(true));
    tester.once("listening", () => tester.close(() => resolve(false)));
    tester.listen(port, host);
  });
}

/**
 * If the daemon port is occupied, identify the occupant PID and produce a
 * platform-specific kill hint. Returns null when the port is free.
 *
 * Used before spawning a new daemon: an orphaned daemon from a previous run
 * (especially a sandboxed one whose writeDaemonJson failed silently) holds
 * the port but leaves no daemon.json, so the reuse path can't see it. Without
 * this check the new daemon spawn hits EADDRINUSE and the CLI polls for 10s
 * before reporting a generic "did not start in time". See issue #217.
 */
export async function findPortOccupant(host: string, port: number): Promise<PortOccupant | null> {
  if (!(await isPortInUse(host, port))) return null;

  let pid = 0;
  let name: string | undefined;
  try {
    if (process.platform === "win32") {
      const out = execSync("netstat -ano -p TCP", { encoding: "utf8", timeout: 3000, stdio: ["ignore", "pipe", "ignore"] });
      const m = out.match(new RegExp(`\\b${host}:${port}\\b.*LISTENING\\s+(\\d+)`, "i"));
      if (m) pid = parseInt(m[1], 10);
    } else {
      try {
        const out = execSync(`lsof -i :${port} -t -sTCP:LISTEN`, { encoding: "utf8", timeout: 3000, stdio: ["ignore", "pipe", "ignore"] });
        pid = parseInt(out.trim().split("\n")[0], 10);
      } catch {
        const out = execSync(`ss -lptn 'sport = :${port}'`, { encoding: "utf8", timeout: 3000, stdio: ["ignore", "pipe", "ignore"] });
        const m = out.match(/pid=(\d+)/);
        if (m) pid = parseInt(m[1], 10);
      }
    }
  } catch {}

  const killHint = pid
    ? (process.platform === "win32"
        ? `Windows: Stop-Process -Id ${pid} -Force  (needs admin if sandboxed — run elevated)`
        : `kill ${pid}  (sudo kill ${pid} if permission denied)`)
    : `Could not identify occupant PID. Check manually: ${process.platform === "win32" ? `netstat -ano | findstr ${port}` : `lsof -i :${port}`}`;
  return { pid, name, killHint };
}

/**
 * Is something that speaks the daemon's HTTP protocol already on this port?
 *
 * A 200 (`running: true`) or 401 (`error: "Unauthorized"`) from `/status` means
 * a bb-browser daemon owns it — an orphaned one, since `readDaemonJson()` did
 * not point at it. That case stays fatal: spawning a second daemon would leave
 * two of them driving the same Chrome and `daemon stop` would only ever kill
 * the one recorded in daemon.json.
 */
export async function isDaemonAnswered(host: string, port: number): Promise<boolean> {
  try {
    const res = await fetch(`http://${host}:${port}/status`, {
      signal: AbortSignal.timeout(1500),
    });
    // Status code alone is not enough — an unrelated service can also answer 401
    // or 200 on /status, and claiming it is our daemon would send the user after
    // a phantom orphan. Match the body the daemon actually writes.
    const body = (await res.json().catch(() => null)) as
      | { running?: boolean; error?: string }
      | null;
    if (res.status === 401) return body?.error === "Unauthorized";
    if (res.status === 200) return body?.running === true;
    return false;
  } catch {
    return false;
  }
}

/** Minimal `/status` shape needed to decide whether a daemon is reusable. */
export interface ReusableDaemonStatus {
  running?: boolean;
  /** Absent means a daemon built before the handshake was introduced (#38). */
  protocolVersion?: number;
  /** Installed build version; absent on daemons predating #194. */
  version?: string;
  cdpConnected?: boolean;
  /** Chrome briefly went away and the daemon is actively retrying (#180). */
  cdpReconnecting?: boolean;
  /** Informational: a daemon that never connected needs different advice. */
  cdpEverConnected?: boolean;
  /** Two-phase boot phase (#295); absent on daemons built before this field. */
  startupPhase?: DaemonStartupPhase | null;
  /** Terminal boot error (startupPhase === "failed"). */
  lastError?: string | null;
  /** Bounded stderr log path reported by the daemon. */
  logFile?: string | null;
  /** Active domain allowlist enforced by the running daemon. */
  allowedDomains?: string[];
  /** Whether per-process content boundary wrapping is enabled. */
  contentBoundaries?: boolean;
}

/**
 * Whether the daemon in daemon.json is attached to a different CDP endpoint
 * than the one discovery just picked — in which case reuse would drive the
 * wrong browser and the daemon must be stopped and respawned.
 *
 * The host counts when the daemon recorded one: the same port on another
 * machine is another browser, and switching `--cdp-host` must not silently
 * keep the old daemon (#83). Daemons that predate `cdpHost` in daemon.json are
 * left alone — restarting them over an absent field would be a regression.
 */
export function hasCdpEndpointMoved(
  info: Pick<
    DaemonInfo,
    | "cdpPort"
    | "cdpWsUrl"
    | "cdpHost"
    | "cdpProtocol"
    | "cdpAuthHash"
    | "profileKey"
    | "headless"
    | "proxy"
    | "proxyBypass"
    | "executablePath"
  > | null,
  cdp: CdpEndpoint,
  requestedProfileKey?: string,
  launchOptions?: DaemonLaunchOptions,
): boolean {
  if (!info) return false;
  if (!isProfileMatch(info, requestedProfileKey)) {
    return true;
  }
  if (launchOptions && !isLaunchOptionsMatch(info, launchOptions)) {
    return true;
  }
  const expectedProtocol = cdp.protocol ?? "http";
  const recordedProtocol = info.cdpProtocol ?? "http";
  if (recordedProtocol !== expectedProtocol) {
    return true;
  }
  const expectedRedactedWsUrl = cdp.browserWebSocketUrl
    ? redactCdpUrl(cdp.browserWebSocketUrl)
    : undefined;
  if ((info.cdpWsUrl ?? undefined) !== expectedRedactedWsUrl) {
    return true;
  }
  if (
    launchOptions !== undefined &&
    (cdp.browserWebSocketUrl !== undefined ||
      (launchOptions.cdpHeaders && Object.keys(launchOptions.cdpHeaders).length > 0))
  ) {
    const expectedAuthHash = computeCdpAuthHash(cdp.browserWebSocketUrl, launchOptions.cdpHeaders);
    if ((info.cdpAuthHash ?? undefined) !== expectedAuthHash) {
      return true;
    }
  }
  return (
    info.cdpPort !== cdp.port ||
    (info.cdpHost !== undefined && info.cdpHost !== cdp.host)
  );
}

/**
 * A daemon that is temporarily disconnected but still reconnecting must not be
 * killed: its in-memory TabState.refs would be lost, and the next `fill @n`
 * would fail with "Unknown ref" until a new snapshot is taken.
 */
export function isReusableDaemonStatus(status: ReusableDaemonStatus): boolean {
  return Boolean(
    status.running &&
    (status.cdpConnected !== false || status.cdpReconnecting === true),
  );
}

/** Localized progress labels for the two-phase boot (#295). */
export const STARTUP_PHASE_LABELS_BY_LOCALE: Record<
  Locale,
  Record<DaemonStartupPhase, string>
> = {
  en: {
    downloading: "Downloading Chrome for Testing",
    launching: "Launching Chrome",
    connecting: "Connecting to Chrome CDP",
    ready: "Ready",
    failed: "Startup failed",
  },
  "zh-CN": {
    downloading: "下载 Chrome for Testing",
    launching: "启动 Chrome",
    connecting: "连接 Chrome CDP",
    ready: "就绪",
    failed: "启动失败",
  },
};

/** Backward-compatible Chinese progress labels for the two-phase boot (#295). */
export const STARTUP_PHASE_LABELS: Record<DaemonStartupPhase, string> =
  STARTUP_PHASE_LABELS_BY_LOCALE["zh-CN"];

export function getStartupPhaseLabel(
  phase: DaemonStartupPhase | string,
  locale: Locale = getCliLocale(),
): string {
  const labels = pickLocale(STARTUP_PHASE_LABELS_BY_LOCALE, locale);
  return labels[phase as DaemonStartupPhase] ?? phase;
}

interface DaemonManagerMessages {
  startupFailedHeader: (reason: string) => string;
  startupErrorLine: (error: string) => string;
  startupPhaseLine: (phaseLabel: string) => string;
  recentLogsHeader: (logFile: string) => string;
  emptyLogLine: (logFile: string) => string;
  troubleshootLine: string;
  childExitedReason: (exitCode: number | null, signalCode: NodeJS.Signals | null) => string;
  reportedFailedReason: string;
  startingProgressLine: (phaseLabel: string) => string;
  heartbeatProgressLine: (phaseLabel: string, seconds: number) => string;
  phaseBudgetExceededReason: (phaseLabel: string, seconds: number) => string;
  hardTimeoutReason: (seconds: number) => string;
  absentVersionLabel: string;
  versionMismatchWarning: (observed: string, expected: string) => string;
  protocolMismatchWarning: (observed: string, expected: number) => string;
  containmentMismatchWarning: (details: string) => string;
}

const DAEMON_MANAGER_MESSAGES: Record<Locale, DaemonManagerMessages> = {
  en: {
    startupFailedHeader: (reason) => `bb-browser: Daemon startup failed: ${reason}`,
    startupErrorLine: (error) => `Error: ${error}`,
    startupPhaseLine: (phaseLabel) => `Phase: ${phaseLabel}`,
    recentLogsHeader: (logFile) => `Recent logs (${logFile}):`,
    emptyLogLine: (logFile) => `Log file: ${logFile} (empty or unreadable)`,
    troubleshootLine: "Troubleshoot: bb-browser daemon status",
    childExitedReason: (exitCode, signalCode) =>
      `daemon process exited (exit=${exitCode ?? "null"}, signal=${signalCode ?? "null"})`,
    reportedFailedReason: "daemon reported startup failure (startupPhase=failed)",
    startingProgressLine: (phaseLabel) =>
      `bb-browser: Starting daemon — ${phaseLabel}...`,
    heartbeatProgressLine: (phaseLabel, seconds) =>
      `bb-browser: ${phaseLabel} (${seconds}s)...`,
    phaseBudgetExceededReason: (phaseLabel, seconds) =>
      `startup phase "${phaseLabel}" did not finish within ${seconds}s`,
    hardTimeoutReason: (seconds) =>
      `daemon did not finish starting within ${seconds}s`,
    absentVersionLabel: "older build (not reported)",
    versionMismatchWarning: (observed, expected) =>
      `bb-browser: daemon version mismatch (daemon: ${observed}, CLI: ${expected}); restarting daemon to load the current build.`,
    protocolMismatchWarning: (observed, expected) =>
      `bb-browser: daemon protocol version mismatch (daemon: ${observed}, CLI: ${expected}). Continuing with the current daemon; run bb-browser daemon stop so the next command starts a fresh daemon.`,
    containmentMismatchWarning: (details) =>
      `bb-browser: warning: reusing running daemon with different containment settings: ${details}. Run "bb-browser daemon stop" to restart with the configured settings.`,
  },
  "zh-CN": {
    startupFailedHeader: (reason) => `bb-browser: 守护进程启动失败：${reason}`,
    startupErrorLine: (error) => `错误：${error}`,
    startupPhaseLine: (phaseLabel) => `阶段：${phaseLabel}`,
    recentLogsHeader: (logFile) => `最近日志（${logFile}）：`,
    emptyLogLine: (logFile) => `日志文件：${logFile}（暂无内容或不可读）`,
    troubleshootLine: "排查命令：bb-browser daemon status",
    childExitedReason: (exitCode, signalCode) =>
      `守护进程已退出（exit=${exitCode ?? "null"}, signal=${signalCode ?? "null"}）`,
    reportedFailedReason: "守护进程报告启动失败（startupPhase=failed）",
    startingProgressLine: (phaseLabel) =>
      `bb-browser: 正在启动守护进程 — ${phaseLabel}…`,
    heartbeatProgressLine: (phaseLabel, seconds) =>
      `bb-browser: ${phaseLabel}中（${seconds}s）…`,
    phaseBudgetExceededReason: (phaseLabel, seconds) =>
      `启动阶段「${phaseLabel}」超过 ${seconds}s 仍未完成`,
    hardTimeoutReason: (seconds) => `守护进程在 ${seconds}s 内未完成启动`,
    absentVersionLabel: "旧版本（未上报）",
    versionMismatchWarning: (observed, expected) =>
      `bb-browser: daemon 版本不一致（daemon: ${observed}, CLI: ${expected}），正在重启 daemon 以加载当前版本代码。`,
    protocolMismatchWarning: (observed, expected) =>
      `bb-browser: daemon 协议版本不匹配（daemon: ${observed}, CLI: ${expected}）。当前命令仍用这个 daemon；` +
      "建议先运行 bb-browser daemon stop，下次命令会自动启动新 daemon。",
    containmentMismatchWarning: (details) =>
      `bb-browser: 警告：复用的运行中 daemon 安全边界设置与当前配置不一致：${details}。请运行 "bb-browser daemon stop" 重启以应用当前配置。`,
  },
};

const STARTUP_POLL_INTERVAL_MS = 200;
/** Hard backstop for a boot that never reaches a terminal phase. */
const STARTUP_HARD_TIMEOUT_MS = 600_000;
/** Per-phase budget; a phase that stalls past it is reported with its log. */
const STARTUP_PHASE_BUDGET_MS: Record<DaemonStartupPhase, number> = {
  downloading: 300_000,
  launching: 90_000,
  connecting: 90_000,
  ready: 0,
  failed: 0,
};
const STARTUP_HEARTBEAT_MS = 5_000;

/**
 * Thrown when a spawned/reused daemon cannot finish startup. Carries the log
 * path and the redacted tail so the top-level CLI can print root-cause
 * diagnostics and recovery commands (#295).
 */
export class DaemonStartupError extends Error {
  readonly phase: DaemonStartupPhase | null;
  readonly logFile: string | null;
  readonly exitCode: number | null;

  constructor(
    message: string,
    options: {
      phase?: DaemonStartupPhase | null;
      logFile?: string | null;
      exitCode?: number | null;
    } = {},
  ) {
    super(message);
    this.name = "DaemonStartupError";
    this.phase = options.phase ?? null;
    this.logFile = options.logFile ?? null;
    this.exitCode = options.exitCode ?? null;
  }
}

export interface WaitForDaemonReadyOptions {
  /** Existing record when reusing an already-spawning daemon; re-read each loop. */
  info?: DaemonInfo | null;
  /** Spawned child for early-exit detection; omitted for an existing daemon. */
  child?: ChildProcess | null;
  logFile?: string | null;
  pollIntervalMs?: number;
  hardTimeoutMs?: number;
  phaseBudgets?: Partial<Record<DaemonStartupPhase, number>>;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  locale?: Locale;
}

export function buildStartupFailure(input: {
  reason: string;
  phase?: DaemonStartupPhase | null;
  logFile?: string | null;
  lastError?: string | null;
  exitCode?: number | null;
  locale?: Locale;
}): DaemonStartupError {
  const locale = input.locale ?? getCliLocale();
  const m = pickLocale(DAEMON_MANAGER_MESSAGES, locale);
  const logFile = input.logFile ?? DAEMON_LOG;
  const tail = readDaemonLogTail(logFile, { maxLines: 20, maxChars: 3000 });
  const lines: string[] = [];
  lines.push(m.startupFailedHeader(input.reason));
  if (input.lastError) {
    // Structured daemon error may embed tokens/URL credentials; redact it
    // the same way as the log tail (#295 review).
    lines.push(m.startupErrorLine(redactLogLine(input.lastError)));
  }
  if (input.phase) {
    lines.push(m.startupPhaseLine(getStartupPhaseLabel(input.phase, locale)));
  }
  lines.push("");
  if (tail.length > 0) {
    lines.push(m.recentLogsHeader(logFile));
    for (const line of tail) {
      lines.push(`  ${line}`);
    }
  } else {
    lines.push(m.emptyLogLine(logFile));
  }
  lines.push("");
  lines.push(m.troubleshootLine);
  return new DaemonStartupError(lines.join("\n"), {
    phase: input.phase ?? null,
    logFile,
    exitCode: input.exitCode ?? null,
  });
}

/**
 * Poll daemon.json + GET /status through the two-phase boot until the daemon
 * is serving. Prints concise stderr progress (silenced under --json/MCP),
 * extends waiting per phase, detects early process exit and terminal
 * `failed`, and throws a log-backed {@link DaemonStartupError} on timeout.
 *
 * Daemons that omit `startupPhase` (pre-#295 builds) keep the historical
 * behavior: any `running` answer resolves immediately.
 */
export async function waitForDaemonReady(
  options: WaitForDaemonReadyOptions,
): Promise<DaemonInfo> {
  const locale = options.locale ?? getCliLocale();
  const m = pickLocale(DAEMON_MANAGER_MESSAGES, locale);
  const now = options.now ?? Date.now;
  const sleep =
    options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const pollInterval = options.pollIntervalMs ?? STARTUP_POLL_INTERVAL_MS;
  const hardTimeout = options.hardTimeoutMs ?? STARTUP_HARD_TIMEOUT_MS;
  const budgets: Record<DaemonStartupPhase, number> = {
    ...STARTUP_PHASE_BUDGET_MS,
    ...(options.phaseBudgets ?? {}),
  };
  const hardDeadline = now() + hardTimeout;

  let info: DaemonInfo | null = options.info ?? null;
  let phase: DaemonStartupPhase | null = null;
  let phaseEnteredAt = now();
  let lastHeartbeatAt = 0;
  let lastStatus: ReusableDaemonStatus | null = null;
  let logFile = options.logFile ?? DAEMON_LOG;

  while (true) {
    const child = options.child;
    // A real ChildProcess starts with exitCode/signalCode === null; minimal
    // test doubles may leave them undefined. Only a concrete number/string
    // means the process actually terminated (strict `!== null` would wrongly
    // treat undefined as "exited").
    const childExited =
      !!child &&
      (typeof child.exitCode === "number" || typeof child.signalCode === "string");
    if (childExited && child) {
      throw buildStartupFailure({
        reason: m.childExitedReason(child.exitCode, child.signalCode),
        phase,
        logFile,
        lastError: lastStatus?.lastError ?? null,
        exitCode: child.exitCode,
        locale,
      });
    }

    if (!info) {
      info = await readDaemonJson();
    }

    let status: ReusableDaemonStatus | null = null;
    if (info) {
      try {
        status = await httpJson<ReusableDaemonStatus>(
          "GET",
          "/status",
          info,
          undefined,
          2000,
        );
      } catch {
        // HTTP not up yet; keep polling.
      }
    }
    if (status) {
      lastStatus = status;
      if (status.logFile) logFile = status.logFile;
    }

    const currentPhase = status?.startupPhase ?? null;

    if (status?.startupPhase === "failed") {
      throw buildStartupFailure({
        reason: m.reportedFailedReason,
        phase: "failed",
        logFile: status.logFile ?? logFile,
        lastError: status.lastError ?? null,
        locale,
      });
    }

    if (currentPhase && currentPhase !== phase) {
      phase = currentPhase;
      phaseEnteredAt = now();
      lastHeartbeatAt = now();
      if (!suppressProtocolWarnings) {
        console.error(
          m.startingProgressLine(getStartupPhaseLabel(currentPhase, locale)),
        );
      }
    } else if (phase && now() - lastHeartbeatAt >= STARTUP_HEARTBEAT_MS) {
      lastHeartbeatAt = now();
      if (!suppressProtocolWarnings) {
        const secs = Math.round((now() - phaseEnteredAt) / 1000);
        console.error(
          m.heartbeatProgressLine(getStartupPhaseLabel(phase, locale), secs),
        );
      }
    }

    const inProgress = isDaemonStartupInProgress(currentPhase);
    if (status?.running === true && !inProgress) {
      if (!info) {
        throw new Error("bb-browser: daemon responded but daemon.json is missing");
      }
      return info;
    }

    if (inProgress && phase) {
      const budget = budgets[phase] ?? 0;
      if (budget > 0 && now() - phaseEnteredAt > budget) {
        throw buildStartupFailure({
          reason: m.phaseBudgetExceededReason(
            getStartupPhaseLabel(phase, locale),
            Math.round(budget / 1000),
          ),
          phase,
          logFile,
          lastError: status?.lastError ?? null,
          locale,
        });
      }
    }

    if (now() >= hardDeadline) {
      throw buildStartupFailure({
        reason: m.hardTimeoutReason(Math.round(hardTimeout / 1000)),
        phase,
        logFile,
        lastError: status?.lastError ?? null,
        locale,
      });
    }

    await sleep(pollInterval);
  }
}

/**
 * A daemon whose build version matches this CLI can be reused. A missing
 * `version` identifies a daemon built before #194 (old code loaded in memory
 * after an upgrade) and is treated as a mismatch so it gets replaced.
 */
export function isDaemonVersionMatch(
  status: Pick<ReusableDaemonStatus, "version">,
  expected: string = BUILD_VERSION,
): boolean {
  return status.version === expected;
}

/** Build versions already announced in this CLI process. */
const warnedDaemonVersions = new Set<string>();

/**
 * Announce a daemon running different code before `ensureDaemon()` replaces
 * it. Suppressed under `--json` like the protocol warning so machine-readable
 * output keeps stderr clean.
 */
export function warnIfDaemonVersionMismatch(
  status: ReusableDaemonStatus,
  warn: (message: string) => void = (message) => console.error(message),
  expected: string = BUILD_VERSION,
  locale: Locale = getCliLocale(),
): boolean {
  if (!status.running || suppressProtocolWarnings) return false;
  if (status.version === expected) return false;

  const observed = status.version === undefined ? "absent" : String(status.version);
  if (warnedDaemonVersions.has(observed)) return false;
  warnedDaemonVersions.add(observed);

  const m = pickLocale(DAEMON_MANAGER_MESSAGES, locale);
  warn(
    m.versionMismatchWarning(
      status.version === undefined ? m.absentVersionLabel : observed,
      expected,
    ),
  );
  return true;
}

/** Containment mismatch keys already announced in this CLI process. */
const warnedContainmentMismatches = new Set<string>();

/**
 * Warn on stderr when reusing an already-running daemon whose active
 * containment settings (`allowedDomains`, `contentBoundaries`) differ from the
 * resolved configuration.
 */
export function warnIfDaemonContainmentMismatch(
  status: ReusableDaemonStatus,
  configured: Pick<DaemonConfigDefaults, "allowedDomains" | "contentBoundaries"> = defaultDaemonConfigOptions,
  warn: (message: string) => void = (message) => console.error(message),
  locale: Locale = getCliLocale(),
): boolean {
  if (!status.running) return false;
  if (
    configured.allowedDomains === undefined &&
    configured.contentBoundaries === undefined
  ) {
    return false;
  }

  const mismatches: string[] = [];

  if (configured.allowedDomains !== undefined) {
    const requested = normalizeDomainList(configured.allowedDomains);
    const active = Array.isArray(status.allowedDomains)
      ? normalizeDomainList(status.allowedDomains)
      : null;
    const same =
      active !== null &&
      active.length === requested.length &&
      active.every((domain, idx) => domain === requested[idx]);
    if (!same) {
      const activeLabel =
        active === null
          ? "unknown"
          : active.length > 0
            ? active.join(", ")
            : "(unrestricted)";
      const requestedLabel =
        requested.length > 0 ? requested.join(", ") : "(unrestricted)";
      mismatches.push(
        `allowedDomains (running: ${activeLabel}, configured: ${requestedLabel})`,
      );
    }
  }

  if (configured.contentBoundaries !== undefined) {
    const active =
      typeof status.contentBoundaries === "boolean"
        ? status.contentBoundaries
        : null;
    if (active !== configured.contentBoundaries) {
      const activeLabel =
        active === null ? "unknown" : active ? "enabled" : "disabled";
      const requestedLabel = configured.contentBoundaries
        ? "enabled"
        : "disabled";
      mismatches.push(
        `contentBoundaries (running: ${activeLabel}, configured: ${requestedLabel})`,
      );
    }
  }

  if (mismatches.length === 0) return false;

  const details = mismatches.join("; ");
  if (warnedContainmentMismatches.has(details)) return false;
  warnedContainmentMismatches.add(details);

  const m = pickLocale(DAEMON_MANAGER_MESSAGES, locale);
  warn(m.containmentMismatchWarning(details));
  return true;
}

/** Observed protocol versions already announced in this CLI process. */
const warnedProtocolVersions = new Set<string>();

/** Set from the CLI entry for --json / --jq, whose stderr must stay clean. */
let suppressProtocolWarnings = false;

export function setProtocolWarningSuppressed(value: boolean): void {
  suppressProtocolWarnings = value;
}

/**
 * Reusing an old daemon is still the right call — killing it would discard
 * in-memory tab refs (#4 / #180) and interrupt whatever is in flight. But the
 * user needs to know the CLI and daemon are running different protocols.
 *
 * Returns true when a warning was emitted.
 */
export function warnIfProtocolMismatch(
  status: ReusableDaemonStatus,
  warn: (message: string) => void = (message) => console.error(message),
  locale: Locale = getCliLocale(),
): boolean {
  if (!status.running || suppressProtocolWarnings) return false;

  // `absent` is its own bucket: pre-handshake daemons are the common stale
  // case, and a later mismatch must still be announced.
  const observed = status.protocolVersion === undefined ? "absent" : String(status.protocolVersion);
  if (status.protocolVersion === PROTOCOL_VERSION || warnedProtocolVersions.has(observed)) {
    return false;
  }
  warnedProtocolVersions.add(observed);

  const m = pickLocale(DAEMON_MANAGER_MESSAGES, locale);
  warn(
    m.protocolMismatchWarning(
      observed === "absent" ? m.absentVersionLabel : observed,
      PROTOCOL_VERSION,
    ),
  );
  return true;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export function getDaemonPath(): string {
  const currentFile = fileURLToPath(import.meta.url);
  const currentDir = dirname(currentFile);
  const sameDirPath = resolve(currentDir, "daemon.js");
  if (existsSync(sameDirPath)) {
    return sameDirPath;
  }
  return resolve(currentDir, "../../daemon/dist/index.js");
}

export interface DaemonSpawnSpec {
  args: string[];
  env: NodeJS.ProcessEnv;
}

export interface DaemonProfileLaunchSpec {
  userDataDir: string;
  profileDirectory?: string;
  chromeExecutable?: string | null;
  profileKey: string;
  snapshotCleanup?: boolean;
}

export interface RequestedContainmentPolicy {
  allowedDomains?: string[];
  contentBoundaries?: boolean;
}

function normalizeDomainList(values: readonly string[]): string[] {
  const unique = new Set<string>();
  for (const raw of values) {
    for (const part of raw.split(",")) {
      const normalized = part.trim().toLowerCase();
      if (normalized) unique.add(normalized);
    }
  }
  return Array.from(unique).sort();
}

/**
 * Extract containment flags explicitly requested via `daemon start` args.
 */
export function extractRequestedContainmentPolicy(
  daemonArgs: readonly string[] = [],
): RequestedContainmentPolicy {
  let allowedDomains: string[] | undefined;
  let contentBoundaries: boolean | undefined;
  for (let i = 0; i < daemonArgs.length; i += 1) {
    const arg = daemonArgs[i];
    if (arg === "--allowed-domains") {
      const next = daemonArgs[i + 1];
      if (next !== undefined) {
        allowedDomains = normalizeDomainList([next]);
        i += 1;
      } else {
        allowedDomains = [];
      }
      continue;
    }
    if (arg.startsWith("--allowed-domains=")) {
      allowedDomains = normalizeDomainList([arg.slice("--allowed-domains=".length)]);
      continue;
    }
    if (arg === "--content-boundaries") {
      contentBoundaries = true;
    }
  }
  return {
    ...(allowedDomains !== undefined ? { allowedDomains } : {}),
    ...(contentBoundaries !== undefined ? { contentBoundaries } : {}),
  };
}

const OPAQUE_SECRET_FLAGS = new Set(["--hub-token", "--token", "--cdp-headers"]);
const URL_SECRET_FLAGS = new Set(["--proxy", "--cdp-url", "--cdp-ws-url"]);

/**
 * Redact secret flag values before echoing daemon CLI arguments in error messages.
 */
export function redactDaemonArgsForDisplay(daemonArgs: readonly string[]): string[] {
  const redacted: string[] = [];
  for (let i = 0; i < daemonArgs.length; i += 1) {
    const arg = daemonArgs[i];
    if (OPAQUE_SECRET_FLAGS.has(arg)) {
      redacted.push(arg);
      if (i + 1 < daemonArgs.length) {
        redacted.push("<redacted>");
        i += 1;
      }
      continue;
    }
    if (URL_SECRET_FLAGS.has(arg)) {
      redacted.push(arg);
      if (i + 1 < daemonArgs.length) {
        redacted.push(redactCdpUrl(daemonArgs[i + 1]));
        i += 1;
      }
      continue;
    }
    const eqIndex = arg.indexOf("=");
    if (eqIndex > 0) {
      const flag = arg.slice(0, eqIndex);
      const val = arg.slice(eqIndex + 1);
      if (OPAQUE_SECRET_FLAGS.has(flag)) {
        redacted.push(`${flag}=<redacted>`);
        continue;
      }
      if (URL_SECRET_FLAGS.has(flag)) {
        redacted.push(`${flag}=${redactCdpUrl(val)}`);
        continue;
      }
    }
    redacted.push(redactSensitiveText(arg));
  }
  return redacted;
}

/**
 * Fail closed when `daemon start` requests containment flags that conflict
 * with an already-running daemon's active policy.
 */
export function assertDaemonPolicyMatch(
  status: ReusableDaemonStatus,
  daemonArgs?: readonly string[],
): void {
  if (!daemonArgs || daemonArgs.length === 0) return;
  const requested = extractRequestedContainmentPolicy(daemonArgs);
  if (requested.allowedDomains === undefined && requested.contentBoundaries === undefined) {
    return;
  }

  const mismatches: string[] = [];
  if (requested.allowedDomains !== undefined) {
    const activeDomains = Array.isArray(status.allowedDomains)
      ? normalizeDomainList(status.allowedDomains)
      : null;
    const sameDomains =
      activeDomains !== null &&
      activeDomains.length === requested.allowedDomains.length &&
      activeDomains.every((domain, index) => domain === requested.allowedDomains![index]);
    if (!sameDomains) {
      const activeLabel =
        activeDomains === null
          ? "unknown (older daemon)"
          : activeDomains.length > 0
            ? activeDomains.join(", ")
            : "(unrestricted)";
      const requestedLabel =
        requested.allowedDomains.length > 0
          ? requested.allowedDomains.join(", ")
          : "(unrestricted)";
      mismatches.push(`allowedDomains (running: ${activeLabel}, requested: ${requestedLabel})`);
    }
  }

  if (requested.contentBoundaries === true && status.contentBoundaries !== true) {
    const activeLabel =
      typeof status.contentBoundaries === "boolean"
        ? status.contentBoundaries
          ? "enabled"
          : "disabled"
        : "unknown (older daemon)";
    mismatches.push(`contentBoundaries (running: ${activeLabel}, requested: enabled)`);
  }

  if (mismatches.length > 0) {
    const safeArgs = redactDaemonArgsForDisplay(daemonArgs).join(" ");
    throw new Error(
      `bb-browser: running daemon has a different security policy: ${mismatches.join("; ")}.\n` +
        "Stop the running daemon first and restart with the desired flags:\n" +
        "  bb-browser daemon stop\n" +
        `  bb-browser daemon start ${safeArgs}`,
    );
  }
}

function hasProxyCredentials(proxyUrl: string): boolean {
  try {
    const parsed = new URL(proxyUrl);
    return Boolean(parsed.username || parsed.password);
  } catch {
    return proxyUrl.includes("@");
  }
}

/**
 * Strip secret-bearing daemon flags (`--hub-token`, `--cdp-headers`, `--cdp-url`,
 * `--cdp-ws-url`, and credentialed `--proxy`) from argv into child environment
 * variables so tokens and passwords never appear in process listings (`ps`).
 * Supports both `--flag value` and `--flag=value` spellings.
 */
export function extractDaemonSecretArgs(
  daemonArgs: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): { args: string[]; env: NodeJS.ProcessEnv } {
  const args: string[] = [];
  const childEnv: NodeJS.ProcessEnv = { ...env };

  const stripFlagToEnv = (
    arg: string,
    index: number,
    flag: string,
    envKey: string,
    onlyIf?: (val: string) => boolean,
  ): { matched: boolean; nextIndex: number } => {
    if (arg === flag) {
      const nextVal = daemonArgs[index + 1];
      if (nextVal !== undefined) {
        const trimmed = nextVal.trim();
        if (!onlyIf || onlyIf(trimmed)) {
          if (trimmed) childEnv[envKey] = trimmed;
          return { matched: true, nextIndex: index + 1 };
        }
        args.push(arg, nextVal);
        return { matched: true, nextIndex: index + 1 };
      }
      return { matched: true, nextIndex: index };
    }
    const prefix = `${flag}=`;
    if (arg.startsWith(prefix)) {
      const trimmed = arg.slice(prefix.length).trim();
      if (!onlyIf || onlyIf(trimmed)) {
        if (trimmed) childEnv[envKey] = trimmed;
        return { matched: true, nextIndex: index };
      }
      args.push(arg);
      return { matched: true, nextIndex: index };
    }
    return { matched: false, nextIndex: index };
  };

  for (let i = 0; i < daemonArgs.length; i += 1) {
    const arg = daemonArgs[i];
    const secretMappings: ReadonlyArray<[string, string, ((val: string) => boolean)?]> = [
      ["--hub-token", "BB_BROWSER_HUB_TOKEN"],
      ["--cdp-headers", "BB_BROWSER_CDP_HEADERS"],
      ["--cdp-url", "BB_BROWSER_CDP_URL"],
      ["--cdp-ws-url", "BB_BROWSER_CDP_WS_URL"],
      ["--proxy", "BB_CHROME_PROXY", hasProxyCredentials],
    ];
    let handled = false;
    for (const [flag, envKey, onlyIf] of secretMappings) {
      const res = stripFlagToEnv(arg, i, flag, envKey, onlyIf);
      if (res.matched) {
        i = res.nextIndex;
        handled = true;
        break;
      }
    }
    if (!handled) {
      args.push(arg);
    }
  }

  return { args, env: childEnv };
}

function hasDaemonFlag(daemonArgs: readonly string[], flag: string): boolean {
  const prefix = `${flag}=`;
  return daemonArgs.some((arg) => arg === flag || arg.startsWith(prefix));
}

function appendDaemonConfigDefaults(
  args: string[],
  childEnv: NodeJS.ProcessEnv,
  existingArgs: readonly string[],
  configDefaults?: DaemonConfigDefaults,
  options: { includeCdpHostPort?: boolean } = {},
): void {
  if (!configDefaults) return;
  if (options.includeCdpHostPort) {
    if (configDefaults.cdpHost && !hasDaemonFlag(existingArgs, "--cdp-host")) {
      args.push("--cdp-host", configDefaults.cdpHost);
    }
    if (configDefaults.cdpPort !== undefined && !hasDaemonFlag(existingArgs, "--cdp-port")) {
      args.push("--cdp-port", String(configDefaults.cdpPort));
    }
  }
  if (
    configDefaults.cdpWsUrl &&
    !childEnv.BB_BROWSER_CDP_WS_URL &&
    !hasDaemonFlag(existingArgs, "--cdp-ws-url")
  ) {
    // Keep WebSocket URLs out of argv in case they embed query tokens.
    childEnv.BB_BROWSER_CDP_WS_URL = configDefaults.cdpWsUrl;
  }
  if (
    configDefaults.allowedDomains &&
    configDefaults.allowedDomains.length > 0 &&
    !hasDaemonFlag(existingArgs, "--allowed-domains")
  ) {
    args.push("--allowed-domains", configDefaults.allowedDomains.join(","));
  }
  if (
    configDefaults.contentBoundaries === true &&
    !hasDaemonFlag(existingArgs, "--content-boundaries")
  ) {
    args.push("--content-boundaries");
  }
  if (
    configDefaults.noChrome === true &&
    !hasDaemonFlag(existingArgs, "--no-chrome")
  ) {
    args.push("--no-chrome");
  }
  if (
    configDefaults.noAutoDialog === true &&
    !hasDaemonFlag(existingArgs, "--no-auto-dialog")
  ) {
    args.push("--no-auto-dialog");
  }
  if (
    configDefaults.noStreamerDownload === true &&
    !hasDaemonFlag(existingArgs, "--no-streamer-download")
  ) {
    args.push("--no-streamer-download");
  }
}

/**
 * Build the arguments and environment for foreground daemon startup
 * (`bb-browser daemon --foreground` / `bb-browser daemon run`), moving all
 * secret flags out of argv into the child environment.
 */
export function buildForegroundDaemonSpawnSpec(
  daemonPath: string,
  daemonArgs: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  cdpHeaders?: Record<string, string>,
  configDefaults?: DaemonConfigDefaults,
): DaemonSpawnSpec {
  const baseEnv: NodeJS.ProcessEnv = { ...env };
  if (cdpHeaders && Object.keys(cdpHeaders).length > 0) {
    baseEnv.BB_BROWSER_CDP_HEADERS = JSON.stringify(cdpHeaders);
  }
  const extracted = extractDaemonSecretArgs(daemonArgs, baseEnv);
  const args = [daemonPath];
  appendDaemonConfigDefaults(args, extracted.env, daemonArgs, configDefaults, {
    includeCdpHostPort: true,
  });
  args.push(...extracted.args);
  return {
    args,
    env: extracted.env,
  };
}

/**
 * Build the arguments and environment for spawning the detached daemon.
 * Secrets (Hub tokens, `--cdp-headers`, `--cdp-url`, `--cdp-ws-url`,
 * `cdpInfo.browserWebSocketUrl`, and proxy credentials) are passed via child
 * environment variables rather than argv so they are never exposed in process
 * listings (`ps`).
 */
export function buildDaemonSpawnSpec(
  daemonPath: string,
  cdpInfo: CdpEndpoint,
  env: NodeJS.ProcessEnv = process.env,
  daemonArgs: readonly string[] = [],
  profileLaunch?: DaemonProfileLaunchSpec,
  launchOptions?: DaemonLaunchOptions,
  configDefaults?: DaemonConfigDefaults,
): DaemonSpawnSpec {
  const args = [daemonPath, "--cdp-host", cdpInfo.host, "--cdp-port", String(cdpInfo.port)];
  if (cdpInfo.protocol === "https") {
    args.push("--cdp-protocol", "https");
  }

  const childEnv: NodeJS.ProcessEnv = { ...env };
  if (cdpInfo.browserWebSocketUrl) {
    childEnv.BB_BROWSER_CDP_WS_URL = cdpInfo.browserWebSocketUrl;
  }

  if (launchOptions?.headless) {
    args.push("--headless");
  }
  if (launchOptions?.proxy) {
    if (hasProxyCredentials(launchOptions.proxy)) {
      childEnv.BB_CHROME_PROXY = launchOptions.proxy;
    } else {
      args.push("--proxy", launchOptions.proxy);
    }
  }
  if (launchOptions?.proxyBypass) {
    args.push("--proxy-bypass", launchOptions.proxyBypass);
  }
  if (launchOptions?.executablePath) {
    args.push("--executable-path", launchOptions.executablePath);
  }
  if (launchOptions?.cdpHeaders && Object.keys(launchOptions.cdpHeaders).length > 0) {
    childEnv.BB_BROWSER_CDP_HEADERS = JSON.stringify(launchOptions.cdpHeaders);
  }

  if (profileLaunch) {
    args.push("--user-data-dir", profileLaunch.userDataDir);
    if (profileLaunch.profileDirectory) {
      args.push("--profile-directory", profileLaunch.profileDirectory);
    }
    if (profileLaunch.chromeExecutable && !launchOptions?.executablePath) {
      args.push("--chrome-executable", profileLaunch.chromeExecutable);
    }
    args.push("--profile-key", profileLaunch.profileKey);
    if (profileLaunch.snapshotCleanup) {
      args.push("--snapshot-cleanup");
    }
  }

  // Forward --hub URL from environment variables; keep Hub tokens out of argv.
  const hubUrl = env.BB_BROWSER_HUB_URL || env.PINIX_HUB_URL;
  const hubToken =
    env.BB_BROWSER_HUB_TOKEN?.trim() ||
    env.PINIX_HUB_TOKEN?.trim() ||
    env.PINIX_TOKEN?.trim();
  if (hubUrl) {
    args.push("--hub", hubUrl);
    if (hubToken) {
      childEnv.BB_BROWSER_HUB_TOKEN = hubToken;
    }
  }

  appendDaemonConfigDefaults(args, childEnv, daemonArgs, configDefaults);

  const extracted = extractDaemonSecretArgs(daemonArgs, childEnv);
  args.push(...extracted.args);

  return { args, env: extracted.env };
}

export interface EnsureDaemonOptions {
  /** Test-only override for child_process.spawn. */
  spawnFn?: typeof spawn;
  /** Test-only override for CDP discovery (e.g. force the no-browser path). */
  discoverCdp?: typeof discoverCdpPort;
  /** Test-only: poll interval for the two-phase startup wait. */
  pollIntervalMs?: number;
  /** Test-only: overall startup hard timeout. */
  hardTimeoutMs?: number;
  /** Test-only: per-phase budgets. */
  phaseBudgetMs?: Partial<Record<DaemonStartupPhase, number>>;
  /** Additional daemon CLI flags forwarded from `bb-browser daemon start`. */
  daemonArgs?: readonly string[];
  /**
   * Internal: bypass the file-only warm fast path and run the full HTTP health
   * check / CDP discovery / stop-and-respawn flow. Used after a dispatch-level
   * transport failure, where the recorded PID may be alive but the daemon HTTP
   * server is unresponsive.
   */
  forceFullHealthCheck?: boolean;
}

/**
 * Ensure the daemon is running and ready to accept commands.
 * - Reads ~/.bb-browser/daemon.json for pid, host, port, token
 * - Checks if pid is alive via signal 0
 * - If pid dead, deletes stale daemon.json and spawns new daemon
 * - Checks health via GET /status
 * - If not running, spawns daemon process (detached) and waits for health
 */
export async function ensureDaemon(options: EnsureDaemonOptions = {}): Promise<void> {
  if (daemonReady && cachedInfo) {
    const warmInfo = cachedInfo;
    // File-only fast path (#293): a version-matched live record with no explicit
    // CDP override needs no HTTP probe. The POST itself is the liveness check;
    // a connection failure is recovered by the caller with a forced full check.
    if (canUseFileWarmPath(warmInfo, options)) {
      warnIfProtocolMismatch({
        running: true,
        protocolVersion: warmInfo.protocolVersion,
      });
      return;
    }
    if (isProcessAlive(warmInfo.pid)) {
      assertDaemonLaunchConfigMatch(
        warmInfo,
        defaultProfileSpec?.profileKey,
        defaultLaunchOptions,
      );
    }
    // Quick re-check: is it still alive and CDP connected?
    let status: ReusableDaemonStatus | null = null;
    try {
      status = await httpJson<ReusableDaemonStatus>("GET", "/status", warmInfo, undefined, 2000);
    } catch {}

    if (status && isReusableDaemonStatus(status)) {
      if (isDaemonVersionMatch(status)) {
        assertDaemonPolicyMatch(status, options.daemonArgs);
        // Warn only when we actually keep it — a daemon about to be stopped
        // would make the "still in use" advice false.
        warnIfProtocolMismatch(status);
        warnIfDaemonContainmentMismatch(status, defaultDaemonConfigOptions);
        return;
      }
      warnIfDaemonVersionMismatch(status);
      await stopExistingDaemon(warmInfo.pid);
    }

    daemonReady = false;
    cachedInfo = null;
  }

  // Try reading existing daemon.json and checking if daemon is alive
  let info = await readDaemonJson();
  if (info) {
    // PID liveness check — detect stale daemon.json from crashed daemon
    if (!isProcessAlive(info.pid)) {
      await deleteDaemonJson();
      info = null;
    }
  }

  // File-only warm reuse (#293): skip CDP discovery and the /status probe when
  // the record is a current build, the PID is alive and no explicit CDP
  // override/policy args force the full discovery-and-verify flow.
  if (info && canUseFileWarmPath(info, options)) {
    cachedInfo = info;
    daemonReady = true;
    warnIfProtocolMismatch({
      running: true,
      protocolVersion: info.protocolVersion,
    });
    return;
  }

  // Probe only explicit endpoints and already-running local CDP endpoints.
  // The CLI no longer downloads/launches Chrome itself: a cold start with no
  // browser delegates provisioning to the daemon's two-phase boot (#295).
  const activeProfile = defaultProfileSpec;
  const requestedProfileKey = activeProfile?.profileKey;
  const managedLaunchActive = hasManagedLaunchFlags(defaultLaunchOptions);
  const explicitCdpTarget =
    hasExplicitCdpOverride() ||
    hasExplicitLaunchOverride(defaultLaunchOptions) ||
    Boolean(defaultCdpOptions.host || defaultCdpOptions.port);

  // Fail closed when explicit profile or managed launch flags conflict with a
  // live daemon rather than silently stopping it and destroying open state.
  if (info) {
    assertDaemonLaunchConfigMatch(info, requestedProfileKey, defaultLaunchOptions);
  }

  const discoverFn = options.discoverCdp ?? discoverCdpPort;
  let cdpInfo: CdpEndpoint | null;
  const reuseIsolatedDaemonEndpoint = Boolean(
    info &&
      info.cdpPort &&
      !explicitCdpTarget &&
      (activeProfile ||
        managedLaunchActive ||
        info.profileKey ||
        hasManagedLaunchFlags(info)) &&
      isProfileMatch(info, requestedProfileKey) &&
      isLaunchOptionsMatch(info, defaultLaunchOptions),
  );
  if (reuseIsolatedDaemonEndpoint && info && info.cdpPort) {
    // Matching or inherited isolated daemon is already live; keep its CDP endpoint
    // without probing unrelated local browsers.
    cdpInfo = {
      host: info.cdpHost ?? DAEMON_HOST,
      port: info.cdpPort,
      ...(info.cdpProtocol ? { protocol: info.cdpProtocol } : {}),
      ...(info.cdpWsUrl ? { browserWebSocketUrl: info.cdpWsUrl } : {}),
    };
  } else {
    try {
      cdpInfo = await discoverFn({
        ...defaultCdpOptions,
        ...(defaultLaunchOptions.cdpUrl ? { cdpUrl: defaultLaunchOptions.cdpUrl } : {}),
        ...(defaultLaunchOptions.cdpHeaders ? { cdpHeaders: defaultLaunchOptions.cdpHeaders } : {}),
        ...(activeProfile ? { profile: activeProfile.input } : {}),
        ...(managedLaunchActive ? { managedLaunch: true } : {}),
        launchBrowser: async () => null,
      });
    } catch (error) {
      // An explicit --cdp-host / --cdp-url / programmatic host failure must stay hard:
      // never silently fall back to the daemon's managed browser (#83).
      if (
        hasExplicitCdpOverride() ||
        hasExplicitLaunchOverride(defaultLaunchOptions) ||
        defaultCdpOptions.host ||
        activeProfile ||
        managedLaunchActive
      ) {
        throw error;
      }
      cdpInfo = null;
    }
  }

  if (!cdpInfo) {
    // No live endpoint and no explicit remote target: tell the daemon which
    // local port to manage (default 9222) and let it download/start Chrome.
    // An explicit --port / BB_BROWSER_CDP_URL is preserved as the spawn target.
    // When `--profile` or managed launch flags are active and port 9222 is
    // already occupied (for example by the user's everyday Chrome), allocate a
    // free loopback port so commands never attach to the wrong browser.
    const configured = getConfiguredCdpEndpoint({
      ...defaultCdpOptions,
      ...(defaultLaunchOptions.cdpUrl ? { cdpUrl: defaultLaunchOptions.cdpUrl } : {}),
    });
    let targetPort = configured.port ?? DEFAULT_CDP_PORT;
    if (
      (activeProfile || managedLaunchActive) &&
      configured.port === undefined &&
      (await isPortInUse(DAEMON_HOST, targetPort))
    ) {
      targetPort = await findFreeLoopbackPort();
    }
    cdpInfo = {
      host: configured.host ?? DAEMON_HOST,
      port: targetPort,
      ...(configured.protocol ? { protocol: configured.protocol } : {}),
      ...(configured.browserWebSocketUrl
        ? { browserWebSocketUrl: configured.browserWebSocketUrl }
        : {}),
    };
  }

  // If existing daemon has wrong CDP endpoint, launch mode, or different profile, stop it and respawn.
  const cdpEndpointMoved = hasCdpEndpointMoved(
    info,
    cdpInfo,
    requestedProfileKey,
    defaultLaunchOptions,
  );
  if (cdpEndpointMoved) {
    await stopExistingDaemon(info?.pid);
    info = null;
    // Fall through to spawn new daemon
  }

  // If existing daemon is alive and healthy, reuse it
  if (info) {
    const activeInfo = info;
    let status: ReusableDaemonStatus | null = null;
    try {
      status = await httpJson<ReusableDaemonStatus>("GET", "/status", activeInfo, undefined, 2000);
    } catch {
      // Daemon process exists but HTTP not responding — stop and respawn
      await stopExistingDaemon(activeInfo.pid);
      info = null;
    }
    if (status) {
      // Terminal boot failure and an in-progress boot take precedence over
      // the reusable/version fast path. A managed Chrome can hit a terminal
      // failure while the independent CDP reconnect loop still reports
      // cdpReconnecting:true, which makes isReusableDaemonStatus() true and
      // would otherwise early-return on a matching version (#295 review).
      if (status.running && status.startupPhase === "failed") {
        // Surface the root cause/log instead of stopping and respawning in a
        // loop. This must run even when cdpReconnecting is true.
        throw buildStartupFailure({
          reason: "守护进程启动失败（startupPhase=failed）",
          phase: "failed",
          logFile: status.logFile ?? DAEMON_LOG,
          lastError: status.lastError ?? null,
        });
      }

      if (status.running && isDaemonStartupInProgress(status.startupPhase)) {
        // A daemon still downloading/launching/connecting must not be killed
        // as a "genuine disconnect" nor restarted on a version mismatch while
        // it is booting (#295). Poll it to readiness.
        const readyInfo = await waitForDaemonReady({
          info: activeInfo,
          logFile: status.logFile ?? DAEMON_LOG,
          pollIntervalMs: options.pollIntervalMs,
          hardTimeoutMs: options.hardTimeoutMs,
          phaseBudgets: options.phaseBudgetMs,
        });
        cachedInfo = readyInfo;
        daemonReady = true;
        return;
      }

      if (isReusableDaemonStatus(status)) {
        if (isDaemonVersionMatch(status)) {
          assertDaemonPolicyMatch(status, options.daemonArgs);
          warnIfProtocolMismatch(status);
          warnIfDaemonContainmentMismatch(status, defaultDaemonConfigOptions);
          cachedInfo = activeInfo;
          daemonReady = true;
          return;
        }
        warnIfDaemonVersionMismatch(status);
        await stopExistingDaemon(activeInfo.pid);
        info = null;
      } else if (status.running && status.cdpConnected === false && !status.cdpReconnecting) {
        await stopExistingDaemon(activeInfo.pid);
        info = null;
      }
    }
  }

  // Spawn daemon process with discovered CDP endpoint.
  // The port can be taken by three different things, and they need different
  // answers:
  //   - another bb-browser daemon (orphan): fatal — see isDaemonAnswered()
  //   - a foreign process (Windows iphlpsvc, a proxy): let the daemon move over
  //   - nothing: the common case
  // Failing on the foreign case is what made #217 unfixable for Windows users.
  const occupant = await findPortOccupant(DAEMON_HOST, DAEMON_PORT);
  if (occupant) {
    const who = occupant.pid > 0
      ? `PID ${occupant.pid}${occupant.name ? ` (${occupant.name})` : ""}`
      : "an unidentified process";
    if (await isDaemonAnswered(DAEMON_HOST, DAEMON_PORT)) {
      throw new Error(
        `bb-browser: another bb-browser daemon is already listening on port ${DAEMON_PORT} ` +
        `(${who}) but it is not the one in daemon.json.\n\n` +
        "This is usually an orphaned daemon from a previous run. Stop it first:\n" +
        `${occupant.killHint}`,
      );
    }
    console.error(
      `bb-browser: port ${DAEMON_PORT} is in use by ${who}` +
      " — the daemon will pick a free port instead.\n" +
      `To reclaim it: ${occupant.killHint}`,
    );
  }

  let profileLaunch: DaemonProfileLaunchSpec | undefined;
  if (activeProfile) {
    if (activeProfile.kind === "named") {
      const snapshot = await createProfileSnapshot(activeProfile.profile);
      profileLaunch = {
        userDataDir: snapshot.snapshotDir,
        profileDirectory: snapshot.profileDirectory,
        chromeExecutable: activeProfile.profile.executablePath,
        profileKey: activeProfile.profileKey,
        snapshotCleanup: true,
      };
    } else {
      await mkdir(activeProfile.userDataDir, { recursive: true });
      profileLaunch = {
        userDataDir: activeProfile.userDataDir,
        profileKey: activeProfile.profileKey,
        snapshotCleanup: false,
      };
    }
  }

  const daemonPath = getDaemonPath();
  const { args: daemonArgs, env: daemonEnv } = buildDaemonSpawnSpec(
    daemonPath,
    cdpInfo,
    process.env,
    options.daemonArgs,
    profileLaunch,
    defaultLaunchOptions,
    defaultDaemonConfigOptions,
  );

  // Redirect the detached daemon's stderr to a bounded, rotated log so an
  // early crash leaves a root cause the CLI can surface (#295). When the home
  // dir is unwritable we fall back to ignored stdio and report no log file.
  const logFd = openDaemonLogFd(DAEMON_LOG);
  const spawnStdio: ["ignore", "ignore", number] | "ignore" =
    logFd !== null ? ["ignore", "ignore", logFd] : "ignore";

  const spawnChild = options.spawnFn ?? spawn;
  const child = spawnChild(process.execPath, daemonArgs, {
    detached: true,
    stdio: spawnStdio,
    windowsHide: true,
    env: daemonEnv,
  });
  if (logFd !== null) {
    // The child inherited a duplicate; the parent's copy can close now.
    closeLogFd(logFd);
  }
  child.unref();

  // Poll daemon.json + /status through the two-phase boot, with per-phase
  // budgets and early-exit/failure detection. The historical fixed 10s cap
  // was too short for Chrome for Testing downloads.
  const readyInfo = await waitForDaemonReady({
    info,
    child,
    logFile: DAEMON_LOG,
    pollIntervalMs: options.pollIntervalMs,
    hardTimeoutMs: options.hardTimeoutMs,
    phaseBudgets: options.phaseBudgetMs,
  });
  cachedInfo = readyInfo;
  daemonReady = true;
}

/**
 * Send a command to the daemon via POST /command.
 *
 * `timeoutMs` bounds the HTTP transport wait; omitted it uses COMMAND_TIMEOUT.
 * `eval --timeout` passes a slightly larger transport budget than the daemon's
 * own dispatch timeout so the daemon's actionable timeout error arrives first.
 */
export async function daemonCommand(
  request: Request,
  timeoutMs: number = defaultCommandTimeoutMs ?? COMMAND_TIMEOUT,
): Promise<Response> {
  if (!cachedInfo) {
    cachedInfo = await readDaemonJson();
  }
  if (!cachedInfo) {
    throw new DaemonRecordMissingError();
  }
  return httpJson<Response>("POST", "/command", cachedInfo, request, timeoutMs);
}

/**
 * Send a batch of commands to the daemon via POST /batch.
 */
export async function daemonBatch(
  request: BatchRequest,
  timeoutMs: number = defaultCommandTimeoutMs ?? COMMAND_TIMEOUT,
): Promise<BatchResponse> {
  if (!cachedInfo) {
    cachedInfo = await readDaemonJson();
  }
  if (!cachedInfo) {
    throw new DaemonRecordMissingError();
  }
  return httpJson<BatchResponse>("POST", "/batch", cachedInfo, request, timeoutMs);
}

/**
 * Outcome of stopping the daemon.
 *
 * - `stopped`: daemon.json was removed (or the process was already gone).
 * - `not-running`: no daemon.json record existed.
 * - `force-kill-failed`: SIGKILL was denied or the process survived; the
 *   record is preserved and the caller should report a non-zero exit.
 */
export type StopDaemonReason =
  | "stopped"
  | "not-running"
  | "force-kill-failed";

export interface StopDaemonResult {
  stopped: boolean;
  reason: StopDaemonReason;
  pid?: number;
  errorCode?: string;
  errorMessage?: string;
}

export interface StopDaemonOptions {
  /**
   * How long to wait for graceful shutdown / daemon.json removal before the
   * force-kill fallback. Production default is 5000ms; tests shorten it.
   */
  gracefulTimeoutMs?: number;
}

/**
 * Stop the daemon gracefully, with force-kill fallback.
 *
 * 1. Try graceful shutdown via HTTP POST /shutdown
 * 2. Wait for daemon.json to disappear (daemon cleans it up on exit)
 * 3. Force-kill if still alive after timeout
 *
 * Unlike {@link stopDaemon}, this distinguishes "no record" from "force-kill
 * failed" so the `daemon stop` command can set the correct exit code.
 */
export async function stopDaemonDetailed(
  options: StopDaemonOptions = {},
): Promise<StopDaemonResult> {
  const gracefulTimeoutMs = options.gracefulTimeoutMs ?? 5000;
  const info = cachedInfo ?? (await readDaemonJson());
  if (!info) {
    return { stopped: false, reason: "not-running" };
  }

  daemonReady = false;
  cachedInfo = null;

  // Try graceful shutdown via HTTP
  try {
    await httpJson("POST", "/shutdown", info, undefined, 3000);
  } catch {}

  // Wait for daemon.json to disappear (daemon cleans it up on shutdown)
  const deadline = Date.now() + gracefulTimeoutMs;
  while (Date.now() < deadline) {
    if (!existsSync(DAEMON_JSON)) {
      return { stopped: true, reason: "stopped" };
    }
    await new Promise((r) => setTimeout(r, 200));
  }

  // Force kill if still alive
  if (isProcessAlive(info.pid)) {
    try {
      process.kill(info.pid, "SIGKILL");
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      const detail = error instanceof Error ? error.message : String(error);

      // The process may have exited on its own between the liveness check
      // and the SIGKILL. ESRCH means it is already gone, so the stale record
      // can be removed and this is a successful stop (#216).
      if (code === "ESRCH") {
        await deleteDaemonJson();
        return { stopped: true, reason: "stopped" };
      }

      console.error(
        `bb-browser: failed to force-stop daemon PID ${info.pid} ` +
          `(${code ?? "unknown error"}: ${detail}). ` +
          `The daemon record was kept at ${DAEMON_JSON}; stop the process manually ` +
          "or run the command from the same user/permission context that started it.",
      );
      return {
        stopped: false,
        reason: "force-kill-failed",
        pid: info.pid,
        errorCode: code,
        errorMessage: detail,
      };
    }
  }
  await deleteDaemonJson();
  return { stopped: true, reason: "stopped" };
}

/**
 * Boolean wrapper around {@link stopDaemonDetailed} for existing callers.
 */
export async function stopDaemon(
  options?: StopDaemonOptions,
): Promise<boolean> {
  return (await stopDaemonDetailed(options)).stopped;
}

/**
 * Get full daemon status (for the status command).
 */
export async function getDaemonStatus(): Promise<Record<string, unknown> | null> {
  const info = cachedInfo ?? (await readDaemonJson());
  if (!info) return null;
  try {
    return await httpJson<Record<string, unknown>>("GET", "/status", info, undefined, 2000);
  } catch {
    return null;
  }
}

/**
 * Send a command to an already-running daemon without spawning a new one.
 * Returns null if the daemon is not running or the request fails.
 */
export async function tryDaemonCommand(
  request: Request,
  timeoutMs = 2000,
): Promise<Response | null> {
  const info = cachedInfo ?? (await readDaemonJson());
  if (!info || !isProcessAlive(info.pid)) return null;
  try {
    return await httpJson<Response>("POST", "/command", info, request, timeoutMs);
  } catch {
    return null;
  }
}
