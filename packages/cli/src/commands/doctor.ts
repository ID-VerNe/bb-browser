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
  getStartupPhaseLabel,
  findPortOccupant,
  getDaemonStatus,
  isDaemonAnswered,
  type PortOccupant,
} from "../daemon-manager.js";
import { getCliLocale, pickLocale, type Locale } from "../i18n.js";

// ---------------------------------------------------------------------------
// Localized messages
// ---------------------------------------------------------------------------

interface DoctorMessages {
  checkException: (error: string) => string;
  nodeTooOld: (current: string, minimum: string) => string;
  nodeTooOldHint: (minimum: string) => string;
  nodeOk: (current: string, minimum: string) => string;
  homeNotDir: (home: string) => string;
  homeNotDirHint: string;
  homeWritable: (home: string) => string;
  homeNotWritable: (home: string) => string;
  homeNotWritableHint: string;
  homeMissingWritableAncestor: (home: string, ancestor: string) => string;
  homeMissingHint: string;
  homeMissingUnwritableAncestor: (home: string, ancestor: string) => string;
  homeMissingUnwritableHint: string;
  unzipWindows: string;
  unzipOk: (resolved: string) => string;
  unzipMissing: string;
  unzipMissingHint: string;
  browserConfiguredMissing: (execPath: string) => string;
  browserConfiguredInaccessible: (execPath: string, error: string) => string;
  browserConfiguredHint: string;
  browserConfiguredNotFile: (execPath: string) => string;
  browserConfiguredNotFileHint: string;
  browserConfiguredNotExecutable: (execPath: string) => string;
  browserConfiguredNotExecutableHint: (execPath: string) => string;
  browserConfiguredOk: (execPath: string) => string;
  browserSystemFound: (systemBrowser: string) => string;
  browserUnsupportedPlatform: (platform: string, arch: string) => string;
  browserUnsupportedPlatformHint: string;
  browserCachedFound: (cached: string) => string;
  browserAutoDownloadWarn: (cached: string) => string;
  browserAutoDownloadHint: string;
  cdpInvalidConfig: (message: string) => string;
  cdpInvalidHeadersHint: string;
  cdpInvalidUrlHint: string;
  cdpExplicitOk: (display: string) => string;
  cdpExplicitUnreachable: (display: string) => string;
  cdpWsHint: (hasHeaders: boolean) => string;
  cdpWsTarget: (display: string) => string;
  cdpHttpsHint: (hasHeaders: boolean) => string;
  cdpHttpHint: (port: number) => string;
  cdpCurlVerify: (command: string) => string;
  cdpWslHint1: string;
  cdpWslHint3: string;
  cdpManagedOk: (port: number) => string;
  cdpActivePortOk: (port: number) => string;
  cdpDefaultPortOk: (port: number) => string;
  cdpIdleInfo: string;
  daemonOrphanedPort: (port: number) => string;
  daemonOtherPortOccupant: (port: number) => string;
  daemonIdleInfo: string;
  daemonStalePid: (pid: number) => string;
  daemonStalePidHintWithOccupant: (port: number, killHint: string, recordPath: string) => string;
  daemonStalePidHintNoOccupant: (recordPath: string) => string;
  daemonUnresponsive: (pid: number) => string;
  daemonFailedWithError: (label: string, error: string) => string;
  daemonFailedNoError: (label: string) => string;
  daemonFailedHintWithLog: (logFile: string) => string;
  daemonFailedHintNoLog: string;
  daemonVersionMismatch: (daemonVersion: string, cliVersion: string) => string;
  daemonProtocolMismatch: (daemonProtocol: number, cliProtocol: number) => string;
  daemonStartupPhaseProblem: (label: string) => string;
  daemonCdpReconnecting: string;
  daemonCdpDisconnected: string;
  daemonProblemsJoiner: string;
  daemonRunningWithProblems: (problems: string) => string;
  daemonRunningWithProblemsHint: string;
  daemonHealthy: (host: string, port: number, pid: number) => string;
  gitOk: (resolved: string) => string;
  gitMissing: string;
  gitMissingHint: string;
  communityNotInstalled: string;
  communityNotInstalledHint: string;
  communityNotGitRepo: (dir: string) => string;
  communityNotGitRepoHint: string;
  communityOk: (dir: string) => string;
  localSitesMissing: string;
  localSitesUnreadable: (dir: string) => string;
  localSitesOk: (dir: string, count: number) => string;
  summaryLine: (summary: DoctorSummary) => string;
  summaryHasFailures: string;
}

