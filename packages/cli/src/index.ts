/**
 * bb-browser CLI 入口
 */

import { openCommand } from "./commands/open.js";
import { gotoCommand } from "./commands/goto.js";
import { snapshotCommand } from "./commands/snapshot.js";
import { clickCommand } from "./commands/click.js";
import { hoverCommand } from "./commands/hover.js";
import { fillCommand } from "./commands/fill.js";
import { typeCommand } from "./commands/type.js";
import { closeCommand } from "./commands/close.js";
import { getCommand, type GetAttribute } from "./commands/get.js";
import { screenshotCommand } from "./commands/screenshot.js";
import { pressCommand } from "./commands/press.js";
import { scrollCommand } from "./commands/scroll.js";
import { backCommand, forwardCommand, reloadCommand } from "./commands/nav.js";
import { checkCommand, uncheckCommand } from "./commands/check.js";
import { selectCommand } from "./commands/select.js";
import { uploadCommand } from "./commands/upload.js";
import { downloadCommand } from "./commands/download.js";
import { evalCommand } from "./commands/eval.js";
import { tabCommand } from "./commands/tab.js";
import { frameCommand, frameMainCommand } from "./commands/frame.js";
import { dialogCommand } from "./commands/dialog.js";
import { networkCommand } from "./commands/network.js";
import { consoleCommand } from "./commands/console.js";
import { errorsCommand } from "./commands/errors.js";
import { traceCommand } from "./commands/trace.js";
import { cookiesCommand } from "./commands/cookies.js";
import { sourceCommand as sourceCmd } from "./commands/source.js";
import { siteCommand } from "./commands/site.js";
import { shutdownCommand, startCommand, statusCommand, resolveDaemonCli } from "./commands/daemon.js";
import { getDaemonPath, setProtocolWarningSuppressed } from "./daemon-manager.js";
import { getCommandHelp } from "./command-help.js";
import { setJqExpression } from "./client.js";
import {
  checkForUpdate,
  runUpdateCheckWorker,
  UPDATE_CHECK_COMMAND,
  updateCheckFlags,
} from "./update-check.js";
import {
  AUTO_UPDATE_COMMAND,
  isAutoUpdateDisabled,
  maybeAutoUpdate,
  runAutoUpdateWorker,
} from "./auto-update.js";
import { parseTimeoutMs } from "./timeout.js";

declare const __BB_BROWSER_VERSION__: string;

const VERSION = __BB_BROWSER_VERSION__;

import { normalizeCommand } from "./command-alias.js";

// Commands that require --tab
const TAB_REQUIRED_COMMANDS = new Set([
  "snap", "screenshot", "get", "download",
  "click", "hover", "fill", "type", "check", "uncheck", "select", "upload",
  "press", "scroll", "back", "forward", "reload", "close",
  "frame", "dialog", "network", "console", "errors",
  "goto", "cookies", "source",
]);

// eval requires --tab unless --domain is provided
const TAB_OR_DOMAIN_COMMANDS = new Set(["eval"]);

