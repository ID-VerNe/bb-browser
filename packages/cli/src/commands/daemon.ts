import {
  DAEMON_LOG,
  readDaemonJson,
  type DaemonStartupPhase,
} from "@bb-browser/shared";
import {
  ensureDaemon,
  getDaemonStatus,
  STARTUP_PHASE_LABELS,
  stopDaemonDetailed,
  type StopDaemonOptions,
} from "../daemon-manager.js";
import { readRecentDaemonErrors, redactLogLine } from "../daemon-log.js";
import { getCliLocale, type Locale } from "../i18n.js";

interface DaemonStatusMessages {
  recentLogErrors: (logFile: string) => string;
  logFileLine: (logFile: string) => string;
  startHint: string;
  recoveringRestart: (attempt: number) => string;
  recoveringStart: (attempt: number) => string;
  closedWindow: string;
  closedGone: string;
  closedSuffix: string;
  closedNotice: (copy: string) => string;
  autoRecoverFailed: (lastError: string) => string;
  reconnecting: string;
  interrupted: string;
  neverConnected: string;
  launchCommand: (command: string) => string;
  stopHint: string;
  unknownError: string;
}

const DAEMON_STATUS_MESSAGES: Record<Locale, DaemonStatusMessages> = {
  en: {
    recentLogErrors: (logFile) => `\nRecent log errors (${logFile}):`,
    logFileLine: (logFile) => `\nLog file: ${logFile}`,
    startHint:
      "\n💡 Start: bb-browser daemon start (or run in foreground: bb-browser daemon --foreground)",
    recoveringRestart: (attempt) =>
      `\n⚠️ Chrome connection dropped; the managed Chrome is restarting automatically (attempt ${attempt}). Wait a few seconds and retry — no daemon restart needed.`,
    recoveringStart: (attempt) =>
      `\n⚠️ Chrome is not connected yet; the daemon is starting the dedicated Chrome (attempt ${attempt}). Wait a few seconds and retry.`,
    closedWindow: "The dedicated Chrome window was closed (it will not reopen automatically)",
    closedGone:
      "The dedicated Chrome was closed or is no longer reachable (it will not reopen automatically)",
    closedSuffix:
      "; it will restart when you run a bb-browser command next time.",
    closedNotice: (copy) => `\n⚠️ ${copy}; it will restart when you run a bb-browser command next time.`,
    autoRecoverFailed: (lastError) =>
      `\n⚠️ Chrome is not connected and automatic recovery of the dedicated Chrome failed: ${lastError}`,
    reconnecting:
      "\n⚠️ Chrome is not connected. The daemon is reconnecting automatically; wait a few seconds and retry — no daemon restart needed.",
    interrupted:
      "\n⚠️ The Chrome connection was interrupted. If Chrome was launched from a temporary shell, it may have exited with that shell session; start Chrome persistently in the background with a separate profile.",
    neverConnected:
      "\n⚠️ Chrome has never connected. Make sure Chrome is running and the remote debugging port is open; the daemon keeps trying to recover.",
    launchCommand: (command) => `\nReady-to-run launch command:\n${command}`,
    stopHint: "\n💡 Stop: bb-browser daemon shutdown",
    unknownError: "unknown error",
  },
  "zh-CN": {
    recentLogErrors: (logFile) => `\n最近日志错误（${logFile}）：`,
    logFileLine: (logFile) => `\n日志文件: ${logFile}`,
    startHint:
      "\n\u{1F4A1} 启动: bb-browser daemon start（或前台运行: bb-browser daemon --foreground）",
    recoveringRestart: (attempt) =>
      `\n⚠️ Chrome 连接中断，托管 Chrome 正在自动重启（第 ${attempt} 次），稍等几秒再试，无需重启 daemon`,
    recoveringStart: (attempt) =>
      `\n⚠️ Chrome 尚未连上，daemon 正在启动专用 Chrome（第 ${attempt} 次），稍等几秒再试`,
    closedWindow: "专用 Chrome 窗口已关闭（不会自动重开）",
    closedGone: "专用 Chrome 已关闭或当前不再可达（不会自动重开）",
    closedSuffix: "；下次执行 bb-browser 命令时会重新启动浏览器。",
    closedNotice: (copy) =>
      `\n⚠️ ${copy}；下次执行 bb-browser 命令时会重新启动浏览器。`,
    autoRecoverFailed: (lastError) =>
      `\n⚠️ Chrome 未连接，专用 Chrome 自动恢复失败：${lastError}`,
    reconnecting:
      "\n⚠️ Chrome 未连接。daemon 正在自动重连，稍等几秒再试，无需重启 daemon",
    interrupted:
      "\n⚠️ Chrome 连接已中断。如果 Chrome 是从临时 shell 启动的，它可能已随该 shell 会话退出；请用持久后台方式启动带独立 profile 的 Chrome。",
    neverConnected:
      "\n⚠️ Chrome 从未连上。请确认 Chrome 已启动且远程调试端口已开启；daemon 会继续尝试恢复。",
    launchCommand: (command) => `\n可直接执行的启动命令：\n${command}`,
    stopHint: "\n\u{1F4A1} 停止: bb-browser daemon shutdown",
    unknownError: "未知错误",
  },
};

