/**
 * Background self-update for npm-global installs.
 *
 * When the CLI detects a newer published version it spawns a detached worker
 * (`<cli> __auto-update <version> <npmPrefix>`) that runs `npm install -g`
 * against the same global prefix. The foreground command is never blocked and
 * never waits for npm; failures are throttled by a state file so offline or
 * permission-denied machines are not retried on every invocation.
 *
 * Only genuine npm-global installs are updated:
 *   - package root must live at `<prefix>/node_modules/@id-verne/bb-browser`
 *   - the path must not be a symlink (npm link / pnpm / yarn global are skipped)
 *   - `<prefix>/bb-browser(.cmd)` must exist, which rules out project-local
 *     `node_modules` copies.
 * Dev/source checkouts and linked installs fall back to the manual upgrade hint.
 */

import { spawn, spawnSync } from "node:child_process";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { compareVersions } from "./update-check.js";
import { stopDaemon } from "./daemon-manager.js";

export const AUTO_UPDATE_COMMAND = "__auto-update";
export const UPDATE_PACKAGE_NAME = "@id-verne/bb-browser";

const VERSION_RE = /^\d+\.\d+\.\d+$/;
const RETRY_MS = 24 * 60 * 60 * 1000;
const LOCK_STALE_MS = 10 * 60 * 1000;
const INSTALL_TIMEOUT_MS = 3 * 60 * 1000;
const STARTED_STALE_MS = INSTALL_TIMEOUT_MS + LOCK_STALE_MS;

export interface InstallResult {
  status: number | null;
  output: string;
  signal?: string | null;
  errorCode?: string;
  timedOut?: boolean;
  durationMs?: number;
  /** Command that was launched (for diagnostics). */
  command?: string;
  /** Present when a silent early failure was retried. */
  attempts?: InstallResult[];
}

export interface NpmGlobalInstall {
  kind: "npm-global";
  packageRoot: string;
  npmPrefix: string;
}

export interface OtherInstall {
  kind: "linked" | "source" | "local" | "other" | "unknown";
  packageRoot: string;
  npmPrefix?: string;
}

export type InstallInfo = NpmGlobalInstall | OtherInstall;

export interface AutoUpdateState {
  attemptedAt: number;
  version: string;
  status: "started" | "success" | "failed";
  finishedAt?: number;
  message?: string;
}

function samePath(a: string, b: string, platform: NodeJS.Platform): boolean {
  return platform === "win32"
    ? a.toLowerCase() === b.toLowerCase()
    : a === b;
}

/** Package root of the running CLI (the `dist/` directory's parent). */
export function currentPackageRoot(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), "..");
}

export interface DetectInstallOptions {
  platform?: NodeJS.Platform;
  realpath?: (path: string) => string;
  exists?: (path: string) => boolean;
}

/**
 * Classify how this CLI is installed. Only a real npm-global install is safe
 * to replace through `npm install -g --prefix <npmPrefix>`.
 *
 * Layouts recognised:
 *   Windows: `<prefix>\node_modules\@id-verne\bb-browser`, shim `<prefix>\bb-browser{.cmd,.exe}`
 *   POSIX:   `<prefix>/lib/node_modules/@id-verne/bb-browser`, shim `<prefix>/bin/bb-browser`
 */
