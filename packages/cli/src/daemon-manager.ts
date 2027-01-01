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
  isDaemonStartupInProgress,
  redactCdpUrl,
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

let cachedInfo: DaemonInfo | null = null;
let daemonReady = false;
let defaultCdpOptions: Pick<DiscoverCdpOptions, "host" | "port" | "quiet"> = {};
let defaultProfileSpec: ResolvedProfileSpec | null = null;
let defaultLaunchOptions: DaemonLaunchOptions = {};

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

export function getDefaultProfileOptions(): ResolvedProfileSpec | null {
  return defaultProfileSpec;
}

export function setDefaultLaunchOptions(options: DaemonLaunchOptions): void {
  defaultLaunchOptions = {
    ...(options.headless ? { headless: true } : {}),
    ...(options.proxy ? { proxy: options.proxy } : {}),
    ...(options.proxyBypass ? { proxyBypass: options.proxyBypass } : {}),
    ...(options.executablePath ? { executablePath: options.executablePath } : {}),
    ...(options.cdpUrl ? { cdpUrl: options.cdpUrl } : {}),
    ...(options.cdpHeaders && Object.keys(options.cdpHeaders).length > 0
      ? { cdpHeaders: { ...options.cdpHeaders } }
      : {}),
  };
}

export function getDefaultLaunchOptions(): DaemonLaunchOptions {
  return { ...defaultLaunchOptions };
}

/** Test-only deterministic cold-cache reset. */
export function resetDaemonCacheForTests(): void {
  cachedInfo = null;
  daemonReady = false;
  defaultCdpOptions = {};
  defaultProfileSpec = null;
  defaultLaunchOptions = {};
}

function isProfileMatch(
  info: Pick<DaemonInfo, "profileKey"> | null,
  requestedProfileKey?: string,
): boolean {
  return (info?.profileKey ?? undefined) === (requestedProfileKey ?? undefined);
}

