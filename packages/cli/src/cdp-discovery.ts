import { execFile, execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, lstat, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import tls from "node:tls";
import {
  type CdpEndpoint,
  type CdpProtocol,
  defaultDevToolsActivePortFiles,
  formatHostForUrl,
  isLocalHost,
  parseCdpHeaders,
  parseCdpUrl,
  redactCdpUrl,
  resolveSystemBrowser,
  tryDevToolsActivePort as tryDevToolsActivePortShared,
  validateExecutablePath,
  whichOnPath,
} from "@bb-browser/shared";
import { parseOpenClawJson } from "./openclaw-json.js";
import { getCliLocale, type Locale } from "./i18n.js";

export { type CdpEndpoint, defaultDevToolsActivePortFiles, isLocalHost };

export const DEFAULT_CDP_PORT = 9222;

interface CdpDiscoveryMessages {
  hostUnreachable: (host: string, port: number) => string;
  missingCdpHost: string;
  ignoreEnvUrl: (host: string) => string;
  nonLocalHost: (host: string) => string;
  launchedManaged: (userDataDir: string) => string;
}

const CDP_DISCOVERY_MESSAGES: Record<Locale, CdpDiscoveryMessages> = {
  en: {
    hostUnreachable: (host, port) => `bb-browser: cannot reach Chrome CDP at the explicit --cdp-host ${host}:${port}

When --cdp-host is set, bb-browser does not fall back to a local browser - that would silently drive the wrong browser.

Check:
  1. Is the remote Chrome started with --remote-debugging-port=${port} (and --remote-debugging-address=0.0.0.0 for remote access)?
  2. Is the port reachable: curl http://${host}:${port}/json/version
  3. Are the firewall/port-forwarding rules open (WSL2 to Windows: netsh interface portproxy)?

To use the local browser, remove --cdp-host.`,
    missingCdpHost:
      "--cdp-host is missing a host value (usage: --cdp-host <host> --port <n>)",
    ignoreEnvUrl: (host) =>
      `bb-browser: ignoring BB_BROWSER_CDP_URL because --cdp-host ${host} was given; the explicit flag takes precedence.`,
    nonLocalHost: (host) =>
      `bb-browser: --cdp-host ${host} is not a local address — any party that can reach this host can control that browser.`,
    launchedManaged: (userDataDir) =>
      `bb-browser: no personal Chrome with remote debugging was detected; started a dedicated managed window (profile: ${userDataDir}). ` +
      "To reuse your personal Chrome login state, enable Chrome remote debugging " +
      "(chrome://inspect/#remote-debugging or --remote-debugging-port=9222).",
  },
  "zh-CN": {
    hostUnreachable: (host, port) =>
      `bb-browser: 连不上 --cdp-host 指定的 Chrome CDP：${host}:${port}\n\n` +
      "已指定 --cdp-host 时不会退回本地浏览器 —— 那会静默控制错的浏览器。\n\n" +
      "请检查：\n" +
      `  1. 远端 Chrome 是否带 --remote-debugging-port=${port}（远程访问还需 --remote-debugging-address=0.0.0.0）\n` +
      `  2. 端口是否可达：curl http://${host}:${port}/json/version\n` +
      "  3. 防火墙/端口转发是否放行（WSL2 连 Windows 侧：netsh interface portproxy）\n\n" +
      "要用本地浏览器，请去掉 --cdp-host。",
    missingCdpHost: "--cdp-host 缺少 host 值（用法：--cdp-host <host> --port <n>）",
    ignoreEnvUrl: (host) =>
      `bb-browser: 忽略 BB_BROWSER_CDP_URL —— 已指定 --cdp-host ${host}，显式参数优先。`,
    nonLocalHost: (host) =>
      `bb-browser: --cdp-host ${host} 不是本机地址 —— 任何能访问该 host 的一方都能控制这个浏览器。`,
    launchedManaged: (userDataDir) =>
      `bb-browser: 未检测到开启远程调试的个人 Chrome，已启动独立托管窗口（profile: ${userDataDir}）。` +
      "如需直接复用个人 Chrome 登录态，请开启 Chrome 远程调试（chrome://inspect/#remote-debugging 或 --remote-debugging-port=9222）。",
  },
};
const CACHE_TTL_MS = 30000; // 缓存有效期 30 秒
const MAX_FUTURE_CLOCK_SKEW_MS = 5000;

export function getBbBrowserHome(): string {
  return process.env.BB_BROWSER_HOME || path.join(os.homedir(), ".bb-browser");
}

export function getManagedBrowserDir(): string {
  return path.join(getBbBrowserHome(), "browser");
}

export function getManagedUserDataDir(): string {
  return path.join(getManagedBrowserDir(), "user-data");
}

export function getManagedPortFile(): string {
  return path.join(getManagedBrowserDir(), "cdp-port");
}

export function getCdpCacheFile(): string {
  return path.join(getBbBrowserHome(), "cdp-cache.json");
}

/**
 * Test seams for `discoverCdpPort()` (#83). Every field defaults to the real
 * implementation; tests inject them to observe ordering without launching a
 * browser. Exported because the fallback order itself is the contract.
 */
export interface DiscoverCdpOptions {
  /** Explicit `--cdp-host`. Non-loopback disables every local fallback. */
  host?: string;
  /** Explicit `--port`. Still falls back locally when no host is given. */
  port?: number;
  /** Explicit `--cdp-url` (http/https/ws/wss). Fail-fast when malformed or unreachable. */
  cdpUrl?: string;
  /** Custom HTTP/WebSocket headers forwarded on remote CDP discovery/upgrade. */
  cdpHeaders?: Record<string, string>;
  /** Step 5 of the fallback chain; a stub proves it was never reached. */
  launchBrowser?: () => Promise<CdpEndpoint | null>;
  /** Sink for one-line warnings; tests capture it instead of stderr. */
  warn?: (message: string) => void;
  /** Override CDP cache file path; defaults to `~/.bb-browser/cdp-cache.json`. */
  cacheFile?: string;
  /** Test seam for probing loopback port 9222 before launching a managed browser. */
  probeDefaultPort?: () => Promise<boolean>;
  /** Suppress non-error fallback notices (also suppressed automatically under `--json`). */
  quiet?: boolean;
  /**
   * Test seam for the PATH gate on automatic OpenClaw detection (#295).
   * Defaults to checking `openclaw` on PATH; when false and `--openclaw` was
   * not passed, the npx probe is skipped so a cold start cannot stall ~30s.
   */
  openclawAvailable?: () => boolean;
  /**
   * Active `--profile` value (or `BB_BROWSER_PROFILE`). When set, unrelated
   * personal `DevToolsActivePort`, default managed port file, `cdp-cache.json`,
   * OpenClaw, and default port `9222` probes are bypassed so commands never
   * attach to the wrong browser.
   */
  profile?: string;
}

export interface LaunchManagedBrowserOptions {
  port?: number;
  /** Explicit `--user-data-dir` (custom persistent profile or temporary snapshot). */
  userDataDir?: string;
  /** Explicit `--profile-directory` name (for named profile snapshots). */
  profileDirectory?: string;
  /** Explicit browser executable matched to the target profile's browser family. */
  executablePath?: string | null;
  /** Run managed browser in headless mode (`--headless=new`). */
  headless?: boolean;
  /** Proxy server URL (`--proxy-server`). */
  proxy?: string;
  /** Proxy bypass list (`--proxy-bypass-list`). */
  proxyBypass?: string;
  /**
   * Whether to pass `--use-mock-keychain`. Defaults to `true` for the default
   * managed profile; set to `false` when reusing cloned cookies so OS keychain
   * / DPAPI decryption works.
   */
  useMockKeychain?: boolean;
}

/**
 * `--cdp-host` was given but nothing answered. Thrown instead of returning
 * `null` because `null` means "keep falling back" to the caller — and falling
 * back here would silently attach to a *different* (local) browser.
 */
export class CdpHostUnreachableError extends Error {
  constructor(host: string, port: number, locale: Locale = getCliLocale()) {
    super(CDP_DISCOVERY_MESSAGES[locale].hostUnreachable(host, port));
    this.name = "CdpHostUnreachableError";
  }
}

function execFileAsync(command: string, args: string[], timeout: number): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(command, args, { encoding: "utf8", timeout }, (error, stdout) => {
      if (error) {
        reject(error);
        return;
      }
      resolve(stdout.trim());
    });
  });
}

