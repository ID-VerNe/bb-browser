/**
 * Site adapter execution — loads and runs site adapters directly in the daemon.
 *
 * Ported from cli/src/commands/site.ts. The daemon has direct access to
 * CdpConnection and TabStateManager, so no HTTP round-trips are needed
 * for tab_list/tab_new/eval.
 */

import { stat as statCallback, type Stats } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  SITE_SCAN_CONCURRENCY,
  buildSiteAdapterScript,
  isValidDirectSiteName,
  mapWithConcurrency,
  parseSiteMeta,
  resolveDirectSitePath,
  resolveSiteCatalogDirs,
  unwrapPinixSiteResult,
  type SiteCatalogDirs,
  type SiteMeta,
} from "@bb-browser/shared";
import type { CdpConnection, CdpTargetInfo } from "./cdp-connection.js";
import {
  assertDomainAllowed,
  assertNavigableUrl,
  assertRemoteUrlPublic,
  wrapWithContentBoundary,
  type AddressResolver,
  type InvokeSource,
} from "./security.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type { SiteMeta };

export interface SiteRunResult {
  tab?: string;
  result: unknown;
}

export interface ExecuteSiteAdapterOptions {
  /** Override the scanned catalog (tests). */
  sites?: SiteMeta[];
  /** Override the page-ready budget (tests). */
  readyTimeoutMs?: number;
  /** Override the page-ready poll interval (tests). */
  pollMs?: number;
  /** Preserve raw __pinix_site_result carrier instead of unwrapping `data`. */
  rawEnvelope?: boolean;
  /** Optional isolated named session scope. */
  sessionName?: string;
  /** Invocation source (`cli` local trusted vs `hub` remote untrusted). */
  source?: InvokeSource;
  /** Effective `--allowed-domains` allowlist. */
  allowedDomains?: readonly string[];
  /** Optional DNS resolver override for remote SSRF checks (tests). */
  resolveAddresses?: AddressResolver;
  /** Optional per-process nonce for `--content-boundaries` wrapping. */
  contentBoundaryNonce?: string;
}

// ---------------------------------------------------------------------------
// Page readiness
// ---------------------------------------------------------------------------

const SITE_READY_TIMEOUT_MS = 15_000;
const SITE_READY_POLL_MS = 200;
/** Max time spent waiting on an existing matching tab before trying the next one. */
const SITE_REUSE_READY_GRACE_MS = 1_000;
const SITE_PAGE_PROBE_EXPRESSION =
  "({ href: location.href, ready: document.readyState })";

const CONTEXT_LOST_RE =
  /Cannot find default execution context|Execution context was destroyed|Inspected target navigated or closed|Cannot find context with specified id|No default execution context/i;

function siteReadyTimeoutMs(): number {
  const raw = process.env.BB_SITE_READY_TIMEOUT_MS;
  if (raw !== undefined && /^\d+$/.test(raw.trim())) {
    const parsed = Number(raw.trim());
    if (Number.isInteger(parsed) && parsed > 0) return parsed;
  }
  return SITE_READY_TIMEOUT_MS;
}

/** True for CDP errors caused by a navigation destroying the execution context. */
export function isContextLostError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? "");
  return CONTEXT_LOST_RE.test(message);
}

/**
 * Parse an adapter's `domain` into the base URL used both for opening tabs and
 * for matching reusable tabs. Normalizes case and keeps an explicit port.
 */
function siteBaseUrl(domain: string): URL | null {
  const trimmed = (domain || "").trim().toLowerCase();
  if (!trimmed) return null;
  try {
    const base = new URL(`https://${trimmed}/`);
    if (!base.hostname) return null;
    return base;
  } catch {
    return null;
  }
}

/**
 * Resolve the initial URL for a site adapter tab.
 *
 * `startPath` lets adapters whose origin root redirects elsewhere (e.g. a JSON
 * API host that sends `/` to a login page) pin a stable same-origin entry
 * point. Cross-origin or invalid paths are ignored so `domain` stays the sole
 * authority for where the adapter runs.
 */
