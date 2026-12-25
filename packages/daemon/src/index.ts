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
import { writeFileSync, unlinkSync, existsSync, readFileSync } from "node:fs";
import { mkdirSync } from "node:fs";
import { randomBytes } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { DAEMON_PORT, DAEMON_HOST, type DaemonStartupPhase } from "@bb-browser/shared";
import { HttpServer } from "./http-server.js";
import { CdpConnection } from "./cdp-connection.js";
import { TabStateManager } from "./tab-state.js";
import { HubBridge } from "./hub-bridge.js";
import { expectedClipToken } from "./security.js";
import {
  createChromeManager,
  defaultChromeUserDataDir,
  findManagedBrowserUserDataDir,
  findSystemChrome,
} from "./chrome.js";
import { ManagedChromeSupervisor } from "./chrome-supervisor.js";
import { isLocalHost, shouldManageChrome } from "./chrome-management.js";
import { cleanupStaleDaemon } from "./stale-daemon.js";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const DAEMON_DIR = process.env.BB_BROWSER_HOME || path.join(os.homedir(), ".bb-browser");
const DAEMON_JSON = path.join(DAEMON_DIR, "daemon.json");
const DAEMON_LOG = path.join(DAEMON_DIR, "daemon.log");
const DEFAULT_CDP_PORT = 9222;

interface CdpEndpoint {
  host: string;
  port: number;
  browserWebSocketUrl?: string;
}

// ---------------------------------------------------------------------------
// CLI argument parsing
// ---------------------------------------------------------------------------

interface DaemonOptions {
  host: string;
  port: number;
  /** True when `--port` was passed explicitly — then fallback is disabled. */
  portExplicit: boolean;
  cdpHost: string;
  cdpPort: number;
  cdpWsUrl?: string;
  token: string;
  hubUrl?: string;
  hubToken?: string;
  noChrome: boolean;
}