function getArgValue(flag: string): string | undefined {
  const index = process.argv.indexOf(flag);
  if (index < 0) return undefined;
  return process.argv[index + 1];
}

export async function writeCdpCache(
  endpoint: CdpEndpoint,
  cacheFile: string = getCdpCacheFile(),
): Promise<void> {
  const cacheDir = path.dirname(cacheFile);
  await mkdir(cacheDir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    try {
      await chmod(cacheDir, 0o700);
    } catch {}
  }

  const tmpFile = path.join(
    cacheDir,
    `.cdp-cache.${process.pid}.${randomBytes(6).toString("hex")}.tmp`,
  );
  const payload = JSON.stringify({
    host: endpoint.host,
    port: endpoint.port,
    timestamp: Date.now(),
  });

  try {
    await writeFile(tmpFile, payload, { encoding: "utf8", mode: 0o600, flag: "wx" });
    if (process.platform !== "win32") {
      try {
        await chmod(tmpFile, 0o600);
      } catch {}
    }
    await rename(tmpFile, cacheFile);
  } catch (err) {
    try {
      await unlink(tmpFile);
    } catch {}
    throw err;
  }
}

export async function readCdpCache(
  cacheFile: string = getCdpCacheFile(),
): Promise<CdpEndpoint | null> {
  try {
    const stat = await lstat(cacheFile);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      return null;
    }
    if (typeof process.getuid === "function") {
      if (stat.uid !== process.getuid()) {
        return null;
      }
      if ((stat.mode & 0o022) !== 0) {
        return null;
      }
    }

    const cacheRaw = await readFile(cacheFile, "utf8");
    const cache = JSON.parse(cacheRaw) as {
      host?: unknown;
      port?: unknown;
      timestamp?: unknown;
    };

    if (typeof cache.host !== "string" || !isLocalHost(cache.host)) {
      return null;
    }
    if (
      typeof cache.port !== "number" ||
      !Number.isInteger(cache.port) ||
      cache.port < 1 ||
      cache.port > 65535
    ) {
      return null;
    }
    if (typeof cache.timestamp !== "number" || !Number.isFinite(cache.timestamp)) {
      return null;
    }

    const now = Date.now();
    if (cache.timestamp > now + MAX_FUTURE_CLOCK_SKEW_MS) {
      return null;
    }
    if (now - cache.timestamp >= CACHE_TTL_MS) {
      return null;
    }

    return { host: cache.host, port: cache.port };
  } catch {
    return null;
  }
}