export interface DaemonOptions {
  json?: boolean;
  /** Additional daemon CLI flags forwarded from `bb-browser daemon start`. */
  daemonArgs?: string[];
  /** Test seams — production reads live daemon status and daemon.json. */
  getStatus?: () => Promise<Record<string, unknown> | null>;
  readDaemonInfo?: () => Promise<{ host: string; port: number } | null>;
  ensureDaemonFn?: typeof ensureDaemon;
  /** Test seam for the bounded daemon log path. */
  logFile?: string;
  /** Test seam for recent-error extraction. */
  readRecentErrors?: (file: string) => string[];
}

export type DaemonCliAction =
  | { kind: "status" }
  | { kind: "stop" }
  | { kind: "start"; args: string[] }
  | { kind: "run"; args: string[] };

const CLI_ONLY_BOOLEAN_FLAGS = new Set(["--json", "--no-auto-update", "--openclaw"]);

/** Remove CLI-only global flags so the daemon's strict parser never sees them. */
function stripCliOnlyFlags(argv: readonly string[]): string[] {
  const forwarded: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (CLI_ONLY_BOOLEAN_FLAGS.has(arg) || arg.startsWith("--jq=") || arg.startsWith("--profile=")) continue;
    if (arg === "--jq" || arg === "--profile") {
      i += 1;
      continue;
    }
    forwarded.push(arg);
  }
  return forwarded;
}

/**
 * Map the args after `daemon` to a CLI action.
 *
 * `--foreground` is the explicit spelling of the long-standing bare
 * `bb-browser daemon` foreground behavior (#145); `run` is an alias. Both are
 * CLI markers and must not be forwarded to the daemon process, whose own
 * parseArgs would reject unknown options.
 *
 * `positionalArgs` comes from the CLI parser, so subcommands are still
 * recognized when global flags precede or sit between them
 * (`bb-browser --json daemon status`, `daemon --port 19824 status`).
 */
export function resolveDaemonCli(
  argvAfterDaemon: readonly string[],
  positionalArgs: readonly string[] = argvAfterDaemon,
): DaemonCliAction {
  const subcommand = positionalArgs[0];
  if (subcommand === "status") return { kind: "status" };
  if (subcommand === "stop" || subcommand === "shutdown") return { kind: "stop" };
  if (subcommand === "start") {
    const forwarded = stripCliOnlyFlags(argvAfterDaemon);
    const startIndex = forwarded.indexOf("start");
    if (startIndex >= 0) forwarded.splice(startIndex, 1);
    return { kind: "start", args: forwarded };
  }

  const forwarded = stripCliOnlyFlags(argvAfterDaemon).filter((arg) => arg !== "--foreground");
  if (subcommand === "run") {
    const runIndex = forwarded.indexOf("run");
    if (runIndex >= 0) forwarded.splice(runIndex, 1);
  }
  return { kind: "run", args: forwarded };
}

