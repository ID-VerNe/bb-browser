/**
 * Site adapter execution — loads and runs site adapters directly in the daemon.
 *
 * Ported from cli/src/commands/site.ts. The daemon has direct access to
 * CdpConnection and TabStateManager, so no HTTP round-trips are needed
 * for tab_list/tab_new/eval.
 */

import type { Dirent } from "node:fs";
import { readFile, readdir, stat } from "node:fs/promises";
import { join, relative } from "node:path";
import { homedir } from "node:os";
import type { CdpConnection } from "./cdp-connection.js";

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

const BB_DIR = process.env.BB_BROWSER_HOME || join(homedir(), ".bb-browser");
const LOCAL_SITES_DIR = join(BB_DIR, "sites");
const COMMUNITY_SITES_DIR = join(BB_DIR, "bb-sites");

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface ArgDef {
  required?: boolean;
  description?: string;
}

export interface SiteMeta {
  name: string;
  description: string;
  domain: string;
  /** Optional same-origin path used to establish the page context when creating a tab. */
  startPath?: string;
  args: Record<string, ArgDef>;
  capabilities?: string[];
  readOnly?: boolean;
  example?: string;
  filePath: string;
  source: "local" | "community";
}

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
}

export interface SiteFsOps {
  readFile: (path: string, encoding: "utf-8") => Promise<string>;
  readdir: (path: string, options: { withFileTypes: true }) => Promise<Dirent[]>;
  stat: (path: string) => Promise<{ mtimeMs: number; size: number; isDirectory: () => boolean }>;
}