async function tryOpenClaw(): Promise<CdpEndpoint | null> {
  try {
    const raw = await execFileAsync("npx", ["openclaw", "browser", "status", "--json"], 30000);
    const parsed = parseOpenClawJson<{ cdpUrl?: string; cdpHost?: string; cdpPort?: number | string }>(raw);

    let result: CdpEndpoint | null = null;

    // 优先使用完整的 cdpUrl
    if (parsed?.cdpUrl) {
      try {
        const url = new URL(parsed.cdpUrl);
        const port = Number(url.port);
        if (Number.isInteger(port) && port > 0) {
          result = { host: url.hostname, port };
        }
      } catch {
        // cdpUrl 解析失败，继续尝试其他字段
      }
    }

    // 其次使用 cdpHost + cdpPort
    if (!result) {
      const port = Number(parsed?.cdpPort);
      if (Number.isInteger(port) && port > 0) {
        const host = parsed?.cdpHost || "127.0.0.1";
        result = { host, port };
      }
    }

    // 成功后写入缓存
    if (result) {
      try {
        await writeCdpCache(result);
      } catch {}
    }

    return result;
  } catch {
  }
  return null;
}

export async function canConnect(
  host: string,
  port: number,
  options: { protocol?: CdpProtocol; headers?: Record<string, string> } = {},
): Promise<boolean> {
  const protocol: CdpProtocol = options.protocol ?? "http";
  const formattedHost = formatHostForUrl(host);
  try {
    const response = await fetch(`${protocol}://${formattedHost}:${port}/json/version`, {
      headers: options.headers,
      signal: AbortSignal.timeout(1200),
    });
    return response.ok;
  } catch {
    return false;
  }
}

// Exported for tests: the stale-file regression is only observable here, since
// `discoverCdpPort()` would fall through to launching a real browser.
export async function tryDevToolsActivePort(
  host: string,
  port?: number,
): Promise<CdpEndpoint | null> {
  // Handshake before returning: `DevToolsActivePort` outlives the process that
  // wrote it (the browser GUID changes on every launch), so a stale file must
  // not shadow the auto-launch fallback further down `discoverCdpPort()`.
  return tryDevToolsActivePortShared(host, port, {
    verifyLiveness: canUpgradeWebSocket,
  });
}

const ACTIVE_PORT_PROBE_TIMEOUT_MS = 1500;

/**
 * Minimal WebSocket upgrade probe. `net` + a hand-written handshake instead of
 * a WebSocket client because this package ships no ws dependency and `engines`
 * still allows Node 18, where `WebSocket` is not global.
 */
