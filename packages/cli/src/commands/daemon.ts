import {
  DAEMON_LOG,
  readDaemonJson,
} from "@bb-browser/shared";
import {
  ensureDaemon,
  getDaemonStatus,
  getStartupPhaseLabel,
  stopDaemonDetailed,
  type StopDaemonOptions,
} from "../daemon-manager.js";
import { readRecentDaemonErrors, redactLogLine } from "../daemon-log.js";
import { getCliLocale, pickLocale, type Locale } from "../i18n.js";

interface DaemonStatusMessages {
  notRunning: string;
  daemonRunning: (running: boolean) => string;
  address: (address: string | null) => string;
  startupPhase: (label: string) => string;
  startupError: (error: string) => string;
  startupLogFile: (logFile: string) => string;
  cdpConnected: (connected: boolean) => string;
  cdpEndpoint: (host: string, port: number) => string;
  browserMode: (ownership: string, modeDesc: string) => string;
  browserModeExternal: string;
  browserModeManaged: string;
  browserModeDisabled: string;
  profileDir: (dir: string) => string;
  cdpReconnecting: (attempt: number) => string;
  cdpLastError: (error: string) => string;
  uptime: (formatted: string) => string;
  globalSeq: (seq: unknown) => string;
  tabsHeader: (count: number) => string;
  noTabs: string;
  daemonStarted: string;
  tabsCount: (count: number) => string;
  allowedDomains: (domains: string) => string;
  unrestricted: string;
  contentBoundaries: (enabled: boolean) => string;
  initScripts: (scripts: string) => string;
  daemonStopped: string;
  daemonStopFailed: string;
  daemonWasNotRunning: string;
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
    notRunning: "Daemon not running",
    daemonRunning: (running) => `Daemon running: ${running ? "yes" : "no"}`,
    address: (address) => `Address:        ${address ?? "unknown"}`,
    startupPhase: (label) => `Startup phase:  ${label}`,
    startupError: (error) => `Startup error:  ${error}`,
    startupLogFile: (logFile) => `Log file:       ${logFile}`,
    cdpConnected: (connected) => `CDP connected:  ${connected ? "yes" : "no"}`,
    cdpEndpoint: (host, port) => `CDP endpoint:   ${host}:${port}`,
    browserMode: (ownership, modeDesc) => `Browser mode:   ${ownership} (${modeDesc})`,
    browserModeExternal: "personal/external",
    browserModeManaged: "managed profile",
    browserModeDisabled: "disabled",
    profileDir: (dir) => `Profile dir:    ${dir}`,
    cdpReconnecting: (attempt) => `CDP reconnecting: attempt ${attempt}`,
    cdpLastError: (error) => `CDP last error:   ${error}`,
    uptime: (formatted) => `Uptime:         ${formatted}`,
    globalSeq: (seq) => `Global seq:     ${seq ?? "N/A"}`,
    tabsHeader: (count) => `\nTabs (${count}):`,
    noTabs: "\nNo tabs",
    daemonStarted: "Daemon started",
    tabsCount: (count) => `Tabs:           ${count}`,
    allowedDomains: (domains) => `Allowed domains:    ${domains}`,
    unrestricted: "(unrestricted)",
    contentBoundaries: (enabled) => `Content boundaries: ${enabled ? "enabled" : "disabled"}`,
    initScripts: (scripts) => `Init scripts:       ${scripts}`,
    daemonStopped: "Daemon stopped",
    daemonStopFailed: "Daemon stop failed; the daemon record was preserved.",
    daemonWasNotRunning: "Daemon was not running",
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
    notRunning: "守护进程未运行",
    daemonRunning: (running) => `守护进程运行中：${running ? "是" : "否"}`,
    address: (address) => `地址：          ${address ?? "未知"}`,
    startupPhase: (label) => `启动阶段：      ${label}`,
    startupError: (error) => `启动错误：      ${error}`,
    startupLogFile: (logFile) => `日志文件：      ${logFile}`,
    cdpConnected: (connected) => `CDP 已连接：    ${connected ? "是" : "否"}`,
    cdpEndpoint: (host, port) => `CDP 端点：      ${host}:${port}`,
    browserMode: (ownership, modeDesc) => `浏览器模式：    ${ownership}（${modeDesc}）`,
    browserModeExternal: "个人/外部浏览器",
    browserModeManaged: "托管配置",
    browserModeDisabled: "已禁用",
    profileDir: (dir) => `配置目录：      ${dir}`,
    cdpReconnecting: (attempt) => `CDP 重连中：    第 ${attempt} 次尝试`,
    cdpLastError: (error) => `CDP 最近错误：  ${error}`,
    uptime: (formatted) => `运行时长：      ${formatted}`,
    globalSeq: (seq) => `全局序号：      ${seq ?? "N/A"}`,
    tabsHeader: (count) => `\n标签页（${count}）：`,
    noTabs: "\n无标签页",
    daemonStarted: "守护进程已启动",
    tabsCount: (count) => `标签页数量：    ${count}`,
    allowedDomains: (domains) => `允许的域名：    ${domains}`,
    unrestricted: "（无限制）",
    contentBoundaries: (enabled) => `内容边界：      ${enabled ? "已启用" : "未启用"}`,
    initScripts: (scripts) => `初始化脚本：    ${scripts}`,
    daemonStopped: "守护进程已停止",
    daemonStopFailed: "停止守护进程失败；已保留 daemon 记录。",
    daemonWasNotRunning: "守护进程未在运行",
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
  locale?: Locale;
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

const CLI_ONLY_BOOLEAN_FLAGS = new Set(["--json", "--no-auto-update"]);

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
  const locale = options.locale ?? getCliLocale();
  const m = pickLocale(DAEMON_STATUS_MESSAGES, locale);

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
      console.log(m.notRunning);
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
  console.log(m.daemonRunning(Boolean(status.running)));
  console.log(m.address(address));

