/**
 * bb-browser CLI 入口
 */

import { BUILD_VERSION } from "@bb-browser/shared";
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
import { configCommand } from "./commands/config.js";
import { shutdownCommand, startCommand, statusCommand, resolveDaemonCli } from "./commands/daemon.js";
import { getDaemonPath, setProtocolWarningSuppressed } from "./daemon-manager.js";
import { getCommandHelp } from "./command-help.js";
import { getCliLocale, type Locale } from "./i18n.js";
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
import { resolveUpdateInterval } from "./settings.js";
import { parseTimeoutMs } from "./timeout.js";
import {
  CliUsageError,
  argvWantsJson,
  isJqSupportedCommand,
  renderCliErrorJson,
  reportCliUsageError,
  reportCommandFailure,
} from "./cli-errors.js";

import { parseArgs, type ParsedArgs } from "./parse-args.js";

const VERSION = BUILD_VERSION;

// Commands that require --tab
const TAB_REQUIRED_COMMANDS = new Set([
  "snap", "screenshot", "get", "download",
  "click", "hover", "fill", "type", "check", "uncheck", "select", "upload",
  "press", "scroll", "back", "forward", "reload", "close",
  "frame", "dialog", "network", "console", "errors",
  "goto", "cookies", "source",
]);

const HELP_TEXT_CATALOG: Record<Locale, string> = {
  en: `
bb-browser - Browser automation CLI for AI agents

Install:
  npm install -g @id-verne/bb-browser

Tip: For most data-fetching tasks, use site commands directly instead of manual browser steps:
  bb-browser site list                    List all available commands
  bb-browser site twitter/search "AI"     Example: search tweets

Usage:
  bb-browser <command> [options]

Getting Started:
  site recommend               Recommend adapters based on browsing history
  site list                    List all adapters
  site search <query>          Search adapters by keywords
  site info <name>             Inspect adapter usage (args, return value, example)
  site <name> [args]           Run an adapter
  site update                  Update community adapter catalog
  guide                        How to turn any website into a site adapter
  star                         ⭐ Star bb-browser on GitHub

Browser Actions:
  open <url> [--tab]           Open URL (new or existing tab; supports wait options)
  goto <url> --tab <id>        Navigate current tab to a new URL (preserves context)
  snap [-i] [-c] [-d <n>]      Capture page snapshot (--tab required; alias: snapshot; supports wait options)
  click <ref>                  Click element (--tab required; supports post-click wait options)
  hover <ref>                  Hover over element (--tab required)
  fill <ref> <text>            Clear and fill input (--tab required)
  type <ref> <text>            Type text character by character (--tab required)
  check/uncheck <ref>          Check or uncheck checkbox (--tab required)
  select <ref> <val>           Select dropdown value (--tab required)
  upload <ref|sel> <files...>  Upload local files (--tab required)
  press <key>                  Send key/combo (Control+a, Ctrl+V; Ctrl+V does not guarantee native paste) (--tab required)
  scroll <dir> [px]            Scroll page (--tab required)

Page Info:
  get text|url|title|value|html [ref]  Read page content (--tab required)
  screenshot [path] [--full]   Take screenshot (--tab required; supports --wait-for/--wait-network-idle)
  download <url|ref> <path>    Download page image to local file (--tab required)
  eval "<js>" [--domain d]     Evaluate JavaScript (--tab or --domain)

Tabs:
  tab [list|new|select]        Manage tabs
  tab select <ref>             Switch to tab (short ID / targetId / index)
  close                        Close tab (--tab required)
  status                       Show managed browser and daemon status

Navigation:
  back / forward / reload      Back / forward / reload (--tab required)

Frame / Dialog:
  frame <selector>             Switch to iframe (--tab required)
  frame main                   Return to main frame (--tab required)
  dialog accept [text]         Arm or accept pending native dialog (--tab required)
  dialog dismiss               Arm or dismiss pending native dialog (--tab required)

Debugging:
  network requests [filter]    Inspect network requests (--tab required)
  network route <pattern> [--abort | --body <json> [--status <n>]]
                               Intercept requests: abort or mock response (--tab required)
  network unroute              Remove all interception rules (--tab required)
  network clear                Clear recorded requests (--tab required)
  cookies [--filter <str>]     List page cookies (--tab required)
  source grep <pattern>        Search loaded JS source (--tab required)
  console [--clear]            View or clear console messages (--tab required)
  errors [--clear]             View or clear JS errors (--tab required)
  trace start [--tab <id>]     Start unified action + network timeline recording
  trace events [--type action|request] Query timeline (supports --since/--filter/--tab)
  trace body <requestId>       Fetch response body for a traced request
  trace stop                   Stop recording (keeps captured events)
  trace status                 Show recording status
  daemon [start|status|stop|shutdown]  Manage background daemon
  daemon --foreground|run [daemon opts] Run daemon in foreground (sandbox/Job Object/process manager)

Configuration:
  config [list]                Inspect local config (update interval, language)
  config get <update-interval|lang>     Read a config value
  config set update-interval <duration> Set update-check interval (30m/6h/1d, range 1m~30d)
  config set lang <en|zh-CN>   Set CLI language (en or zh-CN; BB_BROWSER_LANG overrides)
  config unset <update-interval|lang>   Reset a config value to default

Options:
  --json               Output in JSON format
  --port <n>           Specify Chrome CDP port
  --cdp-host <host>    Specify Chrome CDP host (default 127.0.0.1; e.g. WSL2 to Windows Chrome)
  --openclaw           Prefer reusing an OpenClaw browser instance
  --jq <expr>          Apply jq filter to adapter JSON output (site command only)
  -i, --interactive    Output interactive elements only (snap)
  -c, --compact        Compact output (snap)
  -d, --depth <n>      Limit tree depth (snap)
  -s, --selector <sel> Scope to CSS selector (snap)
  --tab <tabId>        Target tab short ID
  --since <seq>        Incremental query (network/console/errors/trace events)
  --type <t>           Filter event type (trace events: action/request/response)
  --filter <str>       Filter by URL or text (trace events/network requests/cookies)
  --exclude-static     Exclude static assets (trace events/network requests)
  --limit <n>          Limit returned items
  --request-id <id>    Request ID (trace body)
  --wait-for <js>      Poll boolean JS expression (press/screenshot/snap/open/click)
  --timeout <ms>       Timeout for --wait-for/--wait-network-idle (default 5000) or eval (default 30000; max 2147483647)
  --full               Capture full scrollable page (screenshot)
  --wait-network-idle  Wait for network idle (500ms without in-flight requests) (screenshot/snap/open/click)
  --help, -h           Show help (use bb-browser <command> --help for command options)
  --version, -v        Show version number
  --no-auto-update     Disable background auto-update (or set BB_BROWSER_NO_AUTO_UPDATE=1)
`.trim(),
  "zh-CN": `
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
  star                         ⭐ 在 GitHub 上为 bb-browser 点 Star

浏览器操作：
  open <url> [--tab]           打开 URL（新 tab 或指定 tab；支持等待选项）
  goto <url> --tab <id>        在当前 tab 导航到新 URL（保持上下文）
  snap [-i] [-c] [-d <n>]      获取页面快照（需要 --tab；别名 snapshot；支持等待选项）
  click <ref>                  点击元素（需要 --tab；支持导航后等待选项）
  hover <ref>                  悬停元素（需要 --tab）
  fill <ref> <text>            填充输入框（需要 --tab）
  type <ref> <text>            逐字符输入（需要 --tab）
  check/uncheck <ref>          勾选/取消复选框（需要 --tab）
  select <ref> <val>           下拉框选择（需要 --tab）
  upload <ref|sel> <files...>  上传本地文件（需要 --tab）
  press <key>                  发送按键/组合键（Control+a、Ctrl+V；Ctrl+V 不保证原生粘贴）（需要 --tab）
  scroll <dir> [px]            滚动页面（需要 --tab）

页面信息：
  get text|url|title|value|html [ref]  获取页面内容（需要 --tab）
  screenshot [path] [--full]   截图（需要 --tab；支持 --wait-for/--wait-network-idle）
  download <url|ref> <path>    下载页面图片到本地（需要 --tab）
  eval "<js>" [--domain d]     执行 JavaScript（需要 --tab 或 --domain）

标签页：
  tab [list|new|select]        管理标签页
  tab select <ref>             切换到指定标签页（短 ID / targetId / 索引）
  close                        关闭标签页（需要 --tab）
  status                       查看受管浏览器状态

导航：
  back / forward / reload      后退 / 前进 / 刷新（需要 --tab）

Frame / 对话框：
  frame <selector>             切换到 iframe（需要 --tab）
  frame main                   回到主 frame（需要 --tab）
  dialog accept [text]         先 arm 再触发；已有待处理对话框时直接接受它（需要 --tab）
  dialog dismiss               先 arm 再触发；已有待处理对话框时直接取消它（需要 --tab）

调试：
  network requests [filter]    查看网络请求（需要 --tab）
  network route <pattern> [--abort | --body <json> [--status <n>]]
                               拦截请求：阻断或改写响应（需要 --tab）
  network unroute              移除所有拦截规则（需要 --tab）
  network clear                清空请求记录（需要 --tab）
  cookies [--filter <str>]     查看页面 cookies（需要 --tab）
  source grep <pattern>        搜索已加载 JS 源码（需要 --tab）
  console [--clear]            查看/清空控制台（需要 --tab）
  errors [--clear]             查看/清空 JS 错误（需要 --tab）
  trace start [--tab <id>]     录制操作+网络的统一时间线
  trace events [--type action|request] 查看时间线（支持 --since/--filter/--tab）
  trace body <requestId>       获取某个请求的 response body
  trace stop                   停止录制（数据保留）
  trace status                 查看录制状态
  daemon [start|status|stop|shutdown]  管理 daemon
  daemon --foreground|run [daemon opts] 前台运行 daemon（沙箱/Job Object/进程管理器）

配置：
  config [list]                查看本机配置（更新检查间隔、语言等）
  config get <update-interval|lang>     查看指定配置项
  config set update-interval <duration> 设置更新检查间隔（30m/6h/1d，范围 1m~30d）
  config set lang <en|zh-CN>   设置 CLI 显示语言（en 或 zh-CN；BB_BROWSER_LANG 优先）
  config unset <update-interval|lang>   恢复默认配置

选项：
  --json               以 JSON 格式输出
  --port <n>           指定 Chrome CDP 端口
  --cdp-host <host>    指定 Chrome CDP host（默认 127.0.0.1；WSL2 连 Windows 侧 Chrome）
  --openclaw           优先复用 OpenClaw 浏览器实例
  --jq <expr>          对 adapter JSON 结果应用 jq 过滤（仅 site 命令支持）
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
  --wait-for <js>      press/screenshot/snap/open/click 轮询布尔表达式（异步内容就绪等）
  --timeout <ms>       --wait-for/--wait-network-idle 超时（默认 5000），或 eval 单条执行超时（默认 30000；上限 2147483647）
  --full               screenshot 截取整页
  --wait-network-idle  screenshot/snap/open/click 等待网络空闲（连续 500ms 无在途请求）
  --help, -h           显示帮助（bb-browser <command> --help 查看单命令选项）
  --version, -v        显示版本号
  --no-auto-update     禁用后台自动更新（也可设 BB_BROWSER_NO_AUTO_UPDATE=1）
`.trim(),
};

