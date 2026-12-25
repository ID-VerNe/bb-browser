/**
 * Read-only client-side diagnostic command (`bb-browser doctor`).
 *
 * Strictly read-only: never calls `ensureDaemon()`, spawns a daemon, launches
 * Chrome, downloads Chrome for Testing, or deletes/creates files on disk.
 * Every network or subprocess probe uses a bounded timeout (<= 2000ms).
 */

import { execFile } from "node:child_process";
import { accessSync, constants as fsConstants, existsSync, readFileSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import {
  BUILD_VERSION,
  DAEMON_DIR,
  DAEMON_HOST,
  DAEMON_JSON,
  DAEMON_PORT,
  PROTOCOL_VERSION,
  isProcessAlive,
  readDaemonJson,
  resolveSystemBrowser,
  type DaemonInfo,
} from "@bb-browser/shared";
import {
  canUpgradeWebSocket,
  defaultDevToolsActivePortFiles,
  isLocalHost,
} from "../cdp-discovery.js";
import {
  findPortOccupant,
  getDaemonStatus,
  isDaemonAnswered,
  isDaemonVersionMatch,
  type PortOccupant,
} from "../daemon-manager.js";

const DEFAULT_CDP_PORT = 9222;
const MIN_NODE_MAJOR = 18;
/** Bounded timeout (<= 2s) applied to every network/subprocess probe. */
export const DOCTOR_PROBE_TIMEOUT_MS = 1500;

export type DoctorStatus = "pass" | "warn" | "fail";
export type DoctorGroup = "environment" | "browser" | "cdp" | "daemon" | "sites";

export interface DoctorCheck {
  id: string;
  group: DoctorGroup;
  name: string;
  status: DoctorStatus;
  detail: string;
  hint?: string;
}

export interface DoctorSummary {
  total: number;
  pass: number;
  warn: number;
  fail: number;
}

export interface DoctorPlatformInfo {
  os: NodeJS.Platform;
  arch: string;
  nodeVersion: string;
  wsl2: boolean;
}

export interface DoctorReport {
  ok: boolean;
  platform: DoctorPlatformInfo;
  version: string;
  summary: DoctorSummary;
  checks: DoctorCheck[];
}

export interface DoctorOptions {
  json?: boolean;
  cdpHost?: string;
  port?: number;
}

export interface CdpHttpProbeResult {
  reachable: boolean;
  browser?: string;
}

export interface HomeAccessResult {
  writable: boolean;
  exists: boolean;
  checkedPath: string;
  reason?: string;
}

export interface DoctorDeps {
  platform?: NodeJS.Platform;
  arch?: string;
  nodeVersion?: string;
  version?: string;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  daemonJsonPath?: string;
  readProcVersion?: () => Promise<string | null>;
  checkHomeWritable?: (homeDir: string) => HomeAccessResult;
  which?: (name: string) => Promise<string | null>;
  whichSync?: (name: string) => string | null;
  exists?: (filePath: string) => boolean;
  isDirectory?: (filePath: string) => boolean;
  readTextFile?: (filePath: string) => Promise<string | null>;
  resolveSystemBrowser?: (
    platform: NodeJS.Platform,
    env: NodeJS.ProcessEnv,
  ) => Promise<string | null> | string | null;
  probeCdpHttp?: (host: string, port: number, timeoutMs: number) => Promise<CdpHttpProbeResult>;
  probeWebSocket?: (url: string, timeoutMs: number) => Promise<boolean>;
  devToolsActivePortFiles?: () => string[];
  readDaemonJson?: () => Promise<DaemonInfo | null>;
  isProcessAlive?: (pid: number) => boolean;
  getDaemonStatus?: () => Promise<Record<string, unknown> | null>;
  findPortOccupant?: (host: string, port: number) => Promise<PortOccupant | null>;
  isDaemonAnswered?: (host: string, port: number) => Promise<boolean>;
  getGitVersion?: () => Promise<string | null>;
  out?: (line: string) => void;
}

type CftPlatform = "linux64" | "linux-arm64" | "mac-arm64" | "mac-x64" | "win64";

/**
 * Mirror of `detectPlatform` in `packages/daemon/src/chrome.ts`:
 * determines whether Chrome for Testing auto-download is supported on this host.
 */
export function detectCftPlatform(
  platform: NodeJS.Platform,
  arch: string,
): CftPlatform | null {
  if (platform === "darwin") {
    return arch === "arm64" ? "mac-arm64" : "mac-x64";
  }
  if (platform === "linux") {
    return arch === "arm64" ? "linux-arm64" : "linux64";
  }
  if (platform === "win32") {
    return arch === "x64" ? "win64" : null;
  }
  return null;
}

function chromeBinaryName(cftPlatform: CftPlatform): string {
  if (cftPlatform.startsWith("mac")) {
    return "Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing";
  }
  if (cftPlatform === "win64") {
    return "chrome.exe";
  }
  return "chrome";
}

function execFileBounded(
  command: string,
  args: string[],
  timeoutMs = DOCTOR_PROBE_TIMEOUT_MS,
): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(command, args, { encoding: "utf8", timeout: timeoutMs }, (error, stdout) => {
      if (error) {
        resolve(null);
        return;
      }
      const trimmed = stdout.trim();
      resolve(trimmed || null);
    });
  });
}

