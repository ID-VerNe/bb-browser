/**
 * Daemon manager - spawn, health-check, and communicate with the daemon process
 */

import { spawn, type ChildProcess } from "node:child_process";
import { execSync } from "node:child_process";
import { createServer } from "node:net";
import { unlink } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, statSync } from "node:fs";
import type { DaemonStartupPhase, Request, Response } from "@bb-browser/shared";
import {
  BUILD_VERSION,
  COMMAND_TIMEOUT,
  DAEMON_HOST,
  DAEMON_JSON,
  DAEMON_LOG,
  DAEMON_PORT,
  PROTOCOL_VERSION,
  type DaemonInfo,
  readDaemonJson,
  isProcessAlive,
  httpJson,
} from "@bb-browser/shared";
import { discoverCdpPort, type CdpEndpoint } from "./cdp-discovery.js";

// ---------------------------------------------------------------------------
// Cached state
// ---------------------------------------------------------------------------

let cachedInfo: DaemonInfo | null = null;
let daemonReady = false;

/** Test-only deterministic cold-cache reset. */
export function resetDaemonCacheForTests(): void {
  cachedInfo = null;
  daemonReady = false;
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
  /** Two-phase startup progress reported by the daemon. */
  startupPhase?: DaemonStartupPhase;
  /** Last startup or CDP error reported by the daemon. */
  lastError?: string | null;
  /** Path to the daemon log file. */
  logFile?: string;
  cdpConnected?: boolean;
  /** Chrome briefly went away and the daemon is actively retrying (#180). */
  cdpReconnecting?: boolean;
  /** Informational: a daemon that never connected needs different advice. */
  cdpEverConnected?: boolean;
  chrome?: {
    managed?: boolean;
    state?: string;
    phase?: DaemonStartupPhase;
    lastError?: string | null;
    launchCommand?: string | null;
  } | null;
}

const REDACTED = "<redacted>";

export function redactDaemonLogSecrets(text: string): string {
  if (!text) return text;
  return text
    .replace(/(\[Daemon\] Auth token:\s*)\S+/gi, `$1${REDACTED}`)
    .replace(/("token"\s*:\s*)"[^"]*"/gi, `$1"${REDACTED}"`)
    .replace(/(\btoken\s*[=:]\s*)("[^"]*"|'[^']*'|[^\s,;&"'}]+)/gi, `$1${REDACTED}`)
    .replace(/(\bauthorization\s*[=:]\s*)(?:bearer\s+)?\S+/gi, `$1${REDACTED}`)
    .replace(/(\bbearer\s+)[\w.~+/-]{8,}=*/gi, `$1${REDACTED}`);
}

/**
 * Extract the most recent meaningful startup error from daemon.log (if any),
 * scrubbing any bearer tokens before returning.
 */
export function readRecentDaemonLogError(logPath: string = DAEMON_LOG): string | null {
  try {
    const raw = readFileSync(logPath, "utf8");
    const lines = raw
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !line.startsWith("[Daemon] Auth token:"));
    if (lines.length === 0) return null;

    const recent = lines.slice(-20);
    for (let i = recent.length - 1; i >= 0; i -= 1) {
      if (/(?:failed|error|eacces|eperm|erofs|eaddrinuse|enoent|cannot connect|fatal)/i.test(recent[i])) {
        return redactDaemonLogSecrets(recent[i]);
      }
    }
    return redactDaemonLogSecrets(recent[recent.length - 1]);
  } catch {
    return null;
  }
}

/**
 * Open daemon.log for writing on daemon start, rotating a single previous log
 * file (`daemon.log.1`) and truncating the active file so logs stay bounded.
 */