export async function statusCommand(
  options: DaemonOptions = {}
): Promise<void> {
  const status = await (options.getStatus ?? getDaemonStatus)();
  const logFile = options.logFile ?? DAEMON_LOG;
  const recentErrors =
    options.readRecentErrors?.(logFile) ?? readRecentDaemonErrors(logFile);
  const m = DAEMON_STATUS_MESSAGES[getCliLocale()];

  if (!status) {
    if (options.json) {
      // Additive diagnostics (#295): the historical `{ running: false }`
      // shape is preserved; log fields are only populated when available.
      console.log(
        JSON.stringify({
          running: false,
          logFile,
          ...(recentErrors.length > 0
            ? {
                lastError: recentErrors[recentErrors.length - 1],
                recentErrors,
              }
            : {}),
        }),
      );
    } else {
      console.log("Daemon not running");
      if (recentErrors.length > 0) {
        console.log(m.recentLogErrors(logFile));
        for (const line of recentErrors) console.log(`  ${line}`);
      }
      console.log(m.logFileLine(logFile));
      console.log(m.startHint);
    }
    return;
  }

  // The bound port can differ from the default after a fallback (#217), and
  // daemon.json is the only place that knows it.
  const info = await (options.readDaemonInfo ?? readDaemonJson)();
  const address = info ? `${info.host}:${info.port}` : null;
  // Structured lastError may carry tokens/credentials; redact it for both
  // machine and human output (#295 review). recentErrors already go through
  // the redacting log tail reader.
  const safeLastError =
    typeof status.lastError === "string" && status.lastError
      ? redactLogLine(status.lastError)
      : status.lastError;
  const safeLastCdpError =
    typeof status.lastCdpError === "string" && status.lastCdpError
      ? redactLogLine(status.lastCdpError)
      : status.lastCdpError;
  const rawChrome = status.chrome as Record<string, unknown> | null | undefined;
  const safeChrome =
    rawChrome && typeof rawChrome === "object"
      ? {
          ...rawChrome,
          ...(typeof rawChrome.lastError === "string" && rawChrome.lastError
            ? { lastError: redactLogLine(rawChrome.lastError) }
            : {}),
        }
      : status.chrome;

  if (options.json) {
    console.log(
      JSON.stringify(
        {
          ...status,
          lastError: safeLastError,
          ...(status.lastCdpError !== undefined ? { lastCdpError: safeLastCdpError } : {}),
          ...(status.chrome !== undefined ? { chrome: safeChrome } : {}),
          address,
        },
        null,
        2,
      ),
    );
    return;
  }

  // Human-readable output
  console.log(`Daemon running: ${status.running ? "yes" : "no"}`);
  console.log(`Address:        ${address ?? "unknown"}`);

  // Two-phase boot progress / terminal failure (#295). A ready daemon with a
  // later CDP disconnect is handled by the reconnect block below, so only
  // surface the boot phase while it is genuinely in progress or failed.
  const startupPhase =
    typeof status.startupPhase === "string" ? status.startupPhase : null;
  if (startupPhase && startupPhase !== "ready") {
    const label =
      STARTUP_PHASE_LABELS[startupPhase as DaemonStartupPhase] ?? startupPhase;
    console.log(`Startup phase:  ${label}`);
    if (typeof safeLastError === "string" && safeLastError) {
      console.log(`Startup error:  ${safeLastError}`);
    }
    if (typeof status.logFile === "string" && status.logFile) {
      console.log(`Log file:       ${status.logFile}`);
    }
  }

  console.log(`CDP connected:  ${status.cdpConnected ? "yes" : "no"}`);
  if (status.cdpConnected) {
    const cdpHost = typeof status.cdpHost === "string" ? status.cdpHost : undefined;
    const cdpPort = typeof status.cdpPort === "number" ? status.cdpPort : undefined;
    if (cdpHost && cdpPort !== undefined) {
      console.log(`CDP endpoint:   ${cdpHost}:${cdpPort}`);
    }
    const chrome = status.chrome as
      | {
          managed?: boolean;
          ownership?: string;
          userDataDir?: string;
        }
      | null
      | undefined;
    if (chrome?.ownership) {
      const modeDesc =
        chrome.ownership === "external"
          ? "personal/external"
          : chrome.ownership === "detached" || chrome.ownership === "child"
            ? "managed profile"
            : "disabled";
      console.log(`Browser mode:   ${chrome.ownership} (${modeDesc})`);
    }
    if (chrome?.userDataDir) {
      console.log(`Profile dir:    ${chrome.userDataDir}`);
    }
  }
  if (!status.cdpConnected && status.cdpReconnecting) {
    console.log(`CDP reconnecting: attempt ${status.cdpReconnectAttempts ?? 0}`);
    if (typeof safeLastCdpError === "string" && safeLastCdpError) {
      console.log(`CDP last error:   ${safeLastCdpError}`);
    }
  }
  console.log(`Uptime:         ${formatUptime(status.uptime as number)}`);
  console.log(`Global seq:     ${status.currentSeq ?? "N/A"}`);
  printContainmentPolicy(status);

  const tabs = status.tabs as Array<{
    shortId: string;
    targetId: string;
    networkRequests: number;
    consoleMessages: number;
    jsErrors: number;
    lastActionSeq: number;
  }> | undefined;

  if (tabs && tabs.length > 0) {
    console.log(`\nTabs (${tabs.length}):`);
    for (const tab of tabs) {
      const active = tab.targetId === status.currentTargetId ? " *" : "";
      console.log(
        `  ${tab.shortId}${active}  net:${tab.networkRequests} console:${tab.consoleMessages} err:${tab.jsErrors} seq:${tab.lastActionSeq}`
      );
    }
  } else {
    console.log("\nNo tabs");
  }

  if (status.cdpConnected === false) {
    const reconnecting = Boolean(status.cdpReconnecting);
    const everConnected = status.cdpEverConnected !== false;
    const chrome = status.chrome as
      | {
          managed?: boolean;
          ownership?: string;
          state?: string;
          launchCommand?: string | null;
          launchAttempts?: number;
          restartAttempts?: number;
          lastError?: string | null;
          lastExit?: { code: number | null; signal: string | null } | null;
        }
      | undefined;
    const launchCommand = typeof chrome?.launchCommand === "string" ? chrome.launchCommand : null;
    const intentionalCleanExit =
      chrome?.lastExit?.code === 0 && chrome.lastExit.signal === null;
    const managedRecovering =
      chrome?.managed === true &&
      (chrome.state === "backoff" || chrome.state === "starting" || chrome.state === "stopping");
    // A clean child exit means the user closed the window. A detached profile
    // reaching stopped after repeated CDP failures may instead be gone or
    // simply unreachable, so use neutral wording there.
    const managedClosed = chrome?.managed === true && chrome.state === "stopped";

    // Never advise killing the daemon while it is healing itself: it retries on
    // its own, and a restart just throws away the retry loop.
    if (managedRecovering) {
      const attempt = everConnected
        ? Math.max(chrome?.restartAttempts ?? 1, 1)
        : Math.max(chrome?.launchAttempts ?? 1, 1);
      console.log(
        everConnected
          ? m.recoveringRestart(attempt)
          : m.recoveringStart(attempt),
      );
    } else if (managedClosed) {
      const closedCopy = intentionalCleanExit ? m.closedWindow : m.closedGone;
      console.log(m.closedNotice(closedCopy));
    } else if (chrome?.state === "failed") {
      console.log(
        m.autoRecoverFailed(
          chrome.lastError ? redactLogLine(chrome.lastError) : m.unknownError,
        ),
      );
    } else if (reconnecting) {
      console.log(m.reconnecting);
    } else if (everConnected) {
      console.log(m.interrupted);
    } else {
      console.log(m.neverConnected);
    }

    if (launchCommand) {
      console.log(m.launchCommand(launchCommand));
    }
  } else {
    console.log(m.stopHint);
  }
}