  // Two-phase boot progress / terminal failure (#295). A ready daemon with a
  // later CDP disconnect is handled by the reconnect block below, so only
  // surface the boot phase while it is genuinely in progress or failed.
  const startupPhase =
    typeof status.startupPhase === "string" ? status.startupPhase : null;
  if (startupPhase && startupPhase !== "ready") {
    const label = getStartupPhaseLabel(startupPhase, locale);
    console.log(m.startupPhase(label));
    if (typeof safeLastError === "string" && safeLastError) {
      console.log(m.startupError(safeLastError));
    }
    if (typeof status.logFile === "string" && status.logFile) {
      console.log(m.startupLogFile(status.logFile));
    }
  }

  console.log(m.cdpConnected(Boolean(status.cdpConnected)));
  if (status.cdpConnected) {
    const cdpHost = typeof status.cdpHost === "string" ? status.cdpHost : undefined;
    const cdpPort = typeof status.cdpPort === "number" ? status.cdpPort : undefined;
    if (cdpHost && cdpPort !== undefined) {
      console.log(m.cdpEndpoint(cdpHost, cdpPort));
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
          ? m.browserModeExternal
          : chrome.ownership === "detached" || chrome.ownership === "child"
            ? m.browserModeManaged
            : m.browserModeDisabled;
      console.log(m.browserMode(chrome.ownership, modeDesc));
    }
    if (chrome?.userDataDir) {
      console.log(m.profileDir(chrome.userDataDir));
    }
  }
  if (!status.cdpConnected && status.cdpReconnecting) {
    console.log(m.cdpReconnecting(Number(status.cdpReconnectAttempts ?? 0)));
    if (typeof safeLastCdpError === "string" && safeLastCdpError) {
      console.log(m.cdpLastError(safeLastCdpError));
    }
  }
  console.log(m.uptime(formatUptime(status.uptime as number)));
  console.log(m.globalSeq(status.currentSeq));
  printContainmentPolicy(status, locale);

  const tabs = status.tabs as Array<{
    shortId: string;
    targetId: string;
    networkRequests: number;
    consoleMessages: number;
    jsErrors: number;
    lastActionSeq: number;
  }> | undefined;

  if (tabs && tabs.length > 0) {
    console.log(m.tabsHeader(tabs.length));
    for (const tab of tabs) {
      const active = tab.targetId === status.currentTargetId ? " *" : "";
      console.log(
        `  ${tab.shortId}${active}  net:${tab.networkRequests} console:${tab.consoleMessages} err:${tab.jsErrors} seq:${tab.lastActionSeq}`
      );
    }
  } else {
    console.log(m.noTabs);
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
  const locale = options.locale ?? getCliLocale();
  const m = pickLocale(DAEMON_STATUS_MESSAGES, locale);
  await (options.ensureDaemonFn ?? ensureDaemon)(
    options.daemonArgs && options.daemonArgs.length > 0
      ? { daemonArgs: options.daemonArgs }
      : undefined,
  );
  const status = await (options.getStatus ?? getDaemonStatus)();
  if (options.json) {
    console.log(JSON.stringify(status, null, 2));
  } else {
    console.log(m.daemonStarted);
    if (status) {
      console.log(m.cdpConnected(Boolean(status.cdpConnected)));
      const tabs = status.tabs as Array<{ shortId: string }> | undefined;
      console.log(m.tabsCount(tabs?.length ?? 0));
      printContainmentPolicy(status, locale);
    }
  }
}

function printContainmentPolicy(
  status: Record<string, unknown>,
  locale: Locale = getCliLocale(),
): void {
  const m = pickLocale(DAEMON_STATUS_MESSAGES, locale);
  const allowedDomains = Array.isArray(status.allowedDomains)
    ? status.allowedDomains.filter((d): d is string => typeof d === "string")
    : [];
  const domainsLabel = allowedDomains.length > 0 ? allowedDomains.join(", ") : m.unrestricted;
  console.log(m.allowedDomains(domainsLabel));
  console.log(m.contentBoundaries(status.contentBoundaries === true));
  const initScripts = Array.isArray(status.initScripts)
    ? status.initScripts.filter((s): s is string => typeof s === "string")
    : [];
  if (initScripts.length > 0) {
    console.log(m.initScripts(initScripts.join(", ")));
  }
}

export async function shutdownCommand(
  options: DaemonOptions = {},
  stopOptions?: StopDaemonOptions,
): Promise<void> {
  const locale = options.locale ?? getCliLocale();
  const m = pickLocale(DAEMON_STATUS_MESSAGES, locale);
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
    console.log(m.daemonStopped);
  } else if (result.reason === "force-kill-failed") {
    console.error(m.daemonStopFailed);
  } else {
    console.log(m.daemonWasNotRunning);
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
