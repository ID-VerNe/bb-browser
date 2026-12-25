import { readDaemonJson } from "@bb-browser/shared";
import {
  ensureDaemon,
  getDaemonStatus,
  stopDaemonDetailed,
  type StopDaemonOptions,
} from "../daemon-manager.js";
import { getCliLocale, type Locale } from "../i18n.js";

interface DaemonStatusMessages {
  notRunning: string;
  startHint: string;
  stopHint: string;
  runningLabel: string;
  addressLabel: string;
  cdpConnectedLabel: string;
  cdpReconnecting: (attempts: number) => string;
  cdpLastError: (error: string) => string;
  uptimeLabel: string;
  globalSeqLabel: string;
  yes: string;
  no: string;
  unknown: string;
  tabsHeader: (count: number) => string;
  noTabs: string;
  chromeRestarting: (attempt: number) => string;
  chromeLaunching: (attempt: number) => string;
  chromeFailed: (lastError: string) => string;
  unknownError: string;
  chromeReconnecting: string;
  chromeDisconnected: string;
  chromeNeverConnected: string;
  launchCommandHeader: string;
}

const DAEMON_STATUS_MESSAGES: Record<Locale, DaemonStatusMessages> = {
  en: {
    notRunning: "Daemon not running",
    startHint: "\n\u{1F4A1} Start: bb-browser daemon start (or foreground: bb-browser daemon --foreground)",
    stopHint: "\n\u{1F4A1} Stop: bb-browser daemon shutdown",
    runningLabel: "Daemon running: ",
    addressLabel: "Address:        ",
    cdpConnectedLabel: "CDP connected:  ",
    cdpReconnecting: (attempts) => `CDP reconnecting: attempt ${attempts}`,
    cdpLastError: (error) => `CDP last error:   ${error}`,
    uptimeLabel: "Uptime:         ",
    globalSeqLabel: "Global seq:     ",
    yes: "yes",
    no: "no",
    unknown: "unknown",
    tabsHeader: (count) => `\nTabs (${count}):`,
    noTabs: "\nNo tabs",
    chromeRestarting: (attempt) =>
      `\n⚠️ Chrome connection lost; managed Chrome is auto-restarting (attempt ${attempt}). Wait a few seconds and retry — no need to restart the daemon.`,
    chromeLaunching: (attempt) =>
      `\n⚠️ Chrome is not connected yet; daemon is launching managed Chrome (attempt ${attempt}). Wait a few seconds and retry.`,
    chromeFailed: (lastError) =>
      `\n⚠️ Chrome is not connected; managed Chrome recovery failed: ${lastError}`,
    unknownError: "unknown error",
    chromeReconnecting:
      "\n⚠️ Chrome is not connected. The daemon is reconnecting automatically; wait a few seconds and retry — no need to restart the daemon.",
    chromeDisconnected:
      "\n⚠️ Chrome connection was lost. If Chrome was started from a temporary shell, it may have exited with that shell; " +
      "start Chrome persistently in the background with a dedicated profile.",
    chromeNeverConnected:
      "\n⚠️ Chrome has not connected yet. Verify Chrome is running with remote debugging enabled; the daemon will keep retrying.",
    launchCommandHeader: "\nLaunch command you can run directly:",
  },
  "zh-CN": {
    notRunning: "Daemon 未运行",
    startHint: "\n\u{1F4A1} 启动：bb-browser daemon start（或前台运行：bb-browser daemon --foreground）",
    stopHint: "\n\u{1F4A1} 停止：bb-browser daemon shutdown",
    runningLabel: "Daemon 运行中：",
    addressLabel: "地址：        ",
    cdpConnectedLabel: "CDP 已连接：  ",
    cdpReconnecting: (attempts) => `CDP 重连中：  第 ${attempts} 次`,
    cdpLastError: (error) => `CDP 最近错误：${error}`,
    uptimeLabel: "运行时间：    ",
    globalSeqLabel: "全局 seq：    ",
    yes: "是",
    no: "否",
    unknown: "未知",
    tabsHeader: (count) => `\n标签页 (${count})：`,
    noTabs: "\n无标签页",
    chromeRestarting: (attempt) =>
      `\n⚠️ Chrome 连接中断，托管 Chrome 正在自动重启（第 ${attempt} 次），稍等几秒再试，无需重启 daemon`,
    chromeLaunching: (attempt) =>
      `\n⚠️ Chrome 尚未连上，daemon 正在启动专用 Chrome（第 ${attempt} 次），稍等几秒再试`,
    chromeFailed: (lastError) =>
      `\n⚠️ Chrome 未连接，专用 Chrome 自动恢复失败：${lastError}`,
    unknownError: "未知错误",
    chromeReconnecting: "\n⚠️ Chrome 未连接。daemon 正在自动重连，稍等几秒再试，无需重启 daemon",
    chromeDisconnected:
      "\n⚠️ Chrome 连接已中断。如果 Chrome 是从临时 shell 启动的，它可能已随该 shell 会话退出；" +
      "请用持久后台方式启动带独立 profile 的 Chrome。",
    chromeNeverConnected:
      "\n⚠️ Chrome 从未连上。请确认 Chrome 已启动且远程调试端口已开启；daemon 会继续尝试恢复。",
    launchCommandHeader: "\n可直接执行的启动命令：",
  },
};

