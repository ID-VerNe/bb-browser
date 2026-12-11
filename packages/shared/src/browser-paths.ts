/**
 * System Chromium-family browser discovery.
 *
 * The CLI (`cdp-discovery.ts`) and the daemon (`chrome.ts`) both need to find an
 * installed browser before falling back to a managed Chrome for Testing
 * download. They used to keep separate candidate tables, and the daemon's table
 * simply had no `win32` key, so on Windows the daemon could never find a browser
 * the CLI had no trouble launching.
 *
 * This module is the single ordered probe list both sides read. It is free of
 * `os` / `fs` side effects: every host-dependent decision is injected, so the
 * ordering is testable without pinning the host platform.
 *
 * Order matters and is interleaved on purpose. A plain "all absolute paths,
 * then PATH" pass promotes `/usr/bin/chromium` (a snap wrapper on Ubuntu that
 * rejects `--user-data-dir`) above `which google-chrome`, which is how the CLI
 * used to resolve and is the browser a user actually signed into. So each PATH
 * probe sits next to the absolute path it stands in for.
 */

export type BrowserPlatform = "darwin" | "linux" | "win32";

/** An absolute install path, or a bare executable name to resolve on PATH. */
export type BrowserProbe = { readonly path: string } | { readonly onPath: string };

const DARWIN_PROBES: BrowserProbe[] = [
  { path: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" },
  { path: "/Applications/Google Chrome Dev.app/Contents/MacOS/Google Chrome Dev" },
  { path: "/Applications/Google Chrome Beta.app/Contents/MacOS/Google Chrome Beta" },
  { path: "/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary" },
  { path: "/Applications/Chromium.app/Contents/MacOS/Chromium" },
  { path: "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge" },
  { path: "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser" },
  // Last: Arc is Chromium-based but its window handling is its own, and the
  // daemon launches headed with an off-screen --window-position (#11). Only
  // reach for it when nothing else is installed.
  { path: "/Applications/Arc.app/Contents/MacOS/Arc" },
];

const LINUX_PROBES: BrowserProbe[] = [
  { path: "/usr/bin/google-chrome" },
  { path: "/usr/bin/google-chrome-stable" },
  { onPath: "google-chrome" },
  { onPath: "google-chrome-stable" },
  { path: "/usr/bin/chromium" },
  { path: "/usr/bin/chromium-browser" },
  { path: "/snap/bin/chromium" },
  { onPath: "chromium-browser" },
  { onPath: "chromium" },
  { path: "/usr/bin/microsoft-edge" },
  { path: "/usr/bin/brave-browser" },
];

/** Per-user Windows installs, relative to `%LOCALAPPDATA%`. */
const WIN32_LOCAL_APP_DATA_PATHS = [
  // Stable Chrome installed for the current user only — the default location
  // for a non-admin install, and the one #81 was originally reported against.
  "Google\\Chrome\\Application\\chrome.exe",
  "Google\\Chrome Dev\\Application\\chrome.exe",
  "Google\\Chrome SxS\\Application\\chrome.exe",
  "Google\\Chrome Beta\\Application\\chrome.exe",
];

/**
 * Ordered probes for a platform, machine-wide installs before per-user ones.
 *
 * Windows entries are concatenated with a literal backslash instead of
 * `path.join` so the list stays identical no matter which host runs the tests.
 * Windows never probes PATH: there is no `which` there, and Chrome does not put
 * itself on PATH, so it would only add a guaranteed failure.
 */
export function browserProbes(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv = process.env,
): BrowserProbe[] {
  switch (platform) {
    case "darwin":
      return [...DARWIN_PROBES];
    case "linux":
      return [...LINUX_PROBES];
    case "win32": {
      const localAppData = env.LOCALAPPDATA;
      return [
        { path: "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe" },
        { path: "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe" },
        ...(localAppData
          ? WIN32_LOCAL_APP_DATA_PATHS.map((rel) => ({ path: `${localAppData}\\${rel}` }))
          : []),
        { path: "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe" },
        { path: "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe" },
        { path: "C:\\Program Files\\BraveSoftware\\Brave-Browser\\Application\\brave.exe" },
      ];
    }
    default:
      return [];
  }
}

export interface BrowserResolveDeps {
  /** Returns true when the path exists on disk. */
  exists(filePath: string): boolean;
  /** Resolves a bare executable name on PATH. Return null when not found. */
  which(name: string): string | null;
}

/**
 * First installed browser, or null.
 *
 * Walks `browserProbes()` in order. A PATH hit that resolves to a missing file
 * is treated as a miss, not as a match.
 */
export function resolveSystemBrowser(
  platform: NodeJS.Platform,
  deps: BrowserResolveDeps,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  for (const probe of browserProbes(platform, env)) {
    const candidate = "path" in probe ? probe.path : deps.which(probe.onPath);
    if (candidate && deps.exists(candidate)) return candidate;
  }

  return null;
}