const DOCTOR_MESSAGES: Record<Locale, DoctorMessages> = {
  en: {
    checkException: (error) => `Check failed with error: ${error}`,
    nodeTooOld: (current, minimum) =>
      `Node.js version is too old: current ${current}, required >= ${minimum}.`,
    nodeTooOldHint: (minimum) =>
      `Upgrade to Node.js ${minimum} or newer (22 LTS recommended).`,
    nodeOk: (current, minimum) => `Node.js ${current} (requires >= ${minimum}).`,
    homeNotDir: (home) => `BB_BROWSER_HOME is not a directory: ${home}`,
    homeNotDirHint:
      "Point BB_BROWSER_HOME to a writable directory, or unset it to use the default ~/.bb-browser.",
    homeWritable: (home) => `Config directory is writable: ${home}`,
    homeNotWritable: (home) => `Config directory is not writable: ${home}`,
    homeNotWritableHint:
      "Check directory permissions, read-only mounts, or antivirus/sync locks; the daemon and auth vault require write access.",
    homeMissingWritableAncestor: (home, ancestor) =>
      `Config directory does not exist yet: ${home} (nearest existing ancestor is writable: ${ancestor}).`,
    homeMissingHint:
      "doctor never creates directories; it will be created automatically on first write (e.g. starting the daemon or saving credentials).",
    homeMissingUnwritableAncestor: (home, ancestor) =>
      `Config directory cannot be created/written: ${home} (nearest existing ancestor ${ancestor} is not writable).`,
    homeMissingUnwritableHint:
      "Check parent directory permissions, or point BB_BROWSER_HOME to a writable location.",
    unzipWindows: "Windows uses built-in extraction; system unzip is not required.",
    unzipOk: (resolved) => `unzip available: ${resolved}`,
    unzipMissing:
      "unzip not found; extracting managed Chrome for Testing may depend on it.",
    unzipMissingHint:
      "Install unzip via your package manager on macOS/Linux (e.g. apt install unzip / brew install unzip).",
    browserConfiguredMissing: (execPath) =>
      `Configured browser executable does not exist: ${execPath}`,
    browserConfiguredInaccessible: (execPath, error) =>
      `Cannot access configured browser executable: ${execPath} (${error})`,
    browserConfiguredHint:
      "Check that --executable-path or BB_CHROME_EXECUTABLE_PATH points to a valid Chrome/Chromium executable.",
    browserConfiguredNotFile: (execPath) =>
      `Configured browser path is not a regular file: ${execPath}`,
    browserConfiguredNotFileHint:
      "Point --executable-path or BB_CHROME_EXECUTABLE_PATH to the browser executable file itself, not a directory.",
    browserConfiguredNotExecutable: (execPath) =>
      `Configured browser file is not executable: ${execPath}`,
    browserConfiguredNotExecutableHint: (execPath) =>
      `Check file permissions (e.g. chmod +x "${execPath}").`,
    browserConfiguredOk: (execPath) =>
      `Configured browser executable is ready: ${execPath}`,
    browserSystemFound: (systemBrowser) => `Found system browser: ${systemBrowser}`,
    browserUnsupportedPlatform: (platform, arch) =>
      `No system browser found, and platform ${platform}/${arch} has no official Chrome for Testing auto-download.`,
    browserUnsupportedPlatformHint:
      "Install Chrome/Edge/Chromium, or use --no-chrome to attach to an existing remote CDP endpoint.",
    browserCachedFound: (cached) => `Found cached Chrome for Testing: ${cached}`,
    browserAutoDownloadWarn: (cached) =>
      `No system browser or cached Chrome for Testing found (expected path: ${cached}).`,
    browserAutoDownloadHint:
      "This platform supports automatic download; Chrome for Testing will be downloaded on first managed launch (network required).",
    cdpInvalidConfig: (message) => `Invalid explicit CDP configuration: ${message}`,
    cdpInvalidHeadersHint:
      "Provide a valid JSON object (e.g. '{\"Authorization\":\"Bearer ...\"}') or comma-separated 'Key: Value' headers.",
    cdpInvalidUrlHint:
      "Provide a valid http://, https://, ws://, or wss:// CDP URL (--cdp-url or BB_BROWSER_CDP_URL).",
    cdpExplicitOk: (display) => `Configured CDP endpoint is reachable: ${display}`,
    cdpExplicitUnreachable: (display) => `Configured CDP endpoint is unreachable: ${display}`,
    cdpWsHint: (hasHeaders) =>
      `Ensure the remote WebSocket CDP endpoint is reachable, the path is correct, and firewall/TLS certificates${hasHeaders ? " and custom auth headers" : ""} are valid.`,
    cdpWsTarget: (display) => `Target (redacted): ${display}`,
    cdpHttpsHint: (hasHeaders) =>
      `Ensure the remote HTTPS CDP gateway is online, its TLS certificate is trusted${hasHeaders ? ", and custom auth headers are valid" : ""}.`,
    cdpHttpHint: (port) =>
      `Ensure Chrome is started with --remote-debugging-port=${port}; remote access also requires --remote-debugging-address=0.0.0.0.`,
    cdpCurlVerify: (command) => `Verify with: ${command}`,
    cdpWslHint1:
      "When connecting from WSL2 to Windows Chrome, configure port forwarding in an elevated Windows PowerShell (use the WSL gateway IP for connectaddress):",
    cdpWslHint3:
      "Also allow the port in Windows Firewall, then verify with curl from WSL.",
    cdpManagedOk: (port) => `Local managed Chrome CDP is reachable: 127.0.0.1:${port}.`,
    cdpActivePortOk: (port) =>
      `Discovered reachable Chrome CDP via DevToolsActivePort: 127.0.0.1:${port}.`,
    cdpDefaultPortOk: (port) =>
      `Default-port Chrome CDP is reachable: 127.0.0.1:${port}.`,
    cdpIdleInfo:
      "No running local Chrome CDP found (normal when idle); the first browser command will discover or launch Chrome on demand, and doctor does not launch a browser.",
    daemonOrphanedPort: (port) =>
      `A process on port ${port} speaks the bb-browser protocol, but there is no matching daemon.json (possibly from another BB_BROWSER_HOME or a missing record).`,
    daemonOtherPortOccupant: (port) =>
      `Port ${port} is occupied by another process that did not respond to bb-browser /status.`,
    daemonIdleInfo:
      "daemon is not running (no daemon.json); the first browser command will start it automatically, and doctor does not launch it.",
    daemonStalePid: (pid) =>
      `daemon.json points to PID ${pid}, which is no longer running (stale PID file).`,
    daemonStalePidHintWithOccupant: (port, killHint, recordPath) =>
      `Port ${port} is still occupied: ${killHint}. After verifying, you can remove the stale record ${recordPath} (the next command will also clean up and restart automatically).`,
    daemonStalePidHintNoOccupant: (recordPath) =>
      `You can remove the stale record ${recordPath}; the next command will clean up and restart the daemon automatically.`,
    daemonUnresponsive: (pid) =>
      `daemon process is alive (PID ${pid}), but GET /status did not respond (it may still be starting, or the Bearer token does not match).`,
    daemonFailedWithError: (label, error) => `daemon ${label}: ${error}`,
    daemonFailedNoError: (label) => `daemon ${label}.`,
    daemonFailedHintWithLog: (logFile) =>
      `Inspect the log file ${logFile} for details; after fixing the issue, run bb-browser daemon stop and retry.`,
    daemonFailedHintNoLog:
      "After fixing the startup issue, run bb-browser daemon stop and retry.",
    daemonVersionMismatch: (daemonVersion, cliVersion) =>
      `version mismatch (daemon ${daemonVersion}, CLI ${cliVersion})`,
    daemonProtocolMismatch: (daemonProtocol, cliProtocol) =>
      `protocol version mismatch (daemon ${daemonProtocol}, CLI ${cliProtocol})`,
    daemonStartupPhaseProblem: (label) => `startup phase: ${label}`,
    daemonCdpReconnecting: "Chrome CDP is reconnecting",
    daemonCdpDisconnected: "Chrome CDP is not connected",
    daemonProblemsJoiner: "; ",
    daemonRunningWithProblems: (problems) =>
      `daemon is running with issues: ${problems}.`,
    daemonRunningWithProblemsHint:
      "doctor never restarts or stops the daemon automatically; to load the current build, run bb-browser daemon stop and then retry your command.",
    daemonHealthy: (host, port, pid) =>
      `daemon is running (${host}:${port}, PID ${pid}), version/protocol match, CDP connected.`,
    gitOk: (resolved) => `git available: ${resolved}`,
    gitMissing:
      "git not found in PATH; site update and community adapter cloning require it.",
    gitMissingHint:
      "Install Git and ensure it is in PATH (on Windows, use Git for Windows).",
    communityNotInstalled:
      "Community adapter repo is not installed (~/.bb-browser/bb-sites does not exist).",
    communityNotInstalledHint:
      "Run bb-browser site update when needed to clone/update the community repo; doctor does not clone automatically.",
    communityNotGitRepo: (dir) =>
      `Community directory exists but is not a git repository (missing .git): ${dir}`,
    communityNotGitRepoHint:
      "To use site update, re-clone ID-VerNe/bb-sites or initialize git in that directory.",
    communityOk: (dir) => `Community adapter repo is cloned: ${dir}`,
    localSitesMissing:
      "No local adapter directory (~/.bb-browser/sites does not exist).",
    localSitesUnreadable: (dir) =>
      `Local adapter directory exists but is not readable: ${dir}`,
    localSitesOk: (dir, count) =>
      `Local adapter directory exists: ${dir} (${count} top-level entries).`,
    summaryLine: (summary) =>
      `Summary: ${summary.ok} ok / ${summary.warn} warn / ${summary.fail} fail / ${summary.info} info`,
    summaryHasFailures:
      "Failures detected; exit code 1. Warnings and info checks do not affect exit code.",
  },
  "zh-CN": {
    checkException: (error) => `检查执行异常：${error}`,
    nodeTooOld: (current, minimum) =>
      `Node.js 版本过低：当前 ${current}，要求 >= ${minimum}。`,
    nodeTooOldHint: (minimum) =>
      `请升级到 Node.js ${minimum} 或更高版本（推荐 22 LTS）。`,
    nodeOk: (current, minimum) => `Node.js ${current}（要求 >= ${minimum}）。`,
    homeNotDir: (home) => `BB_BROWSER_HOME 不是目录：${home}`,
    homeNotDirHint:
      "请将 BB_BROWSER_HOME 指向一个可写目录，或移除该环境变量使用默认 ~/.bb-browser。",
    homeWritable: (home) => `配置目录可写：${home}`,
    homeNotWritable: (home) => `配置目录不可写：${home}`,
    homeNotWritableHint:
      "检查目录权限、磁盘只读挂载或杀毒/同步软件占用；daemon 与凭证库需要写权限。",
    homeMissingWritableAncestor: (home, ancestor) =>
      `配置目录尚不存在：${home}（最近存在的祖先可写：${ancestor}）。`,
    homeMissingHint:
      "doctor 不会创建目录；首次需要写入（如启动 daemon、保存凭证）时会自动创建。",
    homeMissingUnwritableAncestor: (home, ancestor) =>
      `配置目录无法创建/写入：${home}（最近存在的祖先 ${ancestor} 也不可写）。`,
    homeMissingUnwritableHint:
      "请检查父目录权限，或把 BB_BROWSER_HOME 指向可写位置。",
    unzipWindows: "Windows 使用内置解压，无需系统 unzip。",
    unzipOk: (resolved) => `unzip 可用：${resolved}`,
    unzipMissing: "未找到 unzip；托管 Chrome for Testing 的解压可能依赖它。",
    unzipMissingHint:
      "macOS/Linux 可通过系统包管理器安装 unzip（如 apt install unzip / brew install unzip）。",
    browserConfiguredMissing: (execPath) =>
      `指定的浏览器可执行文件不存在：${execPath}`,
    browserConfiguredInaccessible: (execPath, error) =>
      `无法访问指定的浏览器可执行文件：${execPath}（${error}）`,
    browserConfiguredHint:
      "请检查 --executable-path 或 BB_CHROME_EXECUTABLE_PATH 是否指向有效的 Chrome/Chromium 可执行文件。",
    browserConfiguredNotFile: (execPath) =>
      `指定的浏览器路径不是常规文件：${execPath}`,
    browserConfiguredNotFileHint:
      "请将 --executable-path 或 BB_CHROME_EXECUTABLE_PATH 指向浏览器可执行文件本身，而不是目录。",
    browserConfiguredNotExecutable: (execPath) =>
      `指定的浏览器文件不可执行：${execPath}`,
    browserConfiguredNotExecutableHint: (execPath) =>
      `请检查文件权限（例如：chmod +x "${execPath}"）。`,
    browserConfiguredOk: (execPath) =>
      `指定的浏览器可执行文件可用：${execPath}`,
    browserSystemFound: (systemBrowser) => `找到系统浏览器：${systemBrowser}`,
    browserUnsupportedPlatform: (platform, arch) =>
      `未找到系统浏览器，且当前平台 ${platform}/${arch} 没有官方 Chrome for Testing 自动下载包。`,
    browserUnsupportedPlatformHint:
      "请安装 Chrome/Edge/Chromium，或使用 --no-chrome 连接已有的远程 CDP。",
    browserCachedFound: (cached) => `找到已缓存的 Chrome for Testing：${cached}`,
    browserAutoDownloadWarn: (cached) =>
      `未找到系统浏览器，也无缓存的 Chrome for Testing（期望路径：${cached}）。`,
    browserAutoDownloadHint:
      "当前平台支持自动下载；首次启动托管浏览器时会下载 Chrome for Testing（需要网络）。",
    cdpInvalidConfig: (message) => `指定的 CDP 配置无效：${message}`,
    cdpInvalidHeadersHint:
      "请提供合法的 JSON 对象（如 '{\"Authorization\":\"Bearer ...\"}'）或逗号分隔的 'Key: Value' 请求头。",
    cdpInvalidUrlHint:
      "请提供合法的 http://、https://、ws:// 或 wss:// CDP URL（--cdp-url 或 BB_BROWSER_CDP_URL）。",
    cdpExplicitOk: (display) => `指定的 CDP 端点可连接：${display}`,
    cdpExplicitUnreachable: (display) => `指定的 CDP 端点不可达：${display}`,
    cdpWsHint: (hasHeaders) =>
      `请确认远端 WebSocket CDP 端点可用、路径正确，并检查防火墙/TLS 证书${hasHeaders ? "与自定义鉴权请求头" : ""}。`,
    cdpWsTarget: (display) => `目标（已脱敏）：${display}`,
    cdpHttpsHint: (hasHeaders) =>
      `请确认远端 HTTPS CDP 网关在线、TLS 证书受信任${hasHeaders ? "且自定义鉴权请求头有效" : ""}。`,
    cdpHttpHint: (port) =>
      `请确认 Chrome 以 --remote-debugging-port=${port} 启动；远程访问还需 --remote-debugging-address=0.0.0.0。`,
    cdpCurlVerify: (command) => `可先验证：${command}`,
    cdpWslHint1:
      "WSL2 连接 Windows 侧 Chrome 时，在 Windows 管理员 PowerShell 配置端口转发（connectaddress 填 WSL 网关 IP）：",
    cdpWslHint3: "并放行 Windows 防火墙；WSL 内再用 curl 验证。",
    cdpManagedOk: (port) => `本地托管 Chrome CDP 可连接：127.0.0.1:${port}。`,
    cdpActivePortOk: (port) =>
      `通过 DevToolsActivePort 发现可连接的 Chrome CDP：127.0.0.1:${port}。`,
    cdpDefaultPortOk: (port) => `默认端口 Chrome CDP 可连接：127.0.0.1:${port}。`,
    cdpIdleInfo:
      "未发现正在运行的本地 Chrome CDP（空闲状态正常）；首次浏览器命令会按需发现或启动，doctor 不拉起浏览器。",
    daemonOrphanedPort: (port) =>
      `端口 ${port} 上有响应 bb-browser 协议的进程，但没有对应的 daemon.json（可能来自另一个 BB_BROWSER_HOME 或记录丢失）。`,
    daemonOtherPortOccupant: (port) =>
      `端口 ${port} 被其他进程占用，且未响应 bb-browser /status。`,
    daemonIdleInfo:
      "daemon 未运行（无 daemon.json）；首次浏览器命令会自动启动，doctor 不会拉起它。",
    daemonStalePid: (pid) =>
      `daemon.json 指向的进程 PID ${pid} 已退出（残留 PID 文件）。`,
    daemonStalePidHintWithOccupant: (port, killHint, recordPath) =>
      `端口 ${port} 仍被占用：${killHint}。确认后可删除残留记录 ${recordPath}（下次命令也会自动清理并重启）。`,
    daemonStalePidHintNoOccupant: (recordPath) =>
      `可删除残留记录 ${recordPath}；下次命令会自动清理并重启 daemon。`,
    daemonUnresponsive: (pid) =>
      `daemon 进程存活（PID ${pid}），但 GET /status 无响应（可能正在启动，或 Bearer 凭证不匹配）。`,
    daemonFailedWithError: (label, error) => `daemon ${label}：${error}`,
    daemonFailedNoError: (label) => `daemon ${label}。`,
    daemonFailedHintWithLog: (logFile) =>
      `可查看日志文件 ${logFile} 排查原因；修复后可执行 bb-browser daemon stop 再重试。`,
    daemonFailedHintNoLog: "修复启动问题后可执行 bb-browser daemon stop 再重试。",
    daemonVersionMismatch: (daemonVersion, cliVersion) =>
      `版本不一致（daemon ${daemonVersion}，CLI ${cliVersion}）`,
    daemonProtocolMismatch: (daemonProtocol, cliProtocol) =>
      `协议版本不一致（daemon ${daemonProtocol}，CLI ${cliProtocol}）`,
    daemonStartupPhaseProblem: (label) => `启动阶段：${label}`,
    daemonCdpReconnecting: "Chrome CDP 正在重连",
    daemonCdpDisconnected: "Chrome CDP 未连接",
    daemonProblemsJoiner: "；",
    daemonRunningWithProblems: (problems) =>
      `daemon 运行中，但有待处理项：${problems}。`,
    daemonRunningWithProblemsHint:
      "doctor 不会自动重启或停止 daemon；如需加载当前版本代码，可执行 bb-browser daemon stop 后再运行命令。",
    daemonHealthy: (host, port, pid) =>
      `daemon 运行中（${host}:${port}，PID ${pid}），版本/协议匹配，CDP 已连接。`,
    gitOk: (resolved) => `git 可用：${resolved}`,
    gitMissing: "未在 PATH 找到 git；site update 与社区 adapter 克隆需要它。",
    gitMissingHint:
      "安装 Git 并确保其在 PATH 中（Windows 可使用 Git for Windows）。",
    communityNotInstalled:
      "未安装社区 adapter 库（~/.bb-browser/bb-sites 不存在）。",
    communityNotInstalledHint:
      "需要时运行 bb-browser site update 克隆/更新社区库；doctor 不会自动克隆。",
    communityNotGitRepo: (dir) =>
      `社区目录存在但不是 git 仓库（缺少 .git）：${dir}`,
    communityNotGitRepoHint:
      "若要使用 site update，请重新克隆 ID-VerNe/bb-sites，或在该目录初始化 git。",
    communityOk: (dir) => `社区 adapter 库已克隆：${dir}`,
    localSitesMissing: "无本地 adapter 目录（~/.bb-browser/sites 不存在）。",
    localSitesUnreadable: (dir) => `本地 adapter 目录存在但不可读：${dir}`,
    localSitesOk: (dir, count) =>
      `本地 adapter 目录存在：${dir}（${count} 个顶层条目）。`,
    summaryLine: (summary) =>
      `汇总：${summary.ok} ok / ${summary.warn} warn / ${summary.fail} fail / ${summary.info} info`,
    summaryHasFailures: "存在失败项；退出码 1。警告与信息项不影响退出码。",
  },
};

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
  locale?: Locale;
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
  locale: Locale,
): Promise<DoctorCheck> {
  const m = pickLocale(DOCTOR_MESSAGES, locale);
  try {
    return await fn();
  } catch (error) {
    return {
      id,
      group,
      status: "warn",
      message: m.checkException(errorMessage(error)),
    };
  }
}

