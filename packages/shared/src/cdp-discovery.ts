/**
 * Shared Chrome DevTools Protocol (CDP) discovery helpers.
 *
 * Canonical implementations of loopback checks, `DevToolsActivePort` candidate
 * paths and parsing, and `PATH` executable lookup shared between
 * `@bb-browser/cli` and `@bb-browser/daemon`.
 */

import { execSync, type ExecSyncOptionsWithStringEncoding } from "node:child_process";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { BrowserKind } from "./browser-paths.js";

export interface CdpEndpoint {
  host: string;
  port: number;
  browserWebSocketUrl?: string;
}

export interface ChromiumUserDataRoot {
  browserId: BrowserKind;
  browser: string;
  userDataDir: string;
}

/** Loopback-only check shared by discovery and Chrome ownership decisions. */
export function isLocalHost(host: string): boolean {
  return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
}

export interface DevToolsActivePortFilesOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
}

/**
 * Default `DevToolsActivePort` file locations for the target platform.
 *
 * Honors `BB_BROWSER_DEVTOOLS_ACTIVE_PORT_FILE` when set.
 */
export function defaultDevToolsActivePortFiles(
  options: DevToolsActivePortFilesOptions = {},
): string[] {
  const env = options.env ?? process.env;
  if (env.BB_BROWSER_DEVTOOLS_ACTIVE_PORT_FILE) {
    return [env.BB_BROWSER_DEVTOOLS_ACTIVE_PORT_FILE];
  }

  const platform = options.platform ?? process.platform;
  const home = options.homeDir ?? os.homedir();
  const pathApi = platform === "win32" ? path.win32 : path;

  if (platform === "darwin") {
    return [
      pathApi.join(home, "Library/Application Support/Google/Chrome/DevToolsActivePort"),
      pathApi.join(home, "Library/Application Support/Google/Chrome Beta/DevToolsActivePort"),
      pathApi.join(home, "Library/Application Support/Google/Chrome Canary/DevToolsActivePort"),
      pathApi.join(home, "Library/Application Support/Microsoft Edge/DevToolsActivePort"),
      pathApi.join(home, "Library/Application Support/BraveSoftware/Brave-Browser/DevToolsActivePort"),
    ];
  }

  if (platform === "win32") {
    const localAppData = env.LOCALAPPDATA ?? "";
    return [
      pathApi.join(localAppData, "Google/Chrome/User Data/DevToolsActivePort"),
      pathApi.join(localAppData, "Microsoft/Edge/User Data/DevToolsActivePort"),
      pathApi.join(localAppData, "BraveSoftware/Brave-Browser/User Data/DevToolsActivePort"),
    ].filter((file) => pathApi.isAbsolute(file));
  }

  return [
    pathApi.join(home, ".config/google-chrome/DevToolsActivePort"),
    pathApi.join(home, ".config/chromium/DevToolsActivePort"),
    pathApi.join(home, ".config/microsoft-edge/DevToolsActivePort"),
    pathApi.join(home, ".config/BraveSoftware/Brave-Browser/DevToolsActivePort"),
  ];
}

/**
 * Default Chromium-family user-data root directories for the target platform.
 * Reuses the same cross-platform locations as `defaultDevToolsActivePortFiles()`
 * plus additional Chromium/Beta/Canary roots for local profile discovery.
 */
export function defaultChromiumUserDataRoots(
  options: DevToolsActivePortFilesOptions = {},
): ChromiumUserDataRoot[] {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const home = options.homeDir ?? os.homedir();
  const pathApi = platform === "win32" ? path.win32 : path;

  if (platform === "darwin") {
    return [
      {
        browserId: "chrome",
        browser: "Google Chrome",
        userDataDir: pathApi.join(home, "Library/Application Support/Google/Chrome"),
      },
      {
        browserId: "chrome-beta",
        browser: "Google Chrome Beta",
        userDataDir: pathApi.join(home, "Library/Application Support/Google/Chrome Beta"),
      },
      {
        browserId: "chrome-canary",
        browser: "Google Chrome Canary",
        userDataDir: pathApi.join(home, "Library/Application Support/Google/Chrome Canary"),
      },
      {
        browserId: "chromium",
        browser: "Chromium",
        userDataDir: pathApi.join(home, "Library/Application Support/Chromium"),
      },
      {
        browserId: "edge",
        browser: "Microsoft Edge",
        userDataDir: pathApi.join(home, "Library/Application Support/Microsoft Edge"),
      },
      {
        browserId: "brave",
        browser: "Brave Browser",
        userDataDir: pathApi.join(home, "Library/Application Support/BraveSoftware/Brave-Browser"),
      },
    ];
  }

  if (platform === "win32") {
    const localAppData = env.LOCALAPPDATA ?? "";
    const candidates: ChromiumUserDataRoot[] = [
      {
        browserId: "chrome",
        browser: "Google Chrome",
        userDataDir: pathApi.join(localAppData, "Google/Chrome/User Data"),
      },
      {
        browserId: "chrome-beta",
        browser: "Google Chrome Beta",
        userDataDir: pathApi.join(localAppData, "Google/Chrome Beta/User Data"),
      },
      {
        browserId: "chrome-canary",
        browser: "Google Chrome Canary",
        userDataDir: pathApi.join(localAppData, "Google/Chrome SxS/User Data"),
      },
      {
        browserId: "chromium",
        browser: "Chromium",
        userDataDir: pathApi.join(localAppData, "Chromium/User Data"),
      },
      {
        browserId: "edge",
        browser: "Microsoft Edge",
        userDataDir: pathApi.join(localAppData, "Microsoft/Edge/User Data"),
      },
      {
        browserId: "brave",
        browser: "Brave Browser",
        userDataDir: pathApi.join(localAppData, "BraveSoftware/Brave-Browser/User Data"),
      },
    ];
    return candidates.filter((entry) => pathApi.isAbsolute(entry.userDataDir));
  }

  return [
    {
      browserId: "chrome",
      browser: "Google Chrome",
      userDataDir: pathApi.join(home, ".config/google-chrome"),
    },
    {
      browserId: "chrome-beta",
      browser: "Google Chrome Beta",
      userDataDir: pathApi.join(home, ".config/google-chrome-beta"),
    },
    {
      browserId: "chromium",
      browser: "Chromium",
      userDataDir: pathApi.join(home, ".config/chromium"),
    },
    {
      browserId: "edge",
      browser: "Microsoft Edge",
      userDataDir: pathApi.join(home, ".config/microsoft-edge"),
    },
    {
      browserId: "brave",
      browser: "Brave Browser",
      userDataDir: pathApi.join(home, ".config/BraveSoftware/Brave-Browser"),
    },
  ];
}

