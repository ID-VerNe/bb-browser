/**
 * Shared site adapter discovery, script composition, and domain matching.
 *
 * Single source of truth used by both CLI and daemon so catalog scanning,
 * `_helper.js` filtering/injection, and domain matching never drift.
 */

import { existsSync, readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative } from "node:path";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface SiteArgDef {
  required?: boolean;
  description?: string;
}

export interface SiteMeta {
  name: string;
  description: string;
  domain: string;
  /** Optional platform / alias domains (from sibling site.json or @meta). */
  aliases?: string[];
  /** Optional same-origin path used to establish the page context when creating a tab. */
  startPath?: string;
  args: Record<string, SiteArgDef>;
  capabilities?: string[];
  readOnly?: boolean;
  example?: string;
  filePath: string;
  source: "local" | "community";
}

export interface SiteDirectories {
  bbDir: string;
  localSitesDir: string;
  communitySitesDir: string;
}

export interface GetAllSitesOptions {
  communityDir?: string;
  localDir?: string;
  env?: NodeJS.ProcessEnv;
}

export interface ComposeSiteScriptOptions {
  /**
   * - `"iife"` (default): `(async function(){...})()` for CDP `Runtime.evaluate`
   * - `"function"`: `async () => {...}` for OpenClaw `evaluate --fn`
   */
  mode?: "iife" | "function";
}

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

export function getSiteDirectories(env: NodeJS.ProcessEnv = process.env): SiteDirectories {
  const bbDir = env.BB_BROWSER_HOME || join(homedir(), ".bb-browser");
  return {
    bbDir,
    localSitesDir: join(bbDir, "sites"),
    communitySitesDir: join(bbDir, "bb-sites"),
  };
}

// ---------------------------------------------------------------------------
// Scanning & parsing
// ---------------------------------------------------------------------------

/**
 * Return true when a filename represents a standalone site adapter.
 *
 * Files starting with `_` (such as `_helper.js`) are shared helper scripts
 * rather than standalone adapters and must be excluded from catalogs.
 */
export function isSiteAdapterFile(fileName: string): boolean {
  const base = basename(fileName);
  return base.endsWith(".js") && !base.startsWith("_");
}

function collectStringList(value: unknown): string[] {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed ? [trimmed] : [];
  }
  if (Array.isArray(value)) {
    return value
      .filter((item): item is string => typeof item === "string")
      .map((item) => item.trim())
      .filter(Boolean);
  }
  return [];
}

/**
 * Read optional platform domain / alias declarations from a sibling `site.json`.
 */
function readPlatformSiteJsonDomains(dir: string): string[] {
  const siteJsonPath = join(dir, "site.json");
  if (!existsSync(siteJsonPath)) return [];
  try {
    const raw = JSON.parse(readFileSync(siteJsonPath, "utf-8")) as {
      domain?: unknown;
      domains?: unknown;
      aliases?: unknown;
    };
    return [
      ...collectStringList(raw.domain),
      ...collectStringList(raw.domains),
      ...collectStringList(raw.aliases),
    ];
  } catch {
    return [];
  }
}

function mergeDomainAliases(primaryDomain: string, candidates: string[]): string[] | undefined {
  const primaryNorm = normalizeHostname(primaryDomain);
  const seen = new Set<string>();
  const aliases: string[] = [];

  for (const raw of candidates) {
    const norm = normalizeHostname(raw);
    if (!norm || norm === primaryNorm || seen.has(norm)) continue;
    seen.add(norm);
    aliases.push(raw.trim());
  }

  return aliases.length > 0 ? aliases : undefined;
}

/**
 * Parse `@meta` JSON block (or legacy `// @tag` comments) from a site adapter JS file.
 * Returns `null` for non-adapter files (including underscore-prefixed `_helper.js`).
 */
