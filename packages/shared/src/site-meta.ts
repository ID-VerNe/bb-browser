/**
 * Shared site adapter metadata parser and directory scanner.
 *
 * Used by both @bb-browser/daemon and @bb-browser/cli to discover and parse
 * local (~/.bb-browser/sites) and community (~/.bb-browser/bb-sites) adapters.
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { DAEMON_DIR } from "./daemon-client.js";

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

export const LOCAL_SITES_DIR = join(DAEMON_DIR, "sites");
export const COMMUNITY_SITES_DIR = join(DAEMON_DIR, "bb-sites");

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type SiteSource = "local" | "community";

export interface ArgDef {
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
  source: SiteSource;
}

// ---------------------------------------------------------------------------
// Scanning & parsing
// ---------------------------------------------------------------------------

/**
 * Parse @meta JSON block from a site adapter JS file.
 * Falls back to legacy // @tag format.
 */
export function parseSiteMeta(filePath: string, source: SiteSource): SiteMeta | null {
  let content: string;
  try {
    content = readFileSync(filePath, "utf-8");
  } catch {
    return null;
  }

  const sitesDir = source === "local" ? LOCAL_SITES_DIR : COMMUNITY_SITES_DIR;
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
 * Walk a directory tree and collect all .js site adapter files.
 */
export function scanSites(dir: string, source: SiteSource): SiteMeta[] {
  if (!existsSync(dir)) return [];
  const sites: SiteMeta[] = [];

  function walk(currentDir: string): void {
    let entries;
    try { entries = readdirSync(currentDir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const fullPath = join(currentDir, entry.name);
      if (entry.isDirectory() && !entry.name.startsWith(".")) {
        walk(fullPath);
      } else if (entry.isFile() && entry.name.endsWith(".js")) {
        const meta = parseSiteMeta(fullPath, source);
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
export function getAllSites(): SiteMeta[] {
  const community = scanSites(COMMUNITY_SITES_DIR, "community");
  const local = scanSites(LOCAL_SITES_DIR, "local");

  const byName = new Map<string, SiteMeta>();
  for (const s of community) byName.set(s.name, s);
  for (const s of local) byName.set(s.name, s);

  return Array.from(byName.values()).sort((a, b) => a.name.localeCompare(b.name));
}