/**
 * Parses a `DevToolsActivePort` file payload and returns a matching
 * `CdpEndpoint` for `host` (and `port` when specified), or `null` if invalid
 * or mismatched. When `port` is omitted, any valid TCP port (`1..65535`) is
 * accepted so personal browser `DevToolsActivePort` files can be discovered
 * without pre-selecting a port.
 */
export function parseDevToolsActivePort(
  content: string,
  host: string,
  port?: number,
): CdpEndpoint | null {
  const [rawPort, rawPath] = content.trim().split(/\r?\n/);
  const trimmedPort = rawPort?.trim() ?? "";
  if (!/^\d+$/.test(trimmedPort)) {
    return null;
  }
  const activePort = Number.parseInt(trimmedPort, 10);
  const browserPath = rawPath?.trim();
  if (
    !Number.isInteger(activePort) ||
    activePort < 1 ||
    activePort > 65535 ||
    !browserPath?.startsWith("/devtools/browser")
  ) {
    return null;
  }
  if (port !== undefined && activePort !== port) {
    return null;
  }

  return {
    host,
    port: activePort,
    browserWebSocketUrl: `ws://${host}:${activePort}${browserPath}`,
  };
}

export interface TryDevToolsActivePortSyncOptions {
  /** Override the candidate `DevToolsActivePort` file list. */
  files?: string[];
}

/**
 * Synchronous `DevToolsActivePort` lookup without WebSocket liveness probing.
 * Used by the daemon.
 */
export function tryDevToolsActivePortSync(
  host: string,
  port?: number,
  options: TryDevToolsActivePortSyncOptions = {},
): CdpEndpoint | null {
  if (!isLocalHost(host)) return null;

  const files = options.files ?? defaultDevToolsActivePortFiles();
  for (const file of files) {
    try {
      const endpoint = parseDevToolsActivePort(readFileSync(file, "utf8"), host, port);
      if (endpoint) {
        return endpoint;
      }
    } catch {}
  }

  return null;
}

export interface TryDevToolsActivePortOptions {
  /**
   * Optional liveness verifier invoked with `endpoint.browserWebSocketUrl`.
   * Returning `false` rejects stale files so lookup continues.
   */
  verifyLiveness?: (wsUrl: string) => Promise<boolean> | boolean;
  /** Override the candidate `DevToolsActivePort` file list. */
  files?: string[];
}

/**
 * Asynchronous `DevToolsActivePort` lookup with optional liveness verification.
 * Used by the CLI (which supplies `canUpgradeWebSocket` as `verifyLiveness`).
 */
export async function tryDevToolsActivePort(
  host: string,
  port?: number,
  options: TryDevToolsActivePortOptions = {},
): Promise<CdpEndpoint | null> {
  if (!isLocalHost(host)) return null;

  const files = options.files ?? defaultDevToolsActivePortFiles();
  for (const file of files) {
    try {
      const endpoint = parseDevToolsActivePort(await readFile(file, "utf8"), host, port);
      if (!endpoint) {
        continue;
      }

      if (options.verifyLiveness) {
        const wsUrl = endpoint.browserWebSocketUrl;
        if (!wsUrl || !(await options.verifyLiveness(wsUrl))) {
          continue;
        }
      }

      return endpoint;
    } catch {}
  }

  return null;
}

export interface WhichOnPathOptions {
  /** Subprocess timeout in milliseconds passed to `execSync`. Omitted when undefined. */
  timeoutMs?: number;
  /**
   * Controls how stderr is suppressed:
   * - `"ignore"` (default): runs `which <name>` with `stdio: ["ignore", "pipe", "ignore"]`.
   * - `"devnull"`: runs `which <name> 2>/dev/null` with `stdio: ["pipe", "pipe", "pipe"]`.
   */
  stderr?: "ignore" | "devnull";
  /** Optional test seam overriding `execSync`. */
  exec?: (command: string, options: ExecSyncOptionsWithStringEncoding) => string;
}

/** Resolves a bare executable name on PATH via `which`, returning `null` if not found. */
export function whichOnPath(name: string, options: WhichOnPathOptions = {}): string | null {
  const { timeoutMs, stderr = "ignore", exec = execSync } = options;
  const command = stderr === "devnull" ? `which ${name} 2>/dev/null` : `which ${name}`;
  const execOptions: ExecSyncOptionsWithStringEncoding = {
    encoding: "utf8",
    stdio: stderr === "devnull" ? ["pipe", "pipe", "pipe"] : ["ignore", "pipe", "ignore"],
    ...(timeoutMs !== undefined ? { timeout: timeoutMs } : {}),
  };

  try {
    const resolved = exec(command, execOptions).trim();
    return resolved || null;
  } catch {
    return null;
  }
}