const GUIDE_TEXT_CATALOG: Record<Locale, string> = {
  en: `How to turn any website into a bb-browser site adapter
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
   Full guide: https://github.com/ID-VerNe/bb-sites/blob/main/SKILL.md`,
  "zh-CN": `如何把任意网站封装成 bb-browser site adapter
=======================================================

1. 分析接口（抓包定位 API）
   bb-browser network clear --tab <tabId>
   bb-browser reload --tab <tabId>
   bb-browser network requests --filter "api" --with-body --json --tab <tabId>

2. 验证页面内直接 fetch 是否可用（Tier 1）
   bb-browser eval "fetch('/api/endpoint',{credentials:'include'}).then(r=>r.json())" --tab <tabId>

3. 编写 adapter（每个操作对应一个 JS 文件）

4. 本地测试
   保存到 ~/.bb-browser/sites/platform/command.js（私有目录，优先于社区库）
   bb-browser site platform/command "test query" --json

5. 贡献社区
   完整指南：https://github.com/ID-VerNe/bb-sites/blob/main/SKILL.md`,
};

export function getHelpText(locale: Locale = getCliLocale()): string {
  return HELP_TEXT_CATALOG[locale];
}

export function getGuideText(locale: Locale = getCliLocale()): string {
  return GUIDE_TEXT_CATALOG[locale];
}