export interface DaemonOptions {
  json?: boolean;
}

export type DaemonCliAction =
  | { kind: "status" }
  | { kind: "stop" }
  | { kind: "start" }
  | { kind: "run"; args: string[] };

const CLI_ONLY_BOOLEAN_FLAGS = new Set(["--json", "--no-auto-update", "--openclaw"]);

/** Remove CLI-only global flags so the daemon's strict parser never sees them. */
function stripCliOnlyFlags(argv: readonly string[]): string[] {
  const forwarded: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (CLI_ONLY_BOOLEAN_FLAGS.has(arg) || arg.startsWith("--jq=")) continue;
    if (arg === "--jq") {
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
  if (subcommand === "start") return { kind: "start" };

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
  const status = await getDaemonStatus();

  const m = DAEMON_STATUS_MESSAGES[getCliLocale()];

  if (!status) {
    if (options.json) {
      console.log(JSON.stringify({ running: false }));
    } else {
      console.log(m.notRunning);
      console.log(m.startHint);
    }
    return;
  }

  // The bound port can differ from the default after a fallback (#217), and
  // daemon.json is the only place that knows it.
  const info = await readDaemonJson();
  const address = info ? `${info.host}:${info.port}` : null;

  if (options.json) {
    console.log(JSON.stringify({ ...status, address }, null, 2));
    return;
  }

  // Human-readable output
  console.log(`${m.runningLabel}${status.running ? m.yes : m.no}`);
  console.log(`${m.addressLabel}${address ?? m.unknown}`);
  console.log(`${m.cdpConnectedLabel}${status.cdpConnected ? m.yes : m.no}`);
  if (!status.cdpConnected && status.cdpReconnecting) {
    console.log(m.cdpReconnecting((status.cdpReconnectAttempts as number | undefined) ?? 0));
    if (status.lastCdpError) console.log(m.cdpLastError(String(status.lastCdpError)));
  }
  console.log(`${m.uptimeLabel}${formatUptime(status.uptime as number)}`);
  console.log(`${m.globalSeqLabel}${status.currentSeq ?? "N/A"}`);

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
          state?: string;
          launchCommand?: string | null;
          launchAttempts?: number;
          restartAttempts?: number;
          lastError?: string | null;
        }
      | undefined;
    const launchCommand = typeof chrome?.launchCommand === "string" ? chrome.launchCommand : null;
    const managedRecovering =
      chrome?.managed === true &&
      (chrome.state === "backoff" || chrome.state === "starting" || chrome.state === "stopping");

    // Never advise killing the daemon while it is healing itself: it retries on
    // its own, and a restart just throws away the retry loop.
    if (managedRecovering) {
      const attempt = everConnected
        ? Math.max(chrome?.restartAttempts ?? 1, 1)
        : Math.max(chrome?.launchAttempts ?? 1, 1);
      console.log(
        everConnected
          ? m.chromeRestarting(attempt)
          : m.chromeLaunching(attempt),
      );
    } else if (chrome?.state === "failed") {
      console.log(m.chromeFailed(chrome.lastError ?? m.unknownError));
    } else if (reconnecting) {
      console.log(m.chromeReconnecting);
    } else if (everConnected) {
      console.log(m.chromeDisconnected);
    } else {
      console.log(m.chromeNeverConnected);
    }

    if (launchCommand) {
      console.log(`${m.launchCommandHeader}\n${launchCommand}`);
    }
  } else {
    console.log(m.stopHint);
  }
}

export async function startCommand(
  options: DaemonOptions = {}
): Promise<void> {
  await ensureDaemon();
  const status = await getDaemonStatus();
  if (options.json) {
    console.log(JSON.stringify(status, null, 2));
  } else {
    console.log("Daemon started");
    if (status) {
      console.log(`CDP connected:  ${status.cdpConnected ? "yes" : "no"}`);
      const tabs = status.tabs as Array<{ shortId: string }> | undefined;
      console.log(`Tabs:           ${tabs?.length ?? 0}`);
    }
  }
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