export function detectNpmGlobalInstall(
  packageRoot: string = currentPackageRoot(),
  options: DetectInstallOptions = {},
): InstallInfo {
  const platform = options.platform ?? process.platform;
  const exists = options.exists ?? existsSync;
  const realpath = options.realpath ?? realpathSync;
  const native = platform === process.platform;
  const normalizedRoot = native
    ? resolve(packageRoot)
    : platform === "win32"
      ? packageRoot.replace(/\\+$/, "")
      : packageRoot.replace(/\/+$/, "");

  let realRoot: string;
  try {
    realRoot = realpath(normalizedRoot);
  } catch {
    return { kind: "unknown", packageRoot: normalizedRoot };
  }
  if (!samePath(realRoot, normalizedRoot, platform)) {
    return { kind: "linked", packageRoot: normalizedRoot };
  }

  const marker = platform === "win32" ? "\\node_modules\\" : "/node_modules/";
  const markerIndex = normalizedRoot.lastIndexOf(marker);
  if (markerIndex < 0) {
    return { kind: "source", packageRoot: normalizedRoot };
  }

  const suffix = normalizedRoot
    .slice(markerIndex + marker.length)
    .replace(/\\/g, "/");
  if (suffix !== "@id-verne/bb-browser" && suffix !== "bb-browser") {
    return { kind: "other", packageRoot: normalizedRoot };
  }

  const base = normalizedRoot.slice(0, markerIndex);
  if (!base) return { kind: "other", packageRoot: normalizedRoot };

  let npmPrefix: string;
  let shimPaths: string[];
  if (platform === "win32") {
    // A drive root (`C:`) needs its trailing separator or path joins become
    // drive-relative.
    npmPrefix = /^[A-Za-z]:$/.test(base) ? `${base}\\` : base;
    const prefixWithSep = npmPrefix.endsWith("\\") ? npmPrefix : `${npmPrefix}\\`;
    shimPaths = ["bb-browser", "bb-browser.cmd", "bb-browser.exe"].map(
      (name) => `${prefixWithSep}${name}`,
    );
  } else {
    // Standard POSIX global layout: <prefix>/lib/node_modules and
    // <prefix>/bin/<bin>. A bare `<project>/node_modules` is not global.
    if (base !== "/lib" && !base.endsWith("/lib")) {
      return { kind: "local", packageRoot: normalizedRoot };
    }
    npmPrefix = base === "/lib" ? "/" : base.slice(0, -4);
    if (!npmPrefix) return { kind: "other", packageRoot: normalizedRoot };
    shimPaths = [
      npmPrefix.endsWith("/")
        ? `${npmPrefix}bin/bb-browser`
        : `${npmPrefix}/bin/bb-browser`,
    ];
  }

  if (!shimPaths.some((shim) => exists(shim))) {
    return { kind: "local", packageRoot: normalizedRoot, npmPrefix };
  }

  return { kind: "npm-global", packageRoot: normalizedRoot, npmPrefix };
}

export function isAutoUpdateDisabled(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const raw = env.BB_BROWSER_NO_AUTO_UPDATE;
  if (raw && !["0", "false", "no", "off"].includes(raw.trim().toLowerCase())) {
    return true;
  }
  // CI runners should not mutate a global npm prefix mid-job.
  return Boolean(env.CI && env.CI.trim().toLowerCase() !== "false");
}

function defaultStatePath(): string {
  return join(homedir(), ".bb-browser", "auto-update.json");
}

function defaultLockPath(): string {
  return join(homedir(), ".bb-browser", "auto-update.lock");
}

function defaultLogPath(): string {
  return join(homedir(), ".bb-browser", "auto-update.log");
}

function readState(statePath: string): AutoUpdateState | null {
  try {
    const parsed = JSON.parse(readFileSync(statePath, "utf8")) as Partial<AutoUpdateState>;
    if (
      !parsed ||
      typeof parsed.attemptedAt !== "number" ||
      !Number.isFinite(parsed.attemptedAt) ||
      typeof parsed.version !== "string" ||
      !VERSION_RE.test(parsed.version) ||
      !(
        parsed.status === "started" ||
        parsed.status === "success" ||
        parsed.status === "failed"
      )
    ) {
      return null;
    }
    return {
      attemptedAt: parsed.attemptedAt,
      version: parsed.version,
      status: parsed.status,
      ...(typeof parsed.finishedAt === "number" && Number.isFinite(parsed.finishedAt)
        ? { finishedAt: parsed.finishedAt }
        : {}),
      ...(typeof parsed.message === "string" ? { message: parsed.message } : {}),
    };
  } catch {
    return null;
  }
}

function writeState(statePath: string, state: AutoUpdateState): void {
  const tmp = `${statePath}.${process.pid}.tmp`;
  try {
    mkdirSync(dirname(statePath), { recursive: true });
    writeFileSync(tmp, JSON.stringify(state), "utf8");
    renameSync(tmp, statePath);
  } catch {
    // A read-only home must not break the command.
  } finally {
    try { unlinkSync(tmp); } catch {}
  }
}

