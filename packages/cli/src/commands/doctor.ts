/**
 * `bb-browser doctor` — strictly read-only local environment diagnostics (#291).
 *
 * It never starts the daemon or Chrome, never writes/creates/deletes files, and
 * never runs `git fetch`/`site update`. Every probe is either a local
 * filesystem/process check, a bounded read-only HTTP/WS probe, or a read-only
 * PATH lookup. Daemon bearer tokens are never emitted.
 *
 * Checks use four severities:
 *   - `ok`: healthy
 *   - `warn`: degraded or optional feature unavailable; does not fail the run
 *   - `fail`: hard blocker; sets the process exit code to 1
 *   - `info`: expected/non-blocking state (e.g. idle daemon, absent optional dir)
 */

import { execSync } from "node:child_process";
import { constants as fsConstants, existsSync } from "node:fs";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  BUILD_VERSION,
  DAEMON_PORT,
  MIN_NODE_VERSION,
  PROTOCOL_VERSION,
  formatHostForUrl,
  isLocalHost,
  isProcessAlive,
  parseCdpHeaders,
  parseCdpUrl,
  redactCdpUrl,
  redactSensitiveText,
  resolveSystemBrowser,
  type CdpProtocol,
  type DaemonInfo,
  type DaemonStartupPhase,
} from "@bb-browser/shared";
import {
  canConnect,
  canUpgradeWebSocket,
  tryDevToolsActivePort,
} from "../cdp-discovery.js";
import { redactLogLine } from "../daemon-log.js";
import {
  STARTUP_PHASE_LABELS,
  findPortOccupant,
  getDaemonStatus,
  isDaemonAnswered,
  type PortOccupant,
} from "../daemon-manager.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type DoctorCheckStatus = "ok" | "warn" | "fail" | "info";

export interface DoctorCheck {
  /** Stable id, e.g. `env.node` / `cdp.reachability`. */
  id: string;
  /** Top-level group, e.g. `env` / `browser` / `cdp` / `daemon` / `sites`. */
  group: string;
  status: DoctorCheckStatus;
  message: string;
  /** Optional machine-readable detail (no secrets). */
  detail?: string;
  /** Optional remediation text; may contain newlines. */
  hint?: string;
}

export interface DoctorSummary {
  ok: number;
  warn: number;
  fail: number;
  info: number;
}

export interface DoctorReport {
  /** True when there are no `fail` checks. Warnings do not make this false. */
  ok: boolean;
  platform: string;
  version: string;
  summary: DoctorSummary;
  checks: DoctorCheck[];
}

/**
 * Injectable probe surface. Every field is optional; production defaults
 * perform the real read-only operation. Tests override the fields they need
 * and can pass a filesystem object whose mutating methods throw to prove the
 * command never writes.
 */
export interface DoctorDeps {
  cdpHost?: string;
  cdpPort?: number;
  cdpUrl?: string;
  cdpHeaders?: string;
  executablePath?: string;
  proxy?: string;
  profile?: string;
  env?: NodeJS.ProcessEnv;
  /** Explicit home directory (defaults to `BB_BROWSER_HOME` or `~/.bb-browser`). */
  home?: string;
  homedir?: () => string;
  platform?: NodeJS.Platform;
  arch?: string;
  nodeVersion?: string;
  version?: string;

  fs?: typeof fs;
  existsSync?: (p: string) => boolean;
  execSync?: typeof execSync;
  resolveExecutable?: (name: string) => string | null;

  canConnect?: (
    host: string,
    port: number,
    options?: { protocol?: CdpProtocol; headers?: Record<string, string> },
  ) => Promise<boolean>;
  canUpgradeWebSocket?: (
    url: string,
    timeoutMs?: number,
    headers?: Record<string, string>,
  ) => Promise<boolean>;
  tryActivePort?: (host: string, port?: number) => Promise<{ port: number } | null>;
  readManagedPort?: (home: string) => Promise<number | null>;

  readDaemonInfo?: (home: string) => Promise<DaemonInfo | null>;
  isProcessAlive?: (pid: number) => boolean;
  getDaemonStatus?: () => Promise<Record<string, unknown> | null>;
  findPortOccupant?: (host: string, port: number) => Promise<PortOccupant | null>;
  isDaemonAnswered?: (host: string, port: number) => Promise<boolean>;
  readProcVersion?: () => Promise<string | null>;
}