export interface GetAllSitesOptions {
  /** Override the local adapters directory (tests). */
  localDir?: string;
  /** Override the community adapters directory (tests). */
  communityDir?: string;
  /** Override fs/promises operations (tests). */
  fs?: Partial<SiteFsOps>;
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
// Scanning, parsing & mtime-validated cache
// ---------------------------------------------------------------------------

interface CachedDirEntry {
  mtimeMs: number;
  subdirs: string[];
  jsFiles: string[];
}

interface CachedFileEntry {
  mtimeMs: number;
  size: number;
  meta: SiteMeta;
}

interface DirTreeCache {
  exists: boolean;
  dirs: Map<string, CachedDirEntry>;
  files: Map<string, CachedFileEntry>;
}

const DEFAULT_FS_OPS: SiteFsOps = {
  readFile: (filePath, encoding) => readFile(filePath, encoding),
  readdir: (dirPath, options) => readdir(dirPath, options),
  stat: (targetPath) => stat(targetPath),
};

const dirTreeCache = new Map<string, DirTreeCache>();
const inFlightScans = new Map<string, Promise<SiteMeta[]>>();
let cacheGeneration = 0;

/**
 * Explicitly clear all cached site adapter metadata and directory listings.
 * Can be invoked after `site update` or in tests.
 */
export function invalidateSiteCache(): void {
  cacheGeneration += 1;
  dirTreeCache.clear();
  inFlightScans.clear();
}

/**
 * Parse @meta JSON block from a site adapter JS file.
 * Falls back to legacy // @tag format.
 */
async function parseSiteMeta(
  filePath: string,
  source: "local" | "community",
  sitesDir: string,
  fsOps: SiteFsOps,
): Promise<SiteMeta | null> {
  let content: string;
  try {
    content = await fsOps.readFile(filePath, "utf-8");
  } catch {
    return null;
  }

  const relPath = relative(sitesDir, filePath);
  const defaultName = relPath.replace(/\.js$/, "").replace(/\\/g, "/");

  // Parse /* @meta { ... } */ block
  const metaMatch = content.match(/\/\*\s*@meta\s*\n([\s\S]*?)\*\//);
  if (metaMatch) {
    try {
      const metaJson = JSON.parse(metaMatch[1]);
      return {
        name: metaJson.name || defaultName,
        description: metaJson.description || "",
        domain: metaJson.domain || "",
        startPath: typeof metaJson.startPath === "string" ? metaJson.startPath : undefined,
        args: metaJson.args || {},
        capabilities: metaJson.capabilities,
        readOnly: metaJson.readOnly,
        example: metaJson.example,
        filePath,
        source,
      };
    } catch {
      // JSON parse failed, fall through to @tag mode
    }
  }

  // Fallback: parse // @tag format (legacy)
  const meta: SiteMeta = {
    name: defaultName,
    description: "",
    domain: "",
    args: {},
    filePath,
    source,
  };

  const tagPattern = /\/\/\s*@(\w+)[ \t]+(.*)/g;
  let match;
  while ((match = tagPattern.exec(content)) !== null) {
    const [, key, value] = match;
    switch (key) {
      case "name": meta.name = value.trim(); break;
      case "description": meta.description = value.trim(); break;
      case "domain": meta.domain = value.trim(); break;
      case "args":
        for (const arg of value.trim().split(/[,\s]+/).filter(Boolean)) {
          meta.args[arg] = { required: true };
        }
        break;
      case "example": meta.example = value.trim(); break;
    }
  }

  return meta;
}

/**
 * Walk a directory tree asynchronously and collect all .js site adapter files,
 * reusing cached directory listings and parsed SiteMeta entries whose mtimeMs
 * values are unchanged.
 */
async function scanSites(
  dir: string,
  source: "local" | "community",
  fsOps: SiteFsOps,
  generation: number,
): Promise<SiteMeta[]> {
  const cacheKey = `${source}\0${dir}`;
  let rootStat;
  try {
    rootStat = await fsOps.stat(dir);
  } catch {
    if (generation === cacheGeneration) {
      dirTreeCache.set(cacheKey, {
        exists: false,
        dirs: new Map(),
        files: new Map(),
      });
    }
    return [];
  }

  if (!rootStat.isDirectory()) {
    if (generation === cacheGeneration) {
      dirTreeCache.set(cacheKey, {
        exists: false,
        dirs: new Map(),
        files: new Map(),
      });
    }
    return [];
  }

  const prevCache = dirTreeCache.get(cacheKey);
  const nextDirs = new Map<string, CachedDirEntry>();
  const nextFiles = new Map<string, CachedFileEntry>();
  const sites: SiteMeta[] = [];

  async function walk(
    currentDir: string,
    knownStat?: { mtimeMs: number; size: number; isDirectory: () => boolean },
  ): Promise<void> {
    let dirStat = knownStat;
    if (!dirStat) {
      try {
        dirStat = await fsOps.stat(currentDir);
      } catch {
        return;
      }
      if (!dirStat.isDirectory()) return;
    }

    const cachedDir = prevCache?.dirs.get(currentDir);
    let subdirs: string[];
    let jsFiles: string[];

    if (cachedDir && cachedDir.mtimeMs === dirStat.mtimeMs) {
      subdirs = cachedDir.subdirs;
      jsFiles = cachedDir.jsFiles;
    } else {
      let entries: Dirent[];
      try {
        entries = await fsOps.readdir(currentDir, { withFileTypes: true });
      } catch {
        return;
      }
      subdirs = [];
      jsFiles = [];
      for (const entry of entries) {
        const fullPath = join(currentDir, entry.name);
        if (entry.isDirectory() && !entry.name.startsWith(".")) {
          subdirs.push(fullPath);
        } else if (entry.isFile() && entry.name.endsWith(".js")) {
          jsFiles.push(fullPath);
        }
      }
    }

    nextDirs.set(currentDir, { mtimeMs: dirStat.mtimeMs, subdirs, jsFiles });

    await Promise.all([
      ...jsFiles.map(async (filePath) => {
        let fileStat;
        try {
          fileStat = await fsOps.stat(filePath);
        } catch {
          return;
        }
        const cachedFile = prevCache?.files.get(filePath);
        if (
          cachedFile &&
          cachedFile.mtimeMs === fileStat.mtimeMs &&
          cachedFile.size === fileStat.size
        ) {
          nextFiles.set(filePath, cachedFile);
          sites.push(cachedFile.meta);
          return;
        }
        const meta = await parseSiteMeta(filePath, source, dir, fsOps);
        if (meta) {
          nextFiles.set(filePath, {
            mtimeMs: fileStat.mtimeMs,
            size: fileStat.size,
            meta,
          });
          sites.push(meta);
        }
      }),
      ...subdirs.map((subdir) => walk(subdir)),
    ]);
  }

  await walk(dir, rootStat);

  if (generation === cacheGeneration) {
    dirTreeCache.set(cacheKey, {
      exists: true,
      dirs: nextDirs,
      files: nextFiles,
    });
  }

  return sites;
}

/**
 * Get all site adapters. Local sites override community ones on name collision.
 * Concurrent calls share a single in-flight async scan.
 */
export async function getAllSites(options: GetAllSitesOptions = {}): Promise<SiteMeta[]> {
  const communityDir = options.communityDir ?? COMMUNITY_SITES_DIR;
  const localDir = options.localDir ?? LOCAL_SITES_DIR;
  const flightKey = `${communityDir}\0${localDir}`;

  const existing = inFlightScans.get(flightKey);
  if (existing) {
    return existing.then((list) => [...list]);
  }

  const fsOps: SiteFsOps = options.fs
    ? { ...DEFAULT_FS_OPS, ...options.fs }
    : DEFAULT_FS_OPS;
  const generation = cacheGeneration;

  const scanPromise = (async () => {
    const [community, local] = await Promise.all([
      scanSites(communityDir, "community", fsOps, generation),
      scanSites(localDir, "local", fsOps, generation),
    ]);

    const byName = new Map<string, SiteMeta>();
    for (const s of community) byName.set(s.name, s);
    for (const s of local) byName.set(s.name, s);

    return Array.from(byName.values()).sort((a, b) => a.name.localeCompare(b.name));
  })();

  inFlightScans.set(flightKey, scanPromise);
  try {
    const result = await scanPromise;
    return [...result];
  } finally {
    if (inFlightScans.get(flightKey) === scanPromise) {
      inFlightScans.delete(flightKey);
    }
  }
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
  const sites = options.sites ?? await getAllSites();
  const site = sites.find(s => s.name === name);

  if (!site) {
    const fuzzy = sites.filter(s => s.name.includes(name));
    const suggestions = fuzzy.slice(0, 5).map(s => s.name);
    throw new Error(
      `Site adapter "${name}" not found` +
      (suggestions.length > 0 ? `. Did you mean: ${suggestions.join(", ")}` : ""),
    );
  }

  // Validate required args
  for (const [argName, argDef] of Object.entries(site.args)) {
    if (argDef.required && !args[argName]) {
      const usage = Object.keys(site.args).map(a => {
        const def = site.args[a];
        return def.required ? `<${a}>` : `[${a}]`;
      }).join(" ");
      throw new Error(
        `Missing required argument "${argName}". Usage: site_run ${name} ${usage}`,
      );
    }
  }

  // One readiness budget per call, shared across candidate probes and tab
  // creation. Keeping it below the daemon's COMMAND_TIMEOUT prevents the
  // request from timing out while we are still waiting on a page.
  const pollMs = options.pollMs ?? SITE_READY_POLL_MS;
  const deadline = Date.now() + (options.readyTimeoutMs ?? siteReadyTimeoutMs());
  const remainingMs = () => Math.max(0, deadline - Date.now());

  // Determine target tab
  let targetId: string | undefined;
  let shortId: string | undefined;
  let expectedDomainOnRetry: string | undefined;

  if (tabId !== undefined) {
    // User specified a tab — resolve it
    const target = await cdp.ensurePageTarget(
      typeof tabId === "number" ? String(tabId) : tabId,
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
  } else if (site.domain) {
    // Reuse an existing tab only when it is actually on the adapter's domain.
    // Target metadata can outlive the document: a failed navigation leaves the
    // tab on chrome-error:// while Target.getTargets still reports the old URL.
    const targets = (await cdp.getTargets()).filter(t => t.type === "page");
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
        break;
      }
    }

    // No usable matching tab — create one
    if (!targetId) {
      const startUrl = buildSiteStartUrl(site.domain, site.startPath);
      const created = await cdp.browserCommand<{ targetId: string }>(
        "Target.createTarget",
        { url: startUrl, background: true },
      );
      await cdp.attachAndEnable(created.targetId);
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
    }
  }

  // If still no target, use the current/first page
  if (!targetId) {
    const target = await cdp.ensurePageTarget();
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
  }

  // Read adapter JS, strip @meta block, compose IIFE.
  // If a _helper.js exists in the same directory, prepend it so that shared
  // functions (e.g. findTransactionIdGenerator for Twitter) are available.
  const adapterDir = join(site.filePath, "..");
  const helperPath = join(adapterDir, "_helper.js");
  const [helperContent, jsContent] = await Promise.all([
    readFile(helperPath, "utf-8").catch((err: NodeJS.ErrnoException) => {
      if (err?.code === "ENOENT") return null;
      throw err;
    }),
    readFile(site.filePath, "utf-8"),
  ]);
  const helperScript = helperContent !== null ? helperContent + "\n" : "";
  const jsBody = jsContent.replace(/\/\*\s*@meta[\s\S]*?\*\//, "").trim();
  const argsJson = JSON.stringify(args);
  const script = `(async function(){${helperScript}\nreturn (${jsBody})(${argsJson});})()`;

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
    }
  }

  return {
    tab: shortId,
    result,
  };
}
