/**
 * Update awareness for the globally installed CLI (#38).
 *
 * Publishing is already automatic; this module tells a user that the registry
 * has a newer build and, when the caller supplies `onNewer`, triggers the
 * background self-update (see auto-update.ts) for npm-global installs. The
 * registry check itself is cached for the configured update interval (6h by
 * default, see settings.ts) and never blocks a command: TTY invocations
 * refresh in-process after the command starts, while --json / non-TTY
 * invocations spawn a detached refresh worker.
 */

import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import { DEFAULT_UPDATE_INTERVAL_MS } from "./settings.js";

const REGISTRY_URL = "https://registry.npmjs.org/@id-verne%2Fbb-browser";
const FETCH_TIMEOUT_MS = 1500;
const VERSION_RE = /^\d+\.\d+\.\d+$/;
export const UPDATE_CHECK_COMMAND = "__update-check";

function defaultCachePath(): string {
  return join(homedir(), ".bb-browser", "update-check.json");
}

interface CachedUpdate {
  checkedAt: number;
  /** null means the last refresh failed — it still starts the full window. */
  latest: string | null;
}

export interface CheckForUpdateOptions {
  currentVersion: string;
  /** Defaults to ~/.bb-browser/update-check.json. */
  cachePath?: string;
  /** Injectable clock so TTL tests do not sleep. */
  now?: () => number;
  /** Injectable registry read so tests never touch the network. */
  fetchLatest?: () => Promise<string | null>;
  /**
   * Cache window in ms. Defaults to 6h; the CLI passes the resolved
   * `update-interval` setting (env > config.json > default).
   */
  intervalMs?: number;
  /** Warning goes to stderr and only when a human is attached. */
  isTTY?: boolean;
  /** --json / --jq output must stay byte-for-byte machine readable. */
  json?: boolean;
  warn?: (message: string) => void;
  /**
   * Called when the registry has a newer version. Returning true means the
   * caller took care of it (e.g. scheduled a background auto-update), which
   * suppresses the manual upgrade hint. Runs even under --json / non-TTY so
   * agent-driven invocations still update; it must never write to stdout.
   */
  onNewer?: (latest: string) => boolean;
  /** Injectable detached-worker launcher; defaults to re-spawning this CLI. */
  spawnRefresh?: () => boolean;
}

/** Compare timestamp versions field by field. Invalid input means "unknown" (0). */
export function compareVersions(current: string, latest: string): number {
  if (!VERSION_RE.test(current) || !VERSION_RE.test(latest)) return 0;
  const a = current.split(".").map(Number);
  const b = latest.split(".").map(Number);
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return a[i] > b[i] ? 1 : -1;
  }
  return 0;
}

/** Extract a usable version from npm's abbreviated packument. */
export function parseLatestVersion(payload: unknown): string | null {
  if (!payload || typeof payload !== "object") return null;
  const tags = (payload as { "dist-tags"?: unknown })["dist-tags"];
  if (!tags || typeof tags !== "object") return null;
  const latest = (tags as Record<string, unknown>).latest;
  return typeof latest === "string" && VERSION_RE.test(latest) ? latest : null;
}

/**
 * Read only `dist-tags.latest` from the registry, with a hard 1.5s ceiling.
 * The timer is cleared and unref'd: a background refresh must never keep the
 * CLI process alive after its command has finished.
 */
export async function fetchLatestVersion(): Promise<string | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  timer.unref();
  try {
    const response = await fetch(REGISTRY_URL, {
      signal: controller.signal,
      headers: { accept: "application/vnd.npm.install-v1+json" },
    });
    if (!response.ok) return null;
    return parseLatestVersion(await response.json());
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function readCache(cachePath: string): CachedUpdate | null {
  try {
    const parsed = JSON.parse(readFileSync(cachePath, "utf8")) as Partial<CachedUpdate>;
    if (
      !parsed ||
      typeof parsed.checkedAt !== "number" ||
      !Number.isFinite(parsed.checkedAt) ||
      !("latest" in parsed) ||
      !(parsed.latest === null ||
        (typeof parsed.latest === "string" && VERSION_RE.test(parsed.latest)))
    ) {
      return null;
    }
    return { checkedAt: parsed.checkedAt, latest: parsed.latest };
  } catch {
    return null;
  }
}

function writeCache(cachePath: string, value: CachedUpdate): void {
  // A concurrent CLI may have refreshed more recently; never move the
  // checkedAt timestamp backwards.
  const existing = readCache(cachePath);
  if (existing && existing.checkedAt > value.checkedAt) return;

  const tmp = `${cachePath}.${process.pid}.tmp`;
  try {
    mkdirSync(dirname(cachePath), { recursive: true });
    writeFileSync(tmp, JSON.stringify(value), "utf8");
    renameSync(tmp, cachePath);
  } catch {
    // A read-only home must not break the command.
  } finally {
    try { unlinkSync(tmp); } catch {}
  }
}

function spawnRefreshWorker(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    const child = spawn(process.execPath, [entry, UPDATE_CHECK_COMMAND], {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    });
    child.on("error", () => {});
    if (!child.pid) return false;
    child.unref();
    return true;
  } catch {
    return false;
  }
}

