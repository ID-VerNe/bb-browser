/**
 * Shared async site adapter catalog loader.
 *
 * Used by both the daemon (with an mtime-validated in-memory cache) and the CLI
 * (for direct fallback paths such as `site recommend`, `site update`, `openclaw`,
 * and `open` domain hints when the daemon is unavailable).
 */

import { readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";

export interface SiteArgDef {
  required?: boolean;
  description?: string;
  /** Optional regular expression pattern that non-empty string arguments must match. */
  pattern?: string;
}

export interface SiteMeta {
  name: string;
  description: string;
  domain: string;
  /** When true, only exact hostname matches (no subdomains) are allowed. */
  strictDomain?: boolean;
  /** Optional same-origin path used to establish the page context when creating a tab. */
  startPath?: string;
  args: Record<string, SiteArgDef>;
  capabilities?: string[];
  readOnly?: boolean;
  example?: string;
  filePath: string;
  source: "local" | "community";
}

/**
 * Validate adapter arguments against `@meta` required and regex `pattern` rules
 * (including legacy aliases `keyword`/`q` -> `query` and `max`/`limit` -> `count`).
 *
 * Shared between daemon `executeSiteAdapter` and CLI OpenClaw `siteRun` so both
 * runtimes enforce identical argument checks before any tab operations.
 */
export function validateSiteArgs(
  site: Pick<SiteMeta, "name" | "args">,
  args: Record<string, string>,
): void {
  const argDefs = site.args || {};
  for (const [argName, argDef] of Object.entries(argDefs)) {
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
      const usage = Object.keys(argDefs)
        .map((a) => {
          const def = argDefs[a];
          return def.required ? `<${a}>` : `[${a}]`;
        })
        .join(" ");
      throw new Error(
        `Missing required argument "${argName}". Usage: bb-browser site ${site.name} ${usage}`,
      );
    }
    if (argDef.pattern !== undefined && rawValue !== undefined && rawValue !== "") {
      let regex: RegExp;
      try {
        regex = new RegExp(argDef.pattern);
      } catch (err) {
        throw new Error(
          `Invalid pattern "${argDef.pattern}" for argument "${argName}" in site adapter "${site.name}": ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      if (typeof rawValue !== "string" || !regex.test(rawValue)) {
        const desc = argDef.description?.trim();
        const detail = desc
          ? `${desc} (expected format: ${argDef.pattern})`
          : `value does not match expected format (pattern: ${argDef.pattern})`;
        throw new Error(
          `Invalid argument "${argName}" for site adapter "${site.name}": ${detail}`,
        );
      }
    }
  }
}

export interface SiteCatalogDirs {
  localDir?: string;
  communityDir?: string;
}

export interface ResolvedSiteCatalogDirs {
  localDir: string;
  communityDir: string;
}

export interface FindSiteOptions extends SiteCatalogDirs {
  /** Optional catalog provider used on direct-probe miss (e.g. daemon cache). */
  getAllSites?: () => Promise<SiteMeta[]>;
}

/**
 * Tokenized, order-independent site search (#299).
 *
 * The query is split on whitespace; every token must match (case-insensitive
 * substring) at least one of the site's name, description, domain, or an
 * argument key/description. Tokens are matched independently of word order,
 * so `reddit user` and `user reddit` are equivalent. An empty/whitespace query
 * matches every site.
 */
export function matchSiteSearch(
  site: Pick<SiteMeta, "name" | "description" | "domain" | "args">,
  query: string,
): boolean {
  const tokens = query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  if (tokens.length === 0) return true;

  const parts: string[] = [
    site.name || "",
    site.description || "",
    site.domain || "",
  ];
  if (site.args && typeof site.args === "object") {
    for (const [argName, argDef] of Object.entries(site.args)) {
      parts.push(argName);
      if (argDef?.description) parts.push(argDef.description);
    }
  }
  const haystack = parts.join(" ").toLowerCase();
  return tokens.every((token) => haystack.includes(token));
}

/** Bound concurrent async file reads during full catalog scans to avoid EMFILE. */
export const SITE_SCAN_CONCURRENCY = 24;

/**
 * Resolve local and community site adapter directories.
 * Reads `BB_BROWSER_HOME` dynamically when explicit overrides are not provided.
 */
export function resolveSiteCatalogDirs(dirs?: SiteCatalogDirs): ResolvedSiteCatalogDirs {
  const bbDir = process.env.BB_BROWSER_HOME || join(homedir(), ".bb-browser");
  return {
    localDir: dirs?.localDir ?? join(bbDir, "sites"),
    communityDir: dirs?.communityDir ?? join(bbDir, "bb-sites"),
  };
}

/**
 * Run an async mapper over `items` with bounded concurrency.
 */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const limit = Math.max(1, Math.min(concurrency, items.length));
  const results = new Array<R>(items.length);
  let nextIndex = 0;

  async function runWorker(): Promise<void> {
    for (;;) {
      const current = nextIndex;
      nextIndex += 1;
      if (current >= items.length) return;
      results[current] = await worker(items[current], current);
    }
  }

  await Promise.all(Array.from({ length: limit }, () => runWorker()));
  return results;
}

/**
 * Parse @meta JSON block (or legacy // @tag comments) from raw adapter source.
 */
export function parseSiteMetaContent(
  content: string,
  filePath: string,
  source: "local" | "community",
  sitesDir: string,
): SiteMeta {
  const relPath = relative(sitesDir, filePath);
  const defaultName = relPath.replace(/\.js$/, "").replace(/\\/g, "/");

  // Parse /* @meta { ... } */ block
  const metaMatch = content.match(/\/\*\s*@meta\s*\n([\s\S]*?)\*\//);
  if (metaMatch) {
    try {
      const metaJson = JSON.parse(metaMatch[1]) as {
        name?: string;
        description?: string;
        domain?: string;
        strictDomain?: unknown;
        startPath?: unknown;
        args?: unknown;
        capabilities?: string[];
        readOnly?: boolean;
        example?: string;
      };
      const parsedArgs: Record<string, SiteArgDef> = {};
      if (metaJson.args && typeof metaJson.args === "object" && !Array.isArray(metaJson.args)) {
        for (const [argName, rawDef] of Object.entries(metaJson.args as Record<string, unknown>)) {
          if (!rawDef || typeof rawDef !== "object" || Array.isArray(rawDef)) continue;
          const def = rawDef as Record<string, unknown>;
          const argDef: SiteArgDef = {};
          if (typeof def.required === "boolean") argDef.required = def.required;
          if (typeof def.description === "string") argDef.description = def.description;
          if (typeof def.pattern === "string") argDef.pattern = def.pattern;
          parsedArgs[argName] = argDef;
        }
      }
      return {
        name: metaJson.name || defaultName,
        description: metaJson.description || "",
        domain: metaJson.domain || "",
        ...(typeof metaJson.strictDomain === "boolean" ? { strictDomain: metaJson.strictDomain } : {}),
        startPath: typeof metaJson.startPath === "string" ? metaJson.startPath : undefined,
        args: parsedArgs,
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

  return meta;
}

/**
 * Asynchronously read and parse @meta from a site adapter JS file.
 * Falls back to legacy // @tag format. Returns null if unreadable.
 */
export async function parseSiteMeta(
  filePath: string,
  source: "local" | "community",
  sitesDir?: string,
): Promise<SiteMeta | null> {
  let content: string;
  try {
    content = await readFile(filePath, "utf-8");
  } catch {
    return null;
  }

  const baseDir =
    sitesDir ??
    (source === "local"
      ? resolveSiteCatalogDirs().localDir
      : resolveSiteCatalogDirs().communityDir);

  return parseSiteMetaContent(content, filePath, source, baseDir);
}

/**
 * Recursively collect all `.js` file paths under `dir` using async readdir.
 * Ignores dot-prefixed directories (e.g. `.git`).
 */
async function collectSiteFiles(dir: string): Promise<string[]> {
  const files: string[] = [];

  async function walk(currentDir: string): Promise<void> {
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
        files.push(fullPath);
      }
    }
    if (subdirs.length > 0) {
      await Promise.all(subdirs.map((sub) => walk(sub)));
    }
  }

  await walk(dir);
  return files;
}

/**
 * Asynchronously walk a directory tree and parse all `.js` site adapter files
 * with bounded read concurrency.
 */
export async function scanSites(
  dir: string,
  source: "local" | "community",
  concurrency = SITE_SCAN_CONCURRENCY,
): Promise<SiteMeta[]> {
  const files = await collectSiteFiles(dir);
  const parsed = await mapWithConcurrency(files, concurrency, (filePath) =>
    parseSiteMeta(filePath, source, dir),
  );
  return parsed.filter((meta): meta is SiteMeta => meta !== null);
}

/**
 * Get all site adapters asynchronously.
 * Local sites override community ones on name collision, sorted alphabetically by name.
 */
export async function getAllSites(dirs?: SiteCatalogDirs): Promise<SiteMeta[]> {
  const { localDir, communityDir } = resolveSiteCatalogDirs(dirs);
  const [community, local] = await Promise.all([
    scanSites(communityDir, "community"),
    scanSites(localDir, "local"),
  ]);

  const byName = new Map<string, SiteMeta>();
  for (const s of community) byName.set(s.name, s);
  for (const s of local) byName.set(s.name, s);

  return Array.from(byName.values()).sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Validate that a site name is safe for direct `<baseDir>/<name>.js` lookup.
 * Rejects empty strings, NUL bytes, backslashes, absolute/drive paths, and `.` / `..` segments.
 */
export function isValidDirectSiteName(name: string): boolean {
  if (!name || name.includes("\0") || name.includes("\\")) return false;
  if (isAbsolute(name) || name.startsWith("/") || /^[a-zA-Z]:/.test(name)) return false;
  const segments = name.split("/");
  for (const seg of segments) {
    if (!seg || seg === "." || seg === "..") return false;
  }
  return true;
}

/**
 * Resolve a safe direct `<baseDir>/<name>.js` candidate path, or null if invalid/escaping.
 */
export function resolveDirectSitePath(baseDir: string, name: string): string | null {
  if (!isValidDirectSiteName(name)) return null;
  const segments = name.split("/");
  const resolvedBase = resolve(baseDir);
  const candidate = resolve(resolvedBase, ...segments) + ".js";
  const rel = relative(resolvedBase, candidate);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) return null;
  return candidate;
}

async function probeDirectSite(
  baseDir: string,
  name: string,
  source: "local" | "community",
): Promise<SiteMeta | null> {
  const candidate = resolveDirectSitePath(baseDir, name);
  if (!candidate) return null;
  try {
    const info = await stat(candidate);
    if (!info.isFile()) return null;
  } catch {
    return null;
  }
  const meta = await parseSiteMeta(candidate, source, baseDir);
  return meta && meta.name === name ? meta : null;
}

/**
 * Find a single site adapter by name.
 *
 * Probes `<name>.js` directly under `LOCAL_SITES_DIR` first and `COMMUNITY_SITES_DIR`
 * second (rejecting path-traversal segments and absolute paths), falling back to a full
 * catalog scan only on a miss.
 */
export async function findSite(
  name: string,
  options?: FindSiteOptions,
): Promise<SiteMeta | null> {
  if (!name) return null;
  const dirs = resolveSiteCatalogDirs(options);

  if (isValidDirectSiteName(name)) {
    const localHit = await probeDirectSite(dirs.localDir, name, "local");
    if (localHit) return localHit;

    const communityHit = await probeDirectSite(dirs.communityDir, name, "community");
    if (communityHit) return communityHit;
  }

  const sites = options?.getAllSites
    ? await options.getAllSites()
    : await getAllSites(dirs);
  return sites.find((s) => s.name === name) ?? null;
}
