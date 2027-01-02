/**
 * Chromium profile discovery, classification, resolution, and lock-safe
 * temporary snapshot management.
 *
 * Shared between `@bb-browser/cli` (for `bb-browser profiles` and `--profile`)
 * and `@bb-browser/daemon` (for snapshot ownership tracking, shutdown cleanup,
 * and startup orphan pruning).
 */

import { randomBytes } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { copyFile, lstat, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  resolveBrowserForKind,
  type BrowserKind,
  type BrowserResolveDeps,
} from "./browser-paths.js";
import {
  defaultChromiumUserDataRoots,
  whichOnPath,
  type ChromiumUserDataRoot,
} from "./cdp-discovery.js";
import { isProcessAlive } from "./daemon-client.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface DiscoveredChromeProfile {
  /** Human-readable browser name (e.g. "Google Chrome", "Microsoft Edge"). */
  browser: string;
  /** Canonical short browser ID (e.g. "chrome", "edge", "brave", "chromium"). */
  browserId: BrowserKind;
  /** Display name from `Local State` (`profile.info_cache[dir].name`). */
  name: string;
  /** Profile directory name inside `userDataDir` (e.g. "Default", "Profile 1"). */
  directory: string;
  /** Browser user-data root directory containing `Local State`. */
  userDataDir: string;
  /** Full path to the profile directory (`<userDataDir>/<directory>`). */
  profileDir: string;
  /** Matched browser executable path, or `null` if not found. */
  executablePath: string | null;
  /** Optional signed-in account / email from `Local State` (`user_name`). */
  userName?: string;
}

export interface DiscoverChromeProfilesOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  /** Optional override for the candidate browser user-data roots. */
  roots?: ChromiumUserDataRoot[];
  /** Test seam for reading `Local State`. */
  readFileSync?: (filePath: string, encoding: "utf8") => string;
  /** Test seam for checking file/directory existence. */
  existsSync?: (filePath: string) => boolean;
  /** Test seam for PATH executable resolution. */
  which?: (name: string) => string | null;
}

export type ResolvedProfileSpec =
  | {
      kind: "path";
      input: string;
      userDataDir: string;
      profileKey: string;
    }
  | {
      kind: "named";
      input: string;
      profile: DiscoveredChromeProfile;
      profileKey: string;
    };

export interface ProfileSnapshot {
  /** Path to the temporary snapshot user-data directory. */
  snapshotDir: string;
  /** Profile directory name inside the snapshot (`Default`, `Profile 1`, etc.). */
  profileDirectory: string;
  /** Original profile metadata. */
  source: DiscoveredChromeProfile;
}

export interface SnapshotOwnerMetadata {
  pid: number;
  createdAt: number;
  sourceUserDataDir?: string;
  profileDirectory?: string;
  profileName?: string;
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Lock files that must never be copied into a temporary profile snapshot. */
export const SNAPSHOT_LOCK_FILES = new Set([
  "SingletonLock",
  "SingletonSocket",
  "SingletonCookie",
  "lockfile",
]);

/** Transient cache directories skipped during snapshot copy. */
export const SNAPSHOT_CACHE_DIRS = new Set([
  "Cache",
  "Code Cache",
  "GPUCache",
  "GrShaderCache",
  "ShaderCache",
]);

/** Hidden metadata file written inside each temporary snapshot directory. */
export const SNAPSHOT_OWNER_FILE = ".bb-snapshot-owner.json";

/** SQLite state files whose `-wal` and `-shm` sidecars must be copied together. */
export const SQLITE_STATE_FILES = new Set(["Cookies", "Login Data", "Web Data"]);

// ---------------------------------------------------------------------------
// Local State parsing & discovery
// ---------------------------------------------------------------------------

interface LocalStateInfoCacheEntry {
  name?: unknown;
  shortcut_name?: unknown;
  gaia_name?: unknown;
  user_name?: unknown;
}

/**
 * Parse a Chromium `Local State` JSON payload into discovered profiles for a
 * single browser user-data root. Malformed JSON or missing `profile.info_cache`
 * safely returns an empty array.
 */
export function parseLocalStateProfiles(
  content: string,
  root: ChromiumUserDataRoot,
  executablePath: string | null,
  options: {
    platform?: NodeJS.Platform;
    existsSync?: (filePath: string) => boolean;
  } = {},
): DiscoveredChromeProfile[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return [];
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return [];
  }