// ---------------------------------------------------------------------------
// Individual checks
// ---------------------------------------------------------------------------

function checkNode(deps: ResolvedDeps): DoctorCheck {
  const m = pickLocale(DOCTOR_MESSAGES, deps.locale);
  const current = deps.nodeVersion;
  if (compareSemver(current, MIN_NODE_VERSION) < 0) {
    return {
      id: "env.node",
      group: "env",
      status: "fail",
      message: m.nodeTooOld(current, MIN_NODE_VERSION),
      hint: m.nodeTooOldHint(MIN_NODE_VERSION),
    };
  }
  return {
    id: "env.node",
    group: "env",
    status: "ok",
    message: m.nodeOk(current, MIN_NODE_VERSION),
  };
}

async function checkHome(deps: ResolvedDeps): Promise<DoctorCheck> {
  const m = pickLocale(DOCTOR_MESSAGES, deps.locale);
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
        message: m.homeNotDir(home),
        hint: m.homeNotDirHint,
      };
    }
    try {
      await fsImpl.access(home, fsConstants.W_OK);
      return {
        id: "env.home",
        group: "env",
        status: "ok",
        message: m.homeWritable(home),
      };
    } catch {
      return {
        id: "env.home",
        group: "env",
        status: "fail",
        message: m.homeNotWritable(home),
        hint: m.homeNotWritableHint,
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
      message: m.homeMissingWritableAncestor(home, current),
      hint: m.homeMissingHint,
    };
  } catch {
    return {
      id: "env.home",
      group: "env",
      status: "fail",
      message: m.homeMissingUnwritableAncestor(home, current),
      hint: m.homeMissingUnwritableHint,
    };
  }
}

