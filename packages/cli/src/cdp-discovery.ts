import { execFile, execSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, lstat, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { resolveSystemBrowser } from "@bb-browser/shared";
import { parseOpenClawJson } from "./openclaw-json.js";

const DEFAULT_CDP_PORT = 9222;
const MANAGED_BROWSER_DIR = path.join(os.homedir(), ".bb-browser", "browser");
const MANAGED_USER_DATA_DIR = path.join(MANAGED_BROWSER_DIR, "user-data");
const MANAGED_PORT_FILE = path.join(MANAGED_BROWSER_DIR, "cdp-port");
const CACHE_TTL_MS = 30000; // 缓存有效期 30 秒
const MAX_FUTURE_CLOCK_SKEW_MS = 5000;

export function getCdpCacheFile(): string {
  return path.join(os.homedir(), ".bb-browser", "cdp-cache.json");
}

export interface CdpEndpoint {
  host: string;
  port: number;
  browserWebSocketUrl?: string;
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
  /** Step 5 of the fallback chain; a stub proves it was never reached. */
  launchBrowser?: () => Promise<CdpEndpoint | null>;
  /** Sink for one-line warnings; tests capture it instead of stderr. */
  warn?: (message: string) => void;
  /** Override CDP cache file path; defaults to `~/.bb-browser/cdp-cache.json`. */
  cacheFile?: string;
}

/**
 * `--cdp-host` was given but nothing answered. Thrown instead of returning
 * `null` because `null` means "keep falling back" to the caller — and falling
 * back here would silently attach to a *different* (local) browser.
 */
export class CdpHostUnreachableError extends Error {
  constructor(host: string, port: number) {
    super(
      `bb-browser: 连不上 --cdp-host 指定的 Chrome CDP：${host}:${port}\n\n` +
      "已指定 --cdp-host 时不会退回本地浏览器 —— 那会静默控制错的浏览器。\n\n" +
      "请检查：\n" +
      `  1. 远端 Chrome 是否带 --remote-debugging-port=${port}（远程访问还需 --remote-debugging-address=0.0.0.0）\n` +
      `  2. 端口是否可达：curl http://${host}:${port}/json/version\n` +
      "  3. 防火墙/端口转发是否放行（WSL2 连 Windows 侧：netsh interface portproxy）\n\n" +
      "要用本地浏览器，请去掉 --cdp-host。",
    );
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

async function canConnect(host: string, port: number): Promise<boolean> {
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 1200);
    const response = await fetch(`http://${host}:${port}/json/version`, { signal: controller.signal });
    clearTimeout(timeout);
    return response.ok;
  } catch {
    return false;
  }
}

export function isLocalHost(host: string): boolean {
  return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
}

export function defaultDevToolsActivePortFiles(): string[] {
  if (process.env.BB_BROWSER_DEVTOOLS_ACTIVE_PORT_FILE) {
    return [process.env.BB_BROWSER_DEVTOOLS_ACTIVE_PORT_FILE];
  }

  const home = os.homedir();
  if (process.platform === "darwin") {
    return [
      path.join(home, "Library/Application Support/Google/Chrome/DevToolsActivePort"),
      path.join(home, "Library/Application Support/Google/Chrome Beta/DevToolsActivePort"),
      path.join(home, "Library/Application Support/Google/Chrome Canary/DevToolsActivePort"),
      path.join(home, "Library/Application Support/Microsoft Edge/DevToolsActivePort"),
      path.join(home, "Library/Application Support/BraveSoftware/Brave-Browser/DevToolsActivePort"),
    ];
  }

  if (process.platform === "win32") {
    const localAppData = process.env.LOCALAPPDATA ?? "";
    return [
      path.join(localAppData, "Google/Chrome/User Data/DevToolsActivePort"),
      path.join(localAppData, "Microsoft/Edge/User Data/DevToolsActivePort"),
      path.join(localAppData, "BraveSoftware/Brave-Browser/User Data/DevToolsActivePort"),
    ].filter((file) => path.isAbsolute(file));
  }

  return [
    path.join(home, ".config/google-chrome/DevToolsActivePort"),
    path.join(home, ".config/chromium/DevToolsActivePort"),
    path.join(home, ".config/microsoft-edge/DevToolsActivePort"),
    path.join(home, ".config/BraveSoftware/Brave-Browser/DevToolsActivePort"),
  ];
}

// Exported for tests: the stale-file regression is only observable here, since
// `discoverCdpPort()` would fall through to launching a real browser.
export async function tryDevToolsActivePort(host: string, port: number): Promise<CdpEndpoint | null> {
  if (!isLocalHost(host)) return null;

  for (const file of defaultDevToolsActivePortFiles()) {
    try {
      const [rawPort, rawPath] = (await readFile(file, "utf8")).trim().split(/\r?\n/);
      const activePort = Number.parseInt(rawPort ?? "", 10);
      const browserPath = rawPath?.trim();
      if (activePort !== port || !browserPath?.startsWith("/devtools/browser")) {
        continue;
      }

      const endpoint: CdpEndpoint = {
        host,
        port,
        browserWebSocketUrl: `ws://${host}:${port}${browserPath}`,
      };

      // This fallback only runs after `canConnect()` already failed, so the
      // file is the sole evidence that something is listening — and the file
      // outlives the process that wrote it (the browser GUID changes on every
      // launch). Handshake before returning: a stale file must not shadow the
      // auto-launch fallback further down `discoverCdpPort()`.
      const wsUrl = endpoint.browserWebSocketUrl;
      if (!wsUrl || !(await canUpgradeWebSocket(wsUrl))) {
        continue;
      }

      return endpoint;
    } catch {}
  }

  return null;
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
): Promise<boolean> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }

  const host = parsed.hostname.replace(/^\[|\]$/g, "");
  const port = Number(parsed.port || (parsed.protocol === "wss:" ? 443 : 80));
  if (!host || !Number.isInteger(port) || port <= 0) return false;

  return new Promise<boolean>((resolve) => {
    let settled = false;
    let buffer = "";
    const socket = net.connect({ host, port });

    const done = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(ok);
    };

    const timer = setTimeout(() => done(false), timeoutMs);

    socket.setEncoding("utf8");
    socket.on("connect", () => {
      socket.write(
        `GET ${parsed.pathname}${parsed.search} HTTP/1.1\r\n` +
        `Host: ${host}:${port}\r\n` +
        `Upgrade: websocket\r\n` +
        `Connection: Upgrade\r\n` +
        `Sec-WebSocket-Key: ${randomBytes(16).toString("base64")}\r\n` +
        `Sec-WebSocket-Version: 13\r\n\r\n`,
      );
    });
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

function whichOnPath(name: string): string | null {
  try {
    const resolved = execSync(`which ${name}`, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return resolved || null;
  } catch {
    return null;
  }
}

export function findBrowserExecutable(): string | null {
  // Shared probe list with the daemon (#81). Keeping two copies is what let the
  // daemon lose its win32 support while this list kept working.
  return resolveSystemBrowser(process.platform, { exists: existsSync, which: whichOnPath });
}

export async function isManagedBrowserRunning(): Promise<boolean> {
  try {
    const rawPort = await readFile(MANAGED_PORT_FILE, "utf8");
    const port = Number.parseInt(rawPort.trim(), 10);
    if (!Number.isInteger(port) || port <= 0) {
      return false;
    }
    return await canConnect("127.0.0.1", port);
  } catch {
    return false;
  }
}

export async function launchManagedBrowser(port: number = DEFAULT_CDP_PORT): Promise<CdpEndpoint | null> {
  const executable = findBrowserExecutable();
  if (!executable) {
    return null;
  }

  await mkdir(MANAGED_USER_DATA_DIR, { recursive: true });

  // Set profile name so the Chrome window shows "bb-browser" in the title bar
  const defaultProfileDir = path.join(MANAGED_USER_DATA_DIR, "Default");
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

  const args = [
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${MANAGED_USER_DATA_DIR}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-sync",
    "--disable-background-networking",
    "--disable-component-update",
    "--disable-features=Translate,MediaRouter",
    "--disable-session-crashed-bubble",
    "--hide-crash-restore-bubble",
    "--use-mock-keychain",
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

  await mkdir(MANAGED_BROWSER_DIR, { recursive: true });
  await writeFile(MANAGED_PORT_FILE, String(port), "utf8");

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

const MISSING_CDP_HOST = "--cdp-host 缺少 host 值（用法：--cdp-host <host> --port <n>）";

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
    throw new Error(MISSING_CDP_HOST);
  }
  return raw;
}

export async function discoverCdpPort(options: DiscoverCdpOptions = {}): Promise<CdpEndpoint | null> {
  const launchBrowser = options.launchBrowser ?? launchManagedBrowser;
  const warn = options.warn ?? ((message: string) => console.error(message));

  // 优先级0: 命令行 --cdp-host —— 显式 host 是最硬的边界，命中即终局：
  // 不再往下走任何本地回退（env / 托管端口文件 / 缓存 / OpenClaw / 拉起浏览器），
  // 否则「远端连不上」会退化成「静默连上本机另一个 Chrome」。
  // 也正因如此它排在 BB_BROWSER_CDP_URL 之前：显式 flag 被环境变量静默覆盖，
  // 等于这条边界不存在。
  const explicitHost = options.host ?? readExplicitHost();
  const explicitPort = options.port ?? Number.parseInt(getArgValue("--port") ?? "", 10);
  if (explicitHost) {
    if (process.env.BB_BROWSER_CDP_URL) {
      warn(
        `bb-browser: 忽略 BB_BROWSER_CDP_URL —— 已指定 --cdp-host ${explicitHost}，显式参数优先。`,
      );
    }
    if (!isLocalHost(explicitHost)) {
      warn(
        `bb-browser: --cdp-host ${explicitHost} 不是本机地址 —— 任何能访问该 host 的一方都能控制这个浏览器。`,
      );
    }
    return resolveExplicitHost(explicitHost, explicitPort);
  }

  // 优先级1: 环境变量 BB_BROWSER_CDP_URL（最快，零延迟）
  const envUrl = process.env.BB_BROWSER_CDP_URL;
  if (envUrl) {
    try {
      const url = new URL(envUrl);
      const port = Number(url.port);
      if ((url.protocol === "ws:" || url.protocol === "wss:") && Number.isInteger(port) && port > 0) {
        return { host: url.hostname, port, browserWebSocketUrl: envUrl };
      }
      if (Number.isInteger(port) && port > 0 && await canConnect(url.hostname, port)) {
        return { host: url.hostname, port };
      }
      if (Number.isInteger(port) && port > 0) {
        const viaActivePort = await tryDevToolsActivePort(url.hostname, port);
        if (viaActivePort) return viaActivePort;
      }
    } catch {}
  }

  // 优先级2: 命令行 --port（探不到就继续往下走 —— 与 --cdp-host 的硬失败不同）
  if (Number.isInteger(explicitPort) && explicitPort > 0 && await canConnect("127.0.0.1", explicitPort)) {
    return { host: "127.0.0.1", port: explicitPort };
  }
  if (Number.isInteger(explicitPort) && explicitPort > 0) {
    const viaActivePort = await tryDevToolsActivePort("127.0.0.1", explicitPort);
    if (viaActivePort) return viaActivePort;
  }

  try {
    const rawPort = await readFile(MANAGED_PORT_FILE, "utf8");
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

  // 优先级5: 自动启动浏览器
  const launched = await launchBrowser();
  if (launched) {
    return launched;
  }

  // 优先级6: 自动检测 OpenClaw（不带 --openclaw 参数时）
  if (!process.argv.includes("--openclaw")) {
    const detectedOpenClaw = await tryOpenClaw();
    if (detectedOpenClaw && await canConnect(detectedOpenClaw.host, detectedOpenClaw.port)) {
      return detectedOpenClaw;
    }
  }

  return null;
}