  const profileSection = (parsed as Record<string, unknown>).profile;
  if (!profileSection || typeof profileSection !== "object" || Array.isArray(profileSection)) {
    return [];
  }

  const infoCache = (profileSection as Record<string, unknown>).info_cache;
  if (!infoCache || typeof infoCache !== "object" || Array.isArray(infoCache)) {
    return [];
  }

  const pathApi = (options.platform ?? process.platform) === "win32" ? path.win32 : path;
  const checkExists = options.existsSync;
  const results: DiscoveredChromeProfile[] = [];

  for (const [directory, rawEntry] of Object.entries(infoCache as Record<string, unknown>)) {
    if (!directory || directory === "." || directory === ".." || directory.includes("/") || directory.includes("\\")) {
      continue;
    }
    if (!rawEntry || typeof rawEntry !== "object" || Array.isArray(rawEntry)) {
      continue;
    }

    const profileDir = pathApi.join(root.userDataDir, directory);
    if (checkExists && !checkExists(profileDir)) {
      continue;
    }

    const entry = rawEntry as LocalStateInfoCacheEntry;
    const rawName =
      (typeof entry.name === "string" && entry.name.trim()) ||
      (typeof entry.shortcut_name === "string" && entry.shortcut_name.trim()) ||
      (typeof entry.gaia_name === "string" && entry.gaia_name.trim()) ||
      directory;
    const userName =
      typeof entry.user_name === "string" && entry.user_name.trim()
        ? entry.user_name.trim()
        : undefined;

    results.push({
      browser: root.browser,
      browserId: root.browserId,
      name: rawName,
      directory,
      userDataDir: root.userDataDir,
      profileDir,
      executablePath,
      ...(userName ? { userName } : {}),
    });
  }

  // Stable order: Default first, then Profile N / alphabetical by directory.
  results.sort((a, b) => {
    if (a.directory === "Default" && b.directory !== "Default") return -1;
    if (b.directory === "Default" && a.directory !== "Default") return 1;
    return a.directory.localeCompare(b.directory, undefined, { numeric: true });
  });

  return results;
}

/**
 * Scan installed Chromium-family user-data roots on the current platform and
 * return all discovered local browser profiles.
 */
export function discoverChromeProfiles(
  options: DiscoverChromeProfilesOptions = {},
): DiscoveredChromeProfile[] {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const pathApi = platform === "win32" ? path.win32 : path;
  const exists = options.existsSync ?? existsSync;
  const readText = options.readFileSync ?? ((p: string, enc: "utf8") => readFileSync(p, enc));
  const which = options.which ?? whichOnPath;
  const resolveDeps: BrowserResolveDeps = { exists, which };

  const roots =
    options.roots ??
    defaultChromiumUserDataRoots({
      platform,
      env,
      homeDir: options.homeDir,
    });

  const allProfiles: DiscoveredChromeProfile[] = [];
  for (const root of roots) {
    const localStatePath = pathApi.join(root.userDataDir, "Local State");
    if (!exists(localStatePath)) {
      continue;
    }

    let content: string;
    try {
      content = readText(localStatePath, "utf8");
    } catch {
      continue;
    }

    const executablePath = resolveBrowserForKind(root.browserId, platform, resolveDeps, env);
    const profiles = parseLocalStateProfiles(content, root, executablePath, {
      platform,
      existsSync: exists,
    });
    allProfiles.push(...profiles);
  }

  return allProfiles;
}

// ---------------------------------------------------------------------------
// Profile classification & resolution
// ---------------------------------------------------------------------------

const WINDOWS_DRIVE_PATTERN = /^[a-zA-Z]:([\\/]|$)/;

/**
 * Expand `~` and resolve relative profile paths to an absolute path.
 */