function isLaunchOptionsMatch(
  info: Pick<DaemonInfo, "headless" | "proxy" | "proxyBypass" | "executablePath"> | null,
  launch: DaemonLaunchOptions,
): boolean {
  if (!info) return false;
  if (Boolean(info.headless) !== Boolean(launch.headless)) return false;
  const expectedProxy = launch.proxy ? redactCdpUrl(launch.proxy) : undefined;
  if ((info.proxy ?? undefined) !== expectedProxy) return false;
  if ((info.proxyBypass ?? undefined) !== (launch.proxyBypass ?? undefined)) return false;
  if ((info.executablePath ?? undefined) !== (launch.executablePath ?? undefined)) return false;
  return true;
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
      Boolean(defaultCdpOptions.host || defaultCdpOptions.port));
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
  if ((info.profileKey ?? undefined) !== (requestedProfileKey ?? undefined)) {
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
  if (launchOptions !== undefined) {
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

/** Chinese progress labels for the two-phase boot (#295). */
export const STARTUP_PHASE_LABELS: Record<DaemonStartupPhase, string> = {
  downloading: "下载 Chrome for Testing",
  launching: "启动 Chrome",
  connecting: "连接 Chrome CDP",
  ready: "就绪",
  failed: "启动失败",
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
}

function buildStartupFailure(input: {
  reason: string;
  phase?: DaemonStartupPhase | null;
  logFile?: string | null;
  lastError?: string | null;
  exitCode?: number | null;
}): DaemonStartupError {
  const logFile = input.logFile ?? DAEMON_LOG;
  const tail = readDaemonLogTail(logFile, { maxLines: 20, maxChars: 3000 });
  const lines: string[] = [];
  lines.push(`bb-browser: 守护进程启动失败：${input.reason}`);
  if (input.lastError) {
    // Structured daemon error may embed tokens/URL credentials; redact it
    // the same way as the log tail (#295 review).
    lines.push(`错误：${redactLogLine(input.lastError)}`);
  }
  if (input.phase) {
    lines.push(`阶段：${STARTUP_PHASE_LABELS[input.phase] ?? input.phase}`);
  }
  lines.push("");
  if (tail.length > 0) {
    lines.push(`最近日志（${logFile}）：`);
    for (const line of tail) {
      lines.push(`  ${line}`);
    }
  } else {
    lines.push(`日志文件：${logFile}（暂无内容或不可读）`);
  }
  lines.push("");
  lines.push("排查命令：bb-browser daemon status");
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
        reason: `守护进程已退出（exit=${child.exitCode ?? "null"}, signal=${child.signalCode ?? "null"}）`,
        phase,
        logFile,
        lastError: lastStatus?.lastError ?? null,
        exitCode: child.exitCode,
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
        reason: "守护进程报告启动失败（startupPhase=failed）",
        phase: "failed",
        logFile: status.logFile ?? logFile,
        lastError: status.lastError ?? null,
      });
    }

    if (currentPhase && currentPhase !== phase) {
      phase = currentPhase;
      phaseEnteredAt = now();
      lastHeartbeatAt = now();
      if (!suppressProtocolWarnings) {
        console.error(
          `bb-browser: 正在启动守护进程 — ${STARTUP_PHASE_LABELS[currentPhase] ?? currentPhase}…`,
        );
      }
    } else if (phase && now() - lastHeartbeatAt >= STARTUP_HEARTBEAT_MS) {
      lastHeartbeatAt = now();
      if (!suppressProtocolWarnings) {
        const secs = Math.round((now() - phaseEnteredAt) / 1000);
        console.error(
          `bb-browser: ${STARTUP_PHASE_LABELS[phase] ?? phase}中（${secs}s）…`,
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
          reason: `启动阶段「${STARTUP_PHASE_LABELS[phase] ?? phase}」超过 ${Math.round(budget / 1000)}s 仍未完成`,
          phase,
          logFile,
          lastError: status?.lastError ?? null,
        });
      }
    }

    if (now() >= hardDeadline) {
      throw buildStartupFailure({
        reason: `守护进程在 ${Math.round(hardTimeout / 1000)}s 内未完成启动`,
        phase,
        logFile,
        lastError: status?.lastError ?? null,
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
): boolean {
  if (!status.running || suppressProtocolWarnings) return false;
  if (status.version === expected) return false;

  const observed = status.version === undefined ? "absent" : String(status.version);
  if (warnedDaemonVersions.has(observed)) return false;
  warnedDaemonVersions.add(observed);

  warn(
    `bb-browser: daemon 版本不一致（daemon: ${
      status.version === undefined ? "旧版本（未上报）" : observed
    }, CLI: ${expected}），正在重启 daemon 以加载当前版本代码。`,
  );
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
): boolean {
  if (!status.running || suppressProtocolWarnings) return false;

  // `absent` is its own bucket: pre-handshake daemons are the common stale
  // case, and a later mismatch must still be announced.
  const observed = status.protocolVersion === undefined ? "absent" : String(status.protocolVersion);
  if (status.protocolVersion === PROTOCOL_VERSION || warnedProtocolVersions.has(observed)) {
    return false;
  }
  warnedProtocolVersions.add(observed);

  warn(
    `bb-browser: daemon 协议版本不匹配（daemon: ${
      observed === "absent" ? "旧版本（未上报）" : observed
    }, CLI: ${PROTOCOL_VERSION}）。当前命令仍用这个 daemon；` +
    "建议先运行 bb-browser daemon stop，下次命令会自动启动新 daemon。",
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
    throw new Error(
      `bb-browser: running daemon has a different security policy: ${mismatches.join("; ")}.\n` +
        "Stop the running daemon first and restart with the desired flags:\n" +
        "  bb-browser daemon stop\n" +
        `  bb-browser daemon start ${daemonArgs.join(" ")}`,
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
 * Build the arguments and environment for spawning the detached daemon.
 * Secrets (Hub tokens, `--cdp-headers`, proxy credentials) are passed via child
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
): DaemonSpawnSpec {
  const args = [daemonPath, "--cdp-host", cdpInfo.host, "--cdp-port", String(cdpInfo.port)];
  if (cdpInfo.protocol === "https") {
    args.push("--cdp-protocol", "https");
  }
  if (cdpInfo.browserWebSocketUrl) {
    args.push("--cdp-ws-url", cdpInfo.browserWebSocketUrl);
  }

  const childEnv: NodeJS.ProcessEnv = { ...env };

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

  for (let i = 0; i < daemonArgs.length; i += 1) {
    const arg = daemonArgs[i];
    if (arg === "--hub-token") {
      const tokenValue = daemonArgs[i + 1];
      if (tokenValue !== undefined) {
        if (tokenValue.trim()) {
          childEnv.BB_BROWSER_HUB_TOKEN = tokenValue.trim();
        }
        i += 1;
      }
      continue;
    }
    if (arg.startsWith("--hub-token=")) {
      const tokenValue = arg.slice("--hub-token=".length).trim();
      if (tokenValue) {
        childEnv.BB_BROWSER_HUB_TOKEN = tokenValue;
      }
      continue;
    }
    if (arg === "--cdp-headers") {
      const headersValue = daemonArgs[i + 1];
      if (headersValue !== undefined) {
        if (headersValue.trim()) {
          childEnv.BB_BROWSER_CDP_HEADERS = headersValue.trim();
        }
        i += 1;
      }
      continue;
    }
    if (arg.startsWith("--cdp-headers=")) {
      const headersValue = arg.slice("--cdp-headers=".length).trim();
      if (headersValue) {
        childEnv.BB_BROWSER_CDP_HEADERS = headersValue;
      }
      continue;
    }
    args.push(arg);
  }

  return { args, env: childEnv };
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
  const discoverFn = options.discoverCdp ?? discoverCdpPort;
  let cdpInfo: CdpEndpoint | null;
  if (activeProfile && info && isProfileMatch(info, requestedProfileKey) && info.cdpPort) {
    // Same profile is already hosted by the live daemon; keep its isolated CDP endpoint.
    cdpInfo = {
      host: info.cdpHost ?? DAEMON_HOST,
      port: info.cdpPort,
      ...(info.cdpWsUrl ? { browserWebSocketUrl: info.cdpWsUrl } : {}),
    };
  } else {
    try {
      cdpInfo = await discoverFn({
        ...defaultCdpOptions,
        ...(defaultLaunchOptions.cdpUrl ? { cdpUrl: defaultLaunchOptions.cdpUrl } : {}),
        ...(defaultLaunchOptions.cdpHeaders ? { cdpHeaders: defaultLaunchOptions.cdpHeaders } : {}),
        ...(activeProfile ? { profile: activeProfile.input } : {}),
        launchBrowser: async () => null,
      });
    } catch (error) {
      // An explicit --cdp-host / --cdp-url / programmatic host failure must stay hard:
      // never silently fall back to the daemon's managed browser (#83).
      if (
        hasExplicitCdpOverride() ||
        hasExplicitLaunchOverride(defaultLaunchOptions) ||
        defaultCdpOptions.host ||
        activeProfile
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
    // When `--profile` is active and port 9222 is already occupied (for example
    // by the user's everyday Chrome), allocate a free loopback port so commands
    // never attach to the wrong browser.
    const configured = getConfiguredCdpEndpoint({
      ...defaultCdpOptions,
      ...(defaultLaunchOptions.cdpUrl ? { cdpUrl: defaultLaunchOptions.cdpUrl } : {}),
    });
    let targetPort = configured.port ?? DEFAULT_CDP_PORT;
    if (activeProfile && configured.port === undefined && (await isPortInUse(DAEMON_HOST, targetPort))) {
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
  timeoutMs: number = COMMAND_TIMEOUT,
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
  timeoutMs: number = COMMAND_TIMEOUT,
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