interface CliIndexMessages {
  errorPrefix: string;
  usagePrefix: string;
  jqUnsupported: (command: string) => string;
  jqUsage: string;
  missingTab: string;
  missingTabOrDomain: string;
  missingUrl: string;
  openUsage: string;
  gotoUsage: string;
  missingRef: string;
  clickUsage: string;
  fillUsage: string;
  typeUsage: string;
  selectUsage: string;
  missingRefOrSelector: string;
  missingUploadFiles: string;
  uploadUsage: string;
  missingDownloadArgs: string;
  downloadUsage: string;
  evalUsage: string;
  getUsage: string;
  unknownAttribute: (attr: string) => string;
  supportedAttributes: string;
  pressUsage: string;
  scrollUsage: string;
  frameUsageLine1: string;
  frameUsageLine2: string;
  dialogUsage: string;
  sourceUsage: string;
  traceUsage: string;
  ghAuthRequired: string;
  starredRepo: (repo: string) => string;
  alreadyStarredOrFailed: (repo: string) => string;
  starThanks: string;
  unknownCommand: (cmd: string) => string;
  runHelpHint: string;
}

const CLI_INDEX_MESSAGES: Record<Locale, CliIndexMessages> = {
  en: {
    errorPrefix: "Error: ",
    usagePrefix: "Usage: ",
    jqUnsupported: (cmd) => `--jq is only supported on the site command (got: ${cmd})`,
    jqUsage: "Usage: bb-browser site <adapter> [args] --jq <expr>",
    missingTab: "Missing --tab. Run 'bb-browser tab list' to see open tabs.",
    missingTabOrDomain: "Missing --tab or --domain. Run 'bb-browser tab list' to see open tabs.",
    missingUrl: "Error: missing URL argument",
    openUsage: "Usage: bb-browser open <url> [--tab current|<tabId>]",
    gotoUsage: "Usage: bb-browser goto <url> --tab <tabId>",
    missingRef: "Error: missing ref argument",
    clickUsage: "Usage: bb-browser click <ref> --tab <tabId>",
    fillUsage: "Usage: bb-browser fill <ref> <text> --tab <tabId>",
    typeUsage: "Usage: bb-browser type <ref> <text> --tab <tabId>",
    selectUsage: "Usage: bb-browser select <ref> <value> --tab <tabId>",
    missingRefOrSelector: "Error: missing ref or selector argument",
    missingUploadFiles: "Error: missing file paths to upload",
    uploadUsage: "Usage: bb-browser upload <ref|selector> <file-paths...> [--nth <index>] --tab <tabId>",
    missingDownloadArgs: "Error: missing image URL/ref or output path",
    downloadUsage: "Usage: bb-browser download <url|ref> <path> --tab <tabId>",
    evalUsage: "Usage: bb-browser eval <script> [--tab <tabId>] [--domain <domain>] [--args <json>] [--timeout <ms>] [--scoped]",
    getUsage: "Usage: bb-browser get <text|url|title|value|html> [ref] --tab <tabId>",
    unknownAttribute: (attr) => `Error: unknown attribute "${attr}"`,
    supportedAttributes: "Supported attributes: text, url, title, value, html",
    pressUsage: "Usage: bb-browser press <key> --tab <tabId>",
    scrollUsage: "Usage: bb-browser scroll <up|down|left|right> [pixels] --tab <tabId>",
    frameUsageLine1: "Usage: bb-browser frame <selector> --tab <tabId>",
    frameUsageLine2: "       bb-browser frame main --tab <tabId>",
    dialogUsage: "Usage: bb-browser dialog <accept|dismiss> [text] --tab <tabId>",
    sourceUsage: "Usage: bb-browser source grep <pattern> --tab <tabId>",
    traceUsage: "Usage: bb-browser trace <start|stop|status|events|body> [--tab <tabId>]",
    ghAuthRequired: "Please install and authenticate GitHub CLI first: https://cli.github.com",
    starredRepo: (repo) => `Starred ${repo}`,
    alreadyStarredOrFailed: (repo) => `Already starred or failed: ${repo}`,
    starThanks: "\nThanks for your support!",
    unknownCommand: (cmd) => `Error: unknown command "${cmd}"`,
    runHelpHint: "Run bb-browser --help to see available commands",
  },
  "zh-CN": {
    errorPrefix: "错误：",
    usagePrefix: "用法：",
    jqUnsupported: (cmd) => `--jq 仅支持 site 命令（当前命令: ${cmd}）`,
    jqUsage: "用法：bb-browser site <adapter> [args] --jq <expr>",
    missingTab: "缺少 --tab 参数。请运行 'bb-browser tab list' 查看已打开的标签页。",
    missingTabOrDomain: "缺少 --tab 或 --domain 参数。请运行 'bb-browser tab list' 查看已打开的标签页。",
    missingUrl: "错误：缺少 URL 参数",
    openUsage: "用法：bb-browser open <url> [--tab current|<tabId>]",
    gotoUsage: "用法：bb-browser goto <url> --tab <tabId>",
    missingRef: "错误：缺少 ref 参数",
    clickUsage: "用法：bb-browser click <ref> --tab <tabId>",
    fillUsage: "用法：bb-browser fill <ref> <text> --tab <tabId>",
    typeUsage: "用法：bb-browser type <ref> <text> --tab <tabId>",
    selectUsage: "用法：bb-browser select <ref> <value> --tab <tabId>",
    missingRefOrSelector: "错误：缺少 ref 或 selector 参数",
    missingUploadFiles: "错误：缺少待上传的文件路径",
    uploadUsage: "用法：bb-browser upload <ref|selector> <file-paths...> [--nth <index>] --tab <tabId>",
    missingDownloadArgs: "错误：缺少图片 URL/ref 或输出路径",
    downloadUsage: "用法：bb-browser download <url|ref> <path> --tab <tabId>",
    evalUsage: "用法：bb-browser eval <script> [--tab <tabId>] [--domain <domain>] [--args <json>] [--timeout <ms>] [--scoped]",
    getUsage: "用法：bb-browser get <text|url|title|value|html> [ref] --tab <tabId>",
    unknownAttribute: (attr) => `错误：未知属性 "${attr}"`,
    supportedAttributes: "支持的属性：text, url, title, value, html",
    pressUsage: "用法：bb-browser press <key> --tab <tabId>",
    scrollUsage: "用法：bb-browser scroll <up|down|left|right> [pixels] --tab <tabId>",
    frameUsageLine1: "用法：bb-browser frame <selector> --tab <tabId>",
    frameUsageLine2: "      bb-browser frame main --tab <tabId>",
    dialogUsage: "用法：bb-browser dialog <accept|dismiss> [text] --tab <tabId>",
    sourceUsage: "用法：bb-browser source grep <pattern> --tab <tabId>",
    traceUsage: "用法：bb-browser trace <start|stop|status|events|body> [--tab <tabId>]",
    ghAuthRequired: "需要先安装并登录 GitHub CLI: https://cli.github.com",
    starredRepo: (repo) => `已点 Star：${repo}`,
    alreadyStarredOrFailed: (repo) => `已点过 Star 或失败：${repo}`,
    starThanks: "\n感谢支持！",
    unknownCommand: (cmd) => `错误：未知命令 "${cmd}"`,
    runHelpHint: "运行 bb-browser --help 查看可用命令",
  },
};