export async function startCommand(
  options: DaemonOptions = {}
): Promise<void> {
  await (options.ensureDaemonFn ?? ensureDaemon)(
    options.daemonArgs && options.daemonArgs.length > 0
      ? { daemonArgs: options.daemonArgs }
      : undefined,
  );
  const status = await (options.getStatus ?? getDaemonStatus)();
  if (options.json) {
    console.log(JSON.stringify(status, null, 2));
  } else {
    console.log("Daemon started");
    if (status) {
      console.log(`CDP connected:  ${status.cdpConnected ? "yes" : "no"}`);
      const tabs = status.tabs as Array<{ shortId: string }> | undefined;
      console.log(`Tabs:           ${tabs?.length ?? 0}`);
      printContainmentPolicy(status);
    }
  }
}

function printContainmentPolicy(status: Record<string, unknown>): void {
  const allowedDomains = Array.isArray(status.allowedDomains)
    ? status.allowedDomains.filter((d): d is string => typeof d === "string")
    : [];
  const domainsLabel = allowedDomains.length > 0 ? allowedDomains.join(", ") : "(unrestricted)";
  const boundariesLabel = status.contentBoundaries === true ? "enabled" : "disabled";
  console.log(`Allowed domains:    ${domainsLabel}`);
  console.log(`Content boundaries: ${boundariesLabel}`);
}

export async function shutdownCommand(
  options: DaemonOptions = {},
  stopOptions?: StopDaemonOptions,
): Promise<void> {
  const result = await stopDaemonDetailed(stopOptions);

  if (options.json) {
    if (result.reason === "force-kill-failed") {
      // Keep the historical `stopped: false` field and append diagnostics.
      console.log(
        JSON.stringify({
          stopped: false,
          reason: result.reason,
          ...(typeof result.pid === "number" ? { pid: result.pid } : {}),
          ...(result.errorCode ? { errorCode: result.errorCode } : {}),
          message:
            "The daemon record was preserved; stop the process manually.",
        }),
      );
    } else {
      // `stopped: true` on success and `stopped: false` with no record both
      // keep their historical shape.
      console.log(JSON.stringify({ stopped: result.stopped }));
    }
  } else if (result.stopped) {
    console.log("Daemon stopped");
  } else if (result.reason === "force-kill-failed") {
    console.error("Daemon stop failed; the daemon record was preserved.");
  } else {
    console.log("Daemon was not running");
  }

  // A denied force-kill (or a surviving process) is a real failure: scripts
  // keying on the exit code must not see 0 (#216). "No daemon.json" remains a
  // successful no-op with exit code 0.
  if (!result.stopped && result.reason === "force-kill-failed") {
    process.exitCode = 1;
  }
}

/**
 * `status.uptime` is whole seconds on the wire (the daemon computes
 * `(Date.now() - startTime) / 1000`). Dividing it again by 1000 made every
 * daemon print "0s" no matter how long it had been up.
 */
function formatUptime(seconds: number): string {
  if (!seconds || seconds <= 0) return "0s";
  const s = Math.floor(seconds);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m`;
}