const HELP_TEXT = `
bb-browser - AI Agent 浏览器自动化工具

安装：
  npm install -g @id-verne/bb-browser

提示：大多数数据获取任务请直接使用 site 命令，无需手动操作浏览器：
  bb-browser site list                    查看所有可用命令
  bb-browser site twitter/search "AI"     示例：搜索推文

用法：
  bb-browser <command> [options]

开始使用：
  site recommend               推荐你可能需要的 adapter（基于浏览历史）
  site list                    列出所有 adapter
  site search <query>          按关键词搜索 adapter
  site info <name>             查看 adapter 用法（参数、返回值、示例）
  site <name> [args]           运行 adapter
  site update                  更新社区 adapter 库
  guide                        如何把任何网站变成 adapter
  star                         ⭐ Star bb-browser on GitHub

浏览器操作：
  open <url> [--tab]           打开 URL（新 tab 或指定 tab）
  goto <url> --tab <id>        在当前 tab 导航到新 URL（保持上下文）
  snap [-i] [-c] [-d <n>]     获取页面快照 (--tab required；别名 snapshot)
  click <ref>                  点击元素 (--tab required)
  hover <ref>                  悬停元素 (--tab required)
  fill <ref> <text>            填充输入框 (--tab required)
  type <ref> <text>            逐字符输入 (--tab required)
  check/uncheck <ref>          勾选/取消复选框 (--tab required)
  select <ref> <val>           下拉框选择 (--tab required)
  upload <ref|sel> <files...>  上传本地文件 (--tab required)
  press <key>                  发送按键 (--tab required)
  scroll <dir> [px]            滚动页面 (--tab required)

页面信息：
  get text|url|title|value|html [ref]  获取页面内容 (--tab required)
  screenshot [path] [--full]   截图 (--tab required；支持 --wait-for/--wait-network-idle)
  download <url|ref> <path>    下载页面图片到本地 (--tab required)
  eval "<js>" [--domain d]     执行 JavaScript (--tab or --domain)

标签页：
  tab [list|new|select]        管理标签页
  tab select <ref>             切换到指定标签页（短 ID / targetId / 索引）
  close                        关闭标签页 (--tab required)
  status                       查看受管浏览器状态

导航：
  back / forward / reload      后退 / 前进 / 刷新 (--tab required)

Frame / 对话框：
  frame <selector>             切换到 iframe (--tab required)
  frame main                   回到主 frame (--tab required)
  dialog accept [text]         先 arm 再触发；已有待处理对话框时直接接受它 (--tab required)
  dialog dismiss               先 arm 再触发；已有待处理对话框时直接取消它 (--tab required)

调试：
  network requests [filter]    查看网络请求 (--tab required)
  network route <pattern> [--abort | --body <json> [--status <n>]]
                               拦截请求：阻断或改写响应 (--tab required)
  network unroute              移除所有拦截规则 (--tab required)
  network clear                清空请求记录 (--tab required)
  cookies [--filter <str>]     查看页面 cookies (--tab required)
  source grep <pattern>        搜索已加载 JS 源码 (--tab required)
  console [--clear]            查看/清空控制台 (--tab required)
  errors [--clear]             查看/清空 JS 错误 (--tab required)
  trace start [--tab <id>]     录制操作+网络的统一时间线
  trace events [--type action|request] 查看时间线（支持 --since/--filter/--tab）
  trace body <requestId>       获取某个请求的 response body
  trace stop                   停止录制（数据保留）
  trace status                 查看录制状态
  daemon [start|status|stop|shutdown]  管理 daemon
  daemon --foreground|run [daemon opts] 前台运行 daemon（沙箱/Job Object/进程管理器）

选项：
  --json               以 JSON 格式输出
  --port <n>           指定 Chrome CDP 端口
  --cdp-host <host>    指定 Chrome CDP host（默认 127.0.0.1；WSL2 连 Windows 侧 Chrome）
  --openclaw           优先复用 OpenClaw 浏览器实例
  --jq <expr>          对 JSON 输出应用 jq 过滤
  -i, --interactive    只输出可交互元素（snap 命令）
  -c, --compact        移除空结构节点（snap 命令）
  -d, --depth <n>      限制树深度（snap 命令）
  -s, --selector <sel> 限定 CSS 选择器范围（snap 命令）
  --tab <tabId>        指定操作的标签页 ID
  --since <seq>        增量查询（network/console/errors/trace events）
  --type <t>           过滤事件类型（trace events: action/request/response）
  --filter <str>       URL 或文字过滤（trace events/network requests/cookies）
  --exclude-static     排除静态资源（trace events/network requests）
  --limit <n>          限制返回条数
  --request-id <id>    请求 ID（trace body）
  --wait-for <js>      press/screenshot 前轮询布尔表达式（异步内容就绪等）
  --timeout <ms>       --wait-for/--wait-network-idle 的超时，默认 5000，上限 2147483647
  --full               screenshot 截取整页
  --wait-network-idle  screenshot 前等待网络空闲（连续 500ms 无在途请求）
  --help, -h           显示帮助（bb-browser <command> --help 查看单命令选项）
  --version, -v        显示版本号
  --no-auto-update     禁用后台自动更新（也可设 BB_BROWSER_NO_AUTO_UPDATE=1）
`.trim();