/**
 * A validation failure that has already printed its own message. It unwinds
 * to main() without a hard process exit so a pending background refresh can
 * still finish; main() turns it into exit code 1.
 */
class CliExitError extends Error {}

async function main(): Promise<void> {
  const locale = getCliLocale();
  const msg = CLI_INDEX_MESSAGES[locale];

  let parsed: ParsedArgs;
  try {
    parsed = parseArgs(process.argv);
  } catch (error) {
    // Invalid flag values (e.g. `--full=maybe`) surface as a clean CLI error.
    // Parsing failed before `parsed` exists; fall back to scanning raw argv for
    // an explicit `--json` / `--jq` intent.
    const message = error instanceof Error ? error.message : String(error);
    if (argvWantsJson(process.argv)) {
      console.log(renderCliErrorJson(message));
    } else {
      console.error(`${msg.errorPrefix}${message}`);
    }
    process.exitCode = 1;
    return;
  }

  // Detached background workers spawned by checkForUpdate()/maybeAutoUpdate().
  // Must run before version/help handling and must not trigger another check.
  if (parsed.command === UPDATE_CHECK_COMMAND) {
    await runUpdateCheckWorker();
    return;
  }
  if (parsed.command === AUTO_UPDATE_COMMAND) {
    process.exitCode = (await runAutoUpdateWorker({
      version: parsed.args[0] ?? "",
      npmPrefix: parsed.args[1] ?? "",
    }))
      ? 0
      : 1;
    return;
  }

  setJqExpression(parsed.flags.jq);
  setProtocolWarningSuppressed(parsed.flags.json);

  // Global --tab / --since come from the parser so `--tab=<id>`, `--since=<seq>`
  // and duplicate flags (last wins) behave consistently (#158).
  const globalTabId = parsed.flags.tab || undefined;
  const globalSince = parsed.flags.since || undefined;

  if (parsed.flags.version) {
    console.log(VERSION);
    return;
  }

  if (!parsed.command) {
    console.log(getHelpText(locale));
    return;
  }

  if (parsed.flags.help) {
    console.log(getCommandHelp(parsed.command, locale) ?? getHelpText(locale));
    return;
  }

  // Behind the configured update interval (6h default, #199), background
  // refresh and TTY/--json output gates (#38). npm-global installs self-update
  // in a detached worker; --json output stays clean and the foreground command
  // never waits for npm.
  const autoUpdateAllowed =
    !parsed.flags.noAutoUpdate && !isAutoUpdateDisabled();
  checkForUpdate({
    currentVersion: VERSION,
    intervalMs: resolveUpdateInterval().ms,
    ...updateCheckFlags(parsed.flags, process.stderr.isTTY),
    ...(autoUpdateAllowed
      ? {
          onNewer: (latest: string) =>
            maybeAutoUpdate({ currentVersion: VERSION, latest }),
        }
      : {}),
  });

  try {
    // `--jq` 目前只作用于 site adapter 结果；其它命令带 `--jq` 明确报错，
    // 不再静默忽略（#160 §3）。
    if (parsed.flags.jq && !isJqSupportedCommand(parsed.command)) {
      throw new CliUsageError(
        msg.jqUnsupported(parsed.command),
        msg.jqUsage,
      );
    }

    // Enforce --tab for commands that require it
    if (TAB_REQUIRED_COMMANDS.has(parsed.command) && !globalTabId) {
      throw new CliUsageError(msg.missingTab);
    }

    switch (parsed.command) {
      case "open": {
        const url = parsed.args[0];
        if (!url) {
          throw new CliUsageError(msg.missingUrl, msg.openUsage);
        }
        const tab = parsed.flags.tab;
        const timeoutMs = parsed.flags.timeoutRaw === undefined
          ? undefined
          : parseTimeoutMs(parsed.flags.timeoutRaw);
        await openCommand(url, {
          json: parsed.flags.json,
          tab,
          waitFor: parsed.flags.waitFor,
          waitNetworkIdle: parsed.flags.waitNetworkIdle,
          timeoutMs,
        });
        break;
      }

      case "goto": {
        const gotoUrl = parsed.args[0];
        if (!gotoUrl) {
          throw new CliUsageError(msg.gotoUsage);
        }
        await gotoCommand(gotoUrl, { json: parsed.flags.json, tabId: globalTabId });
        break;
      }

      case "snap": {
        const timeoutMs = parsed.flags.timeoutRaw === undefined
          ? undefined
          : parseTimeoutMs(parsed.flags.timeoutRaw);
        await snapshotCommand({
          json: parsed.flags.json,
          interactive: parsed.flags.interactive,
          compact: parsed.flags.compact,
          maxDepth: parsed.flags.depth,
          selector: parsed.flags.selector,
          tabId: globalTabId,
          waitFor: parsed.flags.waitFor,
          waitNetworkIdle: parsed.flags.waitNetworkIdle,
          timeoutMs,
        });
        break;
      }

      case "click": {
        const ref = parsed.args[0];
        if (!ref) {
          throw new CliUsageError(msg.missingRef, msg.clickUsage);
        }
        const timeoutMs = parsed.flags.timeoutRaw === undefined
          ? undefined
          : parseTimeoutMs(parsed.flags.timeoutRaw);
        await clickCommand(ref, {
          json: parsed.flags.json,
          tabId: globalTabId,
          waitFor: parsed.flags.waitFor,
          waitNetworkIdle: parsed.flags.waitNetworkIdle,
          timeoutMs,
        });
        break;
      }

      case "hover": {
        const ref = parsed.args[0];
        if (!ref) {
          throw new CliUsageError(msg.missingRef);
        }
        await hoverCommand(ref, { json: parsed.flags.json, tabId: globalTabId });
        break;
      }

      case "check": {
        const ref = parsed.args[0];
        if (!ref) {
          throw new CliUsageError(msg.missingRef);
        }
        await checkCommand(ref, { json: parsed.flags.json, tabId: globalTabId });
        break;
      }

      case "uncheck": {
        const ref = parsed.args[0];
        if (!ref) {
          throw new CliUsageError(msg.missingRef);
        }
        await uncheckCommand(ref, { json: parsed.flags.json, tabId: globalTabId });
        break;
      }

      case "fill": {
        const ref = parsed.args[0];
        const text = parsed.args[1];
        if (!ref || text === undefined) {
          throw new CliUsageError(msg.fillUsage);
        }
        await fillCommand(ref, text, { json: parsed.flags.json, tabId: globalTabId });
        break;
      }

      case "type": {
        const ref = parsed.args[0];
        const text = parsed.args[1];
        if (!ref || text === undefined) {
          throw new CliUsageError(msg.typeUsage);
        }
        await typeCommand(ref, text, { json: parsed.flags.json, tabId: globalTabId });
        break;
      }

      case "select": {
        const ref = parsed.args[0];
        const value = parsed.args[1];
        if (!ref || value === undefined) {
          throw new CliUsageError(msg.selectUsage);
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
          throw new CliUsageError(msg.missingRefOrSelector, msg.uploadUsage);
        }
        if (filePaths.length === 0) {
          throw new CliUsageError(msg.missingUploadFiles, msg.uploadUsage);
        }
        await uploadCommand(target, filePaths, {
          json: parsed.flags.json,
          tabId: globalTabId,
          selector: parsed.flags.selector,
          nth: parsed.flags.nth,
        });
        break;
      }

      case "download": {
        const source = parsed.args[0];
        const outputPath = parsed.args[1];
        if (!source || !outputPath) {
          throw new CliUsageError(msg.missingDownloadArgs, msg.downloadUsage);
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
          throw new CliUsageError(msg.evalUsage);
        }
        // Strict parse + range check before evalCommand() can ensure the daemon
        // or touch the browser (#183), same rule as press/screenshot (#42).
        const timeoutMs = parsed.flags.timeoutRaw === undefined
          ? undefined
          : parseTimeoutMs(parsed.flags.timeoutRaw);
        if (!globalTabId && !parsed.flags.domain) {
          throw new CliUsageError(msg.missingTabOrDomain);
        }
        await evalCommand(script, {
          json: parsed.flags.json,
          tabId: globalTabId,
          domain: parsed.flags.domain,
          args: parsed.flags.args,
          timeoutMs,
          scoped: parsed.flags.scoped,
        });
        break;
      }

      case "get": {
        const attribute = parsed.args[0] as GetAttribute | undefined;
        if (!attribute) {
          throw new CliUsageError(msg.getUsage);
        }
        if (!["text", "url", "title", "value", "html"].includes(attribute)) {
          throw new CliUsageError(msg.unknownAttribute(attribute), msg.supportedAttributes);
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
          throw new CliUsageError(msg.pressUsage);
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
          throw new CliUsageError(msg.scrollUsage);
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
          throw new CliUsageError(msg.frameUsageLine1, msg.frameUsageLine2);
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
          throw new CliUsageError(msg.dialogUsage);
        }
        const promptText = parsed.args[1];
        await dialogCommand(subCommand, promptText, { json: parsed.flags.json, tabId: globalTabId });
        break;
      }

      case "network": {
        const subCommand = parsed.args[0] || "requests";
        const urlOrFilter = parsed.args[1];
        const abort = parsed.flags.abort === true;
        const withBody = parsed.flags.withBody === true;
        const body = parsed.flags.body;
        const method = parsed.flags.method;
        const statusFilter = parsed.flags.status;
        const excludeStatic = parsed.flags.excludeStatic === true;
        await networkCommand(subCommand, urlOrFilter, { json: parsed.flags.json, abort, body, withBody, tabId: globalTabId, since: globalSince, method, status: statusFilter, excludeStatic });
        break;
      }

      case "console": {
        const clear = parsed.flags.clear === true;
        await consoleCommand({ json: parsed.flags.json, clear, tabId: globalTabId, since: globalSince });
        break;
      }

      case "errors": {
        const clear = parsed.flags.clear === true;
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
          throw new CliUsageError(msg.sourceUsage);
        }
        await sourceCmd(srcSubCmd, srcPattern, { json: parsed.flags.json, tabId: globalTabId });
        break;
      }

      case "trace": {
        const subCmd = parsed.args[0] as 'start' | 'stop' | 'status' | 'events' | 'body' | undefined;
        if (!subCmd || !['start', 'stop', 'status', 'events', 'body'].includes(subCmd)) {
          throw new CliUsageError(msg.traceUsage);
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

      case "config": {
        configCommand(parsed.args, { json: parsed.flags.json });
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
          console.error(msg.ghAuthRequired);
          process.exitCode = 1; return;
        }
        const repos = ["ID-VerNe/bb-browser", "ID-VerNe/bb-sites"];
        for (const repo of repos) {
          try {
            execSync(`gh api user/starred/${repo} -X PUT`, { stdio: "pipe" });
            console.log(msg.starredRepo(repo));
          } catch {
            console.log(msg.alreadyStarredOrFailed(repo));
          }
        }
        console.log(msg.starThanks);
        break;
      }

      case "guide": {
        console.log(getGuideText(locale));
        break;
      }

      default: {
        throw new CliUsageError(msg.unknownCommand(parsed.command), msg.runHelpHint);
      }
    }
  } catch (error) {
    if (error instanceof CliExitError) {
      process.exitCode = 1;
      return;
    }
    if (error instanceof CliUsageError) {
      process.exitCode = reportCliUsageError(error, parsed.flags.json);
      return;
    }

    // Generic command failure. Errors carrying tab context (e.g. open's
    // post-navigation wait timeout, #208) render extra machine-readable
    // fields / a text `tab:` line; other errors keep the historical output.
    process.exitCode = reportCommandFailure(error, parsed.flags.json);
    return;
  }
}

main().then(() => {
  if (process.exitCode === undefined) process.exitCode = 0;
});