function appendLog(logPath: string, line: string): void {
  try {
    mkdirSync(dirname(logPath), { recursive: true });
    const existing = existsSync(logPath) ? readFileSync(logPath, "utf8") : "";
    // Keep the log bounded; only the tail is useful for diagnosing failures.
    const next = `${existing}${line}\n`;
    writeFileSync(logPath, next.length > 16_000 ? next.slice(-16_000) : next, "utf8");
  } catch {
    // Logging is best-effort.
  }
}

function truncateTail(text: string, max: number): string {
  return text.length > max ? `…${text.slice(text.length - max)}` : text;
}

function releaseLock(lockPath: string): void {
  try { unlinkSync(lockPath); } catch {}
}

function acquireLock(lockPath: string, now: number): "acquired" | "busy" | "error" {
  try {
    mkdirSync(dirname(lockPath), { recursive: true });
  } catch {
    return "error";
  }

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(lockPath, "wx");
      try {
        writeFileSync(fd, JSON.stringify({ pid: process.pid, at: now }), "utf8");
      } finally {
        closeSync(fd);
      }
      return "acquired";
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") return "error";
      try {
        const stat = statSync(lockPath);
        if (now - stat.mtimeMs > LOCK_STALE_MS) {
          unlinkSync(lockPath);
          continue;
        }
      } catch {
        // Lock vanished or is unreadable; report busy and let the next command retry.
      }
      return "busy";
    }
  }
  return "busy";
}

function spawnUpdateWorker(version: string, install: NpmGlobalInstall): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  const child = spawn(
    process.execPath,
    [entry, AUTO_UPDATE_COMMAND, version, install.npmPrefix],
    {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    },
  );
  child.on("error", () => {});
  if (!child.pid) return false;
  child.unref();
  return true;
}

export interface MaybeAutoUpdateOptions {
  currentVersion: string;
  latest: string;
  now?: () => number;
  statePath?: string;
  lockPath?: string;
  retryMs?: number;
  detectInstall?: () => InstallInfo;
  spawnWorker?: (version: string, install: NpmGlobalInstall) => boolean;
}

/**
 * Schedule a background update if `latest` is newer and this is a global npm
 * install. Returns true when the update is handled (scheduled, already tried,
 * or another process holds the lock) so the caller suppresses the manual hint.
 */
export function maybeAutoUpdate(options: MaybeAutoUpdateOptions): boolean {
  const { currentVersion, latest } = options;
  if (!VERSION_RE.test(currentVersion) || !VERSION_RE.test(latest)) return false;
  if (compareVersions(currentVersion, latest) >= 0) return false;

  const install = (options.detectInstall ?? detectNpmGlobalInstall)();
  if (install.kind !== "npm-global") return false;

  const now = (options.now ?? Date.now)();
  const statePath = options.statePath ?? defaultStatePath();
  const lockPath = options.lockPath ?? defaultLockPath();
  const retryMs = options.retryMs ?? RETRY_MS;

  const state = readState(statePath);
  if (state && state.version === latest) {
    // A future timestamp means clock skew; treat it like a recent attempt so
    // every command does not try to spawn npm again.
    if (state.attemptedAt > now) return true;
    const elapsed = now - state.attemptedAt;
    if (elapsed < retryMs) {
      // A failed attempt falls back to the manual hint until cooldown ends.
      if (state.status === "failed") return false;
      // Success or an in-flight attempt (younger than install timeout + lock
      // stale) is handled. An older `started` means the worker died before
      // recording an outcome: fall through and retry.
      if (state.status === "success" || elapsed < STARTED_STALE_MS) return true;
    }
  }

  const lock = acquireLock(lockPath, now);
  if (lock === "busy") return true;
  if (lock === "error") return false;

  writeState(statePath, { attemptedAt: now, version: latest, status: "started" });

  let started = false;
  try {
    started = (options.spawnWorker ?? spawnUpdateWorker)(latest, install) === true;
  } catch {
    started = false;
  }

  if (!started) {
    try { unlinkSync(statePath); } catch {}
    releaseLock(lockPath);
    return false;
  }
  return true;
}