export interface RunUpdateCheckWorkerOptions {
  cachePath?: string;
  now?: () => number;
  fetchLatest?: () => Promise<string | null>;
}

/** Detached worker for --json / non-TTY invocations: refresh the cache only. */
export async function runUpdateCheckWorker(
  options: RunUpdateCheckWorkerOptions = {},
): Promise<void> {
  const cachePath = options.cachePath ?? defaultCachePath();
  let latest: string | null = null;
  try {
    latest = await (options.fetchLatest ?? fetchLatestVersion)();
  } catch {
    latest = null;
  }
  writeCache(cachePath, { checkedAt: (options.now ?? Date.now)(), latest });
}

/**
 * Warn once per update interval at most (6h by default). A stale entry is
 * refreshed in the background and only reported on the next invocation — the
 * network never blocks a command.
 */
export function checkForUpdate(options: CheckForUpdateOptions): void {
  const {
    currentVersion,
    isTTY = false,
    json = false,
    now = Date.now,
    warn = (message) => console.error(message),
  } = options;
  // Output gates apply to the hint only. The registry refresh and auto-update
  // trigger must still run for --json / non-TTY (the common agent path).
  const canPrint = isTTY && !json;

  const cachePath = options.cachePath ?? defaultCachePath();
  const fetchLatest = options.fetchLatest ?? fetchLatestVersion;
  const intervalMs = options.intervalMs ?? DEFAULT_UPDATE_INTERVAL_MS;
  const cached = readCache(cachePath);
  const age = cached ? now() - cached.checkedAt : Number.POSITIVE_INFINITY;

  // A cache timestamp in the future (clock skew or another writer) means
  // "already checked recently" from this process's point of view. Refreshing
  // it here would be rejected by the write guard and repeated on every
  // command until the clock catches up, so just leave it alone.
  if (cached && age < 0) return;

  if (cached && age < intervalMs) {
    if (cached.latest && compareVersions(currentVersion, cached.latest) < 0) {
      notifyNewer(cached.latest);
    }
    return;
  }

  if (!isTTY || json) {
    // No TTY / machine-readable output: never keep the command alive for the
    // registry. A detached worker refreshes the cache; the next invocation
    // sees the fresh version and triggers the background update.
    if (options.onNewer) {
      (options.spawnRefresh ?? spawnRefreshWorker)();
    }
    return;
  }

  // Record the attempt either way. Without this, an offline registry would
  // be retried on every invocation instead of once per interval.
  void Promise.resolve()
    .then(fetchLatest)
    .then((latest) => {
      writeCache(cachePath, { checkedAt: now(), latest });
      // Stale refreshes only trigger the auto-update; the visible hint waits
      // for the next invocation (the current command's output may be done).
      if (latest && compareVersions(currentVersion, latest) < 0) {
        try { options.onNewer?.(latest); } catch {}
      }
    })
    .catch(() => writeCache(cachePath, { checkedAt: now(), latest: null }));

  function notifyNewer(latest: string): void {
    let handled = false;
    try {
      handled = options.onNewer?.(latest) === true;
    } catch {
      handled = false;
    }
    if (handled || !canPrint) return;
    warn(
      `bb-browser ${latest} 可用（当前 ${currentVersion}）。` +
      "升级：npm install -g @id-verne/bb-browser",
    );
  }
}

/** Map CLI flags to the check's gates; kept separate so the wiring is testable. */
export function updateCheckFlags(
  flags: { json?: boolean },
  stderrIsTTY: boolean | undefined,
): { json: boolean; isTTY: boolean } {
  return { json: flags.json === true, isTTY: stderrIsTTY === true };
}
