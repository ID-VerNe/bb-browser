import { readDaemonJson } from "@bb-browser/shared";
import { ensureDaemon, getDaemonStatus, stopDaemon } from "../daemon-manager.js";

export interface DaemonOptions {
  json?: boolean;
}

export async function statusCommand(
  options: DaemonOptions = {}
): Promise<void> {
  const status = await getDaemonStatus();

  if (!status) {
    if (options.json) {
      console.log(JSON.stringify({ running: false }));
    } else {
      console.log("Daemon not running");
      console.log("\n\u{1F4A1} 启动: bb-browser daemon start");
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
  console.log(`Daemon running: ${status.running ? "yes" : "no"}`);
  console.log(`Address:        ${address ?? "unknown"}`);
  console.log(`CDP connected:  ${status.cdpConnected ? "yes" : "no"}`);
  if (!status.cdpConnected && status.cdpReconnecting) {
    console.log(`CDP reconnecting: attempt ${status.cdpReconnectAttempts ?? 0}`);
    if (status.lastCdpError) console.log(`CDP last error:   ${status.lastCdpError}`);
  }
  console.log(`Uptime:         ${formatUptime(status.uptime as number)}`);
  console.log(`Global seq:     ${status.currentSeq ?? "N/A"}`);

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
    // Never advise killing the daemon while it is healing itself: it retries on
    // its own, and a restart just throws away the retry loop.
    console.log(
      reconnecting
        ? "\n⚠️ Chrome 未连接。daemon 正在自动重连，稍等几秒再试，无需重启 daemon"
        : "\n⚠️ Chrome 未连接。请确认 Chrome 正在运行，daemon 会自动重连",
    );
  } else {
    console.log("\n\u{1F4A1} 停止: bb-browser daemon shutdown");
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
  options: DaemonOptions = {}
): Promise<void> {
  const ok = await stopDaemon();
  if (options.json) {
    console.log(JSON.stringify({ stopped: ok }));
  } else {
    console.log(ok ? "Daemon stopped" : "Daemon was not running");
  }
}

function formatUptime(ms: number): string {
  if (!ms || ms <= 0) return "0s";
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m`;
}
