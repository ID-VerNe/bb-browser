/**
 * Per-command help for `bb-browser <command> --help`.
 *
 * The global HELP_TEXT stays the overview; this module answers what one
 * command accepts so `screenshot --help` (and friends) no longer dumps the
 * whole CLI manual (#145).
 */

import { normalizeCommand } from "./command-alias.js";
import { getCliLocale, type Locale } from "./i18n.js";

type HelpLine = [flag: string, description: string];

export interface CommandHelpEntry {
  usage: string[];
  summary: string;
  args?: HelpLine[];
  options?: HelpLine[];
  /** Optional free-form notes rendered after options (e.g. timeout semantics). */
  notes?: string[];
}

interface HelpLabels {
  usage: string;
  args: string;
  options: string;
  notes: string;
  commonOptions: string;
  commonOptionLines: HelpLine[];
}

const HELP_LABELS: Record<Locale, HelpLabels> = {
  en: {
    usage: "Usage",
    args: "Arguments",
    options: "Options",
    notes: "Notes",
    commonOptions: "Global Options",
    commonOptionLines: [["--json", "Output in JSON format"]],
  },
  "zh-CN": {
    usage: "用法",
    args: "参数",
    options: "选项",
    notes: "说明",
    commonOptions: "通用选项",
    commonOptionLines: [["--json", "以 JSON 格式输出"]],
  },
};

const TAB_OPTION_ZH: HelpLine = ["--tab <tabId>", "标签页短 ID（open 输出，必需）"];
const WAIT_FOR_OPTION_ZH: HelpLine = ["--wait-for <js>", "等待布尔 JS 表达式为真（导航/渲染完成）"];
const WAIT_NETWORK_IDLE_OPTION_ZH: HelpLine = ["--wait-network-idle", "等待连续 500ms 无在途网络请求"];
const WAIT_TIMEOUT_OPTION_ZH: HelpLine = ["--timeout <ms>", "等待总超时，默认 5000，最大 2147483647"];

const TAB_OPTION_EN: HelpLine = ["--tab <tabId>", "Short tab ID printed by open (required)"];
const WAIT_FOR_OPTION_EN: HelpLine = ["--wait-for <js>", "Wait until boolean JS expression is truthy (navigation/render ready)"];
const WAIT_NETWORK_IDLE_OPTION_EN: HelpLine = ["--wait-network-idle", "Wait for 500ms with no in-flight network requests"];
const WAIT_TIMEOUT_OPTION_EN: HelpLine = ["--timeout <ms>", "Total wait timeout in ms (default 5000, max 2147483647)"];