async function defaultWhich(name: string): Promise<string | null> {
  if (process.platform === "win32") {
    const out = await execFileBounded("where", [name]);
    return out ? out.split(/\r?\n/)[0]?.trim() || null : null;
  }
  const out = await execFileBounded("which", [name]);
  return out ? out.split(/\r?\n/)[0]?.trim() || null : null;
}

async function defaultReadTextFile(filePath: string): Promise<string | null> {
  try {
    return await readFile(filePath, "utf8");
  } catch {
    return null;
  }
}

function defaultIsDirectory(filePath: string): boolean {
  try {
    return statSync(filePath).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Strictly read-only write-access probe: checks `homeDir` if it exists, or
 * walks up to the nearest existing ancestor directory without creating anything.
 */
export function defaultCheckHomeWritable(homeDir: string): HomeAccessResult {
  if (existsSync(homeDir)) {
    try {
      const st = statSync(homeDir);
      if (!st.isDirectory()) {
        return {
          writable: false,
          exists: true,
          checkedPath: homeDir,
          reason: "path exists but is not a directory",
        };
      }
      accessSync(homeDir, fsConstants.R_OK | fsConstants.W_OK);
      return { writable: true, exists: true, checkedPath: homeDir };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      return {
        writable: false,
        exists: true,
        checkedPath: homeDir,
        reason: code ?? "permission denied",
      };
    }
  }

  let current = path.dirname(path.resolve(homeDir));
  while (true) {
    if (existsSync(current)) {
      try {
        const st = statSync(current);
        if (!st.isDirectory()) {
          return {
            writable: false,
            exists: false,
            checkedPath: current,
            reason: "parent path is not a directory",
          };
        }
        accessSync(current, fsConstants.R_OK | fsConstants.W_OK);
        return { writable: true, exists: false, checkedPath: current };
      } catch (error) {
        const code = (error as NodeJS.ErrnoException | null)?.code;
        return {
          writable: false,
          exists: false,
          checkedPath: current,
          reason: code ?? "permission denied",
        };
      }
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return {
        writable: false,
        exists: false,
        checkedPath: current,
        reason: "no existing parent directory",
      };
    }
    current = parent;
  }
}

async function defaultProbeCdpHttp(
  host: string,
  port: number,
  timeoutMs = DOCTOR_PROBE_TIMEOUT_MS,
): Promise<CdpHttpProbeResult> {
  try {
    const response = await fetch(`http://${host}:${port}/json/version`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) return { reachable: false };
    const body = (await response.json().catch(() => null)) as { Browser?: unknown } | null;
    const browser = typeof body?.Browser === "string" ? body.Browser : undefined;
    return { reachable: true, browser };
  } catch {
    return { reachable: false };
  }
}

async function defaultResolveSystemBrowser(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  exists: (filePath: string) => boolean,
  which: (name: string) => Promise<string | null>,
): Promise<string | null> {
  // Pre-resolve PATH candidates asynchronously with bounded timeouts so we
  // never block the event loop or exceed DOCTOR_PROBE_TIMEOUT_MS.
  const pathCandidates = new Map<string, string | null>();
  const syncPathResolver = (name: string): string | null => pathCandidates.get(name) ?? null;

  if (platform === "linux") {
    const names = ["google-chrome", "google-chrome-stable", "chromium-browser", "chromium"];
    const resolved = await Promise.all(names.map(async (n) => [n, await which(n)] as const));
    for (const [name, found] of resolved) {
      pathCandidates.set(name, found);
    }
  }

  return resolveSystemBrowser(
    platform,
    { exists, which: syncPathResolver },
    env,
  );
}

/**
 * Strip credentials, query strings, and fragments from a URL before printing
 * it in diagnostics so secrets in env vars are never exposed.
 */
function sanitizeUrlForDisplay(url: URL): string {
  const pathname = url.pathname && url.pathname !== "/" ? url.pathname : "";
  return `${url.protocol}//${url.host}${pathname}`;
}

function parseNodeMajor(nodeVersion: string): number {
  const cleaned = nodeVersion.replace(/^v/i, "");
  const major = Number.parseInt(cleaned.split(".")[0] ?? "", 10);
  return Number.isFinite(major) ? major : 0;
}

function buildWsl2RemediationHint(host: string, port: number): string {
  return (
    `WSL2 detected. Start Windows Chrome with --remote-debugging-port=${port} ` +
    `--remote-debugging-address=0.0.0.0 and forward the port from an elevated Windows prompt: ` +
    `netsh interface portproxy add v4tov4 listenport=${port} listenaddress=0.0.0.0 ` +
    `connectport=${port} connectaddress=127.0.0.1 (verify with: curl http://${host}:${port}/json/version)`
  );
}

function buildRemoteCdpHint(host: string, port: number, wsl2: boolean): string {
  if (wsl2) {
    return buildWsl2RemediationHint(host, port);
  }
  if (!isLocalHost(host)) {
    return (
      `Start remote Chrome with --remote-debugging-port=${port} --remote-debugging-address=0.0.0.0, ` +
      `allow port ${port} through the firewall (or netsh interface portproxy on Windows/WSL2), ` +
      `and verify with: curl http://${host}:${port}/json/version`
    );
  }
  return (
    `Start Chrome with --remote-debugging-port=${port} and verify with: ` +
    `curl http://${host}:${port}/json/version`
  );
}

async function probeDevToolsActivePort(
  host: string,
  targetPort: number | null,
  deps: {
    devToolsActivePortFiles: () => string[];
    readTextFile: (filePath: string) => Promise<string | null>;
    probeWebSocket: (url: string, timeoutMs: number) => Promise<boolean>;
  },
): Promise<{ port: number; file: string } | null> {
  if (!isLocalHost(host)) return null;

  for (const file of deps.devToolsActivePortFiles()) {
    const content = await deps.readTextFile(file);
    if (!content) continue;
    const [rawPort, rawPath] = content.trim().split(/\r?\n/);
    const activePort = Number.parseInt(rawPort ?? "", 10);
    const browserPath = rawPath?.trim();
    if (!Number.isInteger(activePort) || activePort <= 0) continue;
    if (targetPort !== null && activePort !== targetPort) continue;
    if (!browserPath?.startsWith("/devtools/browser")) continue;

    const wsUrl = `ws://${host}:${activePort}${browserPath}`;
    if (await deps.probeWebSocket(wsUrl, DOCTOR_PROBE_TIMEOUT_MS)) {
      return { port: activePort, file };
    }
  }

  return null;
}

async function checkEnvironment(ctx: {
  platform: NodeJS.Platform;
  nodeVersion: string;
  homeDir: string;
  checkHomeWritable: (homeDir: string) => HomeAccessResult;
  which: (name: string) => Promise<string | null>;
}): Promise<DoctorCheck[]> {
  const checks: DoctorCheck[] = [];

  // 1. Node.js runtime version
  const major = parseNodeMajor(ctx.nodeVersion);
  const displayVersion = ctx.nodeVersion.startsWith("v") ? ctx.nodeVersion : `v${ctx.nodeVersion}`;
  if (major >= MIN_NODE_MAJOR) {
    checks.push({
      id: "env.node",
      group: "environment",
      name: "Node.js runtime",
      status: "pass",
      detail: `Node.js ${displayVersion} (requires >=${MIN_NODE_MAJOR}.0.0)`,
    });
  } else {
    checks.push({
      id: "env.node",
      group: "environment",
      name: "Node.js runtime",
      status: "fail",
      detail: `Node.js ${displayVersion} is unsupported (requires >=${MIN_NODE_MAJOR}.0.0)`,
      hint: `Upgrade Node.js to v${MIN_NODE_MAJOR}.0.0 or later.`,
    });
  }

  // 2. Home directory write access
  const homeAccess = ctx.checkHomeWritable(ctx.homeDir);
  if (homeAccess.writable) {
    checks.push({
      id: "env.home",
      group: "environment",
      name: "Home directory",
      status: "pass",
      detail: homeAccess.exists
        ? `${ctx.homeDir} is writable`
        : `${ctx.homeDir} not yet created; parent ${homeAccess.checkedPath} is writable`,
    });
  } else {
    checks.push({
      id: "env.home",
      group: "environment",
      name: "Home directory",
      status: "fail",
      detail: `${ctx.homeDir} is not writable (${homeAccess.reason ?? "permission denied"})`,
      hint: `Fix permissions on ${homeAccess.checkedPath} or set BB_BROWSER_HOME to a writable directory.`,
    });
  }

  // 3. unzip availability on macOS and Linux
  if (ctx.platform === "darwin" || ctx.platform === "linux") {
    const unzipPath = await ctx.which("unzip");
    if (unzipPath) {
      checks.push({
        id: "env.unzip",
        group: "environment",
        name: "unzip binary",
        status: "pass",
        detail: `Found at ${unzipPath}`,
      });
    } else {
      const installCmd = ctx.platform === "darwin" ? "brew install unzip" : "sudo apt-get install unzip";
      checks.push({
        id: "env.unzip",
        group: "environment",
        name: "unzip binary",
        status: "warn",
        detail: "unzip not found on PATH (required for Chrome for Testing extraction)",
        hint: `Install unzip (e.g. '${installCmd}') if you rely on automatic Chrome for Testing downloads.`,
      });
    }
  } else {
    checks.push({
      id: "env.unzip",
      group: "environment",
      name: "unzip binary",
      status: "pass",
      detail: "Not required on Windows (uses built-in extractor)",
    });
  }

  return checks;
}

async function checkBrowser(ctx: {
  platform: NodeJS.Platform;
  arch: string;
  env: NodeJS.ProcessEnv;
  homeDir: string;
  exists: (filePath: string) => boolean;
  readTextFile: (filePath: string) => Promise<string | null>;
  resolveSystemBrowser: (
    platform: NodeJS.Platform,
    env: NodeJS.ProcessEnv,
  ) => Promise<string | null> | string | null;
}): Promise<DoctorCheck[]> {
  const systemBrowser = await ctx.resolveSystemBrowser(ctx.platform, ctx.env);
  const cftPlatform = detectCftPlatform(ctx.platform, ctx.arch);
  const browserDir = path.join(ctx.homeDir, "browser");

  let cachedBinary: string | null = null;
  let cachedVersion: string | null = null;
  if (cftPlatform) {
    const candidate = path.join(browserDir, `chrome-${cftPlatform}`, chromeBinaryName(cftPlatform));
    if (ctx.exists(candidate)) {
      cachedBinary = candidate;
      const versionRaw = await ctx.readTextFile(path.join(browserDir, "version"));
      cachedVersion = versionRaw?.trim() || null;
    }
  }

  if (systemBrowser) {
    const extra = cachedBinary ? ` (cached CfT also present)` : "";
    return [
      {
        id: "browser.binary",
        group: "browser",
        name: "Browser binary",
        status: "pass",
        detail: `System browser: ${systemBrowser}${extra}`,
      },
    ];
  }

  if (cachedBinary) {
    const verSuffix = cachedVersion ? ` (v${cachedVersion})` : "";
    return [
      {
        id: "browser.binary",
        group: "browser",
        name: "Browser binary",
        status: "pass",
        detail: `Cached Chrome for Testing: ${cachedBinary}${verSuffix}`,
      },
    ];
  }

  if (cftPlatform) {
    return [
      {
        id: "browser.binary",
        group: "browser",
        name: "Browser binary",
        status: "warn",
        detail: `No local browser found (daemon can auto-download Chrome for Testing for ${cftPlatform})`,
        hint: "Install Google Chrome/Chromium, or let the daemon auto-download Chrome for Testing on first use.",
      },
    ];
  }

  return [
    {
      id: "browser.binary",
      group: "browser",
      name: "Browser binary",
      status: "fail",
      detail: `No local browser found and Chrome for Testing auto-download is unsupported on ${ctx.platform}/${ctx.arch}`,
      hint: "Install Google Chrome or Chromium manually, or connect to a remote browser via --cdp-host / BB_BROWSER_CDP_URL.",
    },
  ];
}

async function checkCdp(ctx: {
  cdpHost?: string;
  port?: number;
  env: NodeJS.ProcessEnv;
  homeDir: string;
  wsl2: boolean;
  probeCdpHttp: (host: string, port: number, timeoutMs: number) => Promise<CdpHttpProbeResult>;
  probeWebSocket: (url: string, timeoutMs: number) => Promise<boolean>;
  devToolsActivePortFiles: () => string[];
  readTextFile: (filePath: string) => Promise<string | null>;
}): Promise<DoctorCheck[]> {
  const activePortDeps = {
    devToolsActivePortFiles: ctx.devToolsActivePortFiles,
    readTextFile: ctx.readTextFile,
    probeWebSocket: ctx.probeWebSocket,
  };

  // Priority 1: Explicit --cdp-host
  const explicitHost = ctx.cdpHost?.trim();
  if (explicitHost) {
    const targetPort = ctx.port ?? DEFAULT_CDP_PORT;
    const httpProbe = await ctx.probeCdpHttp(explicitHost, targetPort, DOCTOR_PROBE_TIMEOUT_MS);
    if (httpProbe.reachable) {
      const browserNote = httpProbe.browser ? ` (${httpProbe.browser})` : "";
      return [
        {
          id: "cdp.reachability",
          group: "cdp",
          name: "CDP reachability",
          status: "pass",
          detail: `Reachable at ${explicitHost}:${targetPort}${browserNote}`,
        },
      ];
    }

    const activePort = await probeDevToolsActivePort(explicitHost, targetPort, activePortDeps);
    if (activePort) {
      return [
        {
          id: "cdp.reachability",
          group: "cdp",
          name: "CDP reachability",
          status: "pass",
          detail: `Reachable via DevToolsActivePort at ${explicitHost}:${activePort.port}`,
        },
      ];
    }

    return [
      {
        id: "cdp.reachability",
        group: "cdp",
        name: "CDP reachability",
        status: "fail",
        detail: `Unreachable CDP endpoint at ${explicitHost}:${targetPort}${ctx.wsl2 ? " (WSL2)" : ""}`,
        hint: buildRemoteCdpHint(explicitHost, targetPort, ctx.wsl2),
      },
    ];
  }

  // Priority 2: BB_BROWSER_CDP_URL
  const envUrlRaw = ctx.env.BB_BROWSER_CDP_URL?.trim();
  if (envUrlRaw) {
    let parsed: URL;
    try {
      parsed = new URL(envUrlRaw);
    } catch {
      return [
        {
          id: "cdp.reachability",
          group: "cdp",
          name: "CDP reachability",
          status: "fail",
          detail: "Invalid BB_BROWSER_CDP_URL format",
          hint: "Set BB_BROWSER_CDP_URL to a valid http:// or ws:// URL (e.g. http://127.0.0.1:9222).",
        },
      ];
    }

    const safeUrl = sanitizeUrlForDisplay(parsed);
    const host = parsed.hostname.replace(/^\[|\]$/g, "");
    const port = Number(
      parsed.port ||
        (parsed.protocol === "https:" || parsed.protocol === "wss:" ? 443 : 80),
    );

    if (parsed.protocol === "ws:" || parsed.protocol === "wss:") {
      const ok = await ctx.probeWebSocket(envUrlRaw, DOCTOR_PROBE_TIMEOUT_MS);
      if (ok) {
        return [
          {
            id: "cdp.reachability",
            group: "cdp",
            name: "CDP reachability",
            status: "pass",
            detail: `Reachable via BB_BROWSER_CDP_URL (${safeUrl})`,
          },
        ];
      }
      return [
        {
          id: "cdp.reachability",
          group: "cdp",
          name: "CDP reachability",
          status: "fail",
          detail: `Unreachable BB_BROWSER_CDP_URL (${safeUrl})${ctx.wsl2 ? " (WSL2)" : ""}`,
          hint: buildRemoteCdpHint(host || "127.0.0.1", port || DEFAULT_CDP_PORT, ctx.wsl2),
        },
      ];
    }

    if (Number.isInteger(port) && port > 0) {
      const httpProbe = await ctx.probeCdpHttp(host, port, DOCTOR_PROBE_TIMEOUT_MS);
      if (httpProbe.reachable) {
        const browserNote = httpProbe.browser ? ` (${httpProbe.browser})` : "";
        return [
          {
            id: "cdp.reachability",
            group: "cdp",
            name: "CDP reachability",
            status: "pass",
            detail: `Reachable via BB_BROWSER_CDP_URL (${safeUrl})${browserNote}`,
          },
        ];
      }

      const activePort = await probeDevToolsActivePort(host, port, activePortDeps);
      if (activePort) {
        return [
          {
            id: "cdp.reachability",
            group: "cdp",
            name: "CDP reachability",
            status: "pass",
            detail: `Reachable via DevToolsActivePort (${safeUrl})`,
          },
        ];
      }
    }

    return [
      {
        id: "cdp.reachability",
        group: "cdp",
        name: "CDP reachability",
        status: "fail",
        detail: `Unreachable BB_BROWSER_CDP_URL (${safeUrl})${ctx.wsl2 ? " (WSL2)" : ""}`,
        hint: buildRemoteCdpHint(host || "127.0.0.1", port || DEFAULT_CDP_PORT, ctx.wsl2),
      },
    ];
  }

  // Priority 3: Explicit --port on local loopback
  if (ctx.port !== undefined) {
    const httpProbe = await ctx.probeCdpHttp("127.0.0.1", ctx.port, DOCTOR_PROBE_TIMEOUT_MS);
    if (httpProbe.reachable) {
      const browserNote = httpProbe.browser ? ` (${httpProbe.browser})` : "";
      return [
        {
          id: "cdp.reachability",
          group: "cdp",
          name: "CDP reachability",
          status: "pass",
          detail: `Reachable at 127.0.0.1:${ctx.port}${browserNote}`,
        },
      ];
    }

    const activePort = await probeDevToolsActivePort("127.0.0.1", ctx.port, activePortDeps);
    if (activePort) {
      return [
        {
          id: "cdp.reachability",
          group: "cdp",
          name: "CDP reachability",
          status: "pass",
          detail: `Reachable via DevToolsActivePort at 127.0.0.1:${activePort.port}`,
        },
      ];
    }

    return [
      {
        id: "cdp.reachability",
        group: "cdp",
        name: "CDP reachability",
        status: "fail",
        detail: `No Chrome CDP listening on 127.0.0.1:${ctx.port}`,
        hint: `Start Chrome with --remote-debugging-port=${ctx.port}, or omit --port to let bb-browser manage Chrome.`,
      },
    ];
  }

  // Priority 4: Default local discovery (read-only; warn when no active Chrome)
  const candidatePorts = new Set<number>([DEFAULT_CDP_PORT]);
  const managedPortRaw = await ctx.readTextFile(path.join(ctx.homeDir, "browser", "cdp-port"));
  const managedPort = Number.parseInt(managedPortRaw?.trim() ?? "", 10);
  if (Number.isInteger(managedPort) && managedPort > 0 && managedPort <= 65535) {
    candidatePorts.add(managedPort);
  }

  for (const port of candidatePorts) {
    const httpProbe = await ctx.probeCdpHttp("127.0.0.1", port, DOCTOR_PROBE_TIMEOUT_MS);
    if (httpProbe.reachable) {
      const browserNote = httpProbe.browser ? ` (${httpProbe.browser})` : "";
      return [
        {
          id: "cdp.reachability",
          group: "cdp",
          name: "CDP reachability",
          status: "pass",
          detail: `Active local Chrome CDP at 127.0.0.1:${port}${browserNote}`,
        },
      ];
    }
  }

  const activePort = await probeDevToolsActivePort("127.0.0.1", null, activePortDeps);
  if (activePort) {
    return [
      {
        id: "cdp.reachability",
        group: "cdp",
        name: "CDP reachability",
        status: "pass",
        detail: `Active local Chrome CDP via DevToolsActivePort at 127.0.0.1:${activePort.port}`,
      },
    ];
  }

  return [
    {
      id: "cdp.reachability",
      group: "cdp",
      name: "CDP reachability",
      status: "warn",
      detail: ctx.wsl2
        ? "No active local Chrome CDP detected in WSL2"
        : "No active local Chrome CDP detected (daemon will launch managed Chrome on demand)",
      hint: ctx.wsl2
        ? "To attach to Windows Chrome from WSL2, run 'bb-browser doctor --cdp-host <windows-ip> --port 9222' (requires --remote-debugging-address=0.0.0.0 and netsh interface portproxy)."
        : "No action needed unless you want to attach to an existing Chrome (--remote-debugging-port=9222).",
    },
  ];
}

async function checkDaemon(ctx: {
  version: string;
  daemonJsonPath: string;
  exists: (filePath: string) => boolean;
  readDaemonJson: () => Promise<DaemonInfo | null>;
  isProcessAlive: (pid: number) => boolean;
  getDaemonStatus: () => Promise<Record<string, unknown> | null>;
  findPortOccupant: (host: string, port: number) => Promise<PortOccupant | null>;
  isDaemonAnswered: (host: string, port: number) => Promise<boolean>;
}): Promise<DoctorCheck[]> {
  const fileExists = ctx.exists(ctx.daemonJsonPath);
  const info = await ctx.readDaemonJson();

  if (info) {
    const alive = ctx.isProcessAlive(info.pid);
    if (!alive) {
      const occupant = await ctx.findPortOccupant(info.host, info.port);
      if (occupant) {
        const daemonAnswered = await ctx.isDaemonAnswered(info.host, info.port);
        const pidLabel = occupant.pid ? `PID ${occupant.pid}` : "unknown PID";
        return [
          {
            id: "daemon.state",
            group: "daemon",
            name: "Daemon state",
            status: "fail",
            detail: daemonAnswered
              ? `Stale daemon.json (dead PID ${info.pid}) and orphan daemon occupying ${info.host}:${info.port} (${pidLabel})`
              : `Stale daemon.json (dead PID ${info.pid}) and port ${info.host}:${info.port} is occupied (${pidLabel})`,
            hint: `Stop the occupying process (${occupant.killHint}) and start a fresh daemon with 'bb-browser daemon start'.`,
          },
        ];
      }

      return [
        {
          id: "daemon.state",
          group: "daemon",
          name: "Daemon state",
          status: "warn",
          detail: `Stale daemon.json at ${ctx.daemonJsonPath} (PID ${info.pid} is not running)`,
          hint: "Run 'bb-browser daemon start' (stale daemon.json will be cleaned up automatically).",
        },
      ];
    }

    const status = await ctx.getDaemonStatus();
    if (!status) {
      const killHint =
        process.platform === "win32"
          ? `Stop-Process -Id ${info.pid} -Force`
          : `kill ${info.pid}`;
      return [
        {
          id: "daemon.state",
          group: "daemon",
          name: "Daemon state",
          status: "fail",
          detail: `Daemon PID ${info.pid} is alive but unresponsive at ${info.host}:${info.port}`,
          hint: `Restart the daemon with 'bb-browser daemon stop && bb-browser daemon start' (or ${killHint}).`,
        },
      ];
    }

    const versionMatch = isDaemonVersionMatch(
      { version: typeof status.version === "string" ? status.version : undefined },
      ctx.version,
    );
    const protocolVersion =
      typeof status.protocolVersion === "number" ? status.protocolVersion : undefined;
    const protocolMismatch =
      protocolVersion !== undefined && protocolVersion !== PROTOCOL_VERSION;
    const cdpConnected = status.cdpConnected !== false;
    const cdpReconnecting = status.cdpReconnecting === true;

    if (!versionMatch) {
      const observed = typeof status.version === "string" ? status.version : "unknown";
      return [
        {
          id: "daemon.state",
          group: "daemon",
          name: "Daemon state",
          status: "warn",
          detail: `Daemon running at ${info.host}:${info.port} (PID ${info.pid}), version mismatch (daemon: ${observed}, CLI: ${ctx.version})`,
          hint: "Restart the daemon to load the current CLI version: bb-browser daemon stop && bb-browser daemon start",
        },
      ];
    }

    if (protocolMismatch) {
      return [
        {
          id: "daemon.state",
          group: "daemon",
          name: "Daemon state",
          status: "warn",
          detail: `Daemon running at ${info.host}:${info.port} (PID ${info.pid}), protocol mismatch (daemon: v${protocolVersion}, CLI: v${PROTOCOL_VERSION})`,
          hint: "Restart the daemon: bb-browser daemon stop && bb-browser daemon start",
        },
      ];
    }

    if (!cdpConnected) {
      if (cdpReconnecting) {
        return [
          {
            id: "daemon.state",
            group: "daemon",
            name: "Daemon state",
            status: "warn",
            detail: `Daemon running at ${info.host}:${info.port} (PID ${info.pid}), CDP reconnecting`,
            hint: "Wait a few seconds for Chrome reconnection or run 'bb-browser status' for details.",
          },
        ];
      }
      return [
        {
          id: "daemon.state",
          group: "daemon",
          name: "Daemon state",
          status: "fail",
          detail: `Daemon running at ${info.host}:${info.port} (PID ${info.pid}), but CDP is disconnected`,
          hint: "Run 'bb-browser status' for recovery details or restart with 'bb-browser daemon stop && bb-browser daemon start'.",
        },
      ];
    }

    return [
      {
        id: "daemon.state",
        group: "daemon",
        name: "Daemon state",
        status: "pass",
        detail: `Daemon running at ${info.host}:${info.port} (PID ${info.pid}, v${status.version}, CDP connected)`,
      },
    ];
  }

  // daemon.json exists but could not be parsed / is invalid
  if (fileExists) {
    const occupant = await ctx.findPortOccupant(DAEMON_HOST, DAEMON_PORT);
    if (occupant) {
      const daemonAnswered = await ctx.isDaemonAnswered(DAEMON_HOST, DAEMON_PORT);
      return [
        {
          id: "daemon.state",
          group: "daemon",
          name: "Daemon state",
          status: "fail",
          detail: daemonAnswered
            ? `Corrupt daemon.json at ${ctx.daemonJsonPath} and orphan daemon on ${DAEMON_HOST}:${DAEMON_PORT}`
            : `Corrupt daemon.json at ${ctx.daemonJsonPath} and port ${DAEMON_HOST}:${DAEMON_PORT} is occupied`,
          hint: `Stop the occupying process (${occupant.killHint}) and remove ${ctx.daemonJsonPath}.`,
        },
      ];
    }
    return [
      {
        id: "daemon.state",
        group: "daemon",
        name: "Daemon state",
        status: "warn",
        detail: `Corrupt or incomplete daemon.json at ${ctx.daemonJsonPath}`,
        hint: `Remove ${ctx.daemonJsonPath} and run 'bb-browser daemon start'.`,
      },
    ];
  }

  // No daemon.json: check default daemon port for orphans or conflicts
  const occupant = await ctx.findPortOccupant(DAEMON_HOST, DAEMON_PORT);
  if (occupant) {
    const daemonAnswered = await ctx.isDaemonAnswered(DAEMON_HOST, DAEMON_PORT);
    const pidLabel = occupant.pid ? ` (PID ${occupant.pid})` : "";
    if (daemonAnswered) {
      return [
        {
          id: "daemon.state",
          group: "daemon",
          name: "Daemon state",
          status: "fail",
          detail: `Orphan bb-browser daemon listening on ${DAEMON_HOST}:${DAEMON_PORT}${pidLabel} without daemon.json`,
          hint: `Stop the orphan daemon: ${occupant.killHint}`,
        },
      ];
    }

    return [
      {
        id: "daemon.state",
        group: "daemon",
        name: "Daemon state",
        status: "warn",
        detail: `Default daemon port ${DAEMON_HOST}:${DAEMON_PORT} is in use${pidLabel} by another process`,
        hint: `Daemon will auto-select a fallback port, or free port ${DAEMON_PORT}: ${occupant.killHint}`,
      },
    ];
  }

  return [
    {
      id: "daemon.state",
      group: "daemon",
      name: "Daemon state",
      status: "pass",
      detail: `Daemon not running; default port ${DAEMON_HOST}:${DAEMON_PORT} is free`,
    },
  ];
}

async function checkSites(ctx: {
  homeDir: string;
  exists: (filePath: string) => boolean;
  isDirectory: (filePath: string) => boolean;
  getGitVersion: () => Promise<string | null>;
}): Promise<DoctorCheck[]> {
  const checks: DoctorCheck[] = [];

  // 1. git availability
  const gitVersion = await ctx.getGitVersion();
  if (gitVersion) {
    checks.push({
      id: "sites.git",
      group: "sites",
      name: "git binary",
      status: "pass",
      detail: gitVersion,
    });
  } else {
    checks.push({
      id: "sites.git",
      group: "sites",
      name: "git binary",
      status: "warn",
      detail: "git not found on PATH",
      hint: "Install git to enable 'bb-browser site update' for community site adapters.",
    });
  }

  // 2. Community site adapters (~/.bb-browser/bb-sites)
  const communityDir = path.join(ctx.homeDir, "bb-sites");
  if (ctx.isDirectory(communityDir)) {
    if (ctx.exists(path.join(communityDir, ".git"))) {
      checks.push({
        id: "sites.community",
        group: "sites",
        name: "Community adapters",
        status: "pass",
        detail: `Cloned at ${communityDir}`,
      });
    } else {
      checks.push({
        id: "sites.community",
        group: "sites",
        name: "Community adapters",
        status: "warn",
        detail: `Directory exists at ${communityDir} but is not a git repository`,
        hint: `Remove or repair ${communityDir} and run 'bb-browser site update'.`,
      });
    }
  } else {
    checks.push({
      id: "sites.community",
      group: "sites",
      name: "Community adapters",
      status: "warn",
      detail: `Not cloned (${communityDir} not found)`,
      hint: "Run 'bb-browser site update' to download community site adapters.",
    });
  }

  // 3. Local private site adapters (~/.bb-browser/sites)
  const localSitesDir = path.join(ctx.homeDir, "sites");
  if (ctx.isDirectory(localSitesDir)) {
    checks.push({
      id: "sites.local",
      group: "sites",
      name: "Local adapters",
      status: "pass",
      detail: `Found at ${localSitesDir}`,
    });
  } else {
    checks.push({
      id: "sites.local",
      group: "sites",
      name: "Local adapters",
      status: "pass",
      detail: `Not created (${localSitesDir}; optional for custom local adapters)`,
    });
  }

  return checks;
}

export async function runDoctor(
  options: DoctorOptions = {},
  deps: DoctorDeps = {},
): Promise<DoctorReport> {
  const platform = deps.platform ?? process.platform;
  const arch = deps.arch ?? process.arch;
  const nodeVersion = deps.nodeVersion ?? process.versions.node;
  const version = deps.version ?? BUILD_VERSION;
  const env = deps.env ?? process.env;
  const homeDir = deps.homeDir ?? env.BB_BROWSER_HOME ?? DAEMON_DIR;
  const daemonJsonPath = deps.daemonJsonPath ?? (deps.homeDir ? path.join(homeDir, "daemon.json") : DAEMON_JSON);
  const exists = deps.exists ?? existsSync;
  const isDirectory = deps.isDirectory ?? defaultIsDirectory;
  const readTextFile = deps.readTextFile ?? defaultReadTextFile;
  const which = deps.which ?? defaultWhich;
  const checkHomeWritable = deps.checkHomeWritable ?? defaultCheckHomeWritable;
  const probeCdpHttp = deps.probeCdpHttp ?? defaultProbeCdpHttp;
  const probeWebSocket = deps.probeWebSocket ?? canUpgradeWebSocket;
  const devToolsActivePortFiles = deps.devToolsActivePortFiles ?? defaultDevToolsActivePortFiles;
  const readDaemon = deps.readDaemonJson ?? readDaemonJson;
  const processAlive = deps.isProcessAlive ?? isProcessAlive;
  const daemonStatus = deps.getDaemonStatus ?? getDaemonStatus;
  const portOccupant = deps.findPortOccupant ?? findPortOccupant;
  const daemonAnswered = deps.isDaemonAnswered ?? isDaemonAnswered;
  const getGitVersion =
    deps.getGitVersion ??
    (async () => execFileBounded("git", ["--version"], DOCTOR_PROBE_TIMEOUT_MS));
  const resolveBrowser =
    deps.resolveSystemBrowser ??
    ((plat: NodeJS.Platform, procEnv: NodeJS.ProcessEnv) =>
      defaultResolveSystemBrowser(plat, procEnv, exists, which));

  // Detect WSL2 on Linux via /proc/version
  let wsl2 = false;
  if (platform === "linux") {
    const procVersion = deps.readProcVersion
      ? await deps.readProcVersion()
      : (() => {
          try {
            return readFileSync("/proc/version", "utf8");
          } catch {
            return null;
          }
        })();
    if (procVersion && /microsoft|wsl/i.test(procVersion)) {
      wsl2 = true;
    }
  }

  // Run all five check groups concurrently; preserve deterministic ordering.
  const [envChecks, browserChecks, cdpChecks, daemonChecks, siteChecks] = await Promise.all([
    checkEnvironment({ platform, nodeVersion, homeDir, checkHomeWritable, which }),
    checkBrowser({ platform, arch, env, homeDir, exists, readTextFile, resolveSystemBrowser: resolveBrowser }),
    checkCdp({
      cdpHost: options.cdpHost,
      port: options.port,
      env,
      homeDir,
      wsl2,
      probeCdpHttp,
      probeWebSocket,
      devToolsActivePortFiles,
      readTextFile,
    }),
    checkDaemon({
      version,
      daemonJsonPath,
      exists,
      readDaemonJson: readDaemon,
      isProcessAlive: processAlive,
      getDaemonStatus: daemonStatus,
      findPortOccupant: portOccupant,
      isDaemonAnswered: daemonAnswered,
    }),
    checkSites({ homeDir, exists, isDirectory, getGitVersion }),
  ]);

  const checks: DoctorCheck[] = [
    ...envChecks,
    ...browserChecks,
    ...cdpChecks,
    ...daemonChecks,
    ...siteChecks,
  ];

  const summary: DoctorSummary = {
    total: checks.length,
    pass: checks.filter((c) => c.status === "pass").length,
    warn: checks.filter((c) => c.status === "warn").length,
    fail: checks.filter((c) => c.status === "fail").length,
  };

  return {
    ok: summary.fail === 0,
    platform: {
      os: platform,
      arch,
      nodeVersion: nodeVersion.startsWith("v") ? nodeVersion : `v${nodeVersion}`,
      wsl2,
    },
    version,
    summary,
    checks,
  };
}

export function formatDoctorTable(report: DoctorReport): string {
  const wslTag = report.platform.wsl2 ? ", WSL2" : "";
  const lines: string[] = [
    `bb-browser doctor (v${report.version}, ${report.platform.os}/${report.platform.arch}${wslTag})`,
    "",
  ];

  const statusWidth = 6;
  const idWidth = Math.max("CHECK".length, ...report.checks.map((c) => c.id.length)) + 2;

  lines.push(`${"STATUS".padEnd(statusWidth)}  ${"CHECK".padEnd(idWidth)}DETAIL`);
  for (const check of report.checks) {
    const tag = check.status.toUpperCase().padEnd(statusWidth);
    const id = check.id.padEnd(idWidth);
    lines.push(`${tag}  ${id}${check.detail}`);
    if (check.hint) {
      lines.push(`${" ".repeat(statusWidth + 2 + idWidth)}hint: ${check.hint}`);
    }
  }

  lines.push("");
  lines.push(
    `Summary: ${report.summary.pass} passed, ${report.summary.warn} warnings, ${report.summary.fail} failed`,
  );
  return lines.join("\n");
}

export async function doctorCommand(
  options: DoctorOptions = {},
  deps: DoctorDeps = {},
): Promise<boolean> {
  const out = deps.out ?? ((line: string) => console.log(line));
  const report = await runDoctor(options, deps);

  if (options.json) {
    out(JSON.stringify(report, null, 2));
  } else {
    out(formatDoctorTable(report));
  }

  return report.ok;
}