interface ParsedArgs {
  command: string | null;
  /** Absolute index in process.argv of the token that became `command`. */
  commandIndex?: number;
  args: string[];
  flags: {
    json: boolean;
    help: boolean;
    version: boolean;
    interactive: boolean;
    compact: boolean;
    depth?: number;
    selector?: string;
    tab?: string;
    days?: number;
    jq?: string;
    openclaw?: boolean;
    port?: number;
    cdpHost?: string;
    since?: string;
    domain?: string;
    /** Boolean JS expression polled before pressing / taking a screenshot. */
    waitFor?: string;
    /** Raw --timeout value; parsed once, before any daemon work (#42). */
    timeoutRaw?: string;
    /** Capture the full scrollable page (screenshot). */
    full?: boolean;
    /** Wait for network idle before taking a screenshot. */
    waitNetworkIdle?: boolean;
    args?: string;
    /** --no-auto-update: disable background self-update for this invocation. */
    noAutoUpdate?: boolean;
  };
}

function parseArgs(argv: string[]): ParsedArgs {
  const args = argv.slice(2);

  const result: ParsedArgs = {
    command: null,
    args: [],
    flags: {
      json: false,
      help: false,
      version: false,
      interactive: false,
      compact: false,
    },
  };

  let skipNext = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (skipNext) {
      skipNext = false;
      continue;
    }
    if (arg === "--json") {
      result.flags.json = true;
    } else if (arg === "--jq") {
      skipNext = true;
      const nextIdx = args.indexOf(arg) + 1;
      if (nextIdx < args.length) {
        result.flags.jq = args[nextIdx];
        result.flags.json = true;
      }
    } else if (arg === "--openclaw") {
      result.flags.openclaw = true;
    } else if (arg === "--port") {
      skipNext = true;
      const nextIdx = args.indexOf(arg) + 1;
      if (nextIdx < args.length) {
        result.flags.port = parseInt(args[nextIdx], 10);
      }
    } else if (arg === "--cdp-host") {
      // Consumed here only so the value does not become a positional argument
      // for `site`; cdp-discovery re-reads it from argv and owns the semantics.
      skipNext = true;
      const nextIdx = args.indexOf(arg) + 1;
      if (nextIdx < args.length) {
        result.flags.cdpHost = args[nextIdx];
      }
    } else if (arg === "--help" || arg === "-h") {
      result.flags.help = true;
    } else if (arg === "--version" || arg === "-v") {
      result.flags.version = true;
    } else if (arg === "--no-auto-update") {
      result.flags.noAutoUpdate = true;
    } else if (arg === "--interactive" || arg === "-i") {
      result.flags.interactive = true;
    } else if (arg === "--compact" || arg === "-c") {
      result.flags.compact = true;
    } else if (arg === "--depth" || arg === "-d") {
      skipNext = true;
      const nextIdx = args.indexOf(arg) + 1;
      if (nextIdx < args.length) {
        result.flags.depth = parseInt(args[nextIdx], 10);
      }
    } else if (arg === "--selector" || arg === "-s") {
      skipNext = true;
      const nextIdx = args.indexOf(arg) + 1;
      if (nextIdx < args.length) {
        result.flags.selector = args[nextIdx];
      }
    } else if (arg === "--days") {
      skipNext = true;
      const nextIdx = args.indexOf(arg) + 1;
      if (nextIdx < args.length) {
        result.flags.days = parseInt(args[nextIdx], 10);
      }
    } else if (arg === "--id") {
      skipNext = true;
    } else if (arg === "--tab") {
      skipNext = true;
    } else if (arg === "--domain") {
      skipNext = true;
      const nextIdx = args.indexOf(arg) + 1;
      if (nextIdx < args.length) {
        result.flags.domain = args[nextIdx];
      }
    } else if (arg === "--wait-for") {
      skipNext = true;
      const nextIdx = args.indexOf(arg) + 1;
      if (nextIdx < args.length) {
        result.flags.waitFor = args[nextIdx];
      }
    } else if (arg === "--timeout") {
      skipNext = true;
      const nextIdx = args.indexOf(arg) + 1;
      if (nextIdx < args.length) {
        result.flags.timeoutRaw = args[nextIdx];
      }
    } else if (arg === "--full") {
      result.flags.full = true;
    } else if (arg === "--wait-network-idle") {
      result.flags.waitNetworkIdle = true;
    } else if (arg === "--args") {
      skipNext = true;
      const nextIdx = args.indexOf(arg) + 1;
      if (nextIdx < args.length) {
        result.flags.args = args[nextIdx];
      }
    } else if (arg === "--since") {
      skipNext = true;
    } else if (arg === "--method") {
      skipNext = true;
    } else if (arg === "--status") {
      skipNext = true;
    } else if (arg === "--type") {
      skipNext = true;
      const nextIdx = args.indexOf(arg) + 1;
      if (nextIdx < args.length) {
        (result.flags as Record<string, unknown>).type = args[nextIdx];
      }
    } else if (arg === "--filter") {
      skipNext = true;
      const nextIdx = args.indexOf(arg) + 1;
      if (nextIdx < args.length) {
        (result.flags as Record<string, unknown>).filter = args[nextIdx];
      }
    } else if (arg === "--limit") {
      skipNext = true;
      const nextIdx = args.indexOf(arg) + 1;
      if (nextIdx < args.length) {
        (result.flags as Record<string, unknown>).limit = parseInt(args[nextIdx], 10);
      }
    } else if (arg === "--request-id") {
      skipNext = true;
      const nextIdx = args.indexOf(arg) + 1;
      if (nextIdx < args.length) {
        (result.flags as Record<string, unknown>)["request-id"] = args[nextIdx];
      }
    } else if (arg === "--exclude-static") {
      (result.flags as Record<string, unknown>).excludeStatic = true;
    } else if (arg.startsWith("-")) {
      // site 命令支持 adapter 自定义参数（如 --sort_type）。
      // 对 site 命令透传未知 flag，避免其值被错当作位置参数。
      if (result.command === "site") {
        result.args.push(arg);
      }
    } else if (result.command === null) {
      result.command = normalizeCommand(arg);
      // `args` is process.argv.slice(2); keep the real argv position so the
      // daemon passthrough can slice after the actual command even when global
      // flags precede it (`bb-browser --json daemon status`).
      result.commandIndex = i + 2;
    } else {
      result.args.push(arg);
    }
  }

  return result;
}