function checkUnzip(deps: ResolvedDeps): DoctorCheck {
  const m = pickLocale(DOCTOR_MESSAGES, deps.locale);
  if (deps.platform === "win32") {
    return {
      id: "env.unzip",
      group: "env",
      status: "info",
      message: m.unzipWindows,
    };
  }
  const resolved = deps.resolveExecutable("unzip");
  if (resolved) {
    return {
      id: "env.unzip",
      group: "env",
      status: "ok",
      message: m.unzipOk(resolved),
    };
  }
  return {
    id: "env.unzip",
    group: "env",
    status: "warn",
    message: m.unzipMissing,
    hint: m.unzipMissingHint,
  };
}

async function checkBrowser(deps: ResolvedDeps): Promise<DoctorCheck> {
  const m = pickLocale(DOCTOR_MESSAGES, deps.locale);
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
          ? m.browserConfiguredMissing(configuredExecutable)
          : m.browserConfiguredInaccessible(configuredExecutable, errorMessage(error)),
        hint: m.browserConfiguredHint,
      };
    }

    if (!st.isFile()) {
      return {
        id: "browser.binary",
        group: "browser",
        status: "fail",
        message: m.browserConfiguredNotFile(configuredExecutable),
        hint: m.browserConfiguredNotFileHint,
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
          message: m.browserConfiguredNotExecutable(configuredExecutable),
          hint: m.browserConfiguredNotExecutableHint(configuredExecutable),
        };
      }
    }

    return {
      id: "browser.binary",
      group: "browser",
      status: "ok",
      message: m.browserConfiguredOk(configuredExecutable),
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
      message: m.browserSystemFound(systemBrowser),
    };
  }

  const label = chromePlatformLabel(deps.platform, deps.arch);
  if (!label) {
    return {
      id: "browser.binary",
      group: "browser",
      status: "fail",
      message: m.browserUnsupportedPlatform(deps.platform, deps.arch),
      hint: m.browserUnsupportedPlatformHint,
    };
  }

  const binaryRel = chromeBinaryRelative(label);
  const cached = path.join(deps.home, "browser", `chrome-${label}`, binaryRel);
  if (deps.existsSync(cached)) {
    return {
      id: "browser.binary",
      group: "browser",
      status: "ok",
      message: m.browserCachedFound(cached),
    };
  }

  return {
    id: "browser.binary",
    group: "browser",
    status: "warn",
    message: m.browserAutoDownloadWarn(cached),
    hint: m.browserAutoDownloadHint,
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
  const m = pickLocale(DOCTOR_MESSAGES, deps.locale);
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
        message: m.cdpInvalidConfig(explicit.message),
        hint: explicit.hint,
      };
    }

    const reachable = await probeReachable(deps, explicit);
    if (reachable) {
      return {
        id: "cdp.reachability",
        group: "cdp",
        status: "ok",
        message: m.cdpExplicitOk(explicit.display),
      };
    }

    const formattedHost = formatHostForUrl(explicit.host);
    const hasHeaders = Boolean(explicit.headers && Object.keys(explicit.headers).length > 0);
    const hintParts: string[] = [];
    if (explicit.isWs) {
      hintParts.push(
        m.cdpWsHint(hasHeaders),
        m.cdpWsTarget(explicit.display),
      );
    } else if (explicit.protocol === "https") {
      hintParts.push(
        m.cdpHttpsHint(hasHeaders),
        m.cdpCurlVerify(
          hasHeaders
            ? `curl -H '<header>: <redacted>' https://${formattedHost}:${explicit.port}/json/version`
            : `curl https://${formattedHost}:${explicit.port}/json/version`,
        ),
      );
    } else {
      hintParts.push(
        m.cdpHttpHint(explicit.port),
        m.cdpCurlVerify(
          hasHeaders
            ? `curl -H '<header>: <redacted>' http://${formattedHost}:${explicit.port}/json/version`
            : `curl http://${formattedHost}:${explicit.port}/json/version`,
        ),
      );
    }
    if (isWsl && !isLocalHost(explicit.host)) {
      hintParts.push(
        m.cdpWslHint1,
        `  netsh interface portproxy add v4tov4 listenport=${explicit.port} listenaddress=0.0.0.0 connectport=${explicit.port} connectaddress=<WSL_IP>`,
        m.cdpWslHint3,
      );
    }
    return {
      id: "cdp.reachability",
      group: "cdp",
      status: "fail",
      message: m.cdpExplicitUnreachable(explicit.display),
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
      message: m.cdpManagedOk(managedPort),
    };
  }

  const activePort = await deps.tryActivePort("127.0.0.1");
  if (activePort) {
    return {
      id: "cdp.reachability",
      group: "cdp",
      status: "ok",
      message: m.cdpActivePortOk(activePort.port),
    };
  }

  if (await deps.canConnect("127.0.0.1", DEFAULT_CDP_PORT)) {
    return {
      id: "cdp.reachability",
      group: "cdp",
      status: "ok",
      message: m.cdpDefaultPortOk(DEFAULT_CDP_PORT),
    };
  }

  return {
    id: "cdp.reachability",
    group: "cdp",
    status: "info",
    message: m.cdpIdleInfo,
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
  const m = pickLocale(DOCTOR_MESSAGES, deps.locale);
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
        hint: m.cdpInvalidHeadersHint,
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
        hint: m.cdpInvalidUrlHint,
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
  const m = pickLocale(DOCTOR_MESSAGES, deps.locale);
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
          message: m.daemonOrphanedPort(DAEMON_PORT),
          hint: occupant.killHint,
        };
      }
      return {
        id: "daemon.state",
        group: "daemon",
        status: "warn",
        message: m.daemonOtherPortOccupant(DAEMON_PORT),
        hint: occupant.killHint,
      };
    }
    return {
      id: "daemon.state",
      group: "daemon",
      status: "info",
      message: m.daemonIdleInfo,
    };
  }

  const host = info.host || "127.0.0.1";
  const port = info.port || DAEMON_PORT;

  if (!deps.isProcessAlive(info.pid)) {
    const occupant = await deps.findPortOccupant(host, port);
    const recordPath = path.join(home, "daemon.json");
    const hint = occupant
      ? m.daemonStalePidHintWithOccupant(port, occupant.killHint, recordPath)
      : m.daemonStalePidHintNoOccupant(recordPath);
    return {
      id: "daemon.state",
      group: "daemon",
      status: "warn",
      message: m.daemonStalePid(info.pid),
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
      message: m.daemonUnresponsive(info.pid),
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
    const label = getStartupPhaseLabel("failed", deps.locale);
    return {
      id: "daemon.state",
      group: "daemon",
      status: "fail",
      message: safeLastError
        ? m.daemonFailedWithError(label, safeLastError)
        : m.daemonFailedNoError(label),
      detail: `${host}:${port} PID ${info.pid}${logFile ? ` log=${logFile}` : ""}`,
      hint: logFile
        ? m.daemonFailedHintWithLog(logFile)
        : m.daemonFailedHintNoLog,
    };
  }

  const problems: string[] = [];
  if (
    typeof status.version === "string" &&
    status.version !== deps.version
  ) {
    problems.push(m.daemonVersionMismatch(status.version, deps.version));
  }
  if (
    typeof status.protocolVersion === "number" &&
    status.protocolVersion !== PROTOCOL_VERSION
  ) {
    problems.push(
      m.daemonProtocolMismatch(status.protocolVersion, PROTOCOL_VERSION),
    );
  }
  if (startupPhase && startupPhase !== "ready") {
    const label = getStartupPhaseLabel(startupPhase as DaemonStartupPhase, deps.locale);
    problems.push(m.daemonStartupPhaseProblem(label));
  } else if (status.cdpConnected === false) {
    problems.push(
      status.cdpReconnecting === true
        ? m.daemonCdpReconnecting
        : m.daemonCdpDisconnected,
    );
  }

  if (problems.length > 0) {
    return {
      id: "daemon.state",
      group: "daemon",
      status: "warn",
      message: m.daemonRunningWithProblems(problems.join(m.daemonProblemsJoiner)),
      detail: `${host}:${port} PID ${info.pid}${logFile ? ` log=${logFile}` : ""}`,
      hint: m.daemonRunningWithProblemsHint,
    };
  }

  return {
    id: "daemon.state",
    group: "daemon",
    status: "ok",
    message: m.daemonHealthy(host, port, info.pid),
    detail: `version=${typeof status.version === "string" ? status.version : "unknown"}`,
  };
}