const COMMAND_HELP_ZH: Record<string, CommandHelpEntry> = {
  open: {
    usage: ["bb-browser open <url> [--tab <tabId>] [--wait-for <js>] [--wait-network-idle] [--timeout <ms>]"],
    summary: "打开 URL。省略 --tab 时新建标签页；输出 tab 短 ID 供后续命令使用。",
    args: [["url", "要打开的 URL（http/https/about:blank 等）"]],
    options: [
      ["--tab <tabId>", "在已有标签页中打开（不新建）"],
      WAIT_FOR_OPTION_ZH,
      WAIT_NETWORK_IDLE_OPTION_ZH,
      WAIT_TIMEOUT_OPTION_ZH,
    ],
    notes: [
      "等待超时只表示页面条件未在时限内满足：新标签页已创建并保留，不会自动关闭。",
      "错误输出会带上该标签页 ID：--json 的 error.tab（及不同的完整 target id 时的 error.tabId），文本模式的 tab: <id>。",
      "可带该 ID 继续等待/检查，或用 bb-browser close --tab <id> 关闭。",
    ],
  },
  goto: {
    usage: ["bb-browser goto <url> --tab <tabId>"],
    summary: "在当前标签页导航到新 URL，保留标签页上下文。",
    args: [["url", "目标 URL"]],
    options: [TAB_OPTION_ZH],
  },
  snap: {
    usage: ["bb-browser snap [options] --tab <tabId>"],
    summary: "获取页面可访问性树快照，返回可交互元素的 ref（别名：snapshot）。",
    options: [
      ["-i, --interactive", "只输出可交互元素"],
      ["-c, --compact", "移除空结构节点"],
      ["-d, --depth <n>", "限制树深度"],
      ["-s, --selector <sel>", "限定 CSS 选择器范围"],
      WAIT_FOR_OPTION_ZH,
      WAIT_NETWORK_IDLE_OPTION_ZH,
      WAIT_TIMEOUT_OPTION_ZH,
      TAB_OPTION_ZH,
    ],
  },
  click: {
    usage: ["bb-browser click <ref> --tab <tabId> [--wait-for <js>] [--wait-network-idle] [--timeout <ms>]"],
    summary: "点击快照 ref 对应的元素；点击触发导航时可等待新文档渲染完成。",
    args: [["ref", "快照中的元素 ref（如 @3）"]],
    options: [
      WAIT_FOR_OPTION_ZH,
      WAIT_NETWORK_IDLE_OPTION_ZH,
      WAIT_TIMEOUT_OPTION_ZH,
      TAB_OPTION_ZH,
    ],
  },
  hover: {
    usage: ["bb-browser hover <ref> --tab <tabId>"],
    summary: "悬停在快照 ref 对应的元素上。",
    args: [["ref", "快照中的元素 ref"]],
    options: [TAB_OPTION_ZH],
  },
  fill: {
    usage: ["bb-browser fill <ref> <text> --tab <tabId>"],
    summary: "清空输入框并填入新文本。",
    args: [
      ["ref", "快照中的元素 ref"],
      ["text", "要填入的文本"],
    ],
    options: [TAB_OPTION_ZH],
  },
  type: {
    usage: ["bb-browser type <ref> <text> --tab <tabId>"],
    summary: "向输入框逐字符输入文本（不清空已有内容）。",
    args: [
      ["ref", "快照中的元素 ref"],
      ["text", "要输入的文本"],
    ],
    options: [TAB_OPTION_ZH],
  },
  check: {
    usage: ["bb-browser check <ref> --tab <tabId>"],
    summary: "勾选复选框。",
    args: [["ref", "快照中的元素 ref"]],
    options: [TAB_OPTION_ZH],
  },
  uncheck: {
    usage: ["bb-browser uncheck <ref> --tab <tabId>"],
    summary: "取消勾选复选框。",
    args: [["ref", "快照中的元素 ref"]],
    options: [TAB_OPTION_ZH],
  },
  select: {
    usage: ["bb-browser select <ref> <value> --tab <tabId>"],
    summary: "在原生下拉框中选择指定值。",
    args: [
      ["ref", "快照中的元素 ref"],
      ["value", "选项值"],
    ],
    options: [TAB_OPTION_ZH],
  },
  upload: {
    usage: ["bb-browser upload <ref|selector> <files...> [--nth <index>] --tab <tabId>"],
    summary: "向文件输入框上传本地文件。",
    args: [
      ["ref|selector", "目标元素 ref，或配合 -s 使用的 CSS 选择器"],
      ["files...", "一个或多个本地文件路径"],
    ],
    options: [
      ["-s, --selector <sel>", "用 CSS 选择器定位文件输入框（匹配多个时默认第 0 个并警告）"],
      ["--nth <index>", "选择器命中多个元素时选择第几个（0 起始，默认 0）"],
      TAB_OPTION_ZH,
    ],
  },
  download: {
    usage: ["bb-browser download <url|ref> <path> --tab <tabId>"],
    summary: "下载页面图片到本地（支持图片 URL 或快照 ref）。",
    args: [
      ["url|ref", "图片 URL 或快照中的元素 ref"],
      ["path", "输出文件路径"],
    ],
    options: [TAB_OPTION_ZH],
  },
  eval: {
    usage: ['bb-browser eval "<js>" [--tab <tabId> | --domain <host>] [--args <json>] [--timeout <ms>] [--scoped]'],
    summary: "在页面上下文执行 JavaScript（支持 await Promise）。默认共享当前 tab 的页面顶层作用域，顶层 const/let/class 会持久保留，重复声明报 SyntaxError；可用 IIFE 包裹或加 --scoped 隔离。",
    args: [["script", "要执行的 JavaScript 源码"]],
    options: [
      ["--tab <tabId>", "标签页短 ID（与 --domain 二选一）"],
      ["--domain <host>", "按域名自动路由到匹配的标签页（或新建）"],
      ["--args <json>", "作为 IIFE 第一个参数传入的 JSON"],
      ["--timeout <ms>", "单条 eval 的执行超时（毫秒），默认 30000；可用 BB_BROWSER_TIMEOUT 修改默认值"],
      ["--scoped", "在独立函数作用域内执行：顶层 const/let/class/var 不持久保留到页面，可重复声明同名变量（默认共享页面顶层作用域）"],
    ],
  },
  get: {
    usage: ["bb-browser get <text|url|title|value|html> [ref] --tab <tabId>"],
    summary: "获取元素文本/属性或页面级信息（url、title）。",
    args: [
      ["attribute", "text | url | title | value | html"],
      ["ref", "元素 ref（url/title 可省略）"],
    ],
    options: [TAB_OPTION_ZH],
  },
  screenshot: {
    usage: ["bb-browser screenshot [path] [options] --tab <tabId>"],
    summary: "截取当前页面并保存为 PNG。",
    args: [["path", "输出文件路径（默认写入系统临时目录）"]],
    options: [
      ["--full", "截取整页（包含视口外内容）"],
      ["--wait-for <js>", "截图前轮询布尔 JS 表达式，直到为真"],
      ["--wait-network-idle", "截图前等待网络空闲（连续 500ms 无在途请求）"],
      ["--timeout <ms>", "--wait-for / --wait-network-idle 的总超时，默认 5000，最大 2147483647"],
      TAB_OPTION_ZH,
    ],
  },
  press: {
    usage: ["bb-browser press <key> [options] --tab <tabId>"],
    summary: "向页面发送按键或组合键（如 Enter、Control+a、Ctrl+V、Meta+V、Shift+Tab）。",
    args: [
      [
        "key",
        "按键或组合键；修饰键支持 Control/Ctrl、Meta/Cmd/Command、Alt/Option、Shift，大小写不敏感。Ctrl/Cmd+V 是合成按键，不保证触发浏览器原生粘贴，且不会输入字面 V；可靠赋值用 fill 或文档中的 native setter 方案。",
      ],
    ],
    options: [
      ["--wait-for <js>", "发送按键前轮询布尔 JS 表达式，直到为真"],
      ["--timeout <ms>", "--wait-for 的超时，默认 5000，最大 2147483647"],
      TAB_OPTION_ZH,
    ],
  },
  scroll: {
    usage: ["bb-browser scroll <up|down|left|right> [pixels] --tab <tabId>"],
    summary: "滚动页面或可滚动容器。",
    args: [
      ["direction", "滚动方向：up | down | left | right"],
      ["pixels", "滚动像素数（可选）"],
    ],
    options: [TAB_OPTION_ZH],
  },
  back: {
    usage: ["bb-browser back --tab <tabId>"],
    summary: "浏览器后退。",
    options: [TAB_OPTION_ZH],
  },
  forward: {
    usage: ["bb-browser forward --tab <tabId>"],
    summary: "浏览器前进。",
    options: [TAB_OPTION_ZH],
  },
  reload: {
    usage: ["bb-browser reload --tab <tabId>"],
    summary: "刷新当前标签页。",
    options: [TAB_OPTION_ZH],
  },
  close: {
    usage: ["bb-browser close --tab <tabId>"],
    summary: "关闭当前标签页。",
    options: [TAB_OPTION_ZH],
  },
  tab: {
    usage: [
      "bb-browser tab [list]",
      "bb-browser tab new [url]",
      "bb-browser tab select <ref>",
    ],
    summary: "列出、新建或切换标签页；ref 可为短 ID、targetId 或索引。",
  },
  status: {
    usage: ["bb-browser status"],
    summary: "查看受管浏览器与 daemon 状态。",
  },
  frame: {
    usage: ["bb-browser frame <selector> --tab <tabId>", "bb-browser frame main --tab <tabId>"],
    summary: "切换到匹配的 iframe；frame main 回到主 frame。",
    args: [["selector", "iframe 的 CSS 选择器，或 main"]],
    options: [TAB_OPTION_ZH],
  },
  dialog: {
    usage: ["bb-browser dialog <accept|dismiss> [text] --tab <tabId>"],
    summary: "先 arm 再触发：处理下一个（或当前待处理的）原生对话框。",
    args: [
      ["accept|dismiss", "接受或取消对话框"],
      ["text", "prompt 对话框的输入文本（可选，仅 accept）"],
    ],
    options: [TAB_OPTION_ZH],
  },
  network: {
    usage: [
      "bb-browser network requests [filter] [options] --tab <tabId>",
      "bb-browser network route <pattern> [--abort | --body <json> [--status <n>]] --tab <tabId>",
      "bb-browser network unroute [pattern] --tab <tabId>",
      "bb-browser network clear --tab <tabId>",
    ],
    summary: "查看、拦截或清空当前标签页的网络请求。",
    options: [
      ["--with-body", "requests：附带请求/响应 body（文本模式只预览前 200 字符，完整内容用 --json）"],
      ["--exclude-static", "requests：排除静态资源"],
      ["--method <method>", "requests：按 HTTP 方法过滤"],
      ["--status <code|4xx|5xx>", "requests 按状态码过滤；route 设置 mock 状态码"],
      ["--abort", "route：直接阻断匹配的请求"],
      ["--body <json>", "route：用指定 JSON 作为响应 body"],
      ["--since <seq>", "requests：从指定 seq 起增量查询"],
      ["--filter <str>", "requests：按 URL/文字过滤"],
      ["--limit <n>", "requests：限制返回条数"],
      TAB_OPTION_ZH,
    ],
  },
  console: {
    usage: ["bb-browser console [--clear] [--since <seq>] --tab <tabId>"],
    summary: "查看或清空页面控制台消息。",
    options: [
      ["--clear", "清空控制台记录"],
      ["--since <seq>", "从指定 seq 起增量查询"],
      TAB_OPTION_ZH,
    ],
  },
  errors: {
    usage: ["bb-browser errors [--clear] [--since <seq>] --tab <tabId>"],
    summary: "查看或清空页面 JS 错误。",
    options: [
      ["--clear", "清空错误记录"],
      ["--since <seq>", "从指定 seq 起增量查询"],
      TAB_OPTION_ZH,
    ],
  },
  cookies: {
    usage: ["bb-browser cookies [--filter <str>] --tab <tabId>"],
    summary: "查看当前页面可访问的 cookies。",
    options: [
      ["--filter <str>", "按名称/值/域名过滤"],
      TAB_OPTION_ZH,
    ],
  },
  source: {
    usage: ["bb-browser source grep <pattern> --tab <tabId>"],
    summary: "搜索已加载的 JS 源码。",
    args: [
      ["grep", "子命令"],
      ["pattern", "要搜索的文本/正则"],
    ],
    options: [TAB_OPTION_ZH],
  },
  trace: {
    usage: [
      "bb-browser trace start [--tab <tabId>]",
      "bb-browser trace events [--since <seq>] [--type <t>] [--filter <str>] [--limit <n>] [--exclude-static] [--tab <tabId>]",
      "bb-browser trace body <requestId> [--tab <tabId>]",
      "bb-browser trace stop",
      "bb-browser trace status",
    ],
    summary: "录制并查询操作 + 网络的统一时间线（--tab 可选）。",
    options: [
      ["--since <seq>", "events：从指定 seq 起查询"],
      ["--type <t>", "events：过滤事件类型（action/request/response/navigation）"],
      ["--filter <str>", "events：URL 或文字过滤"],
      ["--limit <n>", "events：限制返回条数"],
      ["--exclude-static", "events：排除静态资源"],
      ["--request-id <id>", "body：请求 ID"],
    ],
  },
  site: {
    usage: [
      "bb-browser site list",
      "bb-browser site search <query>",
      "bb-browser site info <name>",
      "bb-browser site recommend",
      "bb-browser site update",
      "bb-browser site <name> [args...]",
      "bb-browser site run <name> [args...]",
    ],
    summary: "管理并运行网站 adapter（社区库 + ~/.bb-browser/sites 本地覆盖）。",
    options: [
      ["--jq <expr>", "对 adapter JSON 结果应用 jq 过滤（仅 site 命令支持）"],
    ],
  },
  daemon: {
    usage: [
      "bb-browser daemon start",
      "bb-browser daemon status",
      "bb-browser daemon stop | shutdown",
      "bb-browser daemon --foreground [daemon options]",
      "bb-browser daemon run [daemon options]",
    ],
    summary:
      "管理后台 daemon。--foreground / run 在当前终端前台运行（日志直接输出），" +
      "适用于会清理后台子进程的沙箱 / Windows Job Object，或交给进程管理器托管。",
    options: [
      ["--foreground", "前台运行 daemon（等同 daemon run）"],
      ["-p, --port <port>", "HTTP 端口（透传 daemon，默认 19824）"],
      ["--host <host>", "HTTP 监听地址（透传 daemon）"],
      ["--cdp-port <port>", "Chrome CDP 端口（透传 daemon）"],
      ["--cdp-host <host>", "Chrome CDP host（透传 daemon）"],
      ["--cdp-ws-url <url>", "Browser-level CDP WebSocket URL"],
      ["--no-chrome", "不自动管理 Chrome"],
      ["--token <token>", "Bearer 认证 token（透传 daemon）"],
      ["--hub <url>", "启用 Hub 模式（透传 daemon）"],
      ["--hub-token <token>", "Hub 认证 token（透传 daemon）"],
    ],
  },
  config: {
    usage: [
      "bb-browser config [list]",
      "bb-browser config get <update-interval|lang>",
      "bb-browser config set update-interval <duration>",
      "bb-browser config set lang <en|zh-CN>",
      "bb-browser config unset <update-interval|lang>",
    ],
    summary:
      "查看/修改本机 CLI 配置（~/.bb-browser/config.json）。当前配置项：update-interval" +
      "（npm registry 更新检查间隔，默认 6h，格式 <正整数><m|h|d>，范围 1m ~ 30d；BB_BROWSER_UPDATE_INTERVAL 优先）" +
      "与 lang（CLI 显示语言，en 或 zh-CN；BB_BROWSER_LANG 优先）。",
    args: [
      ["update-interval", "更新检查间隔，例如 30m、6h、1d"],
      ["lang", "CLI 显示语言：en 或 zh-CN"],
    ],
    options: HELP_LABELS["zh-CN"].commonOptionLines,
  },
  guide: {
    usage: ["bb-browser guide"],
    summary: "查看如何把任意网站封装成 site adapter。",
  },
  star: {
    usage: ["bb-browser star"],
    summary: "给维护中的 fork 仓库点 Star（需要已登录 gh）。",
  },
};