export function expandProfilePath(
  value: string,
  options: { homeDir?: string; cwd?: string; platform?: NodeJS.Platform } = {},
): string {
  const trimmed = value.trim();
  const home = options.homeDir ?? os.homedir();
  const cwd = options.cwd ?? process.cwd();
  const platform = options.platform ?? process.platform;
  const pathApi = platform === "win32" ? path.win32 : path;

  if (trimmed === "~") {
    return home;
  }
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return pathApi.resolve(home, trimmed.slice(2));
  }
  if (pathApi.isAbsolute(trimmed) || WINDOWS_DRIVE_PATTERN.test(trimmed)) {
    return pathApi.normalize(trimmed);
  }
  return pathApi.resolve(cwd, trimmed);
}

/**
 * Classify whether a `--profile` value refers to a custom persistent directory
 * path rather than a named local Chrome profile.
 *
 * Treated as a path when:
 * - starts with `/`, `./`, `../`, `~`, `\\`
 * - starts with a Windows drive prefix (`C:\`, `C:/`, `C:`)
 * - points to an existing directory on disk
 */
export function isProfilePath(
  value: string,
  options: {
    homeDir?: string;
    cwd?: string;
    platform?: NodeJS.Platform;
    isDirectory?: (dirPath: string) => boolean;
  } = {},
): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;

  if (
    trimmed.startsWith("/") ||
    trimmed.startsWith("./") ||
    trimmed.startsWith("../") ||
    trimmed === "." ||
    trimmed === ".." ||
    trimmed === "~" ||
    trimmed.startsWith("~/") ||
    trimmed.startsWith("~\\") ||
    trimmed.startsWith(".\\") ||
    trimmed.startsWith("..\\") ||
    trimmed.startsWith("\\\\") ||
    WINDOWS_DRIVE_PATTERN.test(trimmed)
  ) {
    return true;
  }

  const expanded = expandProfilePath(trimmed, options);
  const checkIsDir =
    options.isDirectory ??
    ((p: string) => {
      try {
        return statSync(p).isDirectory();
      } catch {
        return false;
      }
    });
  return checkIsDir(expanded);
}

function browserAliases(profile: DiscoveredChromeProfile): string[] {
  const aliases = [profile.browserId.toLowerCase(), profile.browser.toLowerCase()];
  if (profile.browserId === "chrome") {
    aliases.push("google-chrome", "google chrome");
  } else if (profile.browserId === "edge") {
    aliases.push("microsoft-edge", "msedge");
  } else if (profile.browserId === "brave") {
    aliases.push("brave-browser");
  }
  return aliases;
}

function formatProfileList(profiles: readonly DiscoveredChromeProfile[]): string {
  if (profiles.length === 0) {
    return "  (no local Chromium profiles found)";
  }
  return profiles
    .map((p) => `  - ${p.browserId}:${p.name} (directory: ${p.directory}, browser: ${p.browser})`)
    .join("\n");
}

export interface ResolveProfileSpecOptions extends DiscoverChromeProfilesOptions {
  cwd?: string;
  isDirectory?: (dirPath: string) => boolean;
  /** Optional pre-discovered profiles list (test seam). */
  profiles?: DiscoveredChromeProfile[];
}

/**
 * Resolve a `--profile <name|path>` (or `BB_BROWSER_PROFILE`) value into either
 * a custom persistent profile path or a matched local Chromium profile.
 *
 * Supports `<browser>:<profile>` disambiguation (e.g. `chrome:Work`,
 * `edge:Default`). Throws a clear error listing available profiles when a named
 * profile does not match or matches ambiguously.
 */