function checkGit(deps: ResolvedDeps): DoctorCheck {
  const m = pickLocale(DOCTOR_MESSAGES, deps.locale);
  const resolved = deps.resolveExecutable("git");
  if (resolved) {
    return {
      id: "sites.git",
      group: "sites",
      status: "ok",
      message: m.gitOk(resolved),
    };
  }
  return {
    id: "sites.git",
    group: "sites",
    status: "warn",
    message: m.gitMissing,
    hint: m.gitMissingHint,
  };
}

async function checkCommunitySites(deps: ResolvedDeps): Promise<DoctorCheck> {
  const m = pickLocale(DOCTOR_MESSAGES, deps.locale);
  const dir = path.join(deps.home, "bb-sites");
  if (!deps.existsSync(dir)) {
    return {
      id: "sites.community",
      group: "sites",
      status: "info",
      message: m.communityNotInstalled,
      hint: m.communityNotInstalledHint,
    };
  }

  const gitMarker = path.join(dir, ".git");
  if (!deps.existsSync(gitMarker)) {
    return {
      id: "sites.community",
      group: "sites",
      status: "warn",
      message: m.communityNotGitRepo(dir),
      hint: m.communityNotGitRepoHint,
    };
  }

  return {
    id: "sites.community",
    group: "sites",
    status: "ok",
    message: m.communityOk(dir),
  };
}