export function buildSiteStartUrl(domain: string, startPath?: string): string {
  const baseUrl = siteBaseUrl(domain);
  if (!baseUrl) return `https://${domain.trim()}/`;
  if (!startPath) return baseUrl.toString();
  try {
    const resolved = new URL(startPath, baseUrl);
    if (resolved.origin !== baseUrl.origin) return baseUrl.toString();
    if (resolved.protocol !== "https:" && resolved.protocol !== "http:") return baseUrl.toString();
    return resolved.toString();
  } catch {
    return baseUrl.toString();
  }
}

interface PageProbe {
  href: string;
  ready: string;
}

async function probePage(cdp: CdpConnection, targetId: string): Promise<PageProbe | null> {
  try {
    const probe = await cdp.evaluate<PageProbe>(targetId, SITE_PAGE_PROBE_EXPRESSION, true);
    if (!probe || typeof probe !== "object") return null;
    return {
      href: typeof probe.href === "string" ? probe.href : "",
      ready: typeof probe.ready === "string" ? probe.ready : "",
    };
  } catch {
    return null;
  }
}

export interface SitePageReadyResult {
  ready: boolean;
  href: string;
  waitedMs: number;
}

/**
 * Poll a target until its top document has committed to an http(s) URL
 * (optionally matching `expectedDomain`) and finished loading. Navigation can
 * destroy the execution context mid-probe; those errors are retried until the
 * deadline instead of surfacing as "Cannot find default execution context".
 */