export function resolveProfileSpec(
  rawValue: string,
  options: ResolveProfileSpecOptions = {},
): ResolvedProfileSpec {
  const trimmed = rawValue.trim();
  if (!trimmed) {
    throw new Error("--profile value cannot be empty.");
  }

  if (isProfilePath(trimmed, options)) {
    const userDataDir = expandProfilePath(trimmed, options);
    return {
      kind: "path",
      input: trimmed,
      userDataDir,
      profileKey: `path:${userDataDir}`,
    };
  }

  const profiles = options.profiles ?? discoverChromeProfiles(options);

  // Check for `<browser>:<profile>` disambiguation syntax.
  let browserFilter: string | null = null;
  let profileQuery = trimmed;
  const colonIndex = trimmed.indexOf(":");
  if (colonIndex > 0) {
    browserFilter = trimmed.slice(0, colonIndex).trim().toLowerCase();
    profileQuery = trimmed.slice(colonIndex + 1).trim();
  }

  const candidates = browserFilter
    ? profiles.filter((p) => browserAliases(p).includes(browserFilter!))
    : profiles;

  const queryLower = profileQuery.toLowerCase();
  const exactMatches = candidates.filter(
    (p) => p.name === profileQuery || p.directory === profileQuery,
  );
  const matches =
    exactMatches.length > 0
      ? exactMatches
      : candidates.filter(
          (p) =>
            p.name.toLowerCase() === queryLower ||
            p.directory.toLowerCase() === queryLower,
        );

  if (matches.length === 1) {
    const matched = matches[0];
    return {
      kind: "named",
      input: trimmed,
      profile: matched,
      profileKey: `named:${matched.userDataDir}::${matched.directory}`,
    };
  }

  if (matches.length > 1) {
    const list = matches
      .map((p) => `  - ${p.browserId}:${p.name} (directory: ${p.directory}, browser: ${p.browser})`)
      .join("\n");
    throw new Error(
      `Ambiguous --profile "${trimmed}" matched multiple local profiles:\n${list}\n` +
        `Disambiguate with "<browser>:<profile>" (for example: --profile "${matches[0].browserId}:${matches[0].name}").`,
    );
  }

  if (profiles.length === 0) {
    throw new Error(
      `Profile "${trimmed}" not found: no local Chromium profiles were discovered.\n` +
        `Run 'bb-browser profiles' to inspect discovered profiles, or pass a directory path (e.g. --profile ~/.bb-profiles/my-profile).`,
    );
  }

  throw new Error(
    `Profile "${trimmed}" not found. Available local profiles:\n${formatProfileList(profiles)}\n` +
      `Run 'bb-browser profiles' to list all profiles, or pass a directory path for a custom persistent profile.`,
  );
}

// ---------------------------------------------------------------------------
// Lock-safe temporary profile snapshot
// ---------------------------------------------------------------------------

export function getProfileSnapshotsDir(bbBrowserHome?: string): string {
  const home = bbBrowserHome || process.env.BB_BROWSER_HOME || path.join(os.homedir(), ".bb-browser");
  return path.join(home, "browser", "snapshots");
}

function sanitizeSlug(input: string): string {
  const slug = input
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug.slice(0, 40) || "profile";
}

function isExcludedName(name: string): boolean {
  if (SNAPSHOT_LOCK_FILES.has(name) || name.toLowerCase() === "lockfile") {
    return true;
  }
  if (SNAPSHOT_CACHE_DIRS.has(name)) {
    return true;
  }
  return false;
}

/**
 * Copy a single file with a read-buffer fallback when `copyFile` hits a lock
 * error (`EBUSY`, `EACCES`, `EPERM`) on Windows/active Chrome profiles.
 */
async function copyFileLockSafe(src: string, dest: string): Promise<void> {
  try {
    await copyFile(src, dest);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === "ENOENT") {
      return;
    }
    if (code === "EBUSY" || code === "EACCES" || code === "EPERM") {
      try {
        const data = await readFile(src);
        await writeFile(dest, data);
        return;
      } catch {
        // File is exclusively locked and unreadable; skip rather than failing the whole snapshot.
        return;
      }
    }
    throw error;
  }
}

const SNAPSHOT_COPY_CONCURRENCY = 24;

type ConcurrencyLimiter = <T>(fn: () => Promise<T>) => Promise<T>;

function createConcurrencyLimiter(maxConcurrent: number): ConcurrencyLimiter {
  let active = 0;
  const queue: Array<() => void> = [];
  return async <T>(fn: () => Promise<T>): Promise<T> => {
    if (active >= maxConcurrent) {
      await new Promise<void>((resolve) => queue.push(resolve));
    } else {
      active++;
    }
    try {
      return await fn();
    } finally {
      const resume = queue.shift();
      if (resume) {
        resume();
      } else {
        active--;
      }
    }
  };
}

/**
 * Copy a SQLite database file together with its `-wal` and `-shm` sidecars
 * back-to-back so the snapshot sees a consistent WAL state.
 */
async function copySqliteWithSidecars(srcFile: string, destFile: string): Promise<void> {
  await copyFileLockSafe(srcFile, destFile);
  for (const suffix of ["-wal", "-shm"]) {
    await copyFileLockSafe(`${srcFile}${suffix}`, `${destFile}${suffix}`);
  }
}

