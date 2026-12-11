/**
 * System Chromium-family browser discovery.
 *
 * The CLI (`cdp-discovery.ts`) and the daemon (`chrome.ts`) both need to find an
 * installed browser before falling back to a managed Chrome for Testing
 * download. They used to keep separate candidate tables, and the daemon's table
 * simply had no `win32` entry, so on Windows the daemon could never find a
 * browser the CLI had no trouble launching.
 *
 * This module is the single table both sides read. It is deliberately free of
 * `os` / `fs` side effects: every host-dependent decision is injected, so the
 * candidate ordering is testable without pinning the host platform.
 */

export type BrowserPlatform = "darwin" | "linux" | "win32";

/** Ordered absolute paths, production binaries first. */
const DARWIN_CANDIDATES = [
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Google Chrome Dev.app/Contents/MacOS/Google Chrome Dev",
  "/Applications/Google Chrome Beta.app/Contents/MacOS/Google Chrome Beta",
  "/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/Applications/Arc.app/Contents/MacOS/Arc",
  "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
  "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
];

const LINUX_CANDIDATES = [
  "/usr/bin/google-chrome",
  "/usr/bin/google-chrome-stable",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "/snap/bin/chromium",
  "/usr/bin/microsoft-edge",
  "/usr/bin/brave-browser",
];

/** Bare executable names to probe on PATH when no absolute path hit. */
const LINUX_PATH_NAMES = [
  "google-chrome",
  "google-chrome-stable",
  "chromium-browser",
  "chromium",
];

/** Per-user Windows installs, relative to `%LOCALAPPDATA%`. */
const WIN32_LOCAL_APP_DATA_CANDIDATES = [
  "Google\\Chrome Dev\\Application\\chrome.exe",
  "Google\\Chrome SxS\\Application\\chrome.exe",
  "Google\\Chrome Beta\\Application\\chrome.exe",
];

/**
 * Ordered absolute candidates for a platform.
 *
 * Windows entries are concatenated with a literal backslash instead of
 * `path.join` so the list stays identical no matter which host runs the tests.
 */
export function browserCandidates(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  switch (platform) {
    case "darwin":
      return [...DARWIN_CANDIDATES];
    case "linux":
      return [...LINUX_CANDIDATES];
    case "win32": {
      const localAppData = env.LOCALAPPDATA;
      return [
        "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
        "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
        ...(localAppData
          ? WIN32_LOCAL_APP_DATA_CANDIDATES.map((rel) => `${localAppData}\\${rel}`)
          : []),
        "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
        "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
        "C:\\Program Files\\BraveSoftware\\Brave-Browser\\Application\\brave.exe",
      ];
    }
    default:
      return [];
  }
}

/**
 * Bare executable names to look up on PATH.
 *
 * Windows returns nothing on purpose: there is no `which` there, and Chrome does
 * not put itself on PATH, so probing would only add a guaranteed failure.
 */
export function browserPathNames(platform: NodeJS.Platform): string[] {
  return platform === "linux" ? [...LINUX_PATH_NAMES] : [];
}

export interface BrowserResolveDeps {
  /** Returns true when the path exists and is a file. */
  isFile(filePath: string): boolean;
  /** Resolves a bare executable name on PATH. Return null when not found. */
  which(name: string): string | null;
}

/**
 * First installed browser, or null.
 *
 * Absolute paths win over PATH lookups so a user-installed Google Chrome beats
 * whatever `chromium` happens to come first in PATH.
 */
export function resolveSystemBrowser(
  platform: NodeJS.Platform,
  deps: BrowserResolveDeps,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  for (const candidate of browserCandidates(platform, env)) {
    if (deps.isFile(candidate)) return candidate;
  }

  for (const name of browserPathNames(platform)) {
    const resolved = deps.which(name);
    if (resolved && deps.isFile(resolved)) return resolved;
  }

  return null;
}