export interface DoctorCommandOptions extends DoctorDeps {
  json?: boolean;
  /** Sink for output (defaults to process.stdout). */
  write?: (chunk: string) => void;
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

const DEFAULT_CDP_PORT = 9222;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function compareSemver(current: string, minimum: string): number {
  const parse = (v: string): [number, number, number] => {
    const parts = v
      .trim()
      .replace(/^v/, "")
      .split(/[-+]/)[0]
      .split(".")
      .map((n) => {
        const n2 = Number.parseInt(n, 10);
        return Number.isFinite(n2) ? n2 : 0;
      });
    return [parts[0] ?? 0, parts[1] ?? 0, parts[2] ?? 0];
  };
  const a = parse(current);
  const b = parse(minimum);
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  }
  return 0;
}

function resolveHome(env: NodeJS.ProcessEnv, homedir: () => string): string {
  const configured = env.BB_BROWSER_HOME?.trim();
  return configured ? configured : path.join(homedir(), ".bb-browser");
}

/**
 * Cross-platform PATH lookup. Windows uses `where` (Git Bash's `which` is not
 * guaranteed); POSIX uses `which`. Read-only and bounded by the caller.
 */
function defaultResolveExecutable(
  name: string,
  platform: NodeJS.Platform,
  exec: typeof execSync | undefined,
): string | null {
  const runner = exec ?? execSync;
  const command = platform === "win32" ? `where ${name}` : `which ${name}`;
  try {
    const out = runner(command, {
      encoding: "utf8",
      timeout: 1500,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const first = out
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find(Boolean);
    return first ?? null;
  } catch {
    return null;
  }
}

/** Chrome for Testing platform key, mirroring daemon `chrome.ts`. */
function chromePlatformLabel(
  platform: NodeJS.Platform,
  arch: string,
): "linux64" | "linux-arm64" | "mac-arm64" | "mac-x64" | "win64" | null {
  if (platform === "darwin") return arch === "arm64" ? "mac-arm64" : "mac-x64";
  if (platform === "linux") return arch === "arm64" ? "linux-arm64" : "linux64";
  if (platform === "win32") return arch === "x64" ? "win64" : null;
  return null;
}

function chromeBinaryRelative(label: NonNullable<ReturnType<typeof chromePlatformLabel>>): string {
  if (label.startsWith("mac")) {
    return "Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing";
  }
  if (label === "win64") return "chrome.exe";
  return "chrome";
}

async function defaultReadDaemonInfo(
  fsImpl: typeof fs,
  home: string,
): Promise<DaemonInfo | null> {
  try {
    const raw = await fsImpl.readFile(path.join(home, "daemon.json"), "utf8");
    const info = JSON.parse(raw) as DaemonInfo;
    if (
      typeof info.pid === "number" &&
      typeof info.host === "string" &&
      typeof info.port === "number" &&
      typeof info.token === "string"
    ) {
      return info;
    }
    return null;
  } catch {
    return null;
  }
}

async function defaultReadManagedPort(fsImpl: typeof fs, home: string): Promise<number | null> {
  try {
    const raw = await fsImpl.readFile(path.join(home, "browser", "cdp-port"), "utf8");
    const port = Number.parseInt(raw.trim(), 10);
    return Number.isInteger(port) && port > 0 ? port : null;
  } catch {
    return null;
  }
}

async function defaultReadProcVersion(fsImpl: typeof fs): Promise<string | null> {
  try {
    return await fsImpl.readFile("/proc/version", "utf8");
  } catch {
    return null;
  }
}

function isWslEnvironment(env: NodeJS.ProcessEnv, procVersion: string | null): boolean {
  if (env.WSL_DISTRO_NAME?.trim()) return true;
  return Boolean(procVersion && /microsoft/i.test(procVersion));
}

async function safeCheck(
  id: string,
  group: string,
  fn: () => Promise<DoctorCheck>,
): Promise<DoctorCheck> {
  try {
    return await fn();
  } catch (error) {
    return {
      id,
      group,
      status: "warn",
      message: `检查执行异常：${errorMessage(error)}`,
    };
  }
}

// ---------------------------------------------------------------------------
// Individual checks
// ---------------------------------------------------------------------------

function checkNode(deps: ResolvedDeps): DoctorCheck {
  const current = deps.nodeVersion;
  if (compareSemver(current, MIN_NODE_VERSION) < 0) {
    return {
      id: "env.node",
      group: "env",
      status: "fail",
      message: `Node.js 版本过低：当前 ${current}，要求 >= ${MIN_NODE_VERSION}。`,
      hint: `请升级到 Node.js ${MIN_NODE_VERSION} 或更高版本（推荐 22 LTS）。`,
    };
  }
  return {
    id: "env.node",
    group: "env",
    status: "ok",
    message: `Node.js ${current}（要求 >= ${MIN_NODE_VERSION}）。`,
  };
}

async function checkHome(deps: ResolvedDeps): Promise<DoctorCheck> {
  const { home, fs: fsImpl } = deps;
  // Use stat (not lstat) so a directory symlink / Windows junction that
  // points at the real data directory is followed and classified as a dir.
  let homeStat: Awaited<ReturnType<typeof fsImpl.stat>> | null = null;
  try {
    homeStat = await fsImpl.stat(home);
  } catch {
    homeStat = null;
  }

  if (homeStat) {
    if (!homeStat.isDirectory()) {
      return {
        id: "env.home",
        group: "env",
        status: "fail",
        message: `BB_BROWSER_HOME 不是目录：${home}`,
        hint: "请将 BB_BROWSER_HOME 指向一个可写目录，或移除该环境变量使用默认 ~/.bb-browser。",
      };
    }
    try {
      await fsImpl.access(home, fsConstants.W_OK);
      return {
        id: "env.home",
        group: "env",
        status: "ok",
        message: `配置目录可写：${home}`,
      };
    } catch {
      return {
        id: "env.home",
        group: "env",
        status: "fail",
        message: `配置目录不可写：${home}`,
        hint: "检查目录权限、磁盘只读挂载或杀毒/同步软件占用；daemon 与凭证库需要写权限。",
      };
    }
  }

  // Home does not exist: walk up to the nearest existing ancestor and test
  // writability there. We deliberately do NOT create the directory.
  let current = home;
  for (;;) {
    let exists = false;
    try {
      await fsImpl.stat(current);
      exists = true;
    } catch {
      exists = false;
    }
    if (exists) break;
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }

  try {
    await fsImpl.access(current, fsConstants.W_OK);
    return {
      id: "env.home",
      group: "env",
      status: "warn",
      message: `配置目录尚不存在：${home}（最近存在的祖先可写：${current}）。`,
      hint: "doctor 不会创建目录；首次需要写入（如启动 daemon、保存凭证）时会自动创建。",
    };
  } catch {
    return {
      id: "env.home",
      group: "env",
      status: "fail",
      message: `配置目录无法创建/写入：${home}（最近存在的祖先 ${current} 也不可写）。`,
      hint: "请检查父目录权限，或把 BB_BROWSER_HOME 指向可写位置。",
    };
  }
}

function checkUnzip(deps: ResolvedDeps): DoctorCheck {
  if (deps.platform === "win32") {
    return {
      id: "env.unzip",
      group: "env",
      status: "info",
      message: "Windows 使用内置解压，无需系统 unzip。",
    };
  }
  const resolved = deps.resolveExecutable("unzip");
  if (resolved) {
    return {
      id: "env.unzip",
      group: "env",
      status: "ok",
      message: `unzip 可用：${resolved}`,
    };
  }
  return {
    id: "env.unzip",
    group: "env",
    status: "warn",
    message: "未找到 unzip；托管 Chrome for Testing 的解压可能依赖它。",
    hint: "macOS/Linux 可通过系统包管理器安装 unzip（如 apt install unzip / brew install unzip）。",
  };
}

async function checkBrowser(deps: ResolvedDeps): Promise<DoctorCheck> {
  const configuredExecutable =
    deps.executablePath?.trim() || deps.env.BB_CHROME_EXECUTABLE_PATH?.trim();
  if (configuredExecutable) {
    let st: Awaited<ReturnType<typeof deps.fs.stat>>;
    try {
      st = await deps.fs.stat(configuredExecutable);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      const missing = code === "ENOENT";
      return {
        id: "browser.binary",
        group: "browser",
        status: "fail",
        message: missing
          ? `指定的浏览器可执行文件不存在：${configuredExecutable}`
          : `无法访问指定的浏览器可执行文件：${configuredExecutable}（${errorMessage(error)}）`,
        hint: "请检查 --executable-path 或 BB_CHROME_EXECUTABLE_PATH 是否指向有效的 Chrome/Chromium 可执行文件。",
      };
    }

    if (!st.isFile()) {
      return {
        id: "browser.binary",
        group: "browser",
        status: "fail",
        message: `指定的浏览器路径不是常规文件：${configuredExecutable}`,
        hint: "请将 --executable-path 或 BB_CHROME_EXECUTABLE_PATH 指向浏览器可执行文件本身，而不是目录。",
      };
    }

    if (deps.platform !== "win32") {
      try {
        await deps.fs.access(configuredExecutable, fsConstants.X_OK);
      } catch {
        return {
          id: "browser.binary",
          group: "browser",
          status: "fail",
          message: `指定的浏览器文件不可执行：${configuredExecutable}`,
          hint: `请检查文件权限（例如：chmod +x "${configuredExecutable}"）。`,
        };
      }
    }

    return {
      id: "browser.binary",
      group: "browser",
      status: "ok",
      message: `指定的浏览器可执行文件可用：${configuredExecutable}`,
    };
  }

  const systemBrowser = resolveSystemBrowser(deps.platform, {
    exists: deps.existsSync,
    which: (name) => deps.resolveExecutable(name),
  });
  if (systemBrowser) {
    return {
      id: "browser.binary",
      group: "browser",
      status: "ok",
      message: `找到系统浏览器：${systemBrowser}`,
    };
  }

  const label = chromePlatformLabel(deps.platform, deps.arch);
  if (!label) {
    return {
      id: "browser.binary",
      group: "browser",
      status: "fail",
      message: `未找到系统浏览器，且当前平台 ${deps.platform}/${deps.arch} 没有官方 Chrome for Testing 自动下载包。`,
      hint: "请安装 Chrome/Edge/Chromium，或使用 --no-chrome 连接已有的远程 CDP。",
    };
  }

  const binaryRel = chromeBinaryRelative(label);
  const cached = path.join(deps.home, "browser", `chrome-${label}`, binaryRel);
  if (deps.existsSync(cached)) {
    return {
      id: "browser.binary",
      group: "browser",
      status: "ok",
      message: `找到已缓存的 Chrome for Testing：${cached}`,
    };
  }

  return {
    id: "browser.binary",
    group: "browser",
    status: "warn",
    message: `未找到系统浏览器，也无缓存的 Chrome for Testing（期望路径：${cached}）。`,
    hint: "当前平台支持自动下载；首次启动托管浏览器时会下载 Chrome for Testing（需要网络）。",
  };
}

async function probeReachable(
  deps: ResolvedDeps,
  target: ExplicitCdpTarget,
): Promise<boolean> {
  try {
    const connectOptions =
      target.protocol === "https" || target.headers
        ? {
            protocol: target.protocol,
            ...(target.headers ? { headers: target.headers } : {}),
          }
        : undefined;
    const connected = connectOptions
      ? await deps.canConnect(target.host, target.port, connectOptions)
      : await deps.canConnect(target.host, target.port);
    if (connected) return true;
  } catch {
    // fall through to WS handshake
  }
  if (target.probeUrl) {
    try {
      return target.headers
        ? await deps.canUpgradeWebSocket(target.probeUrl, undefined, target.headers)
        : await deps.canUpgradeWebSocket(target.probeUrl);
    } catch {
      return false;
    }
  }
  return false;
}

async function checkCdp(deps: ResolvedDeps, isWsl: boolean): Promise<DoctorCheck> {
  // Priority mirrors discoverCdpPort(): --cdp-url > --cdp-host >
  // BB_BROWSER_CDP_URL > --port. Headers resolve from --cdp-headers >
  // BB_BROWSER_CDP_HEADERS. When nothing is explicit we only do local
  // read-only discovery and never launch a browser.
  const explicit = resolveExplicitCdp(deps);

  if (explicit) {
    if (explicit.kind === "error") {
      return {
        id: "cdp.reachability",
        group: "cdp",
        status: "fail",
        message: `指定的 CDP 配置无效：${explicit.message}`,
        hint: explicit.hint,
      };
    }

    const reachable = await probeReachable(deps, explicit);
    if (reachable) {
      return {
        id: "cdp.reachability",
        group: "cdp",
        status: "ok",
        message: `指定的 CDP 端点可连接：${explicit.display}`,
      };
    }

    const formattedHost = formatHostForUrl(explicit.host);
    const hasHeaders = Boolean(explicit.headers && Object.keys(explicit.headers).length > 0);
    const hintParts: string[] = [];
    if (explicit.isWs) {
      hintParts.push(
        `请确认远端 WebSocket CDP 端点可用、路径正确，并检查防火墙/TLS 证书${hasHeaders ? "与自定义鉴权请求头" : ""}。`,
        `目标（已脱敏）：${explicit.display}`,
      );
    } else if (explicit.protocol === "https") {
      hintParts.push(
        `请确认远端 HTTPS CDP 网关在线、TLS 证书受信任${hasHeaders ? "且自定义鉴权请求头有效" : ""}。`,
        hasHeaders
          ? `可先验证：curl -H '<header>: <redacted>' https://${formattedHost}:${explicit.port}/json/version`
          : `可先验证：curl https://${formattedHost}:${explicit.port}/json/version`,
      );
    } else {
      hintParts.push(
        `请确认 Chrome 以 --remote-debugging-port=${explicit.port} 启动；远程访问还需 --remote-debugging-address=0.0.0.0。`,
        hasHeaders
          ? `可先验证：curl -H '<header>: <redacted>' http://${formattedHost}:${explicit.port}/json/version`
          : `可先验证：curl http://${formattedHost}:${explicit.port}/json/version`,
      );
    }
    if (isWsl && !isLocalHost(explicit.host)) {
      hintParts.push(
        "WSL2 连接 Windows 侧 Chrome 时，在 Windows 管理员 PowerShell 配置端口转发（connectaddress 填 WSL 网关 IP）：",
        `  netsh interface portproxy add v4tov4 listenport=${explicit.port} listenaddress=0.0.0.0 connectport=${explicit.port} connectaddress=<WSL_IP>`,
        "并放行 Windows 防火墙；WSL 内再用 curl 验证。",
      );
    }
    return {
      id: "cdp.reachability",
      group: "cdp",
      status: "fail",
      message: `指定的 CDP 端点不可达：${explicit.display}`,
      hint: hintParts.join("\n"),
    };
  }

  // No explicit target: best-effort local read-only discovery.
  const managedPort = await deps.readManagedPort(deps.home);
  if (managedPort && (await deps.canConnect("127.0.0.1", managedPort))) {
    return {
      id: "cdp.reachability",
      group: "cdp",
      status: "ok",
      message: `本地托管 Chrome CDP 可连接：127.0.0.1:${managedPort}。`,
    };
  }

  const activePort = await deps.tryActivePort("127.0.0.1");
  if (activePort) {
    return {
      id: "cdp.reachability",
      group: "cdp",
      status: "ok",
      message: `通过 DevToolsActivePort 发现可连接的 Chrome CDP：127.0.0.1:${activePort.port}。`,
    };
  }

  if (await deps.canConnect("127.0.0.1", DEFAULT_CDP_PORT)) {
    return {
      id: "cdp.reachability",
      group: "cdp",
      status: "ok",
      message: `默认端口 Chrome CDP 可连接：127.0.0.1:${DEFAULT_CDP_PORT}。`,
    };
  }

  return {
    id: "cdp.reachability",
    group: "cdp",
    status: "info",
    message: "未发现正在运行的本地 Chrome CDP（空闲状态正常）；首次浏览器命令会按需发现或启动，doctor 不拉起浏览器。",
  };
}

interface ExplicitCdpTarget {
  kind: "target";
  host: string;
  port: number;
  protocol: CdpProtocol;
  isWs: boolean;
  display: string;
  probeUrl?: string;
  headers?: Record<string, string>;
}

interface ExplicitCdpError {
  kind: "error";
  message: string;
  hint: string;
}

type ExplicitCdpResolution = ExplicitCdpTarget | ExplicitCdpError;

function resolveExplicitCdp(deps: ResolvedDeps): ExplicitCdpResolution | null {
  const rawHeaders =
    deps.cdpHeaders !== undefined ? deps.cdpHeaders : deps.env.BB_BROWSER_CDP_HEADERS;
  let headers: Record<string, string> | undefined;
  if (rawHeaders !== undefined && rawHeaders.trim().length > 0) {
    try {
      headers = parseCdpHeaders(rawHeaders);
    } catch (error) {
      return {
        kind: "error",
        message: redactSensitiveText(errorMessage(error)),
        hint: "请提供合法的 JSON 对象（如 '{\"Authorization\":\"Bearer ...\"}'）或逗号分隔的 'Key: Value' 请求头。",
      };
    }
  }

  const parseExplicitUrl = (rawUrl: string): ExplicitCdpResolution => {
    try {
      const endpoint = parseCdpUrl(rawUrl);
      const protocol: CdpProtocol = endpoint.protocol ?? "http";
      const isWs = Boolean(endpoint.browserWebSocketUrl);
      return {
        kind: "target",
        host: endpoint.host,
        port: endpoint.port,
        protocol,
        isWs,
        display: redactCdpUrl(rawUrl),
        probeUrl: endpoint.browserWebSocketUrl,
        ...(headers ? { headers } : {}),
      };
    } catch (error) {
      return {
        kind: "error",
        message: redactSensitiveText(errorMessage(error)),
        hint: "请提供合法的 http://、https://、ws:// 或 wss:// CDP URL（--cdp-url 或 BB_BROWSER_CDP_URL）。",
      };
    }
  };

  if (deps.cdpUrl !== undefined && deps.cdpUrl.trim().length > 0) {
    return parseExplicitUrl(deps.cdpUrl);
  }

  if (deps.cdpHost) {
    const port = deps.cdpPort ?? DEFAULT_CDP_PORT;
    return {
      kind: "target",
      host: deps.cdpHost,
      port,
      protocol: "http",
      isWs: false,
      display: `${deps.cdpHost}:${port}`,
      ...(headers ? { headers } : {}),
    };
  }

  const envUrl = deps.env.BB_BROWSER_CDP_URL?.trim();
  if (envUrl) {
    return parseExplicitUrl(envUrl);
  }

  if (Number.isInteger(deps.cdpPort) && (deps.cdpPort as number) > 0) {
    return {
      kind: "target",
      host: "127.0.0.1",
      port: deps.cdpPort as number,
      protocol: "http",
      isWs: false,
      display: `127.0.0.1:${deps.cdpPort}`,
      ...(headers ? { headers } : {}),
    };
  }

  return null;
}

async function checkDaemon(deps: ResolvedDeps): Promise<DoctorCheck> {
  const home = deps.home;
  const info = await deps.readDaemonInfo(home);

  if (!info) {
    const occupant = await deps.findPortOccupant("127.0.0.1", DAEMON_PORT);
    if (occupant) {
      const answers = await deps.isDaemonAnswered("127.0.0.1", DAEMON_PORT);
      if (answers) {
        return {
          id: "daemon.state",
          group: "daemon",
          status: "warn",
          message: `端口 ${DAEMON_PORT} 上有响应 bb-browser 协议的进程，但没有对应的 daemon.json（可能来自另一个 BB_BROWSER_HOME 或记录丢失）。`,
          hint: occupant.killHint,
        };
      }
      return {
        id: "daemon.state",
        group: "daemon",
        status: "warn",
        message: `端口 ${DAEMON_PORT} 被其他进程占用，且未响应 bb-browser /status。`,
        hint: occupant.killHint,
      };
    }
    return {
      id: "daemon.state",
      group: "daemon",
      status: "info",
      message: "daemon 未运行（无 daemon.json）；首次浏览器命令会自动启动，doctor 不会拉起它。",
    };
  }

  const host = info.host || "127.0.0.1";
  const port = info.port || DAEMON_PORT;

  if (!deps.isProcessAlive(info.pid)) {
    const occupant = await deps.findPortOccupant(host, port);
    const recordPath = path.join(home, "daemon.json");
    const hint = occupant
      ? `端口 ${port} 仍被占用：${occupant.killHint}。确认后可删除残留记录 ${recordPath}（下次命令也会自动清理并重启）。`
      : `可删除残留记录 ${recordPath}；下次命令会自动清理并重启 daemon。`;
    return {
      id: "daemon.state",
      group: "daemon",
      status: "warn",
      message: `daemon.json 指向的进程 PID ${info.pid} 已退出（残留 PID 文件）。`,
      detail: `${host}:${port}`,
      hint,
    };
  }

  const status = await deps.getDaemonStatus();
  if (!status) {
    return {
      id: "daemon.state",
      group: "daemon",
      status: "warn",
      message: `daemon 进程存活（PID ${info.pid}），但 GET /status 无响应（可能正在启动，或 Bearer 凭证不匹配）。`,
      detail: `${host}:${port}`,
    };
  }

  const startupPhase =
    typeof status.startupPhase === "string" ? status.startupPhase : null;
  const safeLastError =
    typeof status.lastError === "string" && status.lastError.trim()
      ? redactLogLine(status.lastError)
      : undefined;
  const logFile =
    typeof status.logFile === "string" && status.logFile.trim()
      ? status.logFile.trim()
      : undefined;

  if (startupPhase === "failed") {
    const label = STARTUP_PHASE_LABELS.failed;
    return {
      id: "daemon.state",
      group: "daemon",
      status: "fail",
      message: safeLastError
        ? `daemon ${label}：${safeLastError}`
        : `daemon ${label}。`,
      detail: `${host}:${port} PID ${info.pid}${logFile ? ` log=${logFile}` : ""}`,
      hint: logFile
        ? `可查看日志文件 ${logFile} 排查原因；修复后可执行 bb-browser daemon stop 再重试。`
        : "修复启动问题后可执行 bb-browser daemon stop 再重试。",
    };
  }

  const problems: string[] = [];
  if (
    typeof status.version === "string" &&
    status.version !== deps.version
  ) {
    problems.push(`版本不一致（daemon ${status.version}，CLI ${deps.version}）`);
  }
  if (
    typeof status.protocolVersion === "number" &&
    status.protocolVersion !== PROTOCOL_VERSION
  ) {
    problems.push(
      `协议版本不一致（daemon ${status.protocolVersion}，CLI ${PROTOCOL_VERSION}）`,
    );
  }
  if (startupPhase && startupPhase !== "ready") {
    const label =
      STARTUP_PHASE_LABELS[startupPhase as DaemonStartupPhase] ?? startupPhase;
    problems.push(`启动阶段：${label}`);
  } else if (status.cdpConnected === false) {
    problems.push(
      status.cdpReconnecting === true ? "Chrome CDP 正在重连" : "Chrome CDP 未连接",
    );
  }

  if (problems.length > 0) {
    return {
      id: "daemon.state",
      group: "daemon",
      status: "warn",
      message: `daemon 运行中，但有待处理项：${problems.join("；")}。`,
      detail: `${host}:${port} PID ${info.pid}${logFile ? ` log=${logFile}` : ""}`,
      hint: "doctor 不会自动重启或停止 daemon；如需加载当前版本代码，可执行 bb-browser daemon stop 后再运行命令。",
    };
  }

  return {
    id: "daemon.state",
    group: "daemon",
    status: "ok",
    message: `daemon 运行中（${host}:${port}，PID ${info.pid}），版本/协议匹配，CDP 已连接。`,
    detail: `version=${typeof status.version === "string" ? status.version : "unknown"}`,
  };
}

function checkGit(deps: ResolvedDeps): DoctorCheck {
  const resolved = deps.resolveExecutable("git");
  if (resolved) {
    return {
      id: "sites.git",
      group: "sites",
      status: "ok",
      message: `git 可用：${resolved}`,
    };
  }
  return {
    id: "sites.git",
    group: "sites",
    status: "warn",
    message: "未在 PATH 找到 git；site update 与社区 adapter 克隆需要它。",
    hint: "安装 Git 并确保其在 PATH 中（Windows 可使用 Git for Windows）。",
  };
}

async function checkCommunitySites(deps: ResolvedDeps): Promise<DoctorCheck> {
  const dir = path.join(deps.home, "bb-sites");
  if (!deps.existsSync(dir)) {
    return {
      id: "sites.community",
      group: "sites",
      status: "info",
      message: "未安装社区 adapter 库（~/.bb-browser/bb-sites 不存在）。",
      hint: "需要时运行 bb-browser site update 克隆/更新社区库；doctor 不会自动克隆。",
    };
  }

  const gitMarker = path.join(dir, ".git");
  if (!deps.existsSync(gitMarker)) {
    return {
      id: "sites.community",
      group: "sites",
      status: "warn",
      message: `社区目录存在但不是 git 仓库（缺少 .git）：${dir}`,
      hint: "若要使用 site update，请重新克隆 ID-VerNe/bb-sites，或在该目录初始化 git。",
    };
  }

  return {
    id: "sites.community",
    group: "sites",
    status: "ok",
    message: `社区 adapter 库已克隆：${dir}`,
  };
}

async function checkLocalSites(deps: ResolvedDeps): Promise<DoctorCheck> {
  const dir = path.join(deps.home, "sites");
  if (!deps.existsSync(dir)) {
    return {
      id: "sites.local",
      group: "sites",
      status: "info",
      message: "无本地 adapter 目录（~/.bb-browser/sites 不存在）。",
    };
  }

  let entries: unknown[] = [];
  try {
    entries = await deps.fs.readdir(dir, { withFileTypes: true });
  } catch {
    return {
      id: "sites.local",
      group: "sites",
      status: "warn",
      message: `本地 adapter 目录存在但不可读：${dir}`,
    };
  }

  return {
    id: "sites.local",
    group: "sites",
    status: "ok",
    message: `本地 adapter 目录存在：${dir}（${entries.length} 个顶层条目）。`,
  };
}

// ---------------------------------------------------------------------------
// Orchestration
// ---------------------------------------------------------------------------

interface ResolvedDeps {
  cdpHost?: string;
  cdpPort?: number;
  cdpUrl?: string;
  cdpHeaders?: string;
  executablePath?: string;
  proxy?: string;
  profile?: string;
  env: NodeJS.ProcessEnv;
  home: string;
  platform: NodeJS.Platform;
  arch: string;
  nodeVersion: string;
  version: string;
  fs: typeof fs;
  existsSync: (p: string) => boolean;
  resolveExecutable: (name: string) => string | null;
  canConnect: (
    host: string,
    port: number,
    options?: { protocol?: CdpProtocol; headers?: Record<string, string> },
  ) => Promise<boolean>;
  canUpgradeWebSocket: (
    url: string,
    timeoutMs?: number,
    headers?: Record<string, string>,
  ) => Promise<boolean>;
  tryActivePort: (host: string, port?: number) => Promise<{ port: number } | null>;
  readManagedPort: (home: string) => Promise<number | null>;
  readDaemonInfo: (home: string) => Promise<DaemonInfo | null>;
  isProcessAlive: (pid: number) => boolean;
  getDaemonStatus: () => Promise<Record<string, unknown> | null>;
  findPortOccupant: (host: string, port: number) => Promise<PortOccupant | null>;
  isDaemonAnswered: (host: string, port: number) => Promise<boolean>;
  readProcVersion: () => Promise<string | null>;
}

export async function runDoctor(options: DoctorDeps = {}): Promise<DoctorReport> {
  const env = options.env ?? process.env;
  const homedir = options.homedir ?? os.homedir;
  const home = options.home ?? resolveHome(env, homedir);
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const fsImpl = options.fs ?? fs;

  const deps: ResolvedDeps = {
    cdpHost: options.cdpHost,
    cdpPort: options.cdpPort,
    cdpUrl: options.cdpUrl,
    cdpHeaders: options.cdpHeaders,
    executablePath: options.executablePath,
    proxy: options.proxy,
    profile: options.profile,
    env,
    home,
    platform,
    arch,
    nodeVersion: options.nodeVersion ?? process.versions.node,
    version: options.version ?? BUILD_VERSION,
    fs: fsImpl,
    existsSync: options.existsSync ?? existsSync,
    resolveExecutable:
      options.resolveExecutable ??
      ((name) => defaultResolveExecutable(name, platform, options.execSync)),
    canConnect: options.canConnect ?? canConnect,
    canUpgradeWebSocket: options.canUpgradeWebSocket ?? canUpgradeWebSocket,
    tryActivePort:
      options.tryActivePort ??
      ((host, port) => tryDevToolsActivePort(host, port) as Promise<{ port: number } | null>),
    readManagedPort: options.readManagedPort ?? ((h) => defaultReadManagedPort(fsImpl, h)),
    readDaemonInfo: options.readDaemonInfo ?? ((h) => defaultReadDaemonInfo(fsImpl, h)),
    isProcessAlive: options.isProcessAlive ?? isProcessAlive,
    getDaemonStatus: options.getDaemonStatus ?? getDaemonStatus,
    findPortOccupant: options.findPortOccupant ?? findPortOccupant,
    isDaemonAnswered: options.isDaemonAnswered ?? isDaemonAnswered,
    readProcVersion: options.readProcVersion ?? (() => defaultReadProcVersion(fsImpl)),
  };

  const procVersion = await deps.readProcVersion();
  const wsl = isWslEnvironment(env, procVersion);

  const tasks: Array<() => Promise<DoctorCheck>> = [
    () => Promise.resolve(checkNode(deps)),
    () => checkHome(deps),
    () => Promise.resolve(checkUnzip(deps)),
    () => checkBrowser(deps),
    () => checkCdp(deps, wsl),
    () => checkDaemon(deps),
    () => Promise.resolve(checkGit(deps)),
    () => checkCommunitySites(deps),
    () => checkLocalSites(deps),
  ];

  const checks = await Promise.all(
    tasks.map((task, index) => {
      const id = [
        "env.node",
        "env.home",
        "env.unzip",
        "browser.binary",
        "cdp.reachability",
        "daemon.state",
        "sites.git",
        "sites.community",
        "sites.local",
      ][index];
      const group = id.split(".")[0];
      return safeCheck(id, group, task);
    }),
  );

  const summary: DoctorSummary = { ok: 0, warn: 0, fail: 0, info: 0 };
  for (const check of checks) summary[check.status] += 1;

  return {
    ok: summary.fail === 0,
    platform: `${platform} ${arch}`,
    version: deps.version,
    summary,
    checks,
  };
}

// ---------------------------------------------------------------------------
// Text rendering
// ---------------------------------------------------------------------------

const STATUS_TAG: Record<DoctorCheckStatus, string> = {
  ok: "[OK]",
  warn: "[WARN]",
  fail: "[FAIL]",
  info: "[INFO]",
};

export function formatDoctorTable(report: DoctorReport): string {
  const idWidth = Math.max(...report.checks.map((c) => c.id.length));
  const lines: string[] = [
    `bb-browser doctor  v${report.version}  (${report.platform})`,
    "",
  ];

  for (const check of report.checks) {
    const tag = STATUS_TAG[check.status].padEnd(6);
    const prefix = `  ${tag} ${check.id.padEnd(idWidth)}  `;
    lines.push(`${prefix}${check.message}`);
    if (check.detail) {
      lines.push(`${" ".repeat(prefix.length)}${check.detail}`);
    }
    if (check.hint) {
      for (const hintLine of check.hint.split("\n")) {
        lines.push(`${" ".repeat(prefix.length)}↳ ${hintLine}`);
      }
    }
  }

  lines.push("");
  lines.push(
    `汇总：${report.summary.ok} ok / ${report.summary.warn} warn / ` +
      `${report.summary.fail} fail / ${report.summary.info} info`,
  );
  if (report.summary.fail > 0) {
    lines.push("存在失败项；退出码 1。警告与信息项不影响退出码。");
  }

  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Command entry
// ---------------------------------------------------------------------------

export async function doctorCommand(options: DoctorCommandOptions = {}): Promise<DoctorReport> {
  const write =
    options.write ??
    ((chunk: string) => {
      process.stdout.write(chunk);
    });

  const report = await runDoctor(options);

  if (options.json === true) {
    write(`${JSON.stringify({ result: report })}\n`);
  } else {
    write(`${formatDoctorTable(report)}\n`);
  }

  if (report.summary.fail > 0) {
    process.exitCode = 1;
  }

  return report;
}