async function copyProfileTree(
  srcDir: string,
  destDir: string,
  runLimited: ConcurrencyLimiter,
): Promise<void> {
  await mkdir(destDir, { recursive: true });
  let entries;
  try {
    entries = await readdir(srcDir, { withFileTypes: true });
  } catch {
    return;
  }

  // Pre-collect -wal/-shm sidecar names for present SQLITE_STATE_FILES entries
  // before scheduling concurrent copies so sidecars never race with their parent DB.
  const handledSidecars = new Set<string>();
  for (const entry of entries) {
    if (
      SQLITE_STATE_FILES.has(entry.name) &&
      !entry.isSymbolicLink() &&
      !entry.isDirectory()
    ) {
      handledSidecars.add(`${entry.name}-wal`);
      handledSidecars.add(`${entry.name}-shm`);
    }
  }

  const tasks: Array<Promise<void>> = [];

  for (const entry of entries) {
    if (isExcludedName(entry.name)) {
      continue;
    }
    if (handledSidecars.has(entry.name)) {
      continue;
    }

    // Skip symlinks, sockets, FIFOs, and device nodes so Chrome lock symlinks
    // or IPC sockets never break the copy.
    if (
      entry.isSymbolicLink() ||
      entry.isSocket() ||
      entry.isFIFO() ||
      entry.isBlockDevice() ||
      entry.isCharacterDevice()
    ) {
      continue;
    }

    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, entry.name);

    let isDir = entry.isDirectory();
    let isFile = entry.isFile();
    if (!isDir && !isFile) {
      // Fall back to lstat only when Dirent reports an unknown type (e.g. FUSE/NFS).
      let stat;
      try {
        stat = await lstat(srcPath);
      } catch {
        continue;
      }
      if (stat.isSymbolicLink()) {
        continue;
      }
      isDir = stat.isDirectory();
      isFile = stat.isFile();
    }

    if (isDir) {
      // Never hold a concurrency slot across recursive directory traversal to avoid deadlock.
      tasks.push(copyProfileTree(srcPath, destPath, runLimited));
    } else if (isFile) {
      if (SQLITE_STATE_FILES.has(entry.name)) {
        tasks.push(runLimited(() => copySqliteWithSidecars(srcPath, destPath)));
      } else {
        tasks.push(runLimited(() => copyFileLockSafe(srcPath, destPath)));
      }
    }
  }

  await Promise.all(tasks);
}

/**
 * Write or update the owner PID metadata file inside a snapshot directory.
 */
export function writeSnapshotOwner(
  snapshotDir: string,
  metadata: SnapshotOwnerMetadata,
): void {
  mkdirSync(snapshotDir, { recursive: true });
  writeFileSync(
    path.join(snapshotDir, SNAPSHOT_OWNER_FILE),
    JSON.stringify(metadata),
    { encoding: "utf8", mode: 0o600 },
  );
}

/**
 * Create a lock-safe temporary snapshot of a named local Chromium profile under
 * `<BB_BROWSER_HOME>/browser/snapshots/<slug>-<id>`.
 *
 * Copies `Local State` and the target profile directory while skipping lock
 * files and transient caches, and copying SQLite state files with their
 * `-wal`/`-shm` sidecars. Never modifies the original profile directory.
 */