function parseOptions(): DaemonOptions {
  const { values } = parseArgs({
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
        default: "127.0.0.1",
      },
      "cdp-port": {
        type: "string",
        default: String(DEFAULT_CDP_PORT),
      },
      "cdp-ws-url": {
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
      --cdp-ws-url <url>     Browser-level CDP WebSocket URL
      --token <token>        Bearer auth token (auto-generated if empty)
      --hub <url>            Pinix Hub gRPC URL (enables Hub mode)
      --hub-token <token>    Pinix Hub auth token
      --no-chrome            Skip auto Chrome management (use external Chrome)
                             (also honours BB_BROWSER_NO_CHROME=1, for spawns that
                             cannot pass flags — e.g. the CLI's ensureDaemon)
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

  return {
    host: values.host ?? DAEMON_HOST,
    port: parseInt(values.port ?? String(DAEMON_PORT), 10),
    portExplicit: values.port !== undefined,
    cdpHost: values["cdp-host"] ?? "127.0.0.1",
    cdpPort: parseInt(values["cdp-port"] ?? String(DEFAULT_CDP_PORT), 10),
    cdpWsUrl: values["cdp-ws-url"]?.trim() || undefined,
    token,
    hubUrl,
    hubToken: values["hub-token"]?.trim() || undefined,
    // `--no-chrome` wins; the env fallback exists because `ensureDaemon()`
    // spawns this daemon itself and callers cannot add flags to that spawn
    // (tests, embedding hosts). Without it a spawn meant to run browserless
    // starts a real browser now that discovery works on win32 (#81).
    // The flag has `default: false`, so `??` would never reach the env: it has
    // to be an explicit OR.
    noChrome: values["no-chrome"] === true || process.env.BB_BROWSER_NO_CHROME === "1",
  };
}

// ---------------------------------------------------------------------------
// daemon.json management
// ---------------------------------------------------------------------------

interface DaemonInfo {
  pid: number;
  host: string;
  port: number;
  token: string;
  cdpHost: string;
  cdpPort: number;
  cdpWsUrl?: string;
}

function writeDaemonJson(info: DaemonInfo): void {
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

function defaultDevToolsActivePortFiles(): string[] {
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

function tryDevToolsActivePort(host: string, port: number): CdpEndpoint | null {
  if (!isLocalHost(host)) return null;

  for (const file of defaultDevToolsActivePortFiles()) {
    try {
      const [rawPort, rawPath] = readFileSync(file, "utf8").trim().split(/\r?\n/);
      const activePort = parseInt(rawPort ?? "", 10);
      const browserPath = rawPath?.trim();
      if (activePort !== port || !browserPath?.startsWith("/devtools/browser")) {
        continue;
      }

      return {
        host,
        port,
        browserWebSocketUrl: `ws://${host}:${port}${browserPath}`,
      };
    } catch {}
  }

  return null;
}

async function discoverCdpPort(host: string, port: number, browserWebSocketUrl?: string): Promise<CdpEndpoint> {
  if (browserWebSocketUrl) {
    return { host, port, browserWebSocketUrl };
  }

  // Try connecting to the specified port first
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2000);
    try {
      const response = await fetch(`http://${host}:${port}/json/version`, {
        signal: controller.signal,
      });
      if (response.ok) {
        return { host, port };
      }
    } finally {
      clearTimeout(timer);
    }
  } catch {}

  const activePortEndpoint = tryDevToolsActivePort(host, port);
  if (activePortEndpoint) {
    return activePortEndpoint;
  }

  // Try reading managed browser port file. Only meaningful for a local host: a
  // non-loopback `--cdp-host` is an explicit "use that machine's browser", and
  // rescuing it with a 127.0.0.1 browser here would attach to the wrong machine
  // (#83). The CLI normally refuses before spawning us, but a remote that goes
  // away between the CLI probe and this probe must not end up here either.
  if (isLocalHost(host)) {
    const managedPortFile = path.join(DAEMON_DIR, "browser", "cdp-port");
    try {
      const rawPort = readFileSync(managedPortFile, "utf8").trim();
      const managedPort = parseInt(rawPort, 10);
      if (Number.isInteger(managedPort) && managedPort > 0) {
        try {
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), 2000);
          try {
            const response = await fetch(`http://127.0.0.1:${managedPort}/json/version`, {
              signal: controller.signal,
            });
            if (response.ok) {
              return { host: "127.0.0.1", port: managedPort };
            }
          } finally {
            clearTimeout(timer);
          }
        } catch {}
        const managedActivePortEndpoint = tryDevToolsActivePort("127.0.0.1", managedPort);
        if (managedActivePortEndpoint) {
          return managedActivePortEndpoint;
        }
      }
    } catch {}
  }

  throw new Error(
    `Cannot connect to Chrome CDP at ${host}:${port}. ` +
    `Make sure Chrome is running with --remote-debugging-port=${port}`,
  );
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const options = parseOptions();

  // Clean up any stale daemon before starting
  await cleanupStaleDaemon();

  if (options.noChrome) {
    // Say it out loud: this can now come from the environment rather than a
    // flag, and a browserless daemon is otherwise indistinguishable in the log.
    console.error("[Daemon] Chrome management disabled (--no-chrome or BB_BROWSER_NO_CHROME=1)");
  }

  // A remote --cdp-host can never be served by a locally launched Chrome, so
  // the ownership decision comes before `ensureBinary()` — otherwise a WSL2
  // run against Windows-side Chrome downloads Chrome for Testing first (#83).
  const manageChrome = shouldManageChrome({
    noChrome: options.noChrome,
    cdpWsUrl: options.cdpWsUrl,
    cdpHost: options.cdpHost,
  });
  if (!manageChrome && !options.noChrome && !options.cdpWsUrl) {
    console.error(
      `[Daemon] --cdp-host ${options.cdpHost} is not loopback — skipping managed Chrome ` +
        "(it would launch locally and connect to the wrong browser)",
    );
  }

  const chrome = createChromeManager();
  // The CLI's detached launcher uses browser/user-data; daemon-spawned recovery
  // historically used chrome-data. Prefer an existing managed profile so a
  // restart preserves that session and profile lock.
  const managedUserDataDir = manageChrome
    ? findManagedBrowserUserDataDir(options.cdpPort)
    : null;
  const chromeUserDataDir = managedUserDataDir ?? defaultChromeUserDataDir();
  const chromeSupervisor = new ManagedChromeSupervisor({
    manager: chrome,
    host: options.cdpHost,
    port: options.cdpPort,
    userDataDir: chromeUserDataDir,
    managed: manageChrome,
    // External mode still benefits from a copy-pasteable manual command.
    binaryPath: manageChrome ? null : findSystemChrome(),
  });

  // In browserless / external-CDP mode (--no-chrome, remote --cdp-host, or
  // explicit --cdp-ws-url), probe the target endpoint first so unreachable
  // external targets still fail fast without writing daemon.json.
  let cdpEndpoint: CdpEndpoint = {
    host: options.cdpHost,
    port: options.cdpPort,
    browserWebSocketUrl: options.cdpWsUrl,
  };
  if (!manageChrome) {
    try {
      cdpEndpoint = await discoverCdpPort(options.cdpHost, options.cdpPort, options.cdpWsUrl);
    } catch (error) {
      console.error(
        `[Daemon] ${error instanceof Error ? error.message : String(error)}`,
      );
      process.exit(1);
    }
  }

  let startupPhase: DaemonStartupPhase = manageChrome ? "launching" : "connecting";
  let startupError: string | null = null;

  // Create tab state manager and CDP connection
  const tabManager = new TabStateManager();
  const cdp = new CdpConnection(cdpEndpoint.host, cdpEndpoint.port, tabManager, cdpEndpoint.browserWebSocketUrl, {
    chromeStatus: () => chromeSupervisor.status,
    onConnectionSuccess: () => {
      startupPhase = "ready";
      startupError = null;
      chromeSupervisor.noteCdpReady();
    },
    onConnectionFailure: (error, everConnected) => {
      chromeSupervisor.noteCdpFailure(error, everConnected);
    },
  });

  // Hub bridge (created after CDP, started after Phase 2)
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
    cdp.disconnect();
    await httpServer.stop();
    // Stop the supervisor first so the exit event below cannot schedule a
    // restart, then terminate the daemon-owned Chrome process.
    chromeSupervisor.stop();
    cleanupDaemonJson();
    process.exit(0);
  };

  // Phase 1: Start HTTP server and write daemon.json immediately after stale cleanup
  const httpServer = new HttpServer({
    host: options.host,
    port: options.port,
    portFallback: !options.portExplicit,
    token: options.token,
    cdp,
    cdpHost: cdpEndpoint.host,
    cdpPort: cdpEndpoint.port,
    chromeStatus: () => chromeSupervisor.status,
    startupState: () => ({ phase: startupPhase, lastError: startupError }),
    logFile: DAEMON_LOG,
    onShutdown: shutdown,
  });

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  await httpServer.start();
  // The bound port, not the requested one: after a fallback these differ, and
  // the CLI discovers the daemon through this file.
  const boundPort = httpServer.boundPort;
  try {
    writeDaemonJson({
      pid: process.pid,
      host: options.host,
      port: boundPort,
      token: options.token,
      cdpHost: cdpEndpoint.host,
      cdpPort: cdpEndpoint.port,
      cdpWsUrl: cdpEndpoint.browserWebSocketUrl,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[Daemon] Failed to write ${DAEMON_JSON}: ${message}`);
    await httpServer.stop();
    process.exit(1);
  }

  console.error(
    `[Daemon] HTTP server listening on http://${options.host}:${boundPort}`,
  );
  console.error(`[Daemon] Auth token: ${options.token}`);

  // Phase 2: Provision Chrome (if managed) and connect to CDP asynchronously
  const runPhaseTwo = async (): Promise<void> => {
    if (shuttingDown) return;

    if (manageChrome) {
      // Check if Chrome is already running on the target port. Such a browser is
      // not owned by the daemon: never kill it or claim its process exit.
      let chromeAlreadyRunning = false;
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 2000);
        try {
          const resp = await fetch(`http://${options.cdpHost}:${options.cdpPort}/json/version`, { signal: controller.signal });
          chromeAlreadyRunning = resp.ok;
        } finally {
          clearTimeout(timer);
        }
      } catch {}

      if (chromeAlreadyRunning) {
        console.error(`[Daemon] Chrome already running on port ${options.cdpPort}`);
        if (managedUserDataDir) {
          chromeSupervisor.markDetached();
        } else {
          chromeSupervisor.markExternal();
        }
      } else {
        startupPhase = "downloading";
        startupError = null;
        try {
          await chromeSupervisor.ensureBinary();
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          startupError = message;
          startupPhase = "failed";
          console.error(`[Daemon] Failed to prepare Chrome binary: ${message}`);
          cdp.failStartup(message);
          return;
        }

        if (shuttingDown) return;
        startupPhase = "launching";
        const launched = await chromeSupervisor.start();
        if (!launched && chromeSupervisor.status.state === "failed") {
          const message = chromeSupervisor.status.lastError ?? "Failed to launch Chrome";
          startupError = message;
          startupPhase = "failed";
          console.error(`[Daemon] Chrome launch failed: ${message}`);
          cdp.failStartup(message);
          return;
        }
      }
    }

    if (shuttingDown) return;
    startupPhase = "connecting";
    console.error(
      `[Daemon] Connecting to Chrome CDP at ${cdpEndpoint.host}:${cdpEndpoint.port}...`,
    );

    try {
      await cdp.connect();
      startupPhase = "ready";
      startupError = null;
      const tabCount = tabManager.tabCount;
      console.error(
        `[Daemon] CDP connected, monitoring ${tabCount} tab(s)`,
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      startupError = message;
      if (!manageChrome || chromeSupervisor.status.state === "failed") {
        startupPhase = "failed";
      }
      console.error(
        `[Daemon] Failed to connect to CDP: ${message}`,
      );
      console.error("[Daemon] HTTP server is running, but commands will fail until CDP connects.");
    }

    // Phase 3: Start Hub bridge if --hub is set
    if (!shuttingDown && options.hubUrl) {
      hubBridge = new HubBridge({
        hubUrl: options.hubUrl,
        hubToken: options.hubToken,
        cdp,
        cdpPort: cdpEndpoint.port,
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
  };

  void runPhaseTwo();
}

main().catch((error) => {
  console.error("[Daemon] Fatal error:", error);
  cleanupDaemonJson();
  process.exit(1);
});