const COMMAND_HELP_EN: Record<string, CommandHelpEntry> = {
  open: {
    usage: ["bb-browser open <url> [--tab <tabId>] [--wait-for <js>] [--wait-network-idle] [--timeout <ms>]"],
    summary: "Open a URL. Opens a new tab when --tab is omitted and prints a short tab ID for subsequent commands.",
    args: [["url", "URL to open (http/https/about:blank, etc.)"]],
    options: [
      ["--tab <tabId>", "Reuse an existing tab instead of opening a new one"],
      WAIT_FOR_OPTION_EN,
      WAIT_NETWORK_IDLE_OPTION_EN,
      WAIT_TIMEOUT_OPTION_EN,
    ],
    notes: [
      "A wait timeout only means the condition was not met in time; the newly created tab stays open.",
      "Error output includes the tab ID: error.tab in --json mode (plus error.tabId when different), and tab: <id> in text mode.",
      "You can keep inspecting with that ID or close it with bb-browser close --tab <id>.",
    ],
  },
  goto: {
    usage: ["bb-browser goto <url> --tab <tabId>"],
    summary: "Navigate the current tab to a new URL while keeping tab context.",
    args: [["url", "Target URL"]],
    options: [TAB_OPTION_EN],
  },
  snap: {
    usage: ["bb-browser snap [options] --tab <tabId>"],
    summary: "Capture the page accessibility tree snapshot with interactive element refs (alias: snapshot).",
    options: [
      ["-i, --interactive", "Output interactive elements only"],
      ["-c, --compact", "Compact output with shorter names and text"],
      ["-d, --depth <n>", "Limit accessibility tree depth"],
      ["-s, --selector <sel>", "Scope snapshot to a CSS selector"],
      WAIT_FOR_OPTION_EN,
      WAIT_NETWORK_IDLE_OPTION_EN,
      WAIT_TIMEOUT_OPTION_EN,
      TAB_OPTION_EN,
    ],
  },
  click: {
    usage: ["bb-browser click <ref> --tab <tabId> [--wait-for <js>] [--wait-network-idle] [--timeout <ms>]"],
    summary: "Click the element matching a snapshot ref; supports waiting for navigation or rendering.",
    args: [["ref", "Element ref from snapshot (e.g. @3)"]],
    options: [
      WAIT_FOR_OPTION_EN,
      WAIT_NETWORK_IDLE_OPTION_EN,
      WAIT_TIMEOUT_OPTION_EN,
      TAB_OPTION_EN,
    ],
  },
  hover: {
    usage: ["bb-browser hover <ref> --tab <tabId>"],
    summary: "Hover over the element matching a snapshot ref.",
    args: [["ref", "Element ref from snapshot"]],
    options: [TAB_OPTION_EN],
  },
  fill: {
    usage: ["bb-browser fill <ref> <text> --tab <tabId>"],
    summary: "Clear an input field and fill it with new text.",
    args: [
      ["ref", "Element ref from snapshot"],
      ["text", "Text to fill"],
    ],
    options: [TAB_OPTION_EN],
  },
  type: {
    usage: ["bb-browser type <ref> <text> --tab <tabId>"],
    summary: "Type text character by character into an input without clearing existing content.",
    args: [
      ["ref", "Element ref from snapshot"],
      ["text", "Text to type"],
    ],
    options: [TAB_OPTION_EN],
  },
  check: {
    usage: ["bb-browser check <ref> --tab <tabId>"],
    summary: "Check a checkbox.",
    args: [["ref", "Element ref from snapshot"]],
    options: [TAB_OPTION_EN],
  },
  uncheck: {
    usage: ["bb-browser uncheck <ref> --tab <tabId>"],
    summary: "Uncheck a checkbox.",
    args: [["ref", "Element ref from snapshot"]],
    options: [TAB_OPTION_EN],
  },
  select: {
    usage: ["bb-browser select <ref> <value> --tab <tabId>"],
    summary: "Select an option value in a native dropdown.",
    args: [
      ["ref", "Element ref from snapshot"],
      ["value", "Option value"],
    ],
    options: [TAB_OPTION_EN],
  },
  upload: {
    usage: ["bb-browser upload <ref|selector> <files...> [--nth <index>] --tab <tabId>"],
    summary: "Upload one or more local files to a file input.",
    args: [
      ["ref|selector", "Target element ref, or CSS selector with -s"],
      ["files...", "One or more local file paths"],
    ],
    options: [
      ["-s, --selector <sel>", "Locate file input by CSS selector (defaults to index 0 with a warning if multiple match)"],
      ["--nth <index>", "0-based match index when selector matches multiple elements (default 0)"],
      TAB_OPTION_EN,
    ],
  },
  download: {
    usage: ["bb-browser download <url|ref> <path> --tab <tabId>"],
    summary: "Download a page image to a local file (by image URL or snapshot ref).",
    args: [
      ["url|ref", "Image URL or snapshot element ref"],
      ["path", "Output file path"],
    ],
    options: [TAB_OPTION_EN],
  },
  eval: {
    usage: ['bb-browser eval "<js>" [--tab <tabId> | --domain <host>] [--args <json>] [--timeout <ms>] [--scoped]'],
    summary: "Execute JavaScript in the page context (supports awaiting Promises). Shares the tab top-level scope by default so top-level const/let/class persist; wrap in an IIFE or pass --scoped to isolate.",
    args: [["script", "JavaScript source code to evaluate"]],
    options: [
      ["--tab <tabId>", "Short tab ID (mutually exclusive with --domain)"],
      ["--domain <host>", "Auto-route to a tab matching the domain (or open one)"],
      ["--args <json>", "JSON value passed as the first argument to an IIFE"],
      ["--timeout <ms>", "Execution timeout in ms (default 30000; override default via BB_BROWSER_TIMEOUT)"],
      ["--scoped", "Run inside an isolated function scope so top-level const/let/class/var do not persist"],
    ],
  },
  get: {
    usage: ["bb-browser get <text|url|title|value|html> [ref] --tab <tabId>"],
    summary: "Read element text/property or page-level info (url, title).",
    args: [
      ["attribute", "text | url | title | value | html"],
      ["ref", "Element ref (optional for url/title)"],
    ],
    options: [TAB_OPTION_EN],
  },
  screenshot: {
    usage: ["bb-browser screenshot [path] [options] --tab <tabId>"],
    summary: "Capture the current page and save it as a PNG.",
    args: [["path", "Output file path (defaults to the system temp directory)"]],
    options: [
      ["--full", "Capture the full scrollable page"],
      ["--wait-for <js>", "Poll a boolean JS expression until truthy before capturing"],
      ["--wait-network-idle", "Wait for network idle (500ms with no in-flight requests) before capturing"],
      ["--timeout <ms>", "Total timeout for --wait-for / --wait-network-idle (default 5000, max 2147483647)"],
      TAB_OPTION_EN,
    ],
  },
  press: {
    usage: ["bb-browser press <key> [options] --tab <tabId>"],
    summary: "Send a key or key combination to the page (e.g. Enter, Control+a, Ctrl+V, Meta+V, Shift+Tab).",
    args: [
      [
        "key",
        "Key or combo; modifiers support Control/Ctrl, Meta/Cmd/Command, Alt/Option, Shift (case-insensitive). Ctrl/Cmd+V is synthetic and does not guarantee native paste; use fill for reliable text input.",
      ],
    ],
    options: [
      ["--wait-for <js>", "Poll a boolean JS expression until truthy before sending the key"],
      ["--timeout <ms>", "Timeout for --wait-for (default 5000, max 2147483647)"],
      TAB_OPTION_EN,
    ],
  },
  scroll: {
    usage: ["bb-browser scroll <up|down|left|right> [pixels] --tab <tabId>"],
    summary: "Scroll the page or a scrollable container.",
    args: [
      ["direction", "Scroll direction: up | down | left | right"],
      ["pixels", "Distance in pixels (optional)"],
    ],
    options: [TAB_OPTION_EN],
  },
  back: {
    usage: ["bb-browser back --tab <tabId>"],
    summary: "Navigate back in browser history.",
    options: [TAB_OPTION_EN],
  },
  forward: {
    usage: ["bb-browser forward --tab <tabId>"],
    summary: "Navigate forward in browser history.",
    options: [TAB_OPTION_EN],
  },
  reload: {
    usage: ["bb-browser reload --tab <tabId>"],
    summary: "Reload the current tab.",
    options: [TAB_OPTION_EN],
  },
  close: {
    usage: ["bb-browser close --tab <tabId>"],
    summary: "Close the current tab.",
    options: [TAB_OPTION_EN],
  },
  tab: {
    usage: [
      "bb-browser tab [list]",
      "bb-browser tab new [url]",
      "bb-browser tab select <ref>",
    ],
    summary: "List, open, or switch tabs; ref can be a short ID, targetId, or index.",
  },
  status: {
    usage: ["bb-browser status"],
    summary: "Show managed browser and daemon status.",
  },
  frame: {
    usage: ["bb-browser frame <selector> --tab <tabId>", "bb-browser frame main --tab <tabId>"],
    summary: "Switch execution context to a matching iframe; frame main returns to the top frame.",
    args: [["selector", "CSS selector for the iframe, or main"]],
    options: [TAB_OPTION_EN],
  },
  dialog: {
    usage: ["bb-browser dialog <accept|dismiss> [text] --tab <tabId>"],
    summary: "Arm before triggering or handle a pending native browser dialog.",
    args: [
      ["accept|dismiss", "Accept or dismiss the dialog"],
      ["text", "Prompt input text (optional, accept only)"],
    ],
    options: [TAB_OPTION_EN],
  },
  network: {
    usage: [
      "bb-browser network requests [filter] [options] --tab <tabId>",
      "bb-browser network route <pattern> [--abort | --body <json> [--status <n>]] --tab <tabId>",
      "bb-browser network unroute [pattern] --tab <tabId>",
      "bb-browser network clear --tab <tabId>",
    ],
    summary: "Inspect, intercept, or clear network requests for the current tab.",
    options: [
      ["--with-body", "requests: include request/response bodies (text mode previews first 200 chars; use --json for full content)"],
      ["--exclude-static", "requests: exclude static assets"],
      ["--method <method>", "requests: filter by HTTP method"],
      ["--status <code|4xx|5xx>", "requests: filter by status code; route: mock HTTP status code"],
      ["--abort", "route: abort matching requests"],
      ["--body <json>", "route: fulfill with the given JSON body"],
      ["--since <seq>", "requests: incremental query from seq"],
      ["--filter <str>", "requests: filter by URL or text"],
      ["--limit <n>", "requests: limit number of returned items"],
      TAB_OPTION_EN,
    ],
  },
  console: {
    usage: ["bb-browser console [--clear] [--since <seq>] --tab <tabId>"],
    summary: "View or clear page console messages.",
    options: [
      ["--clear", "Clear console log buffer"],
      ["--since <seq>", "Incremental query from seq"],
      TAB_OPTION_EN,
    ],
  },
  errors: {
    usage: ["bb-browser errors [--clear] [--since <seq>] --tab <tabId>"],
    summary: "View or clear page JavaScript errors.",
    options: [
      ["--clear", "Clear error log buffer"],
      ["--since <seq>", "Incremental query from seq"],
      TAB_OPTION_EN,
    ],
  },
  cookies: {
    usage: ["bb-browser cookies [--filter <str>] --tab <tabId>"],
    summary: "List cookies accessible to the current page.",
    options: [
      ["--filter <str>", "Filter by cookie name, value, or domain"],
      TAB_OPTION_EN,
    ],
  },
  source: {
    usage: ["bb-browser source grep <pattern> --tab <tabId>"],
    summary: "Search loaded JavaScript source code.",
    args: [
      ["grep", "Subcommand"],
      ["pattern", "Text or regex pattern to search"],
    ],
    options: [TAB_OPTION_EN],
  },
  trace: {
    usage: [
      "bb-browser trace start [--tab <tabId>]",
      "bb-browser trace events [--since <seq>] [--type <t>] [--filter <str>] [--limit <n>] [--exclude-static] [--tab <tabId>]",
      "bb-browser trace body <requestId> [--tab <tabId>]",
      "bb-browser trace stop",
      "bb-browser trace status",
    ],
    summary: "Record and query a unified timeline of actions and network events (--tab optional).",
    options: [
      ["--since <seq>", "events: query from seq"],
      ["--type <t>", "events: filter event type (action/request/response/navigation)"],
      ["--filter <str>", "events: filter by URL or text"],
      ["--limit <n>", "events: limit number of returned events"],
      ["--exclude-static", "events: exclude static assets"],
      ["--request-id <id>", "body: request ID"],
    ],
  },
  site: {
    usage: [
      "bb-browser site list",
      "bb-browser site search <query>",
      "bb-browser site info <name>",
      "bb-browser site recommend",
      "bb-browser site update",
      "bb-browser site <name> [args...]",
      "bb-browser site run <name> [args...]",
    ],
    summary: "Manage and run site adapters (community catalog + ~/.bb-browser/sites local overrides).",
    options: [
      ["--jq <expr>", "Apply a jq filter to adapter JSON output (supported on site only)"],
    ],
  },
  daemon: {
    usage: [
      "bb-browser daemon start",
      "bb-browser daemon status",
      "bb-browser daemon stop | shutdown",
      "bb-browser daemon --foreground [daemon options]",
      "bb-browser daemon run [daemon options]",
    ],
    summary:
      "Manage the background daemon. --foreground / run executes in the current terminal with live logs, " +
      "useful for sandboxes, Windows Job Objects, or external process managers.",
    options: [
      ["--foreground", "Run daemon in the foreground (same as daemon run)"],
      ["-p, --port <port>", "HTTP port (forwarded to daemon, default 19824)"],
      ["--host <host>", "HTTP bind host (forwarded to daemon)"],
      ["--cdp-port <port>", "Chrome CDP port (forwarded to daemon)"],
      ["--cdp-host <host>", "Chrome CDP host (forwarded to daemon)"],
      ["--cdp-ws-url <url>", "Browser-level CDP WebSocket URL"],
      ["--no-chrome", "Do not auto-manage Chrome"],
      ["--token <token>", "Bearer auth token (forwarded to daemon)"],
      ["--hub <url>", "Enable Hub mode (forwarded to daemon)"],
      ["--hub-token <token>", "Hub auth token (forwarded to daemon)"],
    ],
  },
  config: {
    usage: [
      "bb-browser config [list]",
      "bb-browser config get <update-interval|lang>",
      "bb-browser config set update-interval <duration>",
      "bb-browser config set lang <en|zh-CN>",
      "bb-browser config unset <update-interval|lang>",
    ],
    summary:
      "Inspect or modify local CLI settings (~/.bb-browser/config.json). Supported keys: update-interval " +
      "(npm registry update-check interval, default 6h, format <positive integer><m|h|d>, range 1m ~ 30d; BB_BROWSER_UPDATE_INTERVAL overrides) " +
      "and lang (CLI display language: en or zh-CN; BB_BROWSER_LANG overrides).",
    args: [
      ["update-interval", "Update-check interval, e.g. 30m, 6h, 1d"],
      ["lang", "CLI display language: en or zh-CN"],
    ],
    options: HELP_LABELS.en.commonOptionLines,
  },
  guide: {
    usage: ["bb-browser guide"],
    summary: "Show how to turn any website into a site adapter.",
  },
  star: {
    usage: ["bb-browser star"],
    summary: "Star the maintained fork repositories on GitHub (requires authenticated gh CLI).",
  },
};