export async function canUpgradeWebSocket(
  url: string,
  timeoutMs = ACTIVE_PORT_PROBE_TIMEOUT_MS,
  headers?: Record<string, string>,
): Promise<boolean> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }

  const isSecure = parsed.protocol === "wss:";
  const host = parsed.hostname.replace(/^\[|\]$/g, "");
  const port = Number(parsed.port || (isSecure ? 443 : 80));
  if (!host || !Number.isInteger(port) || port <= 0) return false;

  const extraHeaderLines: string[] = [];
  if (headers) {
    const reserved = new Set([
      "host",
      "upgrade",
      "connection",
      "sec-websocket-key",
      "sec-websocket-version",
    ]);
    for (const [k, v] of Object.entries(headers)) {
      if (!reserved.has(k.toLowerCase())) {
        extraHeaderLines.push(`${k}: ${v}\r\n`);
      }
    }
  }

  return new Promise<boolean>((resolve) => {
    let settled = false;
    let buffer = "";
    const socket = isSecure
      ? tls.connect({ host, port, servername: net.isIP(host) ? undefined : host })
      : net.connect({ host, port });

    const done = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(ok);
    };

    const timer = setTimeout(() => done(false), timeoutMs);

    const onReady = () => {
      socket.write(
        `GET ${parsed.pathname}${parsed.search} HTTP/1.1\r\n` +
        `Host: ${formatHostForUrl(host)}:${port}\r\n` +
        `Upgrade: websocket\r\n` +
        `Connection: Upgrade\r\n` +
        `Sec-WebSocket-Key: ${randomBytes(16).toString("base64")}\r\n` +
        `Sec-WebSocket-Version: 13\r\n` +
        extraHeaderLines.join("") +
        `\r\n`,
      );
    };

    socket.setEncoding("utf8");
    socket.on(isSecure ? "secureConnect" : "connect", onReady);
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      // Anything but `101` means we reached a server that is not a DevTools
      // endpoint at this path; a plain HTTP 400/404 still costs one round trip
      // less than waiting for the timeout.
      if (/^HTTP\/1\.[01] \d{3}/.test(buffer)) {
        done(/^HTTP\/1\.[01] 101\b/.test(buffer));
      }
    });
    socket.on("error", () => done(false));
    socket.on("close", () => done(false));
  });
}

export function findBrowserExecutable(): string | null {
  // Shared probe list with the daemon (#81). Keeping two copies is what let the
  // daemon lose its win32 support while this list kept working.
  return resolveSystemBrowser(process.platform, { exists: existsSync, which: whichOnPath });
}

/** Allocate an ephemeral free TCP port on 127.0.0.1. */
export async function findFreeLoopbackPort(): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close((closeErr) => {
        if (closeErr) {
          reject(closeErr);
        } else {
          resolve(port);
        }
      });
    });
  });
}

