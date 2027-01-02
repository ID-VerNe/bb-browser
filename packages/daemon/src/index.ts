/**
 * bb-browser Daemon — CDP-direct backend
 *
 * Unified daemon that handles ALL browser commands (operations + observation)
 * via direct Chrome DevTools Protocol connection.
 *
 * Two-phase startup:
 *   1. HTTP server starts immediately (commands queue until CDP is ready)
 *   2. CDP connection established asynchronously
 */

import { parseArgs } from "node:util";
import { writeFileSync, unlinkSync, existsSync, readFileSync, realpathSync } from "node:fs";
import { mkdirSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import os from "node:os";
import path from "node:path";
import {
  type CdpEndpoint,
  type CdpProtocol,
  type DaemonInfo,
  BUILD_VERSION,
  DAEMON_HOST,
  DAEMON_LOG,
  DAEMON_PORT,
  PROTOCOL_VERSION,
  computeCdpAuthHash,
  formatHostForUrl,
  hasManagedLaunchFlags,
  isLocalHost,
  loadInitScriptSync,
  normalizeInitScriptPath,
  parseCdpHeaders,
  parseCdpUrl,
  parseInitScriptsEnv,
  parseProxyConfig,
  pruneOrphanedProfileSnapshots,
  redactCdpUrl,
  redactSensitiveText,
  removeProfileSnapshot,
  tryDevToolsActivePortSync,
  writeSnapshotOwner,
} from "@bb-browser/shared";
import { HttpServer } from "./http-server.js";
import { CdpConnection } from "./cdp-connection.js";
import { DaemonStartupState } from "./startup-state.js";
import { TabStateManager } from "./tab-state.js";
import { HubBridge } from "./hub-bridge.js";
import {
  expectedClipToken,
  generateContentBoundaryNonce,
  parseAllowedDomains,
} from "./security.js";
import {
  createChromeManager,
  defaultChromeUserDataDir,
  findManagedBrowserUserDataDir,
  findSystemChrome,
} from "./chrome.js";
import { ManagedChromeSupervisor } from "./chrome-supervisor.js";
import { shouldManageChrome } from "./chrome-management.js";
import { cleanupStaleDaemon } from "./stale-daemon.js";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const DAEMON_DIR = process.env.BB_BROWSER_HOME || path.join(os.homedir(), ".bb-browser");
const DAEMON_JSON = path.join(DAEMON_DIR, "daemon.json");
const DEFAULT_CDP_PORT = 9222;

// ---------------------------------------------------------------------------
// CLI argument parsing
// ---------------------------------------------------------------------------

export interface DaemonOptions {
  host: string;
  port: number;
  /** True when `--port` was passed explicitly — then fallback is disabled. */
  portExplicit: boolean;
  cdpHost: string;
  cdpPort: number;
  cdpProtocol: CdpProtocol;
  cdpWsUrl?: string;
  cdpHeaders?: Record<string, string>;
  token: string;
  hubUrl?: string;
  hubToken?: string;
  noChrome: boolean;
  noStreamerDownload: boolean;
  noAutoDialog: boolean;
  allowedDomains: string[];
  contentBoundaries: boolean;
  /** Resolved local file paths for startup pre-navigation init scripts. */
  initScripts: string[];
  /** Run managed Chrome in headless mode (`--headless=new`). */
  headless: boolean;
  /** Proxy server URL passed to Chrome (`--proxy-server`). */
  proxy?: string;
  /** Optional proxy credentials extracted from `proxy` for CDP `Fetch.authRequired`. */
  proxyAuth?: { username: string; password: string };
  /** Proxy bypass list passed to Chrome (`--proxy-bypass-list`). */
  proxyBypass?: string;
  /** Custom Chromium/Chrome executable path (`--executable-path` / `--chrome-executable`). */
  executablePath?: string;
  /** Explicit Chrome `--user-data-dir` (custom persistent profile or temporary snapshot). */
  userDataDir?: string;
  /** Optional Chrome `--profile-directory` name (for named profile snapshots). */
  profileDirectory?: string;
  /** Alias for `executablePath` preserved for profile-launch compatibility. */
  chromeExecutable?: string;
  /** Canonical profile key recorded in daemon.json for mismatch detection. */
  profileKey?: string;
  /** When true, remove `userDataDir` (inside `browser/snapshots/`) on daemon shutdown. */
  snapshotCleanup: boolean;
}

export function parseOptions(
  argv: string[] = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env,
): DaemonOptions {
  const { values } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      host: {
        type: "string",
        short: "H",
        default: DAEMON_HOST,
      },
      // No default: the absence of `--port` means "preferred port, move on if
      // taken", while an explicit value is honoured strictly (Docker -p maps).
      port: {
        type: "string",
        short: "p",
      },
      "cdp-host": {
        type: "string",
      },
      "cdp-port": {
        type: "string",
      },
      "cdp-protocol": {
        type: "string",
        default: "",
      },
      "cdp-url": {
        type: "string",
        default: "",
      },
      "cdp-ws-url": {
        type: "string",
        default: "",
      },
      "cdp-headers": {
        type: "string",
        default: "",
      },
      token: {
        type: "string",
        default: "",
      },
      hub: {
        type: "string",
        default: "",
      },
      "hub-token": {
        type: "string",
        default: "",
      },
      "no-chrome": {
        type: "boolean",
        default: false,
      },
      "no-streamer-download": {
        type: "boolean",
        default: false,
      },
      "no-auto-dialog": {
        type: "boolean",
        default: false,
      },
      "allowed-domains": {
        type: "string",
        default: "",
      },
      "content-boundaries": {
        type: "boolean",
        default: false,
      },
      "init-script": {
        type: "string",
        multiple: true,
      },
      headless: {
        type: "boolean",
        default: false,
      },
      proxy: {
        type: "string",
        default: "",
      },
      "proxy-bypass": {
        type: "string",
        default: "",
      },
      "executable-path": {
        type: "string",
        default: "",
      },
      "user-data-dir": {
        type: "string",
        default: "",
      },
      "profile-directory": {
        type: "string",
        default: "",
      },
      "chrome-executable": {
        type: "string",
        default: "",
      },
      "profile-key": {
        type: "string",
        default: "",
      },
      "snapshot-cleanup": {
        type: "boolean",
        default: false,
      },
      help: {
        type: "boolean",
        short: "h",
        default: false,
      },
    },
  });

  if (values.help) {
    console.error(`
bb-browser-daemon — CDP-direct backend for bb-browser

Usage:
  bb-browser-daemon [options]

Options:
  -H, --host <host>          HTTP server host (default: ${DAEMON_HOST})
  -p, --port <port>          HTTP server port (default: ${DAEMON_PORT}, moves to a
                             free port when taken; explicit values never move)
      --cdp-host <host>      Chrome CDP host (default: 127.0.0.1)
      --cdp-port <port>      Chrome CDP port (default: ${DEFAULT_CDP_PORT})
      --cdp-protocol <p>     CDP HTTP discovery protocol: http or https (default: http)
      --cdp-url <url>        Remote/cloud CDP URL (http://, https://, ws://, wss://)
                             (also honours BB_BROWSER_CDP_URL)
      --cdp-ws-url <url>     Browser-level CDP WebSocket URL
      --cdp-headers <hdrs>   Custom HTTP/WebSocket headers for remote CDP (JSON or
                             comma-separated Key:Value; prefer BB_BROWSER_CDP_HEADERS env)
      --headless             Launch managed Chrome in headless mode (--headless=new)
                             (also honours BB_CHROME_HEADLESS=1)
      --proxy <url>          Proxy server URL for managed Chrome (--proxy-server)
                             (also honours BB_CHROME_PROXY)
      --proxy-bypass <list>  Comma/semicolon-separated proxy bypass list
                             (also honours BB_CHROME_PROXY_BYPASS)
      --executable-path <p>  Custom Chromium/Chrome binary path (validated before spawn)
                             (also honours BB_CHROME_EXECUTABLE_PATH)
      --token <token>        Bearer auth token (auto-generated if empty)
      --hub <url>            Pinix Hub gRPC URL (enables Hub mode)
      --hub-token <token>    Pinix Hub auth token (or BB_BROWSER_HUB_TOKEN /
                             PINIX_HUB_TOKEN / PINIX_TOKEN)
      --no-chrome            Skip auto Chrome management (use external Chrome)
                             (also honours BB_BROWSER_NO_CHROME=1, for spawns that
                             cannot pass flags — e.g. the CLI's ensureDaemon)
      --no-streamer-download Disable automatic download of the bb-viewer binary
                             (also honours BB_NO_STREAMER_DOWNLOAD=1)
      --no-auto-dialog       Disable auto-accepting unarmed alert/beforeunload dialogs
                             (also honours BB_BROWSER_NO_AUTO_DIALOG=1)
      --allowed-domains <d>  Comma-separated domain allowlist (e.g. "example.com,*.example.com")
                             enforced across the connected Chrome instance via browser-level
                             Fetch (including manual tabs with --no-chrome) for CLI and Hub
                             (also honours BB_ALLOWED_DOMAINS)
      --content-boundaries   Wrap untrusted page output (snap/get/eval/site_run) in per-process
                             CSPRNG nonce markers (also honours BB_CONTENT_BOUNDARIES=1)
      --init-script <path>   Local JS file evaluated before page scripts on every document load
                             (repeatable; falls back to BB_BROWSER_INIT_SCRIPTS when omitted)
  -h, --help                 Show this help message

Endpoints:
  POST /command      Send command and get result (via CDP)
  GET  /status       Daemon health + per-tab stats
  POST /shutdown     Graceful shutdown

Hub mode:
  When --hub is set, the daemon connects to Pinix Hub as an Edge Clip
  provider, registering browser and site commands. Invokes are handled
  directly via CDP without HTTP round-trips.
`);
    process.exit(0);
  }

  // Auto-generate token if not provided
  let token = values.token ?? "";
  if (!token) {
    token = randomBytes(16).toString("hex");
  }

  // Normalize hub URL if provided
  let hubUrl = values.hub?.trim() || undefined;
  if (hubUrl) {
    hubUrl = hubUrl
      .replace(/^ws:\/\//i, "http://")
      .replace(/^wss:\/\//i, "https://");
    const url = new URL(hubUrl);
    if (url.pathname === "/ws/provider" || url.pathname === "/ws/capability") url.pathname = "";
    url.search = ""; url.hash = "";
    hubUrl = url.toString().replace(/\/$/, "");
  }

  const explicitCdpHost = values["cdp-host"]?.trim() || undefined;
  const explicitCdpPort = values["cdp-port"]?.trim() || undefined;
  const explicitCdpWsUrl = values["cdp-ws-url"]?.trim() || undefined;
  const envCdpWsUrl = env.BB_BROWSER_CDP_WS_URL?.trim() || undefined;
  const resolvedCdpWsUrl = explicitCdpWsUrl ?? envCdpWsUrl;
  const explicitCdpProtocol = values["cdp-protocol"]?.trim().toLowerCase() || undefined;
  const rawCdpUrl =
    values["cdp-url"]?.trim() ||
    (!explicitCdpHost && !resolvedCdpWsUrl ? env.BB_BROWSER_CDP_URL?.trim() || "" : "");

  let cdpHost = explicitCdpHost ?? "127.0.0.1";
  let cdpPort = parseInt(explicitCdpPort ?? String(DEFAULT_CDP_PORT), 10);
  let cdpWsUrl = resolvedCdpWsUrl;
  let cdpProtocol: CdpProtocol =
    explicitCdpProtocol === "https"
      ? "https"
      : resolvedCdpWsUrl?.startsWith("wss://")
        ? "https"
        : "http";

  if (rawCdpUrl) {
    const parsed = parseCdpUrl(rawCdpUrl);
    cdpHost = parsed.host;
    cdpPort = parsed.port;
    cdpProtocol = parsed.protocol ?? "http";
    cdpWsUrl = explicitCdpWsUrl ?? parsed.browserWebSocketUrl ?? envCdpWsUrl;
  }

  const rawCdpHeaders = values["cdp-headers"]?.trim() || env.BB_BROWSER_CDP_HEADERS?.trim() || "";
  const cdpHeaders = rawCdpHeaders ? parseCdpHeaders(rawCdpHeaders) : undefined;

  const executablePath =
    values["executable-path"]?.trim() ||
    values["chrome-executable"]?.trim() ||
    env.BB_CHROME_EXECUTABLE_PATH?.trim() ||
    undefined;

  const headless =
    values.headless === true ||
    env.BB_CHROME_HEADLESS === "1" ||
    env.BB_CHROME_HEADLESS === "true";

  const proxy = values.proxy?.trim() || env.BB_CHROME_PROXY?.trim() || undefined;
  const parsedProxy = proxy ? parseProxyConfig(proxy) : undefined;
  const proxyBypass =
    values["proxy-bypass"]?.trim() || env.BB_CHROME_PROXY_BYPASS?.trim() || undefined;

  const rawFlagInitScripts = values["init-script"] ?? [];
  const rawInitScripts =
    rawFlagInitScripts.length > 0
      ? rawFlagInitScripts
      : parseInitScriptsEnv(env.BB_BROWSER_INIT_SCRIPTS);
  const initScripts = rawInitScripts.map((entry) => normalizeInitScriptPath(entry));

  return {
    host: values.host ?? DAEMON_HOST,
    port: parseInt(values.port ?? String(DAEMON_PORT), 10),
    portExplicit: values.port !== undefined,
    cdpHost,
    cdpPort,
    cdpProtocol,
    cdpWsUrl,
    cdpHeaders,
    token,
    hubUrl,
    hubToken:
      values["hub-token"]?.trim() ||
      env.BB_BROWSER_HUB_TOKEN?.trim() ||
      env.PINIX_HUB_TOKEN?.trim() ||
      env.PINIX_TOKEN?.trim() ||
      undefined,
    // `--no-chrome` wins; the env fallback exists because `ensureDaemon()`
    // spawns this daemon itself and callers cannot add flags to that spawn
    // (tests, embedding hosts). Without it a spawn meant to run browserless
    // starts a real browser now that discovery works on win32 (#81).
    // The flag has `default: false`, so `??` would never reach the env: it has
    // to be an explicit OR.
    noChrome: values["no-chrome"] === true || env.BB_BROWSER_NO_CHROME === "1",
    noStreamerDownload:
      values["no-streamer-download"] === true || env.BB_NO_STREAMER_DOWNLOAD === "1",
    noAutoDialog:
      values["no-auto-dialog"] === true || env.BB_BROWSER_NO_AUTO_DIALOG === "1",
    allowedDomains: parseAllowedDomains(
      values["allowed-domains"]?.trim() || env.BB_ALLOWED_DOMAINS?.trim() || "",
    ),
    contentBoundaries:
      values["content-boundaries"] === true ||
      env.BB_CONTENT_BOUNDARIES === "1" ||
      env.BB_CONTENT_BOUNDARIES === "true",
    initScripts,
    headless,
    proxy,
    ...(parsedProxy?.credentials ? { proxyAuth: parsedProxy.credentials } : {}),
    proxyBypass,
    executablePath,
    userDataDir: values["user-data-dir"]?.trim() || undefined,
    profileDirectory: values["profile-directory"]?.trim() || undefined,
    chromeExecutable: executablePath,
    profileKey: values["profile-key"]?.trim() || undefined,
    snapshotCleanup: values["snapshot-cleanup"] === true,
  };
}

/**
 * Build the managed-launch metadata fields persisted in `daemon.json`.
 * Only recorded when the daemon actually launches a managed browser rather
 * than adopting an external one.
 */
export function buildDaemonLaunchMetadata(
  options: Pick<DaemonOptions, "headless" | "proxy" | "proxyBypass" | "executablePath">,
  ownsManagedBrowser: boolean,
): Pick<DaemonInfo, "headless" | "proxy" | "proxyBypass" | "executablePath"> {
  if (!ownsManagedBrowser) {
    return {};
  }
  const redactedProxy = options.proxy ? redactCdpUrl(options.proxy) : undefined;
  return {
    ...(options.headless ? { headless: true } : {}),
    ...(redactedProxy ? { proxy: redactedProxy } : {}),
    ...(options.proxyBypass ? { proxyBypass: options.proxyBypass } : {}),
    ...(options.executablePath ? { executablePath: options.executablePath } : {}),
  };
}

/**
 * Whether the daemon must refuse to adopt an already-running browser on the
 * target CDP port because managed launch flags require launching a fresh
 * configured Chrome instance.
 */
export function shouldRejectExternalAdoption(
  manageChrome: boolean,
  options: Pick<DaemonOptions, "headless" | "proxy" | "proxyBypass" | "executablePath">,
  chromeAlreadyRunning: boolean,
): boolean {
  return manageChrome && chromeAlreadyRunning && hasManagedLaunchFlags(options);
}

// ---------------------------------------------------------------------------
// daemon.json management
// ---------------------------------------------------------------------------

function writeDaemonJson(info: DaemonInfo): void {
  // Errors must propagate to main(): a daemon that cannot record its own
  // endpoint is unusable by the CLI, and silently swallowing the failure left
  // an HTTP listener with no daemon.json to discover it (#295).
  mkdirSync(DAEMON_DIR, { recursive: true });
  writeFileSync(DAEMON_JSON, JSON.stringify(info), { mode: 0o600 });
}

function cleanupDaemonJson(): void {
  if (existsSync(DAEMON_JSON)) {
    try {
      unlinkSync(DAEMON_JSON);
    } catch {}
  }
}

// ---------------------------------------------------------------------------
// CDP port discovery (simplified — daemon is told the port)
// ---------------------------------------------------------------------------

async function discoverCdpPort(
  host: string,
  port: number,
  browserWebSocketUrl?: string,
  options: {
    skipGlobalFallbacks?: boolean;
    protocol?: CdpProtocol;
    headers?: Record<string, string>;
  } = {},
): Promise<CdpEndpoint> {
  const protocol: CdpProtocol =
    options.protocol ?? (browserWebSocketUrl?.startsWith("wss://") ? "https" : "http");

  if (browserWebSocketUrl) {
    return { host, port, protocol, browserWebSocketUrl };
  }

  const formattedHost = formatHostForUrl(host);

  // Try connecting to the specified port first
  try {
    const response = await fetch(`${protocol}://${formattedHost}:${port}/json/version`, {
      headers: options.headers,
      signal: AbortSignal.timeout(2000),
    });
    if (response.ok) {
      return { host, port, protocol };
    }
  } catch {}

  if (!options.skipGlobalFallbacks && protocol === "http" && isLocalHost(host)) {
    const activePortEndpoint = tryDevToolsActivePortSync(host, port);
    if (activePortEndpoint) {
      return activePortEndpoint;
    }

    // Try reading managed browser port file. Only meaningful for a local host: a
    // non-loopback `--cdp-host` is an explicit "use that machine's browser", and
    // rescuing it with a 127.0.0.1 browser here would attach to the wrong machine
    // (#83). The CLI normally refuses before spawning us, but a remote that goes
    // away between the CLI probe and this probe must not end up here either.
    const managedPortFile = path.join(DAEMON_DIR, "browser", "cdp-port");
    try {
      const rawPort = readFileSync(managedPortFile, "utf8").trim();
      const managedPort = parseInt(rawPort, 10);
      if (Number.isInteger(managedPort) && managedPort > 0) {
        try {
          const response = await fetch(`http://127.0.0.1:${managedPort}/json/version`, {
            signal: AbortSignal.timeout(2000),
          });
          if (response.ok) {
            return { host: "127.0.0.1", port: managedPort, protocol: "http" };
          }
        } catch {}
        const managedActivePortEndpoint = tryDevToolsActivePortSync("127.0.0.1", managedPort);
        if (managedActivePortEndpoint) {
          return managedActivePortEndpoint;
        }
      }
    } catch {}
  }

  throw new Error(
    `Cannot connect to Chrome CDP at ${protocol}://${formattedHost}:${port}. ` +
    `Make sure Chrome is running with --remote-debugging-port=${port}`,
  );
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const options = parseOptions();

  // Validate and load startup init scripts fail-fast before claiming daemon.json
  // or launching Chrome so missing/unreadable/directory paths exit immediately.
  const loadedInitScripts = options.initScripts.map((scriptPath) => {
    try {
      return loadInitScriptSync(scriptPath);
    } catch (error) {
      const message = redactSensitiveText(error instanceof Error ? error.message : String(error));
      console.error(`[Daemon] ${message}`);
      process.exit(1);
    }
  });

  // Clean up any stale daemon before starting
  await cleanupStaleDaemon();

  // Claim ownership of any temporary profile snapshot passed by the CLI and
  // prune orphaned snapshots left behind by crashed/killed daemons.
  if (options.snapshotCleanup && options.userDataDir) {
    try {
      writeSnapshotOwner(options.userDataDir, {
        pid: process.pid,
        createdAt: Date.now(),
        profileDirectory: options.profileDirectory,
      });
    } catch {}
  }
  const prunedSnapshots = pruneOrphanedProfileSnapshots({
    bbBrowserHome: DAEMON_DIR,
    excludeDir: options.userDataDir,
  });
  if (prunedSnapshots.length > 0) {
    console.error(`[Daemon] Pruned ${prunedSnapshots.length} orphaned profile snapshot(s)`);
  }

  if (options.noChrome) {
    // Say it out loud: this can now come from the environment rather than a
    // flag, and a browserless daemon is otherwise indistinguishable in the log.
    console.error("[Daemon] Chrome management disabled (--no-chrome or BB_BROWSER_NO_CHROME=1)");
  }
  if (options.noStreamerDownload) {
    console.error(
      "[Daemon] Automatic bb-viewer download disabled (--no-streamer-download or BB_NO_STREAMER_DOWNLOAD=1)",
    );
  }

  // A remote --cdp-host or HTTPS CDP endpoint can never be served by a locally
  // launched Chrome, so the ownership decision comes before `ensureBinary()` —
  // otherwise a WSL2 or cloud run downloads Chrome for Testing first (#83).
  const manageChrome = shouldManageChrome({
    noChrome: options.noChrome,
    cdpWsUrl: options.cdpWsUrl,
    cdpHost: options.cdpHost,
    cdpProtocol: options.cdpProtocol,
  });
  if (!manageChrome && !options.noChrome && !options.cdpWsUrl) {
    const reason =
      options.cdpProtocol === "https"
        ? "HTTPS remote CDP endpoint configured"
        : `--cdp-host ${options.cdpHost} is not loopback`;
    console.error(
      `[Daemon] ${reason} — skipping managed Chrome ` +
        "(it would launch locally and connect to the wrong browser)",
    );
  }

  const chrome = createChromeManager();
  const explicitUserDataDir = options.userDataDir;
  // Both CLI and daemon share `<BB_BROWSER_HOME || ~/.bb-browser>/browser/user-data`.
  // Prefer an existing managed profile matching the requested port so restarts
  // preserve session state and profile locks. When `--user-data-dir` is given
  // explicitly (`--profile`), honor it directly instead of probing the default.
  const managedUserDataDir =
    manageChrome && !explicitUserDataDir
      ? findManagedBrowserUserDataDir(options.cdpPort)
      : null;
  const chromeUserDataDir = explicitUserDataDir ?? managedUserDataDir ?? defaultChromeUserDataDir();
  const chromeSupervisor = new ManagedChromeSupervisor({
    manager: chrome,
    host: options.cdpHost,
    port: options.cdpPort,
    userDataDir: chromeUserDataDir,
    profileDirectory: options.profileDirectory,
    executablePath: options.executablePath ?? null,
    headless: options.headless,
    proxy: options.proxy,
    proxyBypass: options.proxyBypass,
    managed: manageChrome,
    // External mode still benefits from a copy-pasteable manual command.
    binaryPath: manageChrome ? null : findSystemChrome(),
  });

  // Two-phase startup (#295): only bounded endpoint probes run before the
  // HTTP surface is bound. The potentially slow Chrome for Testing download
  // and process launch happen in Phase 2, after daemon.json is written and
  // /status can report the live phase.
  let chromeAlreadyRunning = false;
  let cdpEndpoint: CdpEndpoint;

  const placeholderEndpoint = (): CdpEndpoint => ({
    host: options.cdpHost,
    port: options.cdpPort,
    protocol: options.cdpProtocol,
    browserWebSocketUrl: options.cdpWsUrl,
  });

  const managedLaunchActive = hasManagedLaunchFlags(options);

  if (manageChrome) {
    // Fast liveness probe only — it must not wait for the binary download. A
    // browser already on the target port is not owned by the daemon: never
    // kill it or claim its process exit.
    try {
      const resp = await fetch(
        `http://${formatHostForUrl(options.cdpHost)}:${options.cdpPort}/json/version`,
        { signal: AbortSignal.timeout(2000) },
      );
      chromeAlreadyRunning = resp.ok;
    } catch {}

    if (shouldRejectExternalAdoption(manageChrome, options, chromeAlreadyRunning)) {
      console.error(
        `[Daemon] Port ${options.cdpPort} is already in use by another Chrome instance; ` +
          "cannot apply managed launch flags (--headless/--proxy/--proxy-bypass/--executable-path) " +
          `to an external browser. Free port ${options.cdpPort} or pass a different --cdp-port.`,
      );
      process.exit(1);
    }

    if (chromeAlreadyRunning) {
      console.error(`[Daemon] Chrome already running on port ${options.cdpPort}`);
      if (managedUserDataDir) {
        chromeSupervisor.markDetached();
      } else {
        chromeSupervisor.markExternal();
      }
      try {
        cdpEndpoint = await discoverCdpPort(options.cdpHost, options.cdpPort, options.cdpWsUrl, {
          protocol: options.cdpProtocol,
          headers: options.cdpHeaders,
        });
      } catch {
        cdpEndpoint = placeholderEndpoint();
      }
    } else {
      // First boot: the dedicated browser is not up yet. Bind HTTP with the
      // configured endpoint and let Phase 2 download/launch/connect.
      cdpEndpoint = placeholderEndpoint();
    }
  } else {
    // Explicit remote / external / --no-chrome endpoints preserve fail-fast: an
    // unreachable initial CDP target exits before the HTTP surface is bound.
    try {
      cdpEndpoint = await discoverCdpPort(options.cdpHost, options.cdpPort, options.cdpWsUrl, {
        protocol: options.cdpProtocol,
        headers: options.cdpHeaders,
      });
    } catch (error) {
      console.error(
        `[Daemon] ${redactSensitiveText(error instanceof Error ? error.message : String(error))}`,
      );
      process.exit(1);
    }
  }

  // Create tab state manager and CDP connection
  const tabManager = new TabStateManager();

  const contentBoundaryNonce = options.contentBoundaries
    ? generateContentBoundaryNonce()
    : undefined;
  if (options.allowedDomains.length > 0) {
    console.error(`[Daemon] Domain allowlist active: ${options.allowedDomains.join(", ")}`);
  }
  if (contentBoundaryNonce) {
    console.error("[Daemon] Content boundaries enabled (per-process CSPRNG nonce active)");
  }

  const blockPrivateNetwork =
    Boolean(options.hubUrl) && process.env.BB_ALLOW_PRIVATE_NETWORK_REMOTE !== "1";

  // Live two-phase boot state for /status (#295). The initial phase reflects
  // whether Chrome provisioning (download/launch) still has to run.
  const startup = new DaemonStartupState(DAEMON_LOG);
  startup.setPhase(
    manageChrome && !chromeAlreadyRunning ? "downloading" : "connecting",
  );

  const cdp = new CdpConnection(cdpEndpoint.host, cdpEndpoint.port, tabManager, cdpEndpoint.browserWebSocketUrl, {
    autoDialog: !options.noAutoDialog,
    allowedDomains: options.allowedDomains,
    blockPrivateNetwork,
    protocol: cdpEndpoint.protocol ?? options.cdpProtocol,
    headers: options.cdpHeaders,
    proxyAuth: options.proxyAuth,
    initScripts: loadedInitScripts.map((script) => ({
      path: script.path,
      label: script.path,
      source: script.source,
      origin: "startup" as const,
    })),
    chromeStatus: () => chromeSupervisor.status,
    onConnectionSuccess: () => {
      startup.markReady();
      chromeSupervisor.noteCdpReady();
    },
    onConnectionFailure: (error, everConnected) => {
      chromeSupervisor.noteCdpFailure(error, everConnected);
    },
  });

  // Hub bridge (created after CDP, started after CDP connects)
  let hubBridge: HubBridge | null = null;

  // Graceful shutdown handler (guarded against double-call)
  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.error("[Daemon] Shutting down...");
    if (hubBridge) {
      hubBridge.stop();
      hubBridge = null;
    }
    await cdp.recorder.shutdown(cdp).catch(() => {});
    cdp.disconnect();
    await httpServer.stop();
    // Stop the supervisor first so the exit event below cannot schedule a
    // restart, then terminate the daemon-owned Chrome process.
    if (options.snapshotCleanup && options.userDataDir) {
      await chromeSupervisor.stopAndWait(2500);
      removeProfileSnapshot(options.userDataDir, DAEMON_DIR);
    } else {
      chromeSupervisor.stop();
    }
    cleanupDaemonJson();
    process.exit(0);
  };

  // Phase 1: Start HTTP server immediately
  const httpServer = new HttpServer({
    host: options.host,
    port: options.port,
    portFallback: !options.portExplicit,
    token: options.token,
    cdp,
    cdpHost: cdpEndpoint.host,
    cdpPort: cdpEndpoint.port,
    chromeStatus: () => chromeSupervisor.status,
    startupStatus: () => startup.snapshot,
    onShutdown: shutdown,
    allowedDomains: options.allowedDomains,
    contentBoundaryNonce,
    initScripts: loadedInitScripts.map((script) => script.path),
  });

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  await httpServer.start();
  // The bound port, not the requested one: after a fallback these differ, and
  // the CLI discovers the daemon through this file.
  const boundPort = httpServer.boundPort;

  // Phase 1 is complete only once the discovery record is durable. A write
  // failure (read-only home, disk full, permission) must tear down the HTTP
  // listener and exit non-zero instead of leaving an orphaned server the CLI
  // cannot discover (#295).
  const cdpAuthHash = computeCdpAuthHash(options.cdpWsUrl, options.cdpHeaders);
  const redactedWsUrl = cdpEndpoint.browserWebSocketUrl
    ? redactCdpUrl(cdpEndpoint.browserWebSocketUrl)
    : undefined;
  const ownsManagedBrowser = manageChrome && !chromeAlreadyRunning;
  const launchMetadata = buildDaemonLaunchMetadata(options, ownsManagedBrowser);

  try {
    writeDaemonJson({
      pid: process.pid,
      host: options.host,
      port: boundPort,
      token: options.token,
      cdpHost: cdpEndpoint.host,
      cdpPort: cdpEndpoint.port,
      cdpProtocol: cdpEndpoint.protocol ?? options.cdpProtocol,
      ...(redactedWsUrl ? { cdpWsUrl: redactedWsUrl } : {}),
      ...(cdpAuthHash ? { cdpAuthHash } : {}),
      version: BUILD_VERSION,
      protocolVersion: PROTOCOL_VERSION,
      ...launchMetadata,
      ...(options.profileKey ? { profileKey: options.profileKey } : {}),
      ...(options.userDataDir ? { profileDir: options.userDataDir } : {}),
      ...(options.profileDirectory ? { profileDirectory: options.profileDirectory } : {}),
    });
  } catch (error) {
    const message = redactSensitiveText(error instanceof Error ? error.message : String(error));
    console.error(`[Daemon] Fatal: failed to write ${DAEMON_JSON}: ${message}`);
    await httpServer.stop().catch(() => {});
    cleanupDaemonJson();
    process.exit(1);
  }

  console.error(
    `[Daemon] HTTP server listening on http://${options.host}:${boundPort}`,
  );
  console.error(`[Daemon] Auth token: <redacted> (written to ${DAEMON_JSON})`);

  // Phase 2: provision the managed browser (download/launch) and connect to
  // CDP. The HTTP surface and daemon.json are already live, so the CLI polls
  // startupPhase and shows progress instead of a fixed startup timeout.
  let fatalBinaryError = false;
  if (manageChrome && !chromeAlreadyRunning) {
    startup.setPhase("downloading");
    try {
      await chromeSupervisor.ensureBinary();
    } catch (error) {
      const message = redactSensitiveText(error instanceof Error ? error.message : String(error));
      if (options.executablePath) {
        // Explicit --executable-path / BB_CHROME_EXECUTABLE_PATH must fail fast
        // instead of silently downloading managed Chrome or falling back.
        fatalBinaryError = true;
        console.error(`[Daemon] Invalid Chrome executable path: ${message}`);
        startup.fail(message);
      } else {
        console.error(`[Daemon] Failed to get headless-shell: ${message}`);
        console.error("[Daemon] Falling back to external Chrome. Use --no-chrome to suppress this.");
      }
    }

    if (!fatalBinaryError) {
      startup.setPhase("launching");
      // The supervisor keeps retrying in the background if the first launch or
      // CDP readiness wait fails; start() resolves after the first attempt.
      await chromeSupervisor.start();
    }
  }

  // Resolve the real endpoint after launch. The managed port file rescue can
  // yield a different port than the configured placeholder; update both the
  // CDP connection and the /status host/port before connecting.
  if (!fatalBinaryError) {
    startup.setPhase("connecting");
    try {
      const resolved = await discoverCdpPort(
        options.cdpHost,
        options.cdpPort,
        options.cdpWsUrl,
        {
          skipGlobalFallbacks: Boolean(explicitUserDataDir) || managedLaunchActive,
          protocol: options.cdpProtocol,
          headers: options.cdpHeaders,
        },
      );
      if (
        resolved.host !== cdpEndpoint.host ||
        resolved.port !== cdpEndpoint.port ||
        resolved.protocol !== cdpEndpoint.protocol ||
        resolved.browserWebSocketUrl !== cdpEndpoint.browserWebSocketUrl
      ) {
        cdp.updateEndpoint(
          resolved.host,
          resolved.port,
          resolved.browserWebSocketUrl,
          resolved.protocol,
        );
        httpServer.updateEndpoint(resolved.host, resolved.port);
        cdpEndpoint = resolved;
      }
    } catch (error) {
      // Managed mode keeps the daemon/HTTP surface alive while the supervisor
      // and CDP reconnect loop recover the dedicated browser.
      const message = redactSensitiveText(error instanceof Error ? error.message : String(error));
      console.error(`[Daemon] Initial CDP discovery failed: ${message}`);
      console.error("[Daemon] HTTP server is running; Chrome recovery continues in the background.");
      if (!cdp.everConnected) {
        startup.setPhase("connecting", message);
      }
    }

    console.error(
      `[Daemon] Connecting to Chrome CDP at ${cdpEndpoint.protocol ?? options.cdpProtocol}://${formatHostForUrl(cdpEndpoint.host)}:${cdpEndpoint.port}...`,
    );

    try {
      await cdp.connect();
      startup.markReady();
      const tabCount = tabManager.tabCount;
      console.error(
        `[Daemon] CDP connected, monitoring ${tabCount} tab(s)`,
      );
    } catch (error) {
      const message = redactSensitiveText(error instanceof Error ? error.message : String(error));
      console.error(
        `[Daemon] Failed to connect to CDP: ${message}`,
      );
      console.error("[Daemon] HTTP server is running, but commands will fail until CDP connects.");

      // A terminal managed-Chrome launch failure (fatal launch error, no retry
      // scheduled) is reported as `failed` so the CLI can fail fast with the
      // root cause instead of waiting out its poll budget. Transient recovery
      // keeps the phase as `connecting`; after a successful boot a lost
      // connection is represented by cdpReconnecting and never moves phase
      // backwards.
      if (
        manageChrome &&
        !cdp.everConnected &&
        chromeSupervisor.status.state === "failed"
      ) {
        startup.fail(redactSensitiveText(chromeSupervisor.status.lastError ?? message));
      } else if (!cdp.everConnected) {
        startup.setPhase("connecting", message);
      }
    }
  }

  // Phase 3: Start Hub bridge if --hub is set
  if (options.hubUrl) {
    hubBridge = new HubBridge({
      hubUrl: options.hubUrl,
      hubToken: options.hubToken,
      cdp,
      noStreamerDownload: options.noStreamerDownload,
      allowedDomains: options.allowedDomains,
      contentBoundaryNonce,
    });
    console.error(`[Daemon] Starting Hub bridge to ${options.hubUrl}`);
    // The Hub does not authenticate callers (Pinix protocol §3.2), so without a
    // clip token anyone who can reach the Hub drives this browser. Say so once,
    // loudly, instead of leaving it to the docs.
    if (expectedClipToken() === null) {
      console.error(
        "[Daemon] WARNING: no BB_CLIP_TOKEN configured — any caller that can reach the Hub " +
          "can drive this browser. Set BB_CLIP_TOKEN (and pass the same value from the client) " +
          "unless the Hub is private. Remote commands are still limited to the allowlist in " +
          "packages/daemon/src/security.ts.",
      );
    }
    hubBridge.start();
  }
}

function isDirectExecution(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return path.resolve(entry) === path.resolve(fileURLToPath(import.meta.url));
  }
}

if (isDirectExecution()) {
  main().catch((error) => {
    console.error("[Daemon] Fatal error:", error);
    cleanupDaemonJson();
    process.exit(1);
  });
}