export const COMMAND_HELP_CATALOG: Record<Locale, Record<string, CommandHelpEntry>> = {
  en: COMMAND_HELP_EN,
  "zh-CN": COMMAND_HELP_ZH,
};

export const COMMAND_HELP: Record<string, CommandHelpEntry> = COMMAND_HELP_ZH;

function renderSection(title: string, lines: HelpLine[]): string[] {
  const width = Math.max(...lines.map(([flag]) => flag.length)) + 2;
  return [
    "",
    `${title}:`,
    ...lines.map(([flag, description]) => `  ${flag.padEnd(width)}${description}`),
  ];
}

export function renderCommandHelp(
  entry: CommandHelpEntry,
  locale: Locale = getCliLocale(),
): string {
  const labels = HELP_LABELS[locale];
  const lines: string[] = [entry.summary, "", `${labels.usage}:`];
  for (const usage of entry.usage) lines.push(`  ${usage}`);
  if (entry.args?.length) lines.push(...renderSection(labels.args, entry.args));
  if (entry.options?.length) lines.push(...renderSection(labels.options, entry.options));
  if (entry.notes?.length) {
    lines.push("", `${labels.notes}:`);
    for (const note of entry.notes) lines.push(`  ${note}`);
  }
  lines.push(...renderSection(labels.commonOptions, labels.commonOptionLines));
  return lines.join("\n");
}

export function getCommandHelp(
  command: string | null | undefined,
  locale: Locale = getCliLocale(),
): string | null {
  if (!command) return null;
  const entry = COMMAND_HELP_CATALOG[locale][normalizeCommand(command)];
  return entry ? renderCommandHelp(entry, locale) : null;
}

/** Commands that have a dedicated help page (for tests / discovery). */
export const CLI_COMMAND_HELP_KEYS = Object.keys(COMMAND_HELP_ZH);
