/**
 * Shared Chrome DevTools Protocol (CDP) discovery helpers.
 *
 * Canonical implementations of loopback checks, `DevToolsActivePort` candidate
 * paths and parsing, and `PATH` executable lookup shared between
 * `@bb-browser/cli` and `@bb-browser/daemon`.
 */

import { execSync, type ExecSyncOptionsWithStringEncoding } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, constants as fsConstants, existsSync, readFileSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { BrowserKind } from "./browser-paths.js";

export type CdpProtocol = "http" | "https";

export interface CdpEndpoint {
  host: string;
  port: number;
  /** HTTP discovery protocol (`"http"` or `"https"`). Defaults to `"http"` when omitted. */
  protocol?: CdpProtocol;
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

/** Format host for URL interpolation, bracketing bare IPv6 literals. */
export function formatHostForUrl(host: string): string {
  return host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
}

const SENSITIVE_QUERY_KEY_RE =
  /^(api[_-]?key|token|access[_-]?token|auth|authorization|key|secret|password|passwd|jwt|bearer|session|sig|signature|credential|credentials)$/i;

/**
 * Redact embedded URL credentials (`user:pass@`) and sensitive query parameter
 * values (such as `?apiKey=...` or `?token=...`) for safe logging and errors.
 */
export function redactCdpUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return trimmed;
  try {
    const parsed = new URL(trimmed);
    const hasAuth = Boolean(parsed.username || parsed.password);
    let queryModified = false;
    const redactedParams: string[] = [];
    for (const [key, value] of parsed.searchParams.entries()) {
      if (SENSITIVE_QUERY_KEY_RE.test(key)) {
        redactedParams.push(`${encodeURIComponent(key)}=<redacted>`);
        queryModified = true;
      } else {
        redactedParams.push(`${encodeURIComponent(key)}=${encodeURIComponent(value)}`);
      }
    }
    if (!hasAuth && !queryModified) {
      return trimmed;
    }
    const authPrefix = hasAuth ? "<redacted>@" : "";
    const portPart = parsed.port ? `:${parsed.port}` : "";
    const searchPart = redactedParams.length > 0 ? `?${redactedParams.join("&")}` : "";
    return `${parsed.protocol}//${authPrefix}${parsed.hostname}${portPart}${parsed.pathname}${searchPart}${parsed.hash}`;
  } catch {
    return redactSensitiveText(trimmed);
  }
}