export function buildNpmInstallArgs(version: string, npmPrefix: string): string[] {
  return [
    "install",
    "-g",
    "--prefix",
    npmPrefix,
    `${UPDATE_PACKAGE_NAME}@${version}`,
    "--no-audit",
    "--no-fund",
    "--loglevel=error",
  ];
}

export interface NpmCommand {
  command: string;
  prefixArgs: string[];
}

/**
 * Locate npm's CLI script next to the running node executable. We never invoke
 * `npm.cmd` through a shell: an untrusted prefix path with spaces or shell
 * metacharacters would break quoting.
 */
export function resolveNpmCommand(
  nodeDir: string = dirname(process.execPath),
  exists: (path: string) => boolean = existsSync,
): NpmCommand | null {
  const candidates = [
    join(nodeDir, "node_modules", "npm", "bin", "npm-cli.js"),
    join(nodeDir, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"),
  ];
  for (const candidate of candidates) {
    if (exists(candidate)) {
      return { command: process.execPath, prefixArgs: [candidate] };
    }
  }
  return null;
}

/** A failure shorter than this with no output means npm never really started. */
export const SILENT_RETRY_WINDOW_MS = 2000;
const SILENT_RETRY_DELAY_MS = 300;

/**
 * Turn an install failure into a non-empty diagnostic. An empty `message` in
 * `auto-update.json` leaves users (and us) with nothing to debug, so exit code,
 * signal, timeout and spawn error code are always surfaced.
 */
export function describeInstallFailure(result: InstallResult): string {
  if (result.attempts && result.attempts.length > 0) {
    return result.attempts
      .map(
        (attempt, index) =>
          `attempt ${index + 1}/${result.attempts!.length}: ${describeInstallFailure(attempt)}`,
      )
      .join("\n");
  }

  const parts: string[] = [];
  if (result.timedOut) {
    parts.push(
      `timed out after ${result.durationMs ?? INSTALL_TIMEOUT_MS}ms`,
    );
  } else if (result.status !== null) {
    parts.push(`exited with code ${result.status}`);
    if (result.signal) parts.push(`(signal ${result.signal})`);
  } else if (result.signal) {
    parts.push(`killed by signal ${result.signal}`);
  } else {
    parts.push("failed to run");
  }
  if (!result.timedOut && typeof result.durationMs === "number") {
    parts.push(`after ${result.durationMs}ms`);
  }
  if (result.errorCode && !result.timedOut) {
    parts.push(`(${result.errorCode})`);
  }

  let text = `npm install ${parts.join(" ")}`;
  if (result.command) text += `\ncommand: ${result.command}`;
  const output = result.output.trim();
  text += `\n${output || "(npm produced no output)"}`;
  return text;
}

/**
 * Only silent early failures are retried: npm printed nothing and exited in
 * under SILENT_RETRY_WINDOW_MS. Anything that produced output or ran longer
 * may have mutated the prefix, so it is reported as-is.
 */
export function isRetryableSilentFailure(result: InstallResult): boolean {
  if (result.status === 0) return false;
  if (result.timedOut) return false;
  if (result.output.trim()) return false;
  return (
    typeof result.durationMs === "number" &&
    result.durationMs < SILENT_RETRY_WINDOW_MS
  );
}

function defaultSleep(ms: number): void {
  const cell = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(cell, 0, 0, ms);
}

export function runInstallWithRetry(
  runOnce: () => InstallResult,
  options: { sleep?: (ms: number) => void; retryDelayMs?: number } = {},
): InstallResult {
  const first = runOnce();
  if (!isRetryableSilentFailure(first)) return first;
  (options.sleep ?? defaultSleep)(options.retryDelayMs ?? SILENT_RETRY_DELAY_MS);
  const second = runOnce();
  if (second.status === 0) return second;
  return { ...second, attempts: [first, second] };
}

function defaultRunInstall(
  version: string,
  npmPrefix: string,
): InstallResult {
  const npm = resolveNpmCommand();
  if (!npm) {
    return {
      status: 1,
      output: "cannot locate npm-cli.js next to the node executable",
    };
  }
  const command = [npm.command, ...npm.prefixArgs].join(" ");
  return runInstallWithRetry(() => {
    const startedAt = Date.now();
    const result = spawnSync(
      npm.command,
      [...npm.prefixArgs, ...buildNpmInstallArgs(version, npmPrefix)],
      {
        encoding: "utf8",
        timeout: INSTALL_TIMEOUT_MS,
        killSignal: "SIGTERM",
        maxBuffer: 4 * 1024 * 1024,
        windowsHide: true,
        env: {
          ...process.env,
          NO_UPDATE_NOTIFIER: "1",
          npm_config_update_notifier: "false",
          npm_config_fund: "false",
          npm_config_audit: "false",
        },
      },
    );
    const output = [
      result.stdout,
      result.stderr,
      result.error ? String(result.error) : "",
    ]
      .filter((part): part is string => Boolean(part && part.trim()))
      .join("\n");
    const errorCode = (result.error as NodeJS.ErrnoException | undefined)?.code;
    const timedOut = errorCode === "ETIMEDOUT";
    return {
      status: timedOut ? null : result.error ? 1 : result.status,
      signal: result.signal,
      output,
      durationMs: Date.now() - startedAt,
      command,
      ...(errorCode ? { errorCode } : {}),
      ...(timedOut ? { timedOut: true } : {}),
    };
  });
}

export interface RunAutoUpdateWorkerOptions {
  version: string;
  npmPrefix: string;
  statePath?: string;
  lockPath?: string;
  logPath?: string;
  now?: () => number;
  runInstall?: (version: string, npmPrefix: string) => InstallResult;
  /** Best-effort daemon stop after a successful install (test seam). */
  stopDaemon?: () => Promise<unknown>;
}

/**
 * Worker entry point; runs `npm install -g`, records the outcome and, on
 * success, stops any running daemon so the next command spawns the freshly
 * installed build instead of keeping old code in memory (#194).
 */
export async function runAutoUpdateWorker(
  options: RunAutoUpdateWorkerOptions,
): Promise<boolean> {
  const statePath = options.statePath ?? defaultStatePath();
  const lockPath = options.lockPath ?? defaultLockPath();
  const logPath = options.logPath ?? defaultLogPath();
  const now = options.now ?? Date.now;
  const { version, npmPrefix } = options;

  let ok = false;
  try {
    let result: InstallResult;
    let validationError = false;
    if (!VERSION_RE.test(version) || !npmPrefix) {
      result = { status: 1, output: "invalid auto-update arguments" };
      validationError = true;
    } else {
      try {
        result = (
          options.runInstall ?? defaultRunInstall
        )(version, npmPrefix);
      } catch (error) {
        result = {
          status: 1,
          output: error instanceof Error ? error.message : String(error),
        };
      }
    }

    ok = result.status === 0;
    const detail = validationError
      ? result.output
      : describeInstallFailure(result);
    const finishedAt = now();
    const previous = readState(statePath);
    const attemptedAt =
      previous && previous.version === version && previous.status === "started"
        ? previous.attemptedAt
        : finishedAt;
    writeState(statePath, {
      attemptedAt,
      version,
      status: ok ? "success" : "failed",
      finishedAt,
      ...(ok ? {} : { message: truncateTail(detail, 2000) }),
    });
    appendLog(
      logPath,
      `[${new Date(finishedAt).toISOString()}] auto-update ${version}: ${ok ? "success" : "failed"}` +
        (ok ? "" : `\n${truncateTail(detail, 4000)}`),
    );
    if (ok) {
      try {
        await (options.stopDaemon ?? stopDaemon)();
      } catch {
        // Best effort: the CLI also replaces version-mismatched daemons on use.
      }
    }
  } finally {
    releaseLock(lockPath);
  }
  return ok;
}