export async function createProfileSnapshot(
  profile: DiscoveredChromeProfile,
  options: {
    bbBrowserHome?: string;
    pid?: number;
  } = {},
): Promise<ProfileSnapshot> {
  const snapshotsRoot = getProfileSnapshotsDir(options.bbBrowserHome);
  await mkdir(snapshotsRoot, { recursive: true, mode: 0o700 });

  const slug = sanitizeSlug(`${profile.browserId}-${profile.directory}`);
  const id = randomBytes(4).toString("hex");
  const snapshotDir = path.join(snapshotsRoot, `${slug}-${id}`);
  await mkdir(snapshotDir, { recursive: true, mode: 0o700 });

  const ownerMetadata: SnapshotOwnerMetadata = {
    pid: options.pid ?? process.pid,
    createdAt: Date.now(),
    sourceUserDataDir: profile.userDataDir,
    profileDirectory: profile.directory,
    profileName: profile.name,
  };
  await writeFile(
    path.join(snapshotDir, SNAPSHOT_OWNER_FILE),
    JSON.stringify(ownerMetadata),
    { encoding: "utf8", mode: 0o600 },
  );

  const runLimited = createConcurrencyLimiter(SNAPSHOT_COPY_CONCURRENCY);

  // Copy top-level `Local State` (contains encryption key metadata / profile cache)
  // and the target profile directory itself. Both handle missing sources asynchronously.
  const localStateSrc = path.join(profile.userDataDir, "Local State");
  const targetProfileDest = path.join(snapshotDir, profile.directory);
  await Promise.all([
    runLimited(() => copyFileLockSafe(localStateSrc, path.join(snapshotDir, "Local State"))),
    copyProfileTree(profile.profileDir, targetProfileDest, runLimited),
  ]);

  return {
    snapshotDir,
    profileDirectory: profile.directory,
    source: profile,
  };
}

/**
 * Check whether `targetDir` is strictly inside `<bbBrowserHome>/browser/snapshots`.
 * Prevents accidental deletion of persistent user profile directories.
 */
export function isSnapshotDirectory(targetDir: string, bbBrowserHome?: string): boolean {
  const snapshotsRoot = path.resolve(getProfileSnapshotsDir(bbBrowserHome));
  const resolvedTarget = path.resolve(targetDir);
  const rel = path.relative(snapshotsRoot, resolvedTarget);
  return Boolean(rel) && !rel.startsWith("..") && !path.isAbsolute(rel);
}

/**
 * Remove a temporary profile snapshot directory. Refuses to delete any path
 * outside `<bbBrowserHome>/browser/snapshots`.
 */
export function removeProfileSnapshot(snapshotDir: string, bbBrowserHome?: string): boolean {
  if (!isSnapshotDirectory(snapshotDir, bbBrowserHome)) {
    return false;
  }
  if (!existsSync(snapshotDir)) {
    return false;
  }
  try {
    rmSync(snapshotDir, { recursive: true, force: true });
    return true;
  } catch {
    return false;
  }
}

export interface PruneOrphanedSnapshotsOptions {
  bbBrowserHome?: string;
  /** Snapshot directory currently in use by this process (never pruned). */
  excludeDir?: string;
  /** Test seam for PID liveness check. */
  isAlive?: (pid: number) => boolean;
}

/**
 * Delete orphaned temporary snapshot directories whose owner PID is no longer
 * alive. Safe to call on daemon startup.
 */
export function pruneOrphanedProfileSnapshots(
  options: PruneOrphanedSnapshotsOptions = {},
): string[] {
  const snapshotsRoot = getProfileSnapshotsDir(options.bbBrowserHome);
  if (!existsSync(snapshotsRoot)) {
    return [];
  }

  const isAlive = options.isAlive ?? isProcessAlive;
  const excludeResolved = options.excludeDir ? path.resolve(options.excludeDir) : null;
  const pruned: string[] = [];

  let entries: string[];
  try {
    entries = readdirSync(snapshotsRoot);
  } catch {
    return [];
  }

  for (const name of entries) {
    const dirPath = path.join(snapshotsRoot, name);
    const resolvedDir = path.resolve(dirPath);
    if (excludeResolved && resolvedDir === excludeResolved) {
      continue;
    }

    try {
      const stat = lstatSync(dirPath);
      if (!stat.isDirectory() || stat.isSymbolicLink()) {
        continue;
      }
    } catch {
      continue;
    }

    let ownerPid: number | null = null;
    try {
      const raw = readFileSync(path.join(dirPath, SNAPSHOT_OWNER_FILE), "utf8");
      const meta = JSON.parse(raw) as Partial<SnapshotOwnerMetadata>;
      if (typeof meta.pid === "number" && Number.isInteger(meta.pid) && meta.pid > 0) {
        ownerPid = meta.pid;
      }
    } catch {
      // Missing or corrupt owner file -> treat as orphaned.
    }

    if (ownerPid !== null && isAlive(ownerPid)) {
      continue;
    }

    if (removeProfileSnapshot(dirPath, options.bbBrowserHome)) {
      pruned.push(dirPath);
    }
  }

  return pruned;
}
