/**
 * Single declarative command and flag registry for the bb-browser CLI.
 *
 * Drives:
 *   - Flag parsing & strict validation in `parse-args.ts`
 *   - Per-command help rendering in `command-help.ts`
 *   - Global `--help` option rendering in `index.ts`
 */

import { normalizeCommand } from "./command-alias.js";

export type FlagValueType = "boolean" | "string" | "int";

export interface IntRange {
  min: number;
  max?: number;
  kind: "port" | "non-negative" | "positive";
}

export interface FlagDef {
  /** Canonical flag token (e.g. "--compact", "--cdp-port"). */
  readonly name: string;
  /** Additional flag tokens mapped to the same field (e.g. ["-c"], ["--port"]). */
  readonly aliases?: readonly string[];
  /** Target property name on `ParsedArgs["flags"]`. */
  readonly field: string;
  /** Value type for parsing and validation. */
  readonly type: FlagValueType;
  /** Value placeholder shown in help tables (e.g. "<n>", "<tabId>"). */
  readonly valueName?: string;
  /** Numeric range constraint when `type === "int"`. */
  readonly intRange?: IntRange;
  /** Setting this flag also enables `--json` output (used by `--jq`). */
  readonly alsoJson?: boolean;
  /**
   * - `global`: accepted by every command
   * - `command`: accepted only by commands that list this flag (or passthrough commands)
   * - `legacy-passthrough`: parsed for backward-compatible `site` passthrough only;
   *   omitted from help and rejected on non-passthrough commands
   */
  readonly scope: "global" | "command" | "legacy-passthrough";
  /** Default description used in per-command help (unless overridden). */
  readonly description: string;
  /** Description used in global `--help` option list (defaults to `description`). */
  readonly globalDescription?: string;
  /** Custom flag column label for global `--help` (auto-derived if omitted). */
  readonly globalHelpLabel?: string;
  /** Custom flag column label for per-command `--help` (auto-derived if omitted). */
  readonly helpLabel?: string;
}

export interface CommandFlagEntry {
  /** Canonical flag name from `FLAG_REGISTRY`. */
  readonly flag: string;
  /** Optional command-specific description override. */
  readonly description?: string;
  /** Optional command-specific flag column label override. */
  readonly label?: string;
}

export interface PassthroughHelpOption {
  /** Display-only option entry for passthrough commands (e.g. `daemon` forwarded flags). */
  readonly label: string;
  readonly description: string;
}

export type CommandOptionSpec = string | CommandFlagEntry | PassthroughHelpOption;

export type HelpLine = [flag: string, description: string];

export interface CommandDef {
  readonly name: string;
  readonly usage: readonly string[];
  readonly summary: string;
  readonly args?: readonly HelpLine[];
  readonly options?: readonly CommandOptionSpec[];
  readonly notes?: readonly string[];
  /**
   * When true, unknown `--...` flags and flags belonging to other commands are
   * passed through without failing validation (`site` adapter args, `daemon` flags).
   */
  readonly passthrough?: boolean;
  /** Whether `--tab` is required for this command. */
  readonly requiresTab?: boolean;
}

function formatIntError(flagName: string, raw: string, range: IntRange): string {
  if (range.kind === "port") {
    return `${flagName} must be an integer between ${range.min} and ${range.max ?? 65535}, got ${JSON.stringify(raw)}`;
  }
  if (range.kind === "non-negative") {
    return `${flagName} must be a non-negative integer, got ${JSON.stringify(raw)}`;
  }
  return `${flagName} must be a positive integer, got ${JSON.stringify(raw)}`;
}

/**
 * Strict integer parser for CLI numeric flags.
 * Rejects NaN, empty/whitespace strings, decimals, trailing characters,
 * scientific notation, non-safe integers, and out-of-range values.
 */
export function parseStrictInt(raw: string, flagName: string, range: IntRange): number {
  const trimmed = raw.trim();
  if (!/^-?\d+$/.test(trimmed)) {
    throw new Error(formatIntError(flagName, raw, range));
  }
  const value = Number(trimmed);
  const max = range.max ?? Number.MAX_SAFE_INTEGER;
  if (!Number.isSafeInteger(value) || value < range.min || value > max) {
    throw new Error(formatIntError(flagName, raw, range));
  }
  return value;
}