async function checkLocalSites(deps: ResolvedDeps): Promise<DoctorCheck> {
  const m = pickLocale(DOCTOR_MESSAGES, deps.locale);
  const dir = path.join(deps.home, "sites");
  if (!deps.existsSync(dir)) {
    return {
      id: "sites.local",
      group: "sites",
      status: "info",
      message: m.localSitesMissing,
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
      message: m.localSitesUnreadable(dir),
    };
  }

  return {
    id: "sites.local",
    group: "sites",
    status: "ok",
    message: m.localSitesOk(dir, entries.length),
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
  locale: Locale;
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
  const locale = options.locale ?? getCliLocale({ env: options.env });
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
    locale,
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
      return safeCheck(id, group, task, locale);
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

export function formatDoctorTable(
  report: DoctorReport,
  locale: Locale = getCliLocale(),
): string {
  const m = pickLocale(DOCTOR_MESSAGES, locale);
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
  lines.push(m.summaryLine(report.summary));
  if (report.summary.fail > 0) {
    lines.push(m.summaryHasFailures);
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
  const locale = options.locale ?? getCliLocale({ env: options.env });

  const report = await runDoctor({ ...options, locale });

  if (options.json === true) {
    write(`${JSON.stringify({ result: report })}\n`);
  } else {
    write(`${formatDoctorTable(report, locale)}\n`);
  }

  if (report.summary.fail > 0) {
    process.exitCode = 1;
  }

  return report;
}