const SENSITIVE_TEXT_PATTERNS: ReadonlyArray<[RegExp, string]> = [
  [/Bearer\s+[A-Za-z0-9._~+/=-]{4,}/gi, "Bearer <redacted>"],
  [/Basic\s+[A-Za-z0-9+/=]{4,}/gi, "Basic <redacted>"],
  [/([a-z][a-z0-9+.-]*:\/\/)([^/\s@:]+:[^/\s@]*@)/gi, "$1<redacted>@"],
  [
    /([?&](?:api[_-]?key|token|access[_-]?token|auth|authorization|key|secret|password|passwd|jwt|bearer|session|sig|signature|credential|credentials)=)[^&\s"'<>]+/gi,
    "$1<redacted>",
  ],
  [
    /(proxy-authorization|authorization|x-api-key|api[_-]?key|token|password|passwd|secret|cookie)(\s*[:=]\s*)(?!bearer\b|basic\b)["']?[^\s"';,}]+/gi,
    "$1$2<redacted>",
  ],
];

/** Redact auth headers, URL credentials, and sensitive query tokens from arbitrary text. */
export function redactSensitiveText(text: string): string {
  let out = text;
  for (const [pattern, replacement] of SENSITIVE_TEXT_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

/**
 * Subset of launch flags that require a daemon-managed local Chrome instance
 * rather than attaching to an already-running personal or external browser.
 */
export interface ManagedLaunchFlagsLike {
  headless?: boolean;
  proxy?: string;
  proxyBypass?: string;
  executablePath?: string;
}

/**
 * Returns true when any managed Chrome launch flag (`--headless`, `--proxy`,
 * `--proxy-bypass`, or `--executable-path`) is requested. Explicit `headless: false`
 * alone does not force managed-launch isolation.
 */
export function hasManagedLaunchFlags(options?: ManagedLaunchFlagsLike | null): boolean {
  if (!options) return false;
  return Boolean(
    options.headless === true ||
      options.proxy?.trim() ||
      options.proxyBypass?.trim() ||
      options.executablePath?.trim(),
  );
}

export interface ParsedProxyConfig {
  /** Credential-free proxy server string safe for Chrome `--proxy-server` argv. */
  server: string;
  /** Optional proxy credentials to answer CDP `Fetch.authRequired` challenges. */
  credentials?: {
    username: string;
    password: string;
  };
}

/**
 * Parse a Chrome proxy URL, stripping embedded credentials for `--proxy-server`
 * and extracting HTTP/HTTPS credentials for CDP `Fetch.authRequired` handling.
 * Fails fast on authenticated SOCKS proxies because Chromium does not support
 * SOCKS credentials via CDP `Fetch.authRequired`.
 */
export function parseProxyConfig(rawProxy: string): ParsedProxyConfig {
  const trimmed = rawProxy.trim();
  if (!trimmed) {
    throw new Error("Proxy URL is empty.");
  }

  const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed);
  if (hasScheme) {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new Error(`Malformed proxy URL: ${JSON.stringify(redactCdpUrl(trimmed))}.`);
    }
    const scheme = parsed.protocol.toLowerCase();
    const hasAuth = Boolean(parsed.username || parsed.password);
    if (hasAuth && scheme.startsWith("socks")) {
      throw new Error(
        `Authenticated SOCKS proxies (${redactCdpUrl(trimmed)}) are not supported because Chromium cannot authenticate SOCKS proxies over CDP Fetch.authRequired. ` +
          "Use an authenticated HTTP/HTTPS proxy or a local unauthenticated SOCKS forwarder instead.",
      );
    }
    const portPart = parsed.port ? `:${parsed.port}` : "";
    const server = `${parsed.protocol}//${parsed.hostname}${portPart}`;
    if (hasAuth) {
      let username = parsed.username;
      let password = parsed.password;
      try {
        username = decodeURIComponent(username);
      } catch {}
      try {
        password = decodeURIComponent(password);
      } catch {}
      return {
        server,
        credentials: { username, password },
      };
    }
    return { server };
  }

  // Scheme-less proxy value (e.g. `proxy.corp:8080` or `user:pass@proxy.corp:8080`).
  if (trimmed.includes("@") && !trimmed.includes(";") && !trimmed.includes("=")) {
    let parsed: URL;
    try {
      parsed = new URL(`http://${trimmed}`);
    } catch {
      throw new Error(`Malformed proxy URL: ${JSON.stringify(redactCdpUrl(trimmed))}.`);
    }
    const portPart = parsed.port ? `:${parsed.port}` : "";
    const server = `${parsed.hostname}${portPart}`;
    const hasAuth = Boolean(parsed.username || parsed.password);
    if (hasAuth) {
      let username = parsed.username;
      let password = parsed.password;
      try {
        username = decodeURIComponent(username);
      } catch {}
      try {
        password = decodeURIComponent(password);
      } catch {}
      return {
        server,
        credentials: { username, password },
      };
    }
    return { server };
  }

  return { server: trimmed };
}

/**
 * Parse and validate an explicit CDP URL (`http://`, `https://`, `ws://`, `wss://`).
 * Resolves default ports (`443` for `https:`/`wss:`, `80` for `http:`/`ws:`)
 * when `url.port` is empty and preserves the HTTP discovery protocol.
 */
export function parseCdpUrl(rawUrl: string): CdpEndpoint {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new Error(
      "CDP URL is empty. Provide a valid http://, https://, ws://, or wss:// URL via --cdp-url or BB_BROWSER_CDP_URL.",
    );
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(
      `Malformed CDP URL: ${JSON.stringify(redactCdpUrl(trimmed))}. Expected an http://, https://, ws://, or wss:// URL.`,
    );
  }

  const scheme = parsed.protocol.toLowerCase();
  if (scheme !== "http:" && scheme !== "https:" && scheme !== "ws:" && scheme !== "wss:") {
    throw new Error(
      `Unsupported CDP URL scheme "${parsed.protocol}" in ${redactCdpUrl(trimmed)}. Expected http://, https://, ws://, or wss://.`,
    );
  }

  const host = parsed.hostname.replace(/^\[|\]$/g, "");
  if (!host) {
    throw new Error(
      `CDP URL is missing a hostname: ${redactCdpUrl(trimmed)}.`,
    );
  }

  let port: number;
  if (parsed.port) {
    if (!/^\d+$/.test(parsed.port)) {
      throw new Error(
        `Invalid port "${parsed.port}" in CDP URL ${redactCdpUrl(trimmed)}.`,
      );
    }
    port = Number.parseInt(parsed.port, 10);
  } else {
    port = scheme === "https:" || scheme === "wss:" ? 443 : 80;
  }

  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(
      `Invalid port ${port} in CDP URL ${redactCdpUrl(trimmed)} (must be between 1 and 65535).`,
    );
  }

  const protocol: CdpProtocol = scheme === "https:" || scheme === "wss:" ? "https" : "http";
  const isWs = scheme === "ws:" || scheme === "wss:";

  return {
    host,
    port,
    protocol,
    ...(isWs ? { browserWebSocketUrl: trimmed } : {}),
  };
}

/**
 * Parse a JSON object of custom HTTP/WebSocket headers for CDP connections
 * (`--cdp-headers` / `BB_BROWSER_CDP_HEADERS`). Never echoes secret values in errors.
 */