export const FLAG_REGISTRY: readonly FlagDef[] = [
  // Global flags
  {
    name: "--json",
    field: "json",
    type: "boolean",
    scope: "global",
    description: "以 JSON 格式输出",
  },
  {
    name: "--cdp-port",
    aliases: ["--port"],
    field: "port",
    type: "int",
    valueName: "<n>",
    intRange: { min: 1, max: 65535, kind: "port" },
    scope: "global",
    globalHelpLabel: "--cdp-port, --port <n>",
    description: "指定 Chrome CDP 端口（daemon 子命令的 -p/--port 为 daemon HTTP 端口）",
  },
  {
    name: "--cdp-host",
    field: "cdpHost",
    type: "string",
    valueName: "<host>",
    scope: "global",
    description: "指定 Chrome CDP host（默认 127.0.0.1；WSL2 连 Windows 侧 Chrome）",
  },
  {
    name: "--openclaw",
    field: "openclaw",
    type: "boolean",
    scope: "global",
    description: "优先复用 OpenClaw 浏览器实例",
  },

  // Command-scoped flags
  {
    name: "--jq",
    field: "jq",
    type: "string",
    valueName: "<expr>",
    alsoJson: true,
    scope: "command",
    description: "对 adapter JSON 结果应用 jq 过滤（仅 site 命令支持）",
  },
  {
    name: "--interactive",
    aliases: ["-i"],
    field: "interactive",
    type: "boolean",
    scope: "command",
    description: "只输出可交互元素",
    globalDescription: "只输出可交互元素（snap 命令）",
  },
  {
    name: "--compact",
    aliases: ["-c"],
    field: "compact",
    type: "boolean",
    scope: "command",
    description: "省略 <tag> 后缀并缩短文本/名称截断长度（80/50）",
    globalDescription: "省略 <tag> 后缀并缩短文本/名称截断长度（snap 命令，80/50）",
  },
  {
    name: "--depth",
    aliases: ["-d"],
    field: "depth",
    type: "int",
    valueName: "<n>",
    intRange: { min: 0, kind: "non-negative" },
    scope: "command",
    description: "限制树深度",
    globalDescription: "限制树深度（snap 命令）",
  },
  {
    name: "--selector",
    aliases: ["-s"],
    field: "selector",
    type: "string",
    valueName: "<sel>",
    scope: "command",
    description: "限定 CSS 选择器范围",
    globalDescription: "限定 CSS 选择器范围（snap/upload 命令）",
  },
  {
    name: "--tab",
    field: "tab",
    type: "string",
    valueName: "<tabId>",
    scope: "command",
    description: "标签页短 ID（open 输出，必需）",
    globalDescription: "指定操作的标签页 ID",
  },
  {
    name: "--domain",
    field: "domain",
    type: "string",
    valueName: "<host>",
    scope: "command",
    description: "按域名自动路由到匹配的标签页（或新建）",
    globalDescription: "按域名路由标签页（eval 命令）",
  },
  {
    name: "--args",
    field: "args",
    type: "string",
    valueName: "<json>",
    scope: "command",
    description: "作为 IIFE 第一个参数传入的 JSON",
    globalDescription: "作为参数传入脚本的 JSON（eval 命令）",
  },
  {
    name: "--scoped",
    field: "scoped",
    type: "boolean",
    scope: "command",
    description: "在独立函数作用域内执行：顶层 const/let/class/var 不持久保留到页面，可重复声明同名变量（默认共享页面顶层作用域）",
    globalDescription: "在独立函数作用域内执行（eval 命令）",
  },
  {
    name: "--nth",
    field: "nth",
    type: "int",
    valueName: "<index>",
    intRange: { min: 0, kind: "non-negative" },
    scope: "command",
    description: "选择器命中多个元素时选择第几个（0 起始，默认 0）",
    globalDescription: "选择器命中多个元素时的 0 起始索引（upload 命令）",
  },
  {
    name: "--days",
    field: "days",
    type: "int",
    valueName: "<n>",
    intRange: { min: 1, kind: "positive" },
    scope: "command",
    description: "recommend：分析最近 N 天浏览历史（默认 30）",
    globalDescription: "分析最近 N 天浏览历史（site recommend）",
  },
  {
    name: "--since",
    field: "since",
    type: "string",
    valueName: "<seq>",
    scope: "command",
    description: "从指定 seq 起增量查询",
    globalDescription: "增量查询（network/console/errors/trace events）",
  },
  {
    name: "--type",
    field: "type",
    type: "string",
    valueName: "<t>",
    scope: "command",
    description: "events：过滤事件类型（action/request/response/navigation）",
    globalDescription: "过滤事件类型（trace events: action/request/response/navigation）",
  },
  {
    name: "--filter",
    field: "filter",
    type: "string",
    valueName: "<str>",
    scope: "command",
    description: "按 URL/文字过滤",
    globalDescription: "URL 或文字过滤（network requests/trace events/cookies）",
  },
  {
    name: "--exclude-static",
    field: "excludeStatic",
    type: "boolean",
    scope: "command",
    description: "排除静态资源",
    globalDescription: "排除静态资源（network requests/trace events）",
  },
  {
    name: "--limit",
    field: "limit",
    type: "int",
    valueName: "<n>",
    intRange: { min: 1, kind: "positive" },
    scope: "command",
    description: "限制返回条数",
    globalDescription: "限制返回条数（network requests/trace events）",
  },
  {
    name: "--method",
    field: "method",
    type: "string",
    valueName: "<method>",
    scope: "command",
    description: "requests：按 HTTP 方法过滤",
    globalDescription: "按 HTTP 方法过滤（network requests）",
  },
  {
    name: "--status",
    field: "status",
    type: "string",
    valueName: "<code|4xx|5xx>",
    scope: "command",
    description: "requests 按状态码过滤；route 设置 mock 状态码",
    globalDescription: "按状态码过滤或设置 mock 状态码（network）",
  },
  {
    name: "--abort",
    field: "abort",
    type: "boolean",
    scope: "command",
    description: "route：直接阻断匹配的请求",
    globalDescription: "直接阻断匹配的请求（network route）",
  },
  {
    name: "--body",
    field: "body",
    type: "string",
    valueName: "<json>",
    scope: "command",
    description: "route：用指定 JSON 作为响应 body",
    globalDescription: "指定 mock 响应 body（network route）",
  },
  {
    name: "--with-body",
    field: "withBody",
    type: "boolean",
    scope: "command",
    description: "requests：附带请求/响应 body（文本模式只预览前 200 字符，完整内容用 --json）",
    globalDescription: "附带请求/响应 body（network requests）",
  },
  {
    name: "--clear",
    field: "clear",
    type: "boolean",
    scope: "command",
    description: "清空记录",
    globalDescription: "清空控制台/错误记录（console/errors）",
  },
  {
    name: "--request-id",
    field: "request-id",
    type: "string",
    valueName: "<id>",
    scope: "command",
    description: "body：请求 ID",
    globalDescription: "请求 ID（trace body）",
  },
  {
    name: "--wait-for",
    field: "waitFor",
    type: "string",
    valueName: "<js>",
    scope: "command",
    description: "等待布尔 JS 表达式为真（导航/渲染完成）",
    globalDescription: "press/screenshot/snap/open/click 轮询布尔表达式（异步内容就绪等）",
  },
  {
    name: "--timeout",
    field: "timeoutRaw",
    type: "string",
    valueName: "<ms>",
    scope: "command",
    description: "等待总超时，默认 5000，最大 2147483647",
    globalDescription: "--wait-for/--wait-network-idle 超时（默认 5000），或 eval 单条执行超时（默认 30000；上限 2147483647）",
  },
  {
    name: "--full",
    field: "full",
    type: "boolean",
    scope: "command",
    description: "截取整页（包含视口外内容）",
    globalDescription: "screenshot 截取整页",
  },
  {
    name: "--wait-network-idle",
    field: "waitNetworkIdle",
    type: "boolean",
    scope: "command",
    description: "等待连续 500ms 无在途网络请求",
    globalDescription: "screenshot/snap/open/click 等待网络空闲（连续 500ms 无在途请求）",
  },

  // Global trailing utility flags (ordered at bottom of global --help)
  {
    name: "--help",
    aliases: ["-h"],
    field: "help",
    type: "boolean",
    scope: "global",
    globalHelpLabel: "--help, -h",
    description: "显示帮助（bb-browser <command> --help 查看单命令选项）",
  },
  {
    name: "--version",
    aliases: ["-v"],
    field: "version",
    type: "boolean",
    scope: "global",
    globalHelpLabel: "--version, -v",
    description: "显示版本号",
  },
  {
    name: "--no-auto-update",
    field: "noAutoUpdate",
    type: "boolean",
    scope: "global",
    description: "禁用后台自动更新（也可设 BB_BROWSER_NO_AUTO_UPDATE=1）",
  },

  // Legacy passthrough flag kept only so `site` adapter invocations preserve
  // historical `flags.id` consumption while non-passthrough commands reject it.
  {
    name: "--id",
    field: "id",
    type: "string",
    valueName: "<id>",
    scope: "legacy-passthrough",
    description: "Legacy passthrough flag",
  },
];