export function openBoundedDaemonLog(
  logPath: string = DAEMON_LOG,
): { fd: number } | { error: string } {
  try {
    mkdirSync(dirname(logPath), { recursive: true });
    if (existsSync(logPath)) {
      try {
        const stats = statSync(logPath);
        if (stats.size > 0) {
          renameSync(logPath, `${logPath}.1`);
        }
      } catch {
        // Best-effort single-file rotation; opening with "w" still truncates.
      }
    }
    const fd = openSync(logPath, "w", 0o600);
    return { fd };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

function isInitializingDaemonStatus(status: ReusableDaemonStatus): boolean {
  return Boolean(
    status.running &&
      !status.cdpConnected &&
      (status.startupPhase === "downloading" ||
        status.startupPhase === "launching" ||
        status.startupPhase === "connecting"),
  );
}

function isReadyDaemonStatus(status: ReusableDaemonStatus): boolean {
  return Boolean(
    status.running &&
      (status.cdpConnected === true ||
        status.startupPhase === "ready" ||
        (!status.startupPhase && status.cdpConnected !== false)),
  );
}

function readExplicitPortArg(): number | undefined {
  const index = process.argv.indexOf("--port");
  if (index < 0) return undefined;
  const parsed = Number.parseInt(process.argv[index + 1] ?? "", 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
}

function formatStartupFailure(options: {
  reason: string;
  logFile?: string;
  launchCommand?: string | null;
}): Error {
  const logFile = options.logFile ?? DAEMON_LOG;
  const lines = [
    `bb-browser: Daemon failed to start: ${options.reason}`,
    "",
    `Daemon log: ${logFile}`,
    "Recovery:",
    "  1. Inspect status: bb-browser daemon status",
    "  2. Run in foreground for live logs: bb-browser daemon --foreground",
  ];
  if (options.launchCommand) {
    lines.push(`  3. Or launch Chrome manually: ${options.launchCommand}`);
  }
  return new Error(lines.join("\n"));
}

async function waitForDaemonReady(options: {
  initialInfo?: DaemonInfo | null;
  child?: ChildProcess;
  logOpenError?: string | null;
  getCapturedStderr?: () => string;
}): Promise<DaemonInfo> {
  const startedAt = Date.now();
  const initialBudgetMs = 10_000;
  const maxDownloadTotalMs = 300_000;
  const maxLaunchPhaseMs = 45_000;
  const maxConnectPhaseMs = 20_000;

  let deadline = startedAt + initialBudgetMs;
  let lastPhase: DaemonStartupPhase | null = null;
  let launchPhaseEnteredAt: number | null = null;
  let connectPhaseEnteredAt: number | null = null;
  let lastStatus: ReusableDaemonStatus | null = null;
  let printedProgress = false;

  let childExited = false;
  let childExitDetail = "";
  let childError: string | null = null;

  if (options.child) {
    options.child.once("error", (err) => {
      childError = err.message;
      childExited = true;
    });
    options.child.once("exit", (code, signal) => {
      childExited = true;
      childExitDetail = `code=${code ?? "null"}, signal=${signal ?? "null"}`;
    });
  }

  const emitProgress = (message: string) => {
    if (suppressProtocolWarnings) return;
    printedProgress = true;
    console.error(message);
  };

  while (Date.now() < deadline) {
    if (childExited) {
      // Allow a brief flush of stderr / daemon.log before reading diagnostics.
      await new Promise((r) => setTimeout(r, 100));
      const stderrTail = redactDaemonLogSecrets((options.getCapturedStderr?.() ?? "").trim());
      const logError = readRecentDaemonLogError(DAEMON_LOG);
      const reason =
        childError ||
        stderrTail ||
        logError ||
        options.logOpenError ||
        `daemon process exited prematurely (${childExitDetail || "unknown reason"})`;
      throw formatStartupFailure({ reason, logFile: DAEMON_LOG });
    }

    await new Promise((r) => setTimeout(r, 200));

    const info = (await readDaemonJson()) ?? options.initialInfo ?? null;
    if (!info) continue;

    try {
      const status = await httpJson<ReusableDaemonStatus>("GET", "/status", info, undefined, 2000);
      lastStatus = status;

      if (isReadyDaemonStatus(status)) {
        return info;
      }

      const phase = status.startupPhase;
      const failed = phase === "failed" || status.chrome?.state === "failed";
      if (failed) {
        const reason =
          status.lastError ||
          status.chrome?.lastError ||
          readRecentDaemonLogError(status.logFile ?? DAEMON_LOG) ||
          "Chrome startup failed";
        throw formatStartupFailure({
          reason,
          logFile: status.logFile ?? DAEMON_LOG,
          launchCommand: status.chrome?.launchCommand,
        });
      }

      if (phase && phase !== lastPhase) {
        lastPhase = phase;
        if (phase === "downloading") {
          emitProgress("bb-browser: Downloading Chrome for Testing...");
        } else if (phase === "launching") {
          launchPhaseEnteredAt = Date.now();
          emitProgress("bb-browser: Launching Chrome...");
        } else if (phase === "connecting") {
          connectPhaseEnteredAt = Date.now();
          if (printedProgress) {
            emitProgress("bb-browser: Connecting to Chrome...");
          }
        }
      }

      // Extend wait budget while the daemon is actively progressing through Phase 2.
      const now = Date.now();
      if (phase === "downloading") {
        deadline = Math.min(startedAt + maxDownloadTotalMs, Math.max(deadline, now + 30_000));
      } else if (phase === "launching") {
        const anchor = launchPhaseEnteredAt ?? startedAt;
        deadline = Math.min(anchor + maxLaunchPhaseMs, Math.max(deadline, now + 15_000));
      } else if (phase === "connecting") {
        const anchor = connectPhaseEnteredAt ?? startedAt;
        deadline = Math.min(anchor + maxConnectPhaseMs, Math.max(deadline, now + 10_000));
      }
    } catch (error) {
      if (error instanceof Error && error.message.startsWith("bb-browser: Daemon failed to start:")) {
        throw error;
      }
      // Daemon HTTP not ready yet
    }
  }

  const stderrTail = redactDaemonLogSecrets((options.getCapturedStderr?.() ?? "").trim());
  const logFile = lastStatus?.logFile ?? DAEMON_LOG;
  const logError = readRecentDaemonLogError(logFile);
  const reason =
    lastStatus?.lastError ||
    lastStatus?.chrome?.lastError ||
    stderrTail ||
    logError ||
    options.logOpenError ||
    (lastPhase
      ? `timed out while ${lastPhase} (waited ${Math.round((Date.now() - startedAt) / 1000)}s)`
      : `daemon did not become ready within ${Math.round((Date.now() - startedAt) / 1000)}s`);

  throw formatStartupFailure({
    reason,
    logFile,
    launchCommand: lastStatus?.chrome?.launchCommand,
  });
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
  info: Pick<DaemonInfo, "cdpPort" | "cdpWsUrl" | "cdpHost"> | null,
  cdp: CdpEndpoint,
): boolean {
  if (!info) return false;
  return (
    info.cdpPort !== cdp.port ||
    info.cdpWsUrl !== cdp.browserWebSocketUrl ||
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

/**
 * Ensure the daemon is running and ready to accept commands.
 * - Reads ~/.bb-browser/daemon.json for pid, host, port, token
 * - Checks if pid is alive via signal 0
 * - If pid dead, deletes stale daemon.json and spawns new daemon
 * - Checks health via GET /status
 * - If not running, spawns daemon process (detached) and waits for health
 */
export async function ensureDaemon(): Promise<void> {
  if (daemonReady && cachedInfo) {
    const warmInfo = cachedInfo;
    // Quick re-check: is it still alive and CDP connected?
    let status: ReusableDaemonStatus | null = null;
    try {
      status = await httpJson<ReusableDaemonStatus>("GET", "/status", warmInfo, undefined, 2000);
    } catch {}

    if (status && isReusableDaemonStatus(status)) {
      if (isDaemonVersionMatch(status)) {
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

  // Probe only explicit remote endpoints and already-running local CDP endpoints.
  // Never abort here when no system browser exists locally — the daemon owns
  // local browser provisioning (including Chrome for Testing auto-download).
  const cdpInfo = await discoverCdpPort({ launchBrowser: async () => null });

  // If existing daemon has wrong CDP endpoint, stop it and respawn.
  const cdpEndpointMoved = cdpInfo ? hasCdpEndpointMoved(info, cdpInfo) : false;
  if (cdpEndpointMoved) {
    await stopExistingDaemon(info?.pid);
    info = null;
    // Fall through to spawn new daemon
  }

  // If existing daemon is alive and healthy (or actively initializing), reuse it
  if (info) {
    const activeInfo = info;
    try {
      const status = await httpJson<ReusableDaemonStatus>("GET", "/status", activeInfo, undefined, 2000);
      if (isInitializingDaemonStatus(status)) {
        if (isDaemonVersionMatch(status)) {
          const readyInfo = await waitForDaemonReady({ initialInfo: activeInfo });
          cachedInfo = readyInfo;
          daemonReady = true;
          return;
        }
        warnIfDaemonVersionMismatch(status);
        await stopExistingDaemon(activeInfo.pid);
        info = null;
      } else if (isReusableDaemonStatus(status)) {
        if (isDaemonVersionMatch(status)) {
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
    } catch {
      // Daemon process exists but HTTP not responding — stop and respawn
      await stopExistingDaemon(activeInfo.pid);
      info = null;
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

  const daemonPath = getDaemonPath();
  const daemonArgs = [daemonPath];
  if (cdpInfo) {
    daemonArgs.push("--cdp-host", cdpInfo.host, "--cdp-port", String(cdpInfo.port));
    if (cdpInfo.browserWebSocketUrl) {
      daemonArgs.push("--cdp-ws-url", cdpInfo.browserWebSocketUrl);
    }
  } else {
    const explicitPort = readExplicitPortArg();
    if (explicitPort) {
      daemonArgs.push("--cdp-port", String(explicitPort));
    }
  }

  // Forward --hub flags from environment variables
  const hubUrl = process.env.BB_BROWSER_HUB_URL || process.env.PINIX_HUB_URL;
  const hubToken = process.env.BB_BROWSER_HUB_TOKEN || process.env.PINIX_HUB_TOKEN || process.env.PINIX_TOKEN;
  if (hubUrl) {
    daemonArgs.push("--hub", hubUrl);
    if (hubToken) daemonArgs.push("--hub-token", hubToken);
  }

  const logTarget = openBoundedDaemonLog(DAEMON_LOG);
  let logOpenError: string | null = null;
  let capturedStderr = "";
  let child: ChildProcess;

  if ("fd" in logTarget) {
    try {
      child = spawn(process.execPath, daemonArgs, {
        detached: true,
        stdio: ["ignore", "ignore", logTarget.fd],
        windowsHide: true,
      });
    } finally {
      try {
        closeSync(logTarget.fd);
      } catch {}
    }
  } else {
    logOpenError = logTarget.error;
    child = spawn(process.execPath, daemonArgs, {
      detached: true,
      stdio: ["ignore", "ignore", "pipe"],
      windowsHide: true,
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      capturedStderr = (capturedStderr + chunk.toString("utf8")).slice(-4096);
    });
  }

  const readyInfoPromise = waitForDaemonReady({
    child,
    logOpenError,
    getCapturedStderr: () => capturedStderr,
  });
  child.unref();

  const readyInfo = await readyInfoPromise;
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
    throw new Error("No daemon.json found. Is the daemon running?");
  }
  return httpJson<Response>("POST", "/command", cachedInfo, request, timeoutMs);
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
 * Check if daemon is running by querying GET /status.
 */
export async function isDaemonRunning(): Promise<boolean> {
  const info = cachedInfo ?? (await readDaemonJson());
  if (!info) return false;
  try {
    const status = await httpJson<{ running?: boolean }>("GET", "/status", info, undefined, 2000);
    return status.running === true;
  } catch {
    return false;
  }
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
 * Legacy alias for backward compatibility.
 * Commands that import ensureDaemonRunning will continue to work.
 */
export const ensureDaemonRunning = ensureDaemon;
