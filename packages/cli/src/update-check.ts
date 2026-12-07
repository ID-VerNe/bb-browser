/**
 * Update awareness for the globally installed CLI (#38).
 *
 * Publishing is already automatic; this module only tells a user that the
 * registry has a newer build. It never installs anything: global install
 * permissions, npm/pnpm layout and supply-chain consent all belong to the
 * user.
 */

import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";

const REGISTRY_URL = "https://registry.npmjs.org/@id-verne%2Fbb-browser";
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 1500;
const VERSION_RE = /^\d+\.\d+\.\d+$/;

interface CachedUpdate {
  checkedAt: number;
  /** null means the last refresh failed — it still starts the 24h window. */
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
  /** Warning goes to stderr and only when a human is attached. */
  isTTY?: boolean;
  /** --json / --jq output must stay byte-for-byte machine readable. */
  json?: boolean;
  warn?: (message: string) => void;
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

/**
 * Warn once a day at most. A stale entry is refreshed in the background and
 * only reported on the next invocation — the network never blocks a command.
 */
export function checkForUpdate(options: CheckForUpdateOptions): void {
  const {
    currentVersion,
    isTTY = false,
    json = false,
    now = Date.now,
    warn = (message) => console.error(message),
  } = options;
  if (!isTTY || json) return;

  const cachePath = options.cachePath ?? join(homedir(), ".bb-browser", "update-check.json");
  const fetchLatest = options.fetchLatest ?? fetchLatestVersion;
  const cached = readCache(cachePath);
  const age = cached ? now() - cached.checkedAt : Number.POSITIVE_INFINITY;

  // A cache timestamp in the future (clock skew or another writer) means
  // "already checked recently" from this process's point of view. Refreshing
  // it here would be rejected by the write guard and repeated on every
  // command until the clock catches up, so just leave it alone.
  if (cached && age < 0) return;

  if (cached && age < CACHE_TTL_MS) {
    if (cached.latest && compareVersions(currentVersion, cached.latest) < 0) {
      warn(
        `bb-browser ${cached.latest} 可用（当前 ${currentVersion}）。` +
        "升级：npm install -g @id-verne/bb-browser",
      );
    }
    return;
  }

  // Record the attempt either way. Without this, an offline registry would
  // be retried on every invocation instead of once a day.
  void Promise.resolve()
    .then(fetchLatest)
    .then((latest) => writeCache(cachePath, { checkedAt: now(), latest }))
    .catch(() => writeCache(cachePath, { checkedAt: now(), latest: null }));
}

/** Map CLI flags to the check's gates; kept separate so the wiring is testable. */
export function updateCheckFlags(
  flags: { json?: boolean },
  stderrIsTTY: boolean | undefined,
): { json: boolean; isTTY: boolean } {
  return { json: flags.json === true, isTTY: stderrIsTTY === true };
}