/** Map from canonical flag name (e.g. "--compact") to its definition. */
export const FLAG_BY_NAME: Readonly<Record<string, FlagDef>> = Object.fromEntries(
  FLAG_REGISTRY.map((def) => [def.name, def]),
);

/** Map from every accepted CLI token (canonical + aliases) to its definition. */
export const FLAG_BY_TOKEN: Readonly<Record<string, FlagDef>> = (() => {
  const map: Record<string, FlagDef> = {};
  for (const def of FLAG_REGISTRY) {
    map[def.name] = def;
    if (def.aliases) {
      for (const alias of def.aliases) {
        map[alias] = def;
      }
    }
  }
  return map;
})();

/** Set of all tokens that are valid on every command. */
export const GLOBAL_FLAG_TOKENS: ReadonlySet<string> = (() => {
  const tokens = new Set<string>();
  for (const def of FLAG_REGISTRY) {
    if (def.scope !== "global") continue;
    tokens.add(def.name);
    if (def.aliases) {
      for (const alias of def.aliases) tokens.add(alias);
    }
  }
  return tokens;
})();

/** Format a flag's label for help tables (e.g. "-c, --compact", "-d, --depth <n>"). */
export function formatFlagLabel(def: FlagDef, forGlobal = false): string {
  if (forGlobal && def.globalHelpLabel) return def.globalHelpLabel;
  if (!forGlobal && def.helpLabel) return def.helpLabel;
  const shortAliases = (def.aliases ?? []).filter((a) => !a.startsWith("--"));
  const longAliases = (def.aliases ?? []).filter((a) => a.startsWith("--"));
  const names = [...shortAliases, def.name, ...longAliases].join(", ");
  return def.valueName ? `${names} ${def.valueName}` : names;
}