/**
 * A validation failure that has already printed its own message. It unwinds
 * to main() without a hard process exit so a pending background refresh can
 * still finish; main() turns it into exit code 1.
 */
class CliExitError extends Error {}

/**
 * Check --tab requirement at CLI level.
 * Returns the tab ID string or exits with error.
 */
function requireTab(command: string, globalTabId: string | undefined): string {
  if (!globalTabId) {
    console.error(`Missing --tab. Run 'bb-browser tab list' to see open tabs.`);
    throw new CliExitError();
  }
  return globalTabId;
}

async function main(): Promise<void> {
  const parsed = parseArgs(process.argv);

  // Detached background workers spawned by checkForUpdate()/maybeAutoUpdate().
  // Must run before version/help handling and must not trigger another check.
  if (parsed.command === UPDATE_CHECK_COMMAND) {
    await runUpdateCheckWorker();
    return;
  }
  if (parsed.command === AUTO_UPDATE_COMMAND) {
    process.exitCode = runAutoUpdateWorker({
      version: parsed.args[0] ?? "",
      npmPrefix: parsed.args[1] ?? "",
    })
      ? 0
      : 1;
    return;
  }

  setJqExpression(parsed.flags.jq);
  setProtocolWarningSuppressed(parsed.flags.json);

  // Parse global --tab
  const tabArgIdx = process.argv.indexOf('--tab');
  const globalTabId = tabArgIdx >= 0 && process.argv[tabArgIdx + 1]
    ? process.argv[tabArgIdx + 1]
    : undefined;

  // Parse global --since
  const sinceArgIdx = process.argv.indexOf('--since');
  const globalSince = sinceArgIdx >= 0 && process.argv[sinceArgIdx + 1]
    ? process.argv[sinceArgIdx + 1]
    : undefined;

  if (parsed.flags.version) {
    console.log(VERSION);
    return;
  }

  if (!parsed.command) {
    console.log(HELP_TEXT);
    return;
  }

  if (parsed.flags.help) {
    console.log(getCommandHelp(parsed.command) ?? HELP_TEXT);
    return;
  }

  // Behind a 24h cache, background refresh and TTY/--json output gates (#38).
  // npm-global installs self-update in a detached worker; --json output stays
  // clean and the foreground command never waits for npm.
  const autoUpdateAllowed =
    !parsed.flags.noAutoUpdate && !isAutoUpdateDisabled();
  checkForUpdate({
    currentVersion: VERSION,
    ...updateCheckFlags(parsed.flags, process.stderr.isTTY),
    ...(autoUpdateAllowed
      ? {
          onNewer: (latest: string) =>
            maybeAutoUpdate({ currentVersion: VERSION, latest }),
        }
      : {}),
  });

  // Enforce --tab for commands that require it
  if (TAB_REQUIRED_COMMANDS.has(parsed.command) && !globalTabId) {
    console.error(`Missing --tab. Run 'bb-browser tab list' to see open tabs.`);
    process.exitCode = 1; return;
  }

  try {
    switch (parsed.command) {
      case "open": {
        const url = parsed.args[0];
        if (!url) {
          console.error("错误：缺少 URL 参数");
          console.error("用法：bb-browser open <url> [--tab current|<tabId>]");
          process.exitCode = 1; return;
        }
        const tabIndex = process.argv.findIndex(a => a === "--tab");
        const tab = tabIndex >= 0 ? process.argv[tabIndex + 1] : undefined;
        await openCommand(url, { json: parsed.flags.json, tab });
        break;
      }

      case "goto": {
        const gotoUrl = parsed.args[0];
        if (!gotoUrl) {
          console.error("用法：bb-browser goto <url> --tab <tabId>");
          process.exitCode = 1; return;
        }
        await gotoCommand(gotoUrl, { json: parsed.flags.json, tabId: globalTabId });
        break;
      }

      case "snap": {
        await snapshotCommand({
          json: parsed.flags.json,
          interactive: parsed.flags.interactive,
          compact: parsed.flags.compact,
          maxDepth: parsed.flags.depth,
          selector: parsed.flags.selector,
          tabId: globalTabId,
        });
        break;
      }

      case "click": {
        const ref = parsed.args[0];
        if (!ref) {
          console.error("错误：缺少 ref 参数");
          console.error("用法：bb-browser click <ref> --tab <tabId>");
          process.exitCode = 1; return;
        }
        await clickCommand(ref, { json: parsed.flags.json, tabId: globalTabId });
        break;
      }

      case "hover": {
        const ref = parsed.args[0];
        if (!ref) {
          console.error("错误：缺少 ref 参数");
          process.exitCode = 1; return;
        }
        await hoverCommand(ref, { json: parsed.flags.json, tabId: globalTabId });
        break;
      }

      case "check": {
        const ref = parsed.args[0];
        if (!ref) {
          console.error("错误：缺少 ref 参数");
          process.exitCode = 1; return;
        }
        await checkCommand(ref, { json: parsed.flags.json, tabId: globalTabId });
        break;
      }

      case "uncheck": {
        const ref = parsed.args[0];
        if (!ref) {
          console.error("错误：缺少 ref 参数");
          process.exitCode = 1; return;
        }
        await uncheckCommand(ref, { json: parsed.flags.json, tabId: globalTabId });
        break;
      }

      case "fill": {
        const ref = parsed.args[0];
        const text = parsed.args[1];
        if (!ref || text === undefined) {
          console.error("用法：bb-browser fill <ref> <text> --tab <tabId>");
          process.exitCode = 1; return;
        }
        await fillCommand(ref, text, { json: parsed.flags.json, tabId: globalTabId });
        break;
      }

      case "type": {
        const ref = parsed.args[0];
        const text = parsed.args[1];
        if (!ref || text === undefined) {
          console.error("用法：bb-browser type <ref> <text> --tab <tabId>");
          process.exitCode = 1; return;
        }
        await typeCommand(ref, text, { json: parsed.flags.json, tabId: globalTabId });
        break;
      }

      case "select": {
        const ref = parsed.args[0];
        const value = parsed.args[1];
        if (!ref || value === undefined) {
          console.error("用法：bb-browser select <ref> <value> --tab <tabId>");
          process.exitCode = 1; return;
        }
        await selectCommand(ref, value, { json: parsed.flags.json, tabId: globalTabId });
        break;
      }

      case "upload": {
        let target = parsed.args[0];
        let filePaths = parsed.args.slice(1);
        if (parsed.flags.selector && parsed.args.length > 0) {
          if (parsed.args[0] === parsed.flags.selector) {
            filePaths = parsed.args.slice(1);
          } else {
            filePaths = parsed.args;
            target = "";
          }
        }
        if (!target && !parsed.flags.selector) {
          console.error("错误：缺少 ref 或 selector 参数");
          console.error("用法：bb-browser upload <ref|selector> <file-paths...> --tab <tabId>");
          process.exitCode = 1; return;
        }
        if (filePaths.length === 0) {
          console.error("错误：缺少待上传的文件路径");
          console.error("用法：bb-browser upload <ref|selector> <file-paths...> --tab <tabId>");
          process.exitCode = 1; return;
        }
        await uploadCommand(target, filePaths, {
          json: parsed.flags.json,
          tabId: globalTabId,
          selector: parsed.flags.selector,
        });
        break;
      }

      case "download": {
        const source = parsed.args[0];
        const outputPath = parsed.args[1];
        if (!source || !outputPath) {
          console.error("错误：缺少图片 URL/ref 或输出路径");
          console.error("用法：bb-browser download <url|ref> <path> --tab <tabId>");
          process.exitCode = 1; return;
        }
        await downloadCommand(source, outputPath, {
          json: parsed.flags.json,
          tabId: globalTabId,
        });
        break;
      }

      case "eval": {
        const script = parsed.args[0];
        if (!script) {
          console.error("用法：bb-browser eval <script> [--tab <tabId>] [--domain <domain>] [--args <json>]");
          process.exitCode = 1; return;
        }
        if (!globalTabId && !parsed.flags.domain) {
          console.error("Missing --tab or --domain. Run 'bb-browser tab list' to see open tabs.");
          process.exitCode = 1; return;
        }
        await evalCommand(script, {
          json: parsed.flags.json,
          tabId: globalTabId,
          domain: parsed.flags.domain,
          args: parsed.flags.args,
        });
        break;
      }

      case "get": {
        const attribute = parsed.args[0] as GetAttribute | undefined;
        if (!attribute) {
          console.error("用法：bb-browser get <text|url|title|value|html> [ref] --tab <tabId>");
          process.exitCode = 1; return;
        }
        if (!["text", "url", "title", "value", "html"].includes(attribute)) {
          console.error(`错误：未知属性 "${attribute}"`);
          console.error("支持的属性：text, url, title, value, html");
          process.exitCode = 1; return;
        }
        const ref = parsed.args[1];
        await getCommand(attribute, ref, { json: parsed.flags.json, tabId: globalTabId });
        break;
      }

      case "daemon": {
        const argvAfterDaemon = parsed.commandIndex !== undefined
          ? process.argv.slice(parsed.commandIndex + 1)
          : process.argv.slice(3);
        const action = resolveDaemonCli(argvAfterDaemon, parsed.args);
        if (action.kind === "status") {
          await statusCommand({ json: parsed.flags.json });
          break;
        }
        if (action.kind === "stop") {
          await shutdownCommand({ json: parsed.flags.json });
          break;
        }
        if (action.kind === "start") {
          await startCommand({ json: parsed.flags.json });
          break;
        }

        const daemonPath = getDaemonPath();
        const { spawn } = await import("node:child_process");
        const child = spawn(process.execPath, [daemonPath, ...action.args], {
          stdio: "inherit",
        });
        child.on("exit", (code, signal) => {
          if (signal) {
            process.kill(process.pid, signal);
            return;
          }
          process.exitCode = code ?? 0;
        });
        return;
      }

      case "close": {
        await closeCommand({ json: parsed.flags.json, tabId: globalTabId });
        break;
      }

      case "back": {
        await backCommand({ json: parsed.flags.json, tabId: globalTabId });
        break;
      }

      case "forward": {
        await forwardCommand({ json: parsed.flags.json, tabId: globalTabId });
        break;
      }

      case "reload": {
        await reloadCommand({ json: parsed.flags.json, tabId: globalTabId });
        break;
      }

      case "screenshot": {
        const outputPath = parsed.args[0];
        // Same rule as press: strict parse + range check before screenshotCommand()
        // can call ensureDaemon() / spawn Chrome.
        const timeoutMs = parsed.flags.timeoutRaw === undefined
          ? undefined
          : parseTimeoutMs(parsed.flags.timeoutRaw);
        await screenshotCommand(outputPath, {
          json: parsed.flags.json,
          tabId: globalTabId,
          full: parsed.flags.full,
          waitFor: parsed.flags.waitFor,
          waitNetworkIdle: parsed.flags.waitNetworkIdle,
          timeoutMs,
        });
        break;
      }

      case "press": {
        const key = parsed.args[0];
        if (!key) {
          console.error("用法：bb-browser press <key> --tab <tabId>");
          process.exitCode = 1; return;
        }
        // `press` / `screenshot` accept --timeout. Strict parse + range check
        // (#42 / #31) must run before the command can call ensureDaemon() and
        // spawn Chrome on first use.
        const timeoutMs = parsed.flags.timeoutRaw === undefined
          ? undefined
          : parseTimeoutMs(parsed.flags.timeoutRaw);
        await pressCommand(key, {
          json: parsed.flags.json,
          tabId: globalTabId,
          waitFor: parsed.flags.waitFor,
          timeoutMs,
        });
        break;
      }

      case "scroll": {
        const direction = parsed.args[0];
        const pixels = parsed.args[1];
        if (!direction) {
          console.error("用法：bb-browser scroll <up|down|left|right> [pixels] --tab <tabId>");
          process.exitCode = 1; return;
        }
        await scrollCommand(direction, pixels, { json: parsed.flags.json, tabId: globalTabId });
        break;
      }

      case "tab": {
        await tabCommand(parsed.args, { json: parsed.flags.json, globalTabId });
        break;
      }

      case "status": {
        await statusCommand({ json: parsed.flags.json });
        break;
      }

      case "frame": {
        const selectorOrMain = parsed.args[0];
        if (!selectorOrMain) {
          console.error("用法：bb-browser frame <selector> --tab <tabId>");
          console.error("      bb-browser frame main --tab <tabId>");
          process.exitCode = 1; return;
        }
        if (selectorOrMain === "main") {
          await frameMainCommand({ json: parsed.flags.json, tabId: globalTabId });
        } else {
          await frameCommand(selectorOrMain, { json: parsed.flags.json, tabId: globalTabId });
        }
        break;
      }

      case "dialog": {
        const subCommand = parsed.args[0];
        if (!subCommand) {
          console.error("用法：bb-browser dialog <accept|dismiss> [text] --tab <tabId>");
          process.exitCode = 1; return;
        }
        const promptText = parsed.args[1];
        await dialogCommand(subCommand, promptText, { json: parsed.flags.json, tabId: globalTabId });
        break;
      }

      case "network": {
        const subCommand = parsed.args[0] || "requests";
        const urlOrFilter = parsed.args[1];
        const abort = process.argv.includes("--abort");
        const withBody = process.argv.includes("--with-body");
        const bodyIndex = process.argv.findIndex(a => a === "--body");
        const body = bodyIndex >= 0 ? process.argv[bodyIndex + 1] : undefined;
        const methodIndex = process.argv.findIndex(a => a === "--method");
        const method = methodIndex >= 0 ? process.argv[methodIndex + 1] : undefined;
        const statusIndex = process.argv.findIndex(a => a === "--status");
        const statusFilter = statusIndex >= 0 ? process.argv[statusIndex + 1] : undefined;
        const excludeStatic = process.argv.includes("--exclude-static");
        await networkCommand(subCommand, urlOrFilter, { json: parsed.flags.json, abort, body, withBody, tabId: globalTabId, since: globalSince, method, status: statusFilter, excludeStatic });
        break;
      }

      case "console": {
        const clear = process.argv.includes("--clear");
        await consoleCommand({ json: parsed.flags.json, clear, tabId: globalTabId, since: globalSince });
        break;
      }

      case "errors": {
        const clear = process.argv.includes("--clear");
        await errorsCommand({ json: parsed.flags.json, clear, tabId: globalTabId, since: globalSince });
        break;
      }

      case "cookies": {
        const f = parsed.flags as Record<string, unknown>;
        await cookiesCommand({
          json: parsed.flags.json,
          tabId: globalTabId,
          filter: f.filter as string | undefined,
        });
        break;
      }

      case "source": {
        const srcSubCmd = parsed.args[0];
        const srcPattern = parsed.args[1];
        if (!srcSubCmd || !srcPattern) {
          console.error("用法：bb-browser source grep <pattern> --tab <tabId>");
          process.exitCode = 1; return;
        }
        await sourceCmd(srcSubCmd, srcPattern, { json: parsed.flags.json, tabId: globalTabId });
        break;
      }

      case "trace": {
        const subCmd = parsed.args[0] as 'start' | 'stop' | 'status' | 'events' | 'body' | undefined;
        if (!subCmd || !['start', 'stop', 'status', 'events', 'body'].includes(subCmd)) {
          console.error("用法：bb-browser trace <start|stop|status|events|body> [--tab <tabId>]");
          process.exitCode = 1; return;
        }
        const f = parsed.flags as Record<string, unknown>;
        await traceCommand(subCmd, {
          json: parsed.flags.json,
          tabId: globalTabId,
          since: globalSince,
          type: f.type as string | undefined,
          filter: f.filter as string | undefined,
          limit: f.limit as number | undefined,
          requestId: (f["request-id"] as string | undefined) || parsed.args[1],
          excludeStatic: f.excludeStatic as boolean | undefined,
        });
        break;
      }

      case "site": {
        await siteCommand(parsed.args, {
          json: parsed.flags.json,
          jq: parsed.flags.jq,
          days: parsed.flags.days,
          tabId: globalTabId,
          openclaw: parsed.flags.openclaw,
          // adapter 自己的 --flag 会被全局 parseArgs 丢弃，这里透传原始 argv
          rawArgs: process.argv.slice(2),
        });
        break;
      }

      case "star": {
        const { execSync } = await import("node:child_process");
        try {
          execSync("gh auth status", { stdio: "pipe" });
        } catch {
          console.error("需要先安装并登录 GitHub CLI: https://cli.github.com");
          process.exitCode = 1; return;
        }
        const repos = ["ID-VerNe/bb-browser", "ID-VerNe/bb-sites"];
        for (const repo of repos) {
          try {
            execSync(`gh api user/starred/${repo} -X PUT`, { stdio: "pipe" });
            console.log(`Starred ${repo}`);
          } catch {
            console.log(`Already starred or failed: ${repo}`);
          }
        }
        console.log("\nThanks for your support!");
        break;
      }

      case "guide": {
        console.log(`How to turn any website into a bb-browser site adapter
=======================================================

1. REVERSE ENGINEER the API
   bb-browser network clear --tab <tabId>
   bb-browser reload --tab <tabId>
   bb-browser network requests --filter "api" --with-body --json --tab <tabId>

2. TEST if direct fetch works (Tier 1)
   bb-browser eval "fetch('/api/endpoint',{credentials:'include'}).then(r=>r.json())" --tab <tabId>

3. WRITE the adapter (one JS file per operation)

4. TEST it
   Save to ~/.bb-browser/sites/platform/command.js (private, takes priority)
   bb-browser site platform/command "test query" --json

5. CONTRIBUTE
   Full guide: https://github.com/ID-VerNe/bb-sites/blob/main/SKILL.md`);
        break;
      }

      default: {
        console.error(`错误：未知命令 "${parsed.command}"`);
        console.error("运行 bb-browser --help 查看可用命令");
        process.exitCode = 1; return;
      }
    }
  } catch (error) {
    if (error instanceof CliExitError) {
      process.exitCode = 1;
      return;
    }
    const message = error instanceof Error ? error.message : String(error);

    if (parsed.flags.json) {
      console.log(
        JSON.stringify({
          error: { message },
        })
      );
    } else {
      console.error(`错误：${message}`);
    }

    process.exitCode = 1; return;
  }
}

main().then(() => {
  if (process.exitCode === undefined) process.exitCode = 0;
});