export function parseCdpHeaders(raw: string | undefined): Record<string, string> | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;

  let entries: Array<[string, unknown]>;
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new Error(
        "Invalid --cdp-headers / BB_BROWSER_CDP_HEADERS value: expected a valid JSON object of string key/value pairs (e.g. '{\"Authorization\":\"Bearer ...\"}' ) or comma-separated 'Key: Value' pairs.",
      );
    }

    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error(
        "Invalid --cdp-headers / BB_BROWSER_CDP_HEADERS value: expected a JSON object mapping header names to string values.",
      );
    }
    entries = Object.entries(parsed as Record<string, unknown>);
  } else {
    entries = [];
    for (const part of trimmed.split(",")) {
      const piece = part.trim();
      if (!piece) continue;
      const colonIdx = piece.indexOf(":");
      if (colonIdx <= 0) {
        throw new Error(
          "Invalid --cdp-headers / BB_BROWSER_CDP_HEADERS value: expected a JSON object or comma-separated 'Key: Value' pairs.",
        );
      }
      const key = piece.slice(0, colonIdx).trim();
      const value = piece.slice(colonIdx + 1).trim();
      entries.push([key, value]);
    }
  }

  const headers: Record<string, string> = {};
  for (const [key, value] of entries) {
    const trimmedKey = key.trim();
    if (!trimmedKey || /[\r\n\0:]/.test(trimmedKey)) {
      throw new Error(
        `Invalid header name in --cdp-headers / BB_BROWSER_CDP_HEADERS: ${JSON.stringify(key)}.`,
      );
    }
    if (typeof value !== "string") {
      throw new Error(
        `Invalid header value for "${trimmedKey}" in --cdp-headers / BB_BROWSER_CDP_HEADERS: expected a string.`,
      );
    }
    if (/[\r\n\0]/.test(value)) {
      throw new Error(
        `Invalid header value for "${trimmedKey}" in --cdp-headers / BB_BROWSER_CDP_HEADERS: control characters are not allowed.`,
      );
    }
    headers[trimmedKey] = value;
  }

  return Object.keys(headers).length > 0 ? headers : undefined;
}

/**
 * Compute a non-reversible SHA-256 fingerprint of sensitive CDP auth material
 * (raw WebSocket URL query tokens + custom headers) so daemon reuse checks can
 * detect auth changes without storing secrets in daemon.json.
 */
export function computeCdpAuthHash(
  cdpWsUrl?: string,
  headers?: Record<string, string>,
): string | undefined {
  const hasHeaders = Boolean(headers && Object.keys(headers).length > 0);
  const redactedWs = cdpWsUrl ? redactCdpUrl(cdpWsUrl) : undefined;
  const wsHasSecrets = Boolean(cdpWsUrl && redactedWs !== cdpWsUrl.trim());
  if (!hasHeaders && !wsHasSecrets) {
    return undefined;
  }
  const hash = createHash("sha256");
  if (cdpWsUrl) {
    hash.update("ws:");
    hash.update(cdpWsUrl.trim());
    hash.update("\0");
  }
  if (headers) {
    const sortedKeys = Object.keys(headers).sort();
    for (const key of sortedKeys) {
      hash.update("hdr:");
      hash.update(key.toLowerCase());
      hash.update("=");
      hash.update(headers[key]);
      hash.update("\0");
    }
  }
  return hash.digest("hex");
}

/**
 * Validate a user-supplied browser executable path (`--executable-path` /
 * `BB_CHROME_EXECUTABLE_PATH`) before spawning Chrome. Fails fast with an
 * actionable ENOENT/EACCES error instead of silently downloading managed Chrome.
 */
export function validateExecutablePath(
  executablePath: string,
  options: { platform?: NodeJS.Platform } = {},
): string {
  const trimmed = executablePath.trim();
  if (!trimmed) {
    const err = new Error(
      "Chrome executable path is empty. Provide a valid binary path via --executable-path or BB_CHROME_EXECUTABLE_PATH.",
    ) as NodeJS.ErrnoException;
    err.code = "ENOENT";
    throw err;
  }

  if (!existsSync(trimmed)) {
    const err = new Error(
      `Chrome executable not found at "${trimmed}". Check --executable-path or BB_CHROME_EXECUTABLE_PATH.`,
    ) as NodeJS.ErrnoException;
    err.code = "ENOENT";
    throw err;
  }

  let stat;
  try {
    stat = statSync(trimmed);
  } catch (cause) {
    const err = new Error(
      `Cannot access Chrome executable at "${trimmed}": ${cause instanceof Error ? cause.message : String(cause)}`,
    ) as NodeJS.ErrnoException;
    err.code = (cause as NodeJS.ErrnoException | null)?.code ?? "EACCES";
    throw err;
  }

  if (!stat.isFile()) {
    const err = new Error(
      `Chrome executable path "${trimmed}" is not a regular file. Provide the path to the Chromium/Chrome binary.`,
    ) as NodeJS.ErrnoException;
    err.code = "EACCES";
    throw err;
  }

  const platform = options.platform ?? process.platform;
  if (platform !== "win32") {
    try {
      accessSync(trimmed, fsConstants.X_OK);
    } catch {
      const err = new Error(
        `Chrome executable at "${trimmed}" is not executable. Check file permissions (for example: chmod +x "${trimmed}").`,
      ) as NodeJS.ErrnoException;
      err.code = "EACCES";
      throw err;
    }
  }

  return trimmed;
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