export const COMMAND_REGISTRY: Readonly<Record<string, CommandDef>> = {
  open: {
    name: "open",
    usage: ["bb-browser open <url> [--tab <tabId>] [--wait-for <js>] [--wait-network-idle] [--timeout <ms>]"],
    summary: "打开 URL。省略 --tab 时新建标签页；输出 tab 短 ID 供后续命令使用。",
    args: [["url", "要打开的 URL（http/https/about:blank 等）"]],
    options: [
      { flag: "--tab", description: "在已有标签页中打开（不新建）" },
      "--wait-for",
      "--wait-network-idle",
      "--timeout",
    ],
    notes: [
      "等待超时只表示页面条件未在时限内满足：新标签页已创建并保留，不会自动关闭。",
      "错误输出会带上该标签页 ID：--json 的 error.tab（及不同的完整 target id 时的 error.tabId），文本模式的 tab: <id>。",
      "可带该 ID 继续等待/检查，或用 bb-browser close --tab <id> 关闭。",
    ],
  },
  goto: {
    name: "goto",
    usage: ["bb-browser goto <url> --tab <tabId>"],
    summary: "在当前标签页导航到新 URL，保留标签页上下文。",
    args: [["url", "目标 URL"]],
    options: ["--tab"],
    requiresTab: true,
  },
  snap: {
    name: "snap",
    usage: ["bb-browser snap [options] --tab <tabId>"],
    summary: "获取页面可访问性树快照，返回可交互元素的 ref（别名：snapshot）。",
    options: [
      "--interactive",
      "--compact",
      "--depth",
      "--selector",
      "--wait-for",
      "--wait-network-idle",
      "--timeout",
      "--tab",
    ],
    requiresTab: true,
  },
  click: {
    name: "click",
    usage: ["bb-browser click <ref> --tab <tabId> [--wait-for <js>] [--wait-network-idle] [--timeout <ms>]"],
    summary: "点击快照 ref 对应的元素；点击触发导航时可等待新文档渲染完成。",
    args: [["ref", "快照中的元素 ref（如 @3）"]],
    options: [
      "--wait-for",
      "--wait-network-idle",
      "--timeout",
      "--tab",
    ],
    requiresTab: true,
  },
  hover: {
    name: "hover",
    usage: ["bb-browser hover <ref> --tab <tabId>"],
    summary: "悬停在快照 ref 对应的元素上。",
    args: [["ref", "快照中的元素 ref"]],
    options: ["--tab"],
    requiresTab: true,
  },
  fill: {
    name: "fill",
    usage: ["bb-browser fill <ref> <text> --tab <tabId>"],
    summary: "清空输入框并填入新文本。",
    args: [
      ["ref", "快照中的元素 ref"],
      ["text", "要填入的文本"],
    ],
    options: ["--tab"],
    requiresTab: true,
  },
  type: {
    name: "type",
    usage: ["bb-browser type <ref> <text> --tab <tabId>"],
    summary: "向输入框逐字符输入文本（不清空已有内容）。",
    args: [
      ["ref", "快照中的元素 ref"],
      ["text", "要输入的文本"],
    ],
    options: ["--tab"],
    requiresTab: true,
  },
  check: {
    name: "check",
    usage: ["bb-browser check <ref> --tab <tabId>"],
    summary: "勾选复选框。",
    args: [["ref", "快照中的元素 ref"]],
    options: ["--tab"],
    requiresTab: true,
  },
  uncheck: {
    name: "uncheck",
    usage: ["bb-browser uncheck <ref> --tab <tabId>"],
    summary: "取消勾选复选框。",
    args: [["ref", "快照中的元素 ref"]],
    options: ["--tab"],
    requiresTab: true,
  },
  select: {
    name: "select",
    usage: ["bb-browser select <ref> <value> --tab <tabId>"],
    summary: "在原生下拉框中选择指定值。",
    args: [
      ["ref", "快照中的元素 ref"],
      ["value", "选项值"],
    ],
    options: ["--tab"],
    requiresTab: true,
  },
  upload: {
    name: "upload",
    usage: ["bb-browser upload <ref|selector> <files...> [--nth <index>] --tab <tabId>"],
    summary: "向文件输入框上传本地文件。",
    args: [
      ["ref|selector", "目标元素 ref，或配合 -s 使用的 CSS 选择器"],
      ["files...", "一个或多个本地文件路径"],
    ],
    options: [
      { flag: "--selector", description: "用 CSS 选择器定位文件输入框（匹配多个时默认第 0 个并警告）" },
      "--nth",
      "--tab",
    ],
    requiresTab: true,
  },
  download: {
    name: "download",
    usage: ["bb-browser download <url|ref> <path> --tab <tabId>"],
    summary: "下载页面图片到本地（支持图片 URL 或快照 ref）。",
    args: [
      ["url|ref", "图片 URL 或快照中的元素 ref"],
      ["path", "输出文件路径"],
    ],
    options: ["--tab"],
    requiresTab: true,
  },
  eval: {
    name: "eval",
    usage: ['bb-browser eval "<js>" [--tab <tabId> | --domain <host>] [--args <json>] [--timeout <ms>] [--scoped]'],
    summary: "在页面上下文执行 JavaScript（支持 await Promise）。默认共享当前 tab 的页面顶层作用域，顶层 const/let/class 会持久保留，重复声明报 SyntaxError；可用 IIFE 包裹或加 --scoped 隔离。",
    args: [["script", "要执行的 JavaScript 源码"]],
    options: [
      { flag: "--tab", description: "标签页短 ID（与 --domain 二选一）" },
      "--domain",
      "--args",
      { flag: "--timeout", description: "单条 eval 的执行超时（毫秒），默认 30000；可用 BB_BROWSER_TIMEOUT 修改默认值" },
      "--scoped",
    ],
  },
  get: {
    name: "get",
    usage: ["bb-browser get <text|url|title|value|html> [ref] --tab <tabId>"],
    summary: "获取元素文本/属性或页面级信息（url、title）。",
    args: [
      ["attribute", "text | url | title | value | html"],
      ["ref", "元素 ref（url/title 可省略）"],
    ],
    options: ["--tab"],
    requiresTab: true,
  },
  screenshot: {
    name: "screenshot",
    usage: ["bb-browser screenshot [path] [options] --tab <tabId>"],
    summary: "截取当前页面并保存为 PNG。",
    args: [["path", "输出文件路径（默认写入系统临时目录）"]],
    options: [
      "--full",
      { flag: "--wait-for", description: "截图前轮询布尔 JS 表达式，直到为真" },
      { flag: "--wait-network-idle", description: "截图前等待网络空闲（连续 500ms 无在途请求）" },
      { flag: "--timeout", description: "--wait-for / --wait-network-idle 的总超时，默认 5000，最大 2147483647" },
      "--tab",
    ],
    requiresTab: true,
  },
  press: {
    name: "press",
    usage: ["bb-browser press <key> [options] --tab <tabId>"],
    summary: "向页面发送按键或组合键（如 Enter、Control+a、Ctrl+V、Meta+V、Shift+Tab）。",
    args: [
      [
        "key",
        "按键或组合键；修饰键支持 Control/Ctrl、Meta/Cmd/Command、Alt/Option、Shift，大小写不敏感。Ctrl/Cmd+V 是合成按键，不保证触发浏览器原生粘贴，且不会输入字面 V；可靠赋值用 fill 或文档中的 native setter 方案。",
      ],
    ],
    options: [
      { flag: "--wait-for", description: "发送按键前轮询布尔 JS 表达式，直到为真" },
      { flag: "--timeout", description: "--wait-for 的超时，默认 5000，最大 2147483647" },
      "--tab",
    ],
    requiresTab: true,
  },
  scroll: {
    name: "scroll",
    usage: ["bb-browser scroll <up|down|left|right> [pixels] --tab <tabId>"],
    summary: "滚动页面或可滚动容器。",
    args: [
      ["direction", "滚动方向：up | down | left | right"],
      ["pixels", "滚动像素数（可选）"],
    ],
    options: ["--tab"],
    requiresTab: true,
  },
  back: {
    name: "back",
    usage: ["bb-browser back --tab <tabId>"],
    summary: "浏览器后退。",
    options: ["--tab"],
    requiresTab: true,
  },
  forward: {
    name: "forward",
    usage: ["bb-browser forward --tab <tabId>"],
    summary: "浏览器前进。",
    options: ["--tab"],
    requiresTab: true,
  },
  reload: {
    name: "reload",
    usage: ["bb-browser reload --tab <tabId>"],
    summary: "刷新当前标签页。",
    options: ["--tab"],
    requiresTab: true,
  },
  close: {
    name: "close",
    usage: ["bb-browser close --tab <tabId>"],
    summary: "关闭当前标签页。",
    options: ["--tab"],
    requiresTab: true,
  },
  tab: {
    name: "tab",
    usage: [
      "bb-browser tab [list]",
      "bb-browser tab new [url]",
      "bb-browser tab select <ref>",
    ],
    summary: "列出、新建或切换标签页；ref 可为短 ID、targetId 或索引。",
    options: [
      { flag: "--tab", description: "可选：与部分子命令配合指定标签页 ID" },
    ],
  },
  status: {
    name: "status",
    usage: ["bb-browser status"],
    summary: "查看受管浏览器与 daemon 状态。",
  },
  frame: {
    name: "frame",
    usage: ["bb-browser frame <selector> --tab <tabId>", "bb-browser frame main --tab <tabId>"],
    summary: "切换到匹配的 iframe；frame main 回到主 frame。",
    args: [["selector", "iframe 的 CSS 选择器，或 main"]],
    options: ["--tab"],
    requiresTab: true,
  },
  dialog: {
    name: "dialog",
    usage: ["bb-browser dialog <accept|dismiss> [text] --tab <tabId>"],
    summary: "先 arm 再触发：处理下一个（或当前待处理的）原生对话框。",
    args: [
      ["accept|dismiss", "接受或取消对话框"],
      ["text", "prompt 对话框的输入文本（可选，仅 accept）"],
    ],
    options: ["--tab"],
    requiresTab: true,
  },
  network: {
    name: "network",
    usage: [
      "bb-browser network requests [filter] [options] --tab <tabId>",
      "bb-browser network route <pattern> [--abort | --body <json> [--status <n>]] --tab <tabId>",
      "bb-browser network unroute [pattern] --tab <tabId>",
      "bb-browser network clear --tab <tabId>",
    ],
    summary: "查看、拦截或清空当前标签页的网络请求。",
    options: [
      "--with-body",
      { flag: "--exclude-static", description: "requests：排除静态资源" },
      "--method",
      "--status",
      "--abort",
      "--body",
      { flag: "--since", description: "requests：从指定 seq 起增量查询" },
      { flag: "--filter", description: "requests：按 URL/文字过滤（与位置参数 [filter] 等价）" },
      { flag: "--limit", description: "requests：限制返回条数" },
      "--tab",
    ],
    requiresTab: true,
  },
  console: {
    name: "console",
    usage: ["bb-browser console [--clear] [--since <seq>] --tab <tabId>"],
    summary: "查看或清空页面控制台消息。",
    options: [
      { flag: "--clear", description: "清空控制台记录" },
      "--since",
      "--tab",
    ],
    requiresTab: true,
  },
  errors: {
    name: "errors",
    usage: ["bb-browser errors [--clear] [--since <seq>] --tab <tabId>"],
    summary: "查看或清空页面 JS 错误。",
    options: [
      { flag: "--clear", description: "清空错误记录" },
      "--since",
      "--tab",
    ],
    requiresTab: true,
  },
  cookies: {
    name: "cookies",
    usage: ["bb-browser cookies [--filter <str>] --tab <tabId>"],
    summary: "查看当前页面可访问的 cookies。",
    options: [
      { flag: "--filter", description: "按名称/值/域名过滤" },
      "--tab",
    ],
    requiresTab: true,
  },
  source: {
    name: "source",
    usage: ["bb-browser source grep <pattern> --tab <tabId>"],
    summary: "搜索已加载的 JS 源码。",
    args: [
      ["grep", "子命令"],
      ["pattern", "要搜索的文本/正则"],
    ],
    options: ["--tab"],
    requiresTab: true,
  },
  trace: {
    name: "trace",
    usage: [
      "bb-browser trace start [--tab <tabId>]",
      "bb-browser trace events [--since <seq>] [--type <t>] [--filter <str>] [--limit <n>] [--exclude-static] [--tab <tabId>]",
      "bb-browser trace body <requestId> [--tab <tabId>]",
      "bb-browser trace stop",
      "bb-browser trace status",
    ],
    summary: "录制并查询操作 + 网络的统一时间线（--tab 可选）。",
    options: [
      { flag: "--since", description: "events：从指定 seq 起查询" },
      "--type",
      { flag: "--filter", description: "events：URL 或文字过滤" },
      { flag: "--limit", description: "events：限制返回条数" },
      { flag: "--exclude-static", description: "events：排除静态资源" },
      "--request-id",
      { flag: "--tab", description: "标签页短 ID（可选）" },
    ],
  },
  site: {
    name: "site",
    usage: [
      "bb-browser site list",
      "bb-browser site search <query>",
      "bb-browser site info <name>",
      "bb-browser site recommend [--days <n>]",
      "bb-browser site update",
      "bb-browser site <name> [args...]",
      "bb-browser site run <name> [args...]",
    ],
    summary: "管理并运行网站 adapter（社区库 + ~/.bb-browser/sites 本地覆盖）。",
    options: [
      "--jq",
      "--days",
      { flag: "--tab", description: "可选：在指定标签页中执行 adapter" },
    ],
    passthrough: true,
  },
  daemon: {
    name: "daemon",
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
      { label: "--foreground", description: "前台运行 daemon（等同 daemon run）" },
      { label: "-p, --port <port>", description: "daemon HTTP 监听端口（透传 daemon，默认 19824；区别于全局 Chrome CDP --cdp-port/--port）" },
      { label: "--host <host>", description: "daemon HTTP 监听地址（透传 daemon）" },
      { label: "--cdp-port <port>", description: "Chrome CDP 端口（透传 daemon）" },
      { label: "--cdp-host <host>", description: "Chrome CDP host（透传 daemon）" },
      { label: "--cdp-ws-url <url>", description: "Browser-level CDP WebSocket URL" },
      { label: "--no-chrome", description: "不自动管理 Chrome" },
      { label: "--token <token>", description: "Bearer 认证 token（透传 daemon）" },
      { label: "--hub <url>", description: "启用 Hub 模式（透传 daemon）" },
      { label: "--hub-token <token>", description: "Hub 认证 token（透传 daemon）" },
    ],
    passthrough: true,
  },
  config: {
    name: "config",
    usage: [
      "bb-browser config [list]",
      "bb-browser config get update-interval",
      "bb-browser config set update-interval <duration>",
      "bb-browser config unset update-interval",
    ],
    summary:
      "查看/修改本机 CLI 配置（~/.bb-browser/config.json）。当前配置项：update-interval" +
      "（npm registry 更新检查间隔，默认 6h，格式 <正整数><m|h|d>，范围 1m ~ 30d）。" +
      "环境变量 BB_BROWSER_UPDATE_INTERVAL 优先级高于配置文件。",
    args: [
      ["update-interval", "更新检查间隔，例如 30m、6h、1d"],
    ],
  },
  guide: {
    name: "guide",
    usage: ["bb-browser guide"],
    summary: "查看如何把任意网站封装成 site adapter。",
  },
  star: {
    name: "star",
    usage: ["bb-browser star"],
    summary: "给维护中的 fork 仓库点 Star（需要已登录 gh）。",
  },
};