export async function launchManagedBrowser(
  portOrOptions: number | LaunchManagedBrowserOptions = DEFAULT_CDP_PORT,
): Promise<CdpEndpoint | null> {
  const opts: LaunchManagedBrowserOptions =
    typeof portOrOptions === "number" ? { port: portOrOptions } : portOrOptions;
  const requestedPort = opts.port ?? DEFAULT_CDP_PORT;
  const explicitExecutable =
    opts.executablePath?.trim() || process.env.BB_CHROME_EXECUTABLE_PATH?.trim() || undefined;
  let executable: string | null;
  if (explicitExecutable) {
    // Explicit --executable-path / BB_CHROME_EXECUTABLE_PATH must be validated
    // and fail fast rather than silently falling back to a different browser.
    executable = validateExecutablePath(explicitExecutable);
  } else {
    executable = findBrowserExecutable();
  }
  if (!executable) {
    return null;
  }

  const managedBrowserDir = getManagedBrowserDir();
  const defaultUserDataDir = getManagedUserDataDir();
  const targetUserDataDir = opts.userDataDir ?? defaultUserDataDir;
  const isDefaultManaged = path.resolve(targetUserDataDir) === path.resolve(defaultUserDataDir);
  const managedPortFile = getManagedPortFile();

  await mkdir(targetUserDataDir, { recursive: true });

  // Set profile name so the Chrome window shows "bb-browser" in the title bar
  // only for the default managed profile; never mutate custom/cloned profiles.
  if (isDefaultManaged) {
    const defaultProfileDir = path.join(targetUserDataDir, "Default");
    const prefsPath = path.join(defaultProfileDir, "Preferences");
    await mkdir(defaultProfileDir, { recursive: true });
    try {
      let prefs: Record<string, unknown> = {};
      try { prefs = JSON.parse(await readFile(prefsPath, "utf8")); } catch {}
      if (!(prefs.profile as Record<string, unknown>)?.name || (prefs.profile as Record<string, unknown>).name !== "bb-browser") {
        prefs.profile = { ...(prefs.profile as Record<string, unknown> || {}), name: "bb-browser" };
        await writeFile(prefsPath, JSON.stringify(prefs), "utf8");
      }
    } catch {}
  }

  const port =
    opts.port === undefined && !isDefaultManaged && (await canConnect("127.0.0.1", requestedPort))
      ? await findFreeLoopbackPort()
      : requestedPort;

  const useMockKeychain = opts.useMockKeychain ?? isDefaultManaged;
  const headless =
    opts.headless ??
    (process.env.BB_CHROME_HEADLESS === "1" || process.env.BB_CHROME_HEADLESS === "true");
  const proxy = opts.proxy?.trim() || process.env.BB_CHROME_PROXY?.trim() || undefined;
  const proxyBypass =
    opts.proxyBypass?.trim() || process.env.BB_CHROME_PROXY_BYPASS?.trim() || undefined;

  const args = [
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${targetUserDataDir}`,
    ...(opts.profileDirectory ? [`--profile-directory=${opts.profileDirectory}`] : []),
    ...(headless ? ["--headless=new"] : []),
    ...(proxy ? [`--proxy-server=${proxy}`] : []),
    ...(proxyBypass ? [`--proxy-bypass-list=${proxyBypass}`] : []),
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-sync",
    "--disable-background-networking",
    "--disable-component-update",
    "--disable-features=Translate,MediaRouter",
    "--disable-session-crashed-bubble",
    "--hide-crash-restore-bubble",
    ...(useMockKeychain ? ["--use-mock-keychain"] : []),
    "about:blank",
  ];

  try {
    const child = spawn(executable, args, {
      detached: true,
      stdio: "ignore",
    });
    child.unref();
  } catch {
    return null;
  }

  if (isDefaultManaged) {
    await mkdir(managedBrowserDir, { recursive: true });
    await writeFile(managedPortFile, String(port), "utf8");
  }

  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    if (await canConnect("127.0.0.1", port)) {
      return { host: "127.0.0.1", port };
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }

  return null;
}

/**
 * `--cdp-host` given: probe that host and stop. Never falls through — see
 * `CdpHostUnreachableError` for why "not reachable" must not mean "keep going".
 */
async function resolveExplicitHost(host: string, port: number | undefined): Promise<CdpEndpoint> {
  const targetPort = Number.isInteger(port) && (port as number) > 0 ? (port as number) : DEFAULT_CDP_PORT;
  if (await canConnect(host, targetPort)) {
    return { host, port: targetPort };
  }
  // Only reachable for loopback hosts: a remote host has no local
  // DevToolsActivePort file to read, and the probe rejects non-local hosts.
  const viaActivePort = await tryDevToolsActivePort(host, targetPort);
  if (viaActivePort) return viaActivePort;
  throw new CdpHostUnreachableError(host, targetPort);
}

function missingCdpHostMessage(locale: Locale = getCliLocale()): string {
  return CDP_DISCOVERY_MESSAGES[locale].missingCdpHost;
}

/**
 * Whether the invocation explicitly pins a Chrome CDP endpoint.
 *
 * When true, the daemon manager must not skip CDP discovery / endpoint-move
 * checks for a warm record: reusing a daemon attached to a different browser
 * would drive the wrong Chrome (#83), and an unreachable explicit host must
 * fail hard instead of falling back to the local managed browser.
 *
 * Covers `--cdp-host` (both `--cdp-host x` and `--cdp-host=x`), `--port`
 * (both spellings), `--openclaw` and `BB_BROWSER_CDP_URL`. Programmatic
 * overrides (MCP `setDefaultCdpOptions`) are checked separately.
 */
export function hasExplicitCdpOverride(
  env: NodeJS.ProcessEnv = process.env,
  argv: readonly string[] = process.argv,
): boolean {
  if (env.BB_BROWSER_CDP_URL && env.BB_BROWSER_CDP_URL.trim()) {
    return true;
  }
  if (env.BB_BROWSER_CDP_HEADERS && env.BB_BROWSER_CDP_HEADERS.trim()) {
    return true;
  }
  for (const arg of argv) {
    if (arg === "--cdp-host" || arg.startsWith("--cdp-host=")) return true;
    if (arg === "--cdp-url" || arg.startsWith("--cdp-url=")) return true;
    if (arg === "--cdp-headers" || arg.startsWith("--cdp-headers=")) return true;
    if (arg === "--port" || arg.startsWith("--port=")) return true;
    if (arg === "--openclaw") return true;
  }
  return false;
}

function readExplicitFlagValue(flag: string): string | undefined {
  const prefix = `${flag}=`;
  const inlineArg = process.argv.find((arg) => arg.startsWith(prefix));
  const flagIndex = process.argv.indexOf(flag);
  if (!inlineArg && flagIndex < 0) return undefined;
  return (inlineArg ? inlineArg.slice(prefix.length) : process.argv[flagIndex + 1])?.trim();
}

function readExplicitCdpUrl(): string | undefined {
  const raw = readExplicitFlagValue("--cdp-url");
  return raw || undefined;
}

function readOptionalCdpHeaders(): Record<string, string> | undefined {
  const raw = readExplicitFlagValue("--cdp-headers") || process.env.BB_BROWSER_CDP_HEADERS?.trim();
  return raw ? parseCdpHeaders(raw) : undefined;
}

/**
 * Reads `--cdp-host` in both spellings. The `=` form matters more than it looks:
 * an unparsed `--cdp-host=10.0.0.9` would fall through to the local fallback
 * chain and silently drive the wrong browser — exactly the failure this flag
 * exists to prevent. A flag with no value is an error, never "absent".
 */
function readExplicitHost(): string | undefined {
  const inlineArg = process.argv.find((arg) => arg.startsWith("--cdp-host="));
  const flagIndex = process.argv.indexOf("--cdp-host");
  if (!inlineArg && flagIndex < 0) return undefined;

  const raw = (inlineArg ? inlineArg.slice("--cdp-host=".length) : process.argv[flagIndex + 1])?.trim();
  if (!raw || raw.startsWith("-")) {
    throw new Error(missingCdpHostMessage());
  }
  return raw;
}

export interface ConfiguredCdpTarget {
  host?: string;
  port?: number;
  protocol?: CdpProtocol;
  browserWebSocketUrl?: string;
}

/**
 * Pure parse of the explicitly configured CDP target (no network probes):
 * programmatic options, `--cdp-url`, `--cdp-host`, `--port`, and `BB_BROWSER_CDP_URL`.
 *
 * Used by `ensureDaemon` when discovery finds no live endpoint: the daemon
 * still needs the configured `--cdp-host/--cdp-port` (or WebSocket URL) to
 * spawn against, while managed mode keeps provisioning Chrome itself (#295).
 * Throws on a malformed `--cdp-host` or `--cdp-url`, matching the hard fail-fast path.
 */
export function getConfiguredCdpEndpoint(
  options: { host?: string; port?: number; cdpUrl?: string } = {},
): ConfiguredCdpTarget {
  const explicitCdpUrl = options.cdpUrl?.trim() || readExplicitCdpUrl();
  if (explicitCdpUrl) {
    const parsed = parseCdpUrl(explicitCdpUrl);
    return {
      host: parsed.host,
      port: parsed.port,
      protocol: parsed.protocol,
      ...(parsed.browserWebSocketUrl ? { browserWebSocketUrl: parsed.browserWebSocketUrl } : {}),
    };
  }

  let host = options.host ?? readExplicitHost();
  let port =
    typeof options.port === "number" && Number.isInteger(options.port) && options.port > 0
      ? options.port
      : Number.parseInt(getArgValue("--port") ?? "", 10);

  let protocol: CdpProtocol | undefined;
  let browserWebSocketUrl: string | undefined;
  const envUrl = process.env.BB_BROWSER_CDP_URL?.trim();
  if (envUrl && !host) {
    try {
      const parsed = parseCdpUrl(envUrl);
      host = parsed.host;
      if (!Number.isInteger(port) || port <= 0) {
        port = parsed.port;
      }
      protocol = parsed.protocol;
      browserWebSocketUrl = parsed.browserWebSocketUrl;
    } catch {
      // Malformed env URL: ignore here; discovery reports the error on the fail-fast path.
    }
  }

  return {
    ...(host ? { host } : {}),
    ...(Number.isInteger(port) && port > 0 ? { port } : {}),
    ...(protocol ? { protocol } : {}),
    ...(browserWebSocketUrl ? { browserWebSocketUrl } : {}),
  };
}

/**
 * Whether an `openclaw` executable is already installed on PATH. The POSIX
 * `which` helper does not resolve `.cmd`/`.exe` on Windows, so use `where`
 * there. Best-effort: a lookup failure means "not installed" (the auto-npx
 * probe is then skipped, which is the safe direction for the 30s stall).
 */
export function isOpenClawInstalled(
  platform: NodeJS.Platform = process.platform,
  exec: (cmd: string, args: string[]) => unknown = (cmd, args) =>
    execFileSync(cmd, args, { stdio: "ignore" }),
): boolean {
  try {
    if (platform === "win32") {
      exec("where", ["openclaw"]);
    } else {
      whichOnPath("openclaw");
    }
    return true;
  } catch {
    return false;
  }
}

export async function discoverCdpPort(options: DiscoverCdpOptions = {}): Promise<CdpEndpoint | null> {
  const launchBrowser = options.launchBrowser ?? launchManagedBrowser;
  const warn = options.warn ?? ((message: string) => console.error(message));
  const messages = CDP_DISCOVERY_MESSAGES[getCliLocale()];
  const probeDefaultPort =
    options.probeDefaultPort ?? (() => canConnect("127.0.0.1", DEFAULT_CDP_PORT));
  // Automatic npx OpenClaw discovery is gated on a real PATH install (#295);
  // the explicit `--openclaw` branch above still runs on user request.
  const openclawAvailable = options.openclawAvailable ?? (() => isOpenClawInstalled());

  // 优先级0: 命令行 --cdp-host —— 显式 host 是最硬的边界，命中即终局：
  // 不再往下走任何本地回退（env / 托管端口文件 / 缓存 / OpenClaw / 拉起浏览器），
  // 否则「远端连不上」会退化成「静默连上本机另一个 Chrome」。
  // 也正因如此它排在 BB_BROWSER_CDP_URL 之前：显式 flag 被环境变量静默覆盖，
  // 等于这条边界不存在。
  const explicitCdpUrl = options.cdpUrl?.trim() || readExplicitCdpUrl();
  const cdpHeaders = options.cdpHeaders ?? readOptionalCdpHeaders();
  const explicitHost = options.host ?? readExplicitHost();
  const explicitPort = options.port ?? Number.parseInt(getArgValue("--port") ?? "", 10);
  const profileActive = Boolean(
    options.profile?.trim() ||
      getArgValue("--profile")?.trim() ||
      process.argv.some((arg) => arg.startsWith("--profile=") && arg.slice("--profile=".length).trim().length > 0) ||
      process.env.BB_BROWSER_PROFILE?.trim(),
  );

  if (profileActive) {
    if (explicitHost && !isLocalHost(explicitHost)) {
      throw new Error(
        `--profile cannot be combined with non-loopback --cdp-host (${explicitHost}) because remote browsers cannot mount local profile directories.`,
      );
    }
    if (
      process.argv.some((arg) => arg === "--cdp-ws-url" || arg.startsWith("--cdp-ws-url="))
    ) {
      throw new Error(
        "--profile cannot be combined with --cdp-ws-url because an explicit WebSocket endpoint cannot launch a local profile directory.",
      );
    }
    const remoteCdpUrl = explicitCdpUrl || process.env.BB_BROWSER_CDP_URL?.trim();
    if (remoteCdpUrl) {
      throw new Error(
        "--profile cannot be combined with --cdp-url / BB_BROWSER_CDP_URL because an explicit CDP endpoint cannot launch a local profile directory.",
      );
    }
    // Bypass unrelated personal DevToolsActivePort, default port 9222, cache,
    // and OpenClaw probes so `--profile` never attaches to the wrong browser.
    const launched = await launchBrowser();
    return launched;
  }

  // Priority 0a: explicit `--cdp-url` (fail-fast; never fall back to local Chrome).
  if (explicitCdpUrl) {
    const parsed = parseCdpUrl(explicitCdpUrl);
    if (parsed.browserWebSocketUrl) {
      return parsed;
    }
    if (await canConnect(parsed.host, parsed.port, { protocol: parsed.protocol, headers: cdpHeaders })) {
      return parsed;
    }
    if (parsed.protocol === "http" && isLocalHost(parsed.host)) {
      const viaActivePort = await tryDevToolsActivePort(parsed.host, parsed.port);
      if (viaActivePort) return viaActivePort;
    }
    throw new Error(
      `bb-browser: cannot reach CDP endpoint configured by --cdp-url (${redactCdpUrl(explicitCdpUrl)}). ` +
        "When --cdp-url is set, bb-browser does not fall back to a local browser.",
    );
  }

  if (explicitHost) {
    if (process.env.BB_BROWSER_CDP_URL) {
      warn(messages.ignoreEnvUrl(explicitHost));
    }
    if (!isLocalHost(explicitHost)) {
      warn(messages.nonLocalHost(explicitHost));
    }
    return resolveExplicitHost(explicitHost, explicitPort);
  }

  // 优先级1: 环境变量 BB_BROWSER_CDP_URL（显式远端/云端端点，畸形或不可达时快速失败，不静默回退本地）
  const envUrl = process.env.BB_BROWSER_CDP_URL?.trim();
  if (envUrl) {
    const parsed = parseCdpUrl(envUrl);
    if (parsed.browserWebSocketUrl) {
      return parsed;
    }
    if (await canConnect(parsed.host, parsed.port, { protocol: parsed.protocol, headers: cdpHeaders })) {
      return parsed;
    }
    if (parsed.protocol === "http" && isLocalHost(parsed.host)) {
      const viaActivePort = await tryDevToolsActivePort(parsed.host, parsed.port);
      if (viaActivePort) return viaActivePort;
    }
    throw new Error(
      `bb-browser: cannot reach CDP endpoint configured by BB_BROWSER_CDP_URL (${redactCdpUrl(envUrl)}). ` +
        "When BB_BROWSER_CDP_URL is set, bb-browser does not fall back to a local browser.",
    );
  }

  // 优先级2: 命令行 --port（探不到就继续往下走 —— 与 --cdp-host 的硬失败不同）
  if (Number.isInteger(explicitPort) && explicitPort > 0 && await canConnect("127.0.0.1", explicitPort)) {
    return { host: "127.0.0.1", port: explicitPort };
  }
  if (Number.isInteger(explicitPort) && explicitPort > 0) {
    const viaActivePort = await tryDevToolsActivePort("127.0.0.1", explicitPort);
    if (viaActivePort) return viaActivePort;
  }

  // 优先级2.5: 个人浏览器 DevToolsActivePort（任意活跃端口，带 WebSocket 活性验证）
  const personalActivePort = await tryDevToolsActivePort("127.0.0.1");
  if (personalActivePort) {
    return personalActivePort;
  }

  try {
    const rawPort = await readFile(getManagedPortFile(), "utf8");
    const managedPort = Number.parseInt(rawPort.trim(), 10);
    if (Number.isInteger(managedPort) && managedPort > 0 && await canConnect("127.0.0.1", managedPort)) {
      return { host: "127.0.0.1", port: managedPort };
    }
    if (Number.isInteger(managedPort) && managedPort > 0) {
      const viaActivePort = await tryDevToolsActivePort("127.0.0.1", managedPort);
      if (viaActivePort) return viaActivePort;
    }
  } catch {
  }

  // 优先级3: 文件缓存（避免重复执行 npx openclaw）
  const cached = await readCdpCache(options.cacheFile);
  if (cached && await canConnect(cached.host, cached.port)) {
    return cached;
  }

  // 优先级4: OpenClaw
  if (process.argv.includes("--openclaw")) {
    const viaOpenClaw = await tryOpenClaw();
    if (viaOpenClaw && await canConnect(viaOpenClaw.host, viaOpenClaw.port)) {
      return viaOpenClaw;
    }
  }

  // 优先级4.5: 本地回环默认端口 9222（例如手动以 --remote-debugging-port=9222 启动的个人 Chrome）
  if (await probeDefaultPort()) {
    return { host: "127.0.0.1", port: DEFAULT_CDP_PORT };
  }

  // 优先级5: 自动启动统一托管浏览器（可见窗口）
  const launched = await launchBrowser();
  if (launched) {
    if (!options.quiet && !process.argv.includes("--json")) {
      warn(messages.launchedManaged(getManagedUserDataDir()));
    }
    return launched;
  }

  // 优先级6: 自动检测 OpenClaw（不带 --openclaw 参数且本机已安装时）。
  // 未安装时跳过 npx 探测，避免冷启动在网络解析/下载上阻塞约 30s (#295)。
  if (!process.argv.includes("--openclaw") && openclawAvailable()) {
    const detectedOpenClaw = await tryOpenClaw();
    if (detectedOpenClaw && await canConnect(detectedOpenClaw.host, detectedOpenClaw.port)) {
      return detectedOpenClaw;
    }
  }

  return null;
}