export async function waitForSiteReady(
  cdp: CdpConnection,
  targetId: string,
  expectedDomain?: string,
  options: { timeoutMs?: number; pollMs?: number } = {},
): Promise<SitePageReadyResult> {
  const timeoutMs = options.timeoutMs ?? siteReadyTimeoutMs();
  const pollMs = options.pollMs ?? SITE_READY_POLL_MS;
  const started = Date.now();
  let lastHref = "";

  for (;;) {
    const probe = await probePage(cdp, targetId);
    if (probe) {
      lastHref = probe.href;
      const isHttp = /^https?:\/\//i.test(probe.href);
      const inDomain = !expectedDomain || matchTabOrigin(probe.href, expectedDomain);
      if (isHttp && inDomain && probe.ready === "complete") {
        return { ready: true, href: probe.href, waitedMs: Date.now() - started };
      }
    }
    if (Date.now() - started >= timeoutMs) {
      return { ready: false, href: lastHref, waitedMs: Date.now() - started };
    }
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
}

// ---------------------------------------------------------------------------
// Async catalog & mtime-validated in-memory cache
// ---------------------------------------------------------------------------

interface FileFingerprint {
  mtimeMs: number;
  size: number;
}

interface CachedFileEntry {
  mtimeMs: number;
  size: number;
  source: "local" | "community";
  sitesDir: string;
  meta: SiteMeta | null;
}

interface CatalogSnapshot {
  localDir: string;
  communityDir: string;
  dirMtimes: Map<string, number | null>;
  fileFingerprints: Map<string, FileFingerprint>;
  sites: SiteMeta[];
}

interface DiscoveredFile {
  filePath: string;
  source: "local" | "community";
  sitesDir: string;
}

async function collectTreeEntries(
  rootDir: string,
  source: "local" | "community",
  dirMtimes: Map<string, number | null>,
  files: DiscoveredFile[],
): Promise<void> {
  async function walk(currentDir: string): Promise<void> {
    let dirStat;
    try {
      dirStat = await stat(currentDir);
    } catch {
      dirMtimes.set(currentDir, null);
      return;
    }
    if (!dirStat.isDirectory()) {
      dirMtimes.set(currentDir, null);
      return;
    }
    dirMtimes.set(currentDir, dirStat.mtimeMs);

    let entries;
    try {
      entries = await readdir(currentDir, { withFileTypes: true });
    } catch {
      return;
    }

    const subdirs: string[] = [];
    for (const entry of entries) {
      const fullPath = join(currentDir, entry.name);
      if (entry.isDirectory() && !entry.name.startsWith(".")) {
        subdirs.push(fullPath);
      } else if (entry.isFile() && entry.name.endsWith(".js") && entry.name !== "_helper.js") {
        files.push({ filePath: fullPath, source, sitesDir: rootDir });
      }
    }

    if (subdirs.length > 0) {
      await Promise.all(subdirs.map((sub) => walk(sub)));
    }
  }

  await walk(rootDir);
}

function snapshotsMatch(
  prev: CatalogSnapshot | null,
  localDir: string,
  communityDir: string,
  dirMtimes: Map<string, number | null>,
  fileFingerprints: Map<string, FileFingerprint>,
): boolean {
  if (!prev) return false;
  if (prev.localDir !== localDir || prev.communityDir !== communityDir) return false;
  if (prev.dirMtimes.size !== dirMtimes.size) return false;
  for (const [dir, mtime] of dirMtimes) {
    if (!prev.dirMtimes.has(dir) || prev.dirMtimes.get(dir) !== mtime) return false;
  }
  if (prev.fileFingerprints.size !== fileFingerprints.size) return false;
  for (const [filePath, fp] of fileFingerprints) {
    const prevFp = prev.fileFingerprints.get(filePath);
    if (!prevFp || prevFp.mtimeMs !== fp.mtimeMs || prevFp.size !== fp.size) return false;
  }
  return true;
}

/**
 * In-memory site catalog cache validated asynchronously against directory and
 * file `mtimeMs` and `size` values across both local and community directories.
 *
 * Checking every file's `(mtimeMs, size)` guarantees edits take effect on the
 * next request even on Windows filesystems where modifying a file updates only
 * the file's `mtimeMs` and not the parent directory's `mtimeMs`.
 */
export class SiteCatalogCache {
  private readonly fileCache = new Map<string, CachedFileEntry>();
  private catalogSnapshot: CatalogSnapshot | null = null;

  reset(): void {
    this.fileCache.clear();
    this.catalogSnapshot = null;
  }

  private async probeDirectFile(
    baseDir: string,
    name: string,
    source: "local" | "community",
    precomputedStat?: { candidate: string; info: Stats | null },
  ): Promise<SiteMeta | null> {
    const candidate = precomputedStat?.candidate ?? resolveDirectSitePath(baseDir, name);
    if (!candidate) return null;
    if (candidate.split(/[\\/]/).pop() === "_helper.js") return null;

    let info: Stats | null;
    if (precomputedStat !== undefined) {
      info = precomputedStat.info;
    } else {
      try {
        info = await stat(candidate);
      } catch {
        info = null;
      }
    }

    if (!info) {
      this.fileCache.delete(candidate);
      return null;
    }
    if (!info.isFile()) return null;

    const cached = this.fileCache.get(candidate);
    if (
      cached &&
      cached.mtimeMs === info.mtimeMs &&
      cached.size === info.size &&
      cached.source === source &&
      cached.sitesDir === baseDir
    ) {
      return cached.meta && cached.meta.name === name ? cached.meta : null;
    }

    const meta = await parseSiteMeta(candidate, source, baseDir);
    this.fileCache.set(candidate, {
      mtimeMs: info.mtimeMs,
      size: info.size,
      source,
      sitesDir: baseDir,
      meta,
    });
    return meta && meta.name === name ? meta : null;
  }

  async findSite(name: string, dirs?: SiteCatalogDirs): Promise<SiteMeta | null> {
    if (!name) return null;
    const { localDir, communityDir } = resolveSiteCatalogDirs(dirs);

    if (isValidDirectSiteName(name)) {
      const localCandidate = resolveDirectSitePath(localDir, name);
      const communityCandidate = resolveDirectSitePath(communityDir, name);
      const [localInfo, communityInfo] = await Promise.all([
        localCandidate ? stat(localCandidate).catch(() => null) : Promise.resolve(null),
        communityCandidate ? stat(communityCandidate).catch(() => null) : Promise.resolve(null),
      ]);

      if (localCandidate) {
        const localHit = await this.probeDirectFile(localDir, name, "local", {
          candidate: localCandidate,
          info: localInfo,
        });
        if (localHit) return localHit;
      }

      if (communityCandidate) {
        const communityHit = await this.probeDirectFile(communityDir, name, "community", {
          candidate: communityCandidate,
          info: communityInfo,
        });
        if (communityHit) return communityHit;
      }
    }

    const sites = await this.getAllSites(dirs);
    return sites.find((s) => s.name === name) ?? null;
  }

  /**
   * Fast-path validation for an existing snapshot: verifies all tracked
   * directory `mtimeMs` values and file `(mtimeMs, size)` fingerprints via
   * bounded concurrent `stat()` calls without re-walking `readdir()`.
   *
   * Any directory whose `mtimeMs` is within 50 ms of `now` forces a full
   * `readdir` re-walk so rapid same-tick file additions (e.g. in tests or
   * scripts on coarse-grained filesystems) are never missed.
   */
  private async isSnapshotStillFresh(
    snapshot: CatalogSnapshot,
    localDir: string,
    communityDir: string,
  ): Promise<boolean> {
    if (snapshot.localDir !== localDir || snapshot.communityDir !== communityDir) {
      return false;
    }

    const now = Date.now();
    type CheckItem =
      | { kind: "dir"; path: string; expectedMtime: number | null }
      | { kind: "file"; path: string; expectedFp: FileFingerprint };

    const items: CheckItem[] = [];
    for (const [path, expectedMtime] of snapshot.dirMtimes) {
      items.push({ kind: "dir", path, expectedMtime });
    }
    for (const [path, expectedFp] of snapshot.fileFingerprints) {
      items.push({ kind: "file", path, expectedFp });
    }
    if (items.length === 0) return true;

    const concurrency = Math.min(16, items.length);
    return new Promise<boolean>((resolve) => {
      let idx = 0;
      let active = 0;
      let valid = true;
      let settled = false;

      const finish = (result: boolean): void => {
        if (!settled) {
          settled = true;
          resolve(result);
        }
      };

      const pump = (): void => {
        if (!valid) {
          if (active === 0) finish(false);
          return;
        }
        if (idx >= items.length) {
          if (active === 0) finish(true);
          return;
        }
        while (valid && active < concurrency && idx < items.length) {
          const item = items[idx++];
          active += 1;
          statCallback(item.path, (err: NodeJS.ErrnoException | null, info: Stats) => {
            active -= 1;
            if (valid) {
              if (item.kind === "dir") {
                const currentMtime = !err && info.isDirectory() ? info.mtimeMs : null;
                if (
                  currentMtime !== item.expectedMtime ||
                  (currentMtime !== null && Math.abs(now - currentMtime) < 50)
                ) {
                  valid = false;
                }
              } else {
                if (
                  err ||
                  !info.isFile() ||
                  info.mtimeMs !== item.expectedFp.mtimeMs ||
                  info.size !== item.expectedFp.size
                ) {
                  valid = false;
                }
              }
            }
            pump();
          });
        }
      };

      pump();
    });
  }

  async getAllSites(dirs?: SiteCatalogDirs): Promise<SiteMeta[]> {
    const { localDir, communityDir } = resolveSiteCatalogDirs(dirs);

    if (
      this.catalogSnapshot &&
      (await this.isSnapshotStillFresh(this.catalogSnapshot, localDir, communityDir))
    ) {
      return this.catalogSnapshot.sites;
    }

    const dirMtimes = new Map<string, number | null>();
    const communityFiles: DiscoveredFile[] = [];
    const localFiles: DiscoveredFile[] = [];

    await Promise.all([
      collectTreeEntries(communityDir, "community", dirMtimes, communityFiles),
      collectTreeEntries(localDir, "local", dirMtimes, localFiles),
    ]);

    const allFiles = [...communityFiles, ...localFiles];
    const statResults = await mapWithConcurrency(
      allFiles,
      SITE_SCAN_CONCURRENCY,
      async (entry) => {
        try {
          const info = await stat(entry.filePath);
          return info.isFile() ? { entry, mtimeMs: info.mtimeMs, size: info.size } : null;
        } catch {
          return null;
        }
      },
    );

    const fileFingerprints = new Map<string, FileFingerprint>();
    const liveEntries: Array<{ entry: DiscoveredFile; mtimeMs: number; size: number }> = [];
    for (const item of statResults) {
      if (!item) continue;
      fileFingerprints.set(item.entry.filePath, {
        mtimeMs: item.mtimeMs,
        size: item.size,
      });
      liveEntries.push(item);
    }

    if (snapshotsMatch(this.catalogSnapshot, localDir, communityDir, dirMtimes, fileFingerprints)) {
      return this.catalogSnapshot!.sites;
    }

    // Parse only new or modified files; reuse cached SiteMeta for unchanged files.
    const parsedEntries = await mapWithConcurrency(
      liveEntries,
      SITE_SCAN_CONCURRENCY,
      async ({ entry, mtimeMs, size }) => {
        const cached = this.fileCache.get(entry.filePath);
        if (
          cached &&
          cached.mtimeMs === mtimeMs &&
          cached.size === size &&
          cached.source === entry.source &&
          cached.sitesDir === entry.sitesDir
        ) {
          return cached.meta;
        }
        const meta = await parseSiteMeta(entry.filePath, entry.source, entry.sitesDir);
        this.fileCache.set(entry.filePath, {
          mtimeMs,
          size,
          source: entry.source,
          sitesDir: entry.sitesDir,
          meta,
        });
        return meta;
      },
    );

    // Prune deleted files from the per-file cache.
    for (const cachedPath of this.fileCache.keys()) {
      if (!fileFingerprints.has(cachedPath)) {
        this.fileCache.delete(cachedPath);
      }
    }

    const byName = new Map<string, SiteMeta>();
    for (const meta of parsedEntries) {
      if (meta && meta.source === "community") byName.set(meta.name, meta);
    }
    for (const meta of parsedEntries) {
      if (meta && meta.source === "local") byName.set(meta.name, meta);
    }

    const sites = Array.from(byName.values()).sort((a, b) => a.name.localeCompare(b.name));
    this.catalogSnapshot = {
      localDir,
      communityDir,
      dirMtimes,
      fileFingerprints,
      sites,
    };
    return sites;
  }
}

const defaultCatalogCache = new SiteCatalogCache();

/**
 * Reset the daemon's in-memory site catalog cache (intended for tests).
 */
export function resetSiteCatalogCache(): void {
  defaultCatalogCache.reset();
}

/**
 * Get all site adapters asynchronously using the daemon's mtime-validated cache.
 * Local sites override community ones on name collision.
 */
export async function getAllSites(dirs?: SiteCatalogDirs): Promise<SiteMeta[]> {
  return defaultCatalogCache.getAllSites(dirs);
}

/**
 * Find a single site adapter by name using direct file probing + mtime cache,
 * falling back to the cached full catalog only on a miss.
 */
export async function findSite(name: string, dirs?: SiteCatalogDirs): Promise<SiteMeta | null> {
  return defaultCatalogCache.findSite(name, dirs);
}

/**
 * Check if a tab's URL matches the adapter's domain using the same normalized
 * base URL that `buildSiteStartUrl()` opens (case-insensitive, port-aware).
 */
function matchTabOrigin(tabUrl: string, domain: string): boolean {
  const expected = siteBaseUrl(domain);
  if (!expected) return false;
  try {
    const tab = new URL(tabUrl);
    if (tab.protocol !== "http:" && tab.protocol !== "https:") return false;
    // An explicit port pins the exact authority; otherwise allow subdomains.
    if (expected.port) return tab.host === expected.host;
    return tab.hostname === expected.hostname || tab.hostname.endsWith("." + expected.hostname);
  } catch {
    return false;
  }
}

async function closeTargetQuietly(cdp: CdpConnection, targetId: string): Promise<void> {
  try {
    await cdp.browserCommand("Target.closeTarget", { targetId });
  } catch {
    // Best effort: the target may already be gone.
  }
}

async function guardSiteUrl(
  url: string,
  source: InvokeSource,
  allowedDomains?: readonly string[],
  resolveAddresses?: AddressResolver,
): Promise<void> {
  assertNavigableUrl(url, source);
  assertDomainAllowed(url, allowedDomains);
  if (source === "hub") {
    await assertRemoteUrlPublic(url, process.env, resolveAddresses);
  }
}

function resolveOriginSafe(url?: string): string | undefined {
  if (!url) return undefined;
  try {
    const parsed = new URL(url);
    return parsed.origin && parsed.origin !== "null" ? parsed.origin : undefined;
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// Execution
// ---------------------------------------------------------------------------

/**
 * Execute a site adapter via CDP.
 *
 * - Finds adapter by name
 * - Validates required args
 * - If adapter has a domain: finds matching tab or creates one
 * - Reads JS file, strips @meta, composes IIFE, evaluates via CDP
 */
export async function executeSiteAdapter(
  cdp: CdpConnection,
  name: string,
  args: Record<string, string>,
  tabId?: string | number,
  options: ExecuteSiteAdapterOptions = {},
): Promise<SiteRunResult> {
  const site = options.sites
    ? options.sites.find((s) => s.name === name)
    : await findSite(name);

  if (!site) {
    const sites = options.sites ?? (await getAllSites());
    const fuzzy = sites.filter((s) => s.name.includes(name));
    const suggestions = fuzzy.slice(0, 5).map((s) => s.name);
    throw new Error(
      `Site adapter "${name}" not found` +
      (suggestions.length > 0 ? `. Did you mean: ${suggestions.join(", ")}` : ""),
    );
  }

  // Validate required args (accepting canonical legacy aliases for query/count)
  // and optional @meta patterns before touching any tab or CDP
  for (const [argName, argDef] of Object.entries(site.args)) {
    const aliasValue: unknown =
      argName === "query"
        ? (args.keyword || args.q)
        : argName === "count"
          ? (args.max || args.limit)
          : undefined;
    const rawValue: unknown =
      args[argName] !== undefined && args[argName] !== ""
        ? args[argName]
        : aliasValue;
    if (argDef.required && !rawValue) {
      const usage = Object.keys(site.args).map(a => {
        const def = site.args[a];
        return def.required ? `<${a}>` : `[${a}]`;
      }).join(" ");
      throw new Error(
        `Missing required argument "${argName}". Usage: bb-browser site ${name} ${usage}`,
      );
    }
    if (argDef.pattern !== undefined && rawValue !== undefined && rawValue !== "") {
      let regex: RegExp;
      try {
        regex = new RegExp(argDef.pattern);
      } catch (err) {
        throw new Error(
          `Invalid pattern "${argDef.pattern}" for argument "${argName}" in site adapter "${name}": ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      if (typeof rawValue !== "string" || !regex.test(rawValue)) {
        const desc = argDef.description?.trim();
        const detail = desc
          ? `${desc} (expected format: ${argDef.pattern})`
          : `value does not match expected format (pattern: ${argDef.pattern})`;
        throw new Error(
          `Invalid argument "${argName}" for site adapter "${name}": ${detail}`,
        );
      }
    }
  }

  // One readiness budget per call, shared across candidate probes and tab
  // creation. Keeping it below the daemon's COMMAND_TIMEOUT prevents the
  // request from timing out while we are still waiting on a page.
  const pollMs = options.pollMs ?? SITE_READY_POLL_MS;
  const deadline = Date.now() + (options.readyTimeoutMs ?? siteReadyTimeoutMs());
  const remainingMs = () => Math.max(0, deadline - Date.now());

  const sessionName = options.sessionName;
  const source: InvokeSource = options.source ?? "cli";
  const effectiveAllowedDomains = options.allowedDomains ?? cdp.allowedDomains;

  // Determine target tab
  let targetId: string | undefined;
  let shortId: string | undefined;
  let expectedDomainOnRetry: string | undefined;
  let resolvedHref: string | undefined;
  let createdTargetId: string | undefined;

  if (tabId !== undefined) {
    // User specified a tab — resolve it within the requested session scope
    const target = await cdp.ensurePageTarget(
      typeof tabId === "number" ? String(tabId) : tabId,
      sessionName,
    );
    targetId = target.id;
    shortId = cdp.tabManager.getTab(target.id)?.shortId;
    const ready = await waitForSiteReady(cdp, targetId, undefined, {
      timeoutMs: remainingMs(),
      pollMs,
    });
    if (!ready.ready) {
      throw new Error(
        `Site tab did not become ready: ${ready.href || targetId}`,
      );
    }
    resolvedHref = ready.href;
  } else if (site.domain) {
    const startUrl = buildSiteStartUrl(site.domain, site.startPath);
    await guardSiteUrl(
      startUrl,
      source,
      effectiveAllowedDomains,
      options.resolveAddresses,
    );

    // Reuse an existing tab in the requested session scope only when it is
    // actually on the adapter's domain. Target metadata can outlive the
    // document: a failed navigation leaves the tab on chrome-error:// while
    // Target.getTargets still reports the old URL.
    const resolveSession = (t: CdpTargetInfo): string | undefined =>
      typeof cdp.resolveTargetSession === "function"
        ? cdp.resolveTargetSession(t)
        : undefined;
    const allPageTargets = (await cdp.getTargets()).filter(t => t.type === "page");
    const targets = sessionName
      ? allPageTargets.filter(t => resolveSession(t) === sessionName)
      : allPageTargets.filter(t => resolveSession(t) === undefined);

    for (const t of targets) {
      if (!matchTabOrigin(t.url, site.domain)) continue;
      const probe = await probePage(cdp, t.id);
      if (!probe || !/^https?:\/\//i.test(probe.href)) continue;
      if (!probe.ready || !matchTabOrigin(probe.href, site.domain)) continue;
      await cdp.attachAndEnable(t.id);
      if (probe.ready === "complete") {
        targetId = t.id;
        shortId = cdp.tabManager.getTab(t.id)?.shortId;
        expectedDomainOnRetry = site.domain;
        resolvedHref = probe.href;
        break;
      }
      // Tab is still loading: give it a short grace so one stuck tab cannot
      // consume the whole budget before we try the next one.
      const ready = await waitForSiteReady(cdp, t.id, site.domain, {
        timeoutMs: Math.min(SITE_REUSE_READY_GRACE_MS, remainingMs()),
        pollMs,
      });
      if (ready.ready) {
        targetId = t.id;
        shortId = cdp.tabManager.getTab(t.id)?.shortId;
        expectedDomainOnRetry = site.domain;
        resolvedHref = ready.href;
        break;
      }
    }

    // No usable matching tab — create one inside the requested session context
    if (!targetId) {
      const namedSession = sessionName
        ? await cdp.ensureSessionContext(sessionName)
        : undefined;
      const created = await cdp.browserCommand<{ targetId: string }>(
        "Target.createTarget",
        {
          url: "about:blank",
          background: true,
          ...(namedSession ? { browserContextId: namedSession.browserContextId } : {}),
        },
      );
      createdTargetId = created.targetId;
      if (namedSession) {
        cdp.tabManager.assignTargetToSession(created.targetId, namedSession.name);
        cdp.tabManager.setSessionCurrentTarget(namedSession.name, created.targetId);
      }
      try {
        await cdp.attachAndEnable(created.targetId);
        await cdp.pageCommand(created.targetId, "Page.navigate", { url: startUrl });
      } catch (error) {
        await closeTargetQuietly(cdp, created.targetId);
        throw error;
      }
      targetId = created.targetId;
      shortId = cdp.tabManager.getTab(created.targetId)?.shortId;
      // The created tab is dedicated to this adapter run. Accept whatever
      // http(s) page it lands on (domain roots often redirect elsewhere) but
      // still require it to finish loading; close it when it never does.
      const ready = await waitForSiteReady(cdp, targetId, undefined, {
        timeoutMs: remainingMs(),
        pollMs,
      });
      if (!ready.ready) {
        await closeTargetQuietly(cdp, targetId);
        throw new Error(
          `Site page did not finish loading: ${startUrl}` +
          (ready.href ? ` (currently ${ready.href})` : ""),
        );
      }
      resolvedHref = ready.href;
    }
  }

  // If still no target, use the current/first page in the requested session scope
  if (!targetId) {
    const target = await cdp.ensurePageTarget(undefined, sessionName);
    targetId = target.id;
    shortId = cdp.tabManager.getTab(target.id)?.shortId;
    const ready = await waitForSiteReady(cdp, targetId, undefined, {
      timeoutMs: remainingMs(),
      pollMs,
    });
    if (!ready.ready) {
      throw new Error(
        `Site tab did not become ready: ${ready.href || targetId}`,
      );
    }
    resolvedHref = ready.href;
  }

  // Validate the resolved post-redirect page URL before evaluating adapter JS.
  if (resolvedHref) {
    try {
      await guardSiteUrl(
        resolvedHref,
        source,
        effectiveAllowedDomains,
        options.resolveAddresses,
      );
    } catch (error) {
      if (createdTargetId) {
        await closeTargetQuietly(cdp, createdTargetId);
      }
      throw error;
    }
  }

  // Read adapter JS, strip @meta block, compose IIFE.
  // If a _helper.js exists in the same directory, prepend it so that shared
  // functions (e.g. findTransactionIdGenerator for Twitter) are available.
  const adapterDir = dirname(site.filePath);
  const helperPath = join(adapterDir, "_helper.js");
  const [helperContent, jsContent] = await Promise.all([
    readFile(helperPath, "utf-8").catch(() => null),
    readFile(site.filePath, "utf-8"),
  ]);
  const helperScript = helperContent !== null ? helperContent + "\n" : "";
  const jsBody = jsContent.replace(/\/\*\s*@meta[\s\S]*?\*\//, "").trim();
  const argsJson = JSON.stringify(args);
  const script = buildSiteAdapterScript(jsBody, argsJson, {
    helperScript,
    domain: site.domain,
  });

  // Evaluate via CDP (awaitPromise = true). A navigation between the ready
  // probe and Runtime.evaluate can still destroy the context; for read-only
  // adapters wait for the new document and retry that transient failure.
  // Mutating adapters are not retried: re-running them could repeat a write.
  let result: unknown;
  for (let attempt = 0; ; attempt++) {
    try {
      result = await cdp.evaluate<unknown>(targetId, script, true);
      break;
    } catch (error) {
      if (site.readOnly !== true || !isContextLostError(error) || attempt >= 2) {
        throw error;
      }
      const ready = await waitForSiteReady(
        cdp,
        targetId,
        expectedDomainOnRetry,
        { timeoutMs: remainingMs(), pollMs },
      );
      if (!ready.ready) throw error;
      if (ready.href) {
        try {
          await guardSiteUrl(
            ready.href,
            source,
            effectiveAllowedDomains,
            options.resolveAddresses,
          );
        } catch (guardError) {
          if (createdTargetId) {
            await closeTargetQuietly(cdp, createdTargetId);
          }
          throw guardError;
        }
        resolvedHref = ready.href;
      }
    }
  }

  const unwrapped = unwrapPinixSiteResult(result, options.rawEnvelope === true);
  let finalResult: unknown = unwrapped;
  if (options.contentBoundaryNonce && options.rawEnvelope !== true) {
    const serialized = typeof unwrapped === "string" ? unwrapped : JSON.stringify(unwrapped);
    finalResult = wrapWithContentBoundary(
      serialized ?? "undefined",
      options.contentBoundaryNonce,
      {
        type: "site_run",
        origin: resolveOriginSafe(resolvedHref),
      },
    );
  }

  return {
    tab: shortId,
    result: finalResult,
  };
}