/** Commands whose unknown / foreign flags are passed through to adapters or the daemon process. */
export const PASSTHROUGH_COMMANDS: ReadonlySet<string> = new Set(
  Object.values(COMMAND_REGISTRY)
    .filter((cmd) => cmd.passthrough)
    .map((cmd) => cmd.name),
);

/** Commands that require `--tab` (derived from `COMMAND_REGISTRY`). */
export const TAB_REQUIRED_COMMANDS: ReadonlySet<string> = new Set(
  Object.values(COMMAND_REGISTRY)
    .filter((cmd) => cmd.requiresTab)
    .map((cmd) => cmd.name),
);

function isCommandFlagEntry(spec: CommandOptionSpec): spec is CommandFlagEntry {
  return typeof spec === "object" && "flag" in spec;
}

/**
 * Returns the set of all flag tokens (global + command-specific, including aliases)
 * accepted by `command`, or `null` when `command` is unknown or not registered.
 */
export function getAllowedFlagTokensForCommand(command: string): ReadonlySet<string> | null {
  const canonical = normalizeCommand(command);
  const def = COMMAND_REGISTRY[canonical];
  if (!def) return null;

  const allowed = new Set<string>(GLOBAL_FLAG_TOKENS);
  for (const opt of def.options ?? []) {
    const flagName = typeof opt === "string"
      ? opt
      : isCommandFlagEntry(opt)
        ? opt.flag
        : null;
    if (!flagName) continue;
    const flagDef = FLAG_BY_NAME[flagName];
    if (!flagDef) continue;
    allowed.add(flagDef.name);
    if (flagDef.aliases) {
      for (const alias of flagDef.aliases) allowed.add(alias);
    }
  }
  return allowed;
}