export function parseSiteMeta(
  filePath: string,
  source: "local" | "community",
  sitesDir?: string,
): SiteMeta | null {
  if (!isSiteAdapterFile(filePath)) {
    return null;
  }

  let content: string;
  try {
    content = readFileSync(filePath, "utf-8");
  } catch {
    return null;
  }

  const dirs = getSiteDirectories();
  const baseDir = sitesDir ?? (source === "local" ? dirs.localSitesDir : dirs.communitySitesDir);
  const relPath = relative(baseDir, filePath);
  const defaultName = relPath.replace(/\.js$/, "").replace(/\\/g, "/");
  const siteJsonDomains = readPlatformSiteJsonDomains(dirname(filePath));

  // Parse /* @meta { ... } */ block
  const metaMatch = content.match(/\/\*\s*@meta\s*\n([\s\S]*?)\*\//);
  if (metaMatch) {
    try {
      const metaJson = JSON.parse(metaMatch[1]) as {
        name?: string;
        description?: string;
        domain?: string;
        domains?: unknown;
        aliases?: unknown;
        startPath?: unknown;
        args?: Record<string, SiteArgDef>;
        capabilities?: string[];
        readOnly?: boolean;
        example?: string;
      };
      const domain = metaJson.domain || "";
      const aliases = mergeDomainAliases(domain, [
        ...collectStringList(metaJson.aliases),
        ...collectStringList(metaJson.domains),
        ...siteJsonDomains,
      ]);
      return {
        name: metaJson.name || defaultName,
        description: metaJson.description || "",
        domain,
        ...(aliases ? { aliases } : {}),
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

  const tagAliases: string[] = [];
  const tagPattern = /\/\/\s*@(\w+)[ \t]+(.*)/g;
  let match: RegExpExecArray | null;
  while ((match = tagPattern.exec(content)) !== null) {
    const [, key, value] = match;
    switch (key) {
      case "name":
        meta.name = value.trim();
        break;
      case "description":
        meta.description = value.trim();
        break;
      case "domain":
        meta.domain = value.trim();
        break;
      case "aliases":
      case "domains":
        tagAliases.push(...value.trim().split(/[,\s]+/).filter(Boolean));
        break;
      case "args":
        for (const arg of value.trim().split(/[,\s]+/).filter(Boolean)) {
          meta.args[arg] = { required: true };
        }
        break;
      case "example":
        meta.example = value.trim();
        break;
    }
  }

  const aliases = mergeDomainAliases(meta.domain, [...tagAliases, ...siteJsonDomains]);
  if (aliases) {
    meta.aliases = aliases;
  }

  return meta;
}

/**
 * Walk a directory tree and collect all standalone `.js` site adapter files,
 * skipping dot-directories and underscore-prefixed helper files (`_helper.js`).
 */
export function scanSites(dir: string, source: "local" | "community"): SiteMeta[] {
  if (!existsSync(dir)) return [];
  const sites: SiteMeta[] = [];

  function walk(currentDir: string): void {
    let entries;
    try {
      entries = readdirSync(currentDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const fullPath = join(currentDir, entry.name);
      if (entry.isDirectory() && !entry.name.startsWith(".")) {
        walk(fullPath);
      } else if (entry.isFile() && isSiteAdapterFile(entry.name)) {
        const meta = parseSiteMeta(fullPath, source, dir);
        if (meta) sites.push(meta);
      }
    }
  }

  walk(dir);
  return sites;
}

/**
 * Get all site adapters. Local sites override community ones on name collision.
 */
export function getAllSites(options: GetAllSitesOptions = {}): SiteMeta[] {
  const dirs = getSiteDirectories(options.env);
  const communityDir = options.communityDir ?? dirs.communitySitesDir;
  const localDir = options.localDir ?? dirs.localSitesDir;

  const community = scanSites(communityDir, "community");
  const local = scanSites(localDir, "local");

  const byName = new Map<string, SiteMeta>();
  for (const s of community) byName.set(s.name, s);
  for (const s of local) byName.set(s.name, s);

  return Array.from(byName.values()).sort((a, b) => a.name.localeCompare(b.name));
}

// ---------------------------------------------------------------------------
// Script composition
// ---------------------------------------------------------------------------

/**
 * Strip the leading `/* @meta ... * /` comment block from a site adapter file.
 */
export function stripSiteMeta(jsContent: string): string {
  return jsContent.replace(/\/\*\s*@meta[\s\S]*?\*\//, "").trim();
}

/**
 * Read sibling `_helper.js` next to a site adapter file if it exists.
 */
export function readSiteHelperScript(filePath: string): string {
  const helperPath = join(dirname(filePath), "_helper.js");
  return existsSync(helperPath) ? readFileSync(helperPath, "utf-8") + "\n" : "";
}

/**
 * Compose an executable site adapter script with `@meta` stripped and any
 * sibling `_helper.js` prepended.
 */
export function composeSiteScript(
  filePath: string,
  args: Record<string, string>,
  options: ComposeSiteScriptOptions = {},
): string {
  const helperScript = readSiteHelperScript(filePath);
  const jsContent = readFileSync(filePath, "utf-8");
  const jsBody = stripSiteMeta(jsContent);
  const argsJson = JSON.stringify(args);
  const mode = options.mode ?? "iife";

  if (mode === "function") {
    return `async () => {${helperScript}\nreturn await (${jsBody})(${argsJson});}`;
  }
  return `(async function(){${helperScript}\nreturn (${jsBody})(${argsJson});})()`;
}

// ---------------------------------------------------------------------------
// Domain matching
// ---------------------------------------------------------------------------

/** Common two-part public suffixes and multi-tenant hosting suffixes. */
const COMPOUND_PUBLIC_SUFFIXES = new Set([
  // Country-code second-level domains
  "co.uk",
  "org.uk",
  "ac.uk",
  "gov.uk",
  "com.cn",
  "net.cn",
  "org.cn",
  "gov.cn",
  "edu.cn",
  "com.hk",
  "com.tw",
  "org.tw",
  "co.jp",
  "ne.jp",
  "or.jp",
  "com.au",
  "net.au",
  "org.au",
  "co.kr",
  "or.kr",
  "com.sg",
  "com.br",
  "co.in",
  "co.nz",
  // Multi-tenant hosting platforms (must not collapse across unrelated tenants)
  "firebaseio.com",
  "github.io",
  "gitlab.io",
  "pages.dev",
  "vercel.app",
  "netlify.app",
  "herokuapp.com",
  "appspot.com",
  "blogspot.com",
  "wordpress.com",
  "azurewebsites.net",
  "workers.dev",
]);

/** Well-known platform domain alias groups. */
const BUILTIN_DOMAIN_ALIAS_GROUPS: ReadonlyArray<readonly string[]> = [
  ["twitter.com", "x.com"],
  ["news.ycombinator.com", "hacker-news.firebaseio.com"],
  ["weibo.com", "weibo.cn"],
];

const BUILTIN_ALIAS_LOOKUP = new Map<string, readonly string[]>();
for (const group of BUILTIN_DOMAIN_ALIAS_GROUPS) {
  for (const domain of group) {
    BUILTIN_ALIAS_LOOKUP.set(domain, group);
  }
}

function isIpAddress(host: string): boolean {
  return /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host) || host.includes(":");
}

/**
 * Normalize a hostname or URL-like host string: lowercase, trim, strip scheme/path/port/trailing dot.
 */
export function normalizeHostname(input: string): string {
  const raw = (input || "").trim().toLowerCase();
  if (!raw) return "";

  if (raw.includes("://")) {
    try {
      return new URL(raw).hostname.toLowerCase().replace(/\.+$/, "");
    } catch {
      return "";
    }
  }

  // Strip any accidental path/query/hash
  let host = raw.split(/[/?#]/, 1)[0] || "";
  // Strip port (preserving bracketed IPv6)
  if (host.startsWith("[")) {
    const end = host.indexOf("]");
    if (end !== -1) host = host.slice(1, end);
  } else {
    const colon = host.indexOf(":");
    if (colon !== -1) host = host.slice(0, colon);
  }
  return host.replace(/\.+$/, "");
}

/**
 * Remove a leading `www.` prefix from a normalized hostname.
 */
export function stripWww(hostname: string): string {
  const norm = normalizeHostname(hostname);
  return norm.startsWith("www.") ? norm.slice(4) : norm;
}

/**
 * Extract the registrable base domain (eTLD+1) for subdomain matching.
 * E.g. `old.reddit.com` -> `reddit.com`, `movie.douban.com` -> `douban.com`,
 * `hacker-news.firebaseio.com` -> `hacker-news.firebaseio.com`.
 */
export function getRegistrableDomain(hostname: string): string {
  const norm = stripWww(hostname);
  if (!norm || norm === "localhost" || isIpAddress(norm)) return norm;

  const labels = norm.split(".").filter(Boolean);
  if (labels.length <= 2) return norm;

  const lastTwo = `${labels[labels.length - 2]}.${labels[labels.length - 1]}`;
  if (COMPOUND_PUBLIC_SUFFIXES.has(lastTwo)) {
    return labels.slice(-3).join(".");
  }
  return lastTwo;
}

function expandHostAliases(hostname: string): string[] {
  const norm = normalizeHostname(hostname);
  if (!norm) return [];
  const noWww = stripWww(norm);
  const base = getRegistrableDomain(norm);

  const expanded = new Set<string>([norm, noWww]);
  for (const key of [norm, noWww, base]) {
    const group = BUILTIN_ALIAS_LOOKUP.get(key);
    if (group) {
      for (const alias of group) {
        expanded.add(alias);
      }
    }
  }
  return Array.from(expanded);
}

function domainsMatchDirectly(hostA: string, hostB: string): boolean {
  const a = stripWww(hostA);
  const b = stripWww(hostB);
  if (!a || !b) return false;
  if (a === b) return true;
  if (a.endsWith(`.${b}`) || b.endsWith(`.${a}`)) return true;

  if (a === "localhost" || b === "localhost" || isIpAddress(a) || isIpAddress(b)) {
    return false;
  }

  const baseA = getRegistrableDomain(a);
  const baseB = getRegistrableDomain(b);
  return Boolean(baseA && baseB && baseA === baseB);
}

/**
 * Check whether a browser history or tab hostname matches a site adapter's
 * primary domain, sibling `site.json` / `@meta` aliases, subdomains, or
 * well-known platform aliases.
 */
export function matchSiteDomain(
  hostname: string,
  site: Pick<SiteMeta, "domain" | "aliases">,
): boolean {
  const historyCandidates = expandHostAliases(hostname);
  if (historyCandidates.length === 0) return false;

  const siteDomains = [site.domain, ...(site.aliases ?? [])].filter(Boolean);
  if (siteDomains.length === 0) return false;

  for (const siteDomain of siteDomains) {
    const siteCandidates = expandHostAliases(siteDomain);
    for (const h of historyCandidates) {
      for (const s of siteCandidates) {
        if (domainsMatchDirectly(h, s)) {
          return true;
        }
      }
    }
  }

  return false;
}

/**
 * Return all site adapters matching a hostname (sorted by adapter name).
 */
export function findMatchingSites(hostname: string, sites: readonly SiteMeta[]): SiteMeta[] {
  return sites
    .filter((site) => matchSiteDomain(hostname, site))
    .sort((a, b) => a.name.localeCompare(b.name));
}