/** Resolve a command's option rows for per-command `--help` rendering. */
export function getCommandOptionHelpLines(command: string): HelpLine[] {
  const def = COMMAND_REGISTRY[normalizeCommand(command)];
  if (!def?.options?.length) return [];

  const lines: HelpLine[] = [];
  for (const opt of def.options) {
    if (typeof opt === "string") {
      const flagDef = FLAG_BY_NAME[opt];
      if (!flagDef) throw new Error(`Unknown flag in COMMAND_REGISTRY[${command}]: ${opt}`);
      lines.push([formatFlagLabel(flagDef, false), flagDef.description]);
    } else if (isCommandFlagEntry(opt)) {
      const flagDef = FLAG_BY_NAME[opt.flag];
      if (!flagDef) throw new Error(`Unknown flag in COMMAND_REGISTRY[${command}]: ${opt.flag}`);
      lines.push([
        opt.label ?? formatFlagLabel(flagDef, false),
        opt.description ?? flagDef.description,
      ]);
    } else {
      lines.push([opt.label, opt.description]);
    }
  }
  return lines;
}

/** Global options rendered in `bb-browser --help`, derived directly from `FLAG_REGISTRY`. */
export function getGlobalOptionHelpLines(): HelpLine[] {
  return FLAG_REGISTRY
    .filter((def) => def.scope !== "legacy-passthrough")
    .map((def) => [
      formatFlagLabel(def, true),
      def.globalDescription ?? def.description,
    ]);
}

/** Render the `选项：` block for global `bb-browser --help`. */
export function renderGlobalOptionsHelp(): string {
  const lines = getGlobalOptionHelpLines();
  const width = Math.max(...lines.map(([flag]) => flag.length)) + 2;
  return [
    "选项：",
    ...lines.map(([flag, description]) => `  ${flag.padEnd(width)}${description}`),
  ].join("\n");
}
