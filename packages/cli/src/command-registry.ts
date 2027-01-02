/**
 * CLI command registry — the single declarative source for per-command
 * metadata: help text, positional/option specs, `--tab` semantics, `--jq`
 * scope, raw-argv passthrough, and the global flag table consumed by the
 * argument parser.
 *
 * This module is intentionally dependency-free apart from command aliasing so
 * it can be imported by the parser, error renderer, site-arg parser, and the
 * help renderer without pulling in `index.ts` (which runs `main()`).
 *
 * The help copy below is byte-identical to the historical `command-help.ts`
 * content; `command-help.ts` only renders it. Behavioral validation that is
 * command-specific (missing refs, timeout ranges, ...) still lives in the
 * dispatch switch / command modules; this registry owns cross-cutting
 * metadata and the parser flag table.
 */

import { normalizeCommand } from "./command-alias.js";

export type HelpLine = [flag: string, description: string];

/** Help-only shape of a registered command. */
export interface CommandHelpEntry {
  usage: string[];
  summary: string;
  args?: HelpLine[];
  options?: HelpLine[];
  /** Optional free-form notes rendered after options (e.g. timeout semantics). */
  notes?: string[];
}

/**
 * How a command treats `--tab` at the top-level dispatch guard.
 *
 * - `required`: `TAB_REQUIRED_COMMANDS` — missing `--tab` is a usage error.
 * - `tab-or-domain`: `eval` accepts `--tab` or `--domain` (mutually exclusive
 *   requirement enforced inside the eval case).
 * - `optional`: `--tab` is accepted/forwarded but never globally required
 *   (`open`, `batch`, `trace`, `record`, `auth`, `site`, `tab`). `auth login`
 *   enforces its own tab requirement inside the auth command.
 * - `none`: not a tab-scoped command.
 */
export type TabRequirement = "required" | "tab-or-domain" | "optional" | "none";

/**
 * A registered CLI command. Help fields mirror {@link CommandHelpEntry};
 * the semantic fields drive parser/dispatch/error behavior and are the
 * extension points for later waves (#287/#290/#291/#299).
 */
export interface CommandDefinition extends CommandHelpEntry {
  /** Canonical command name (aliases resolved via {@link normalizeCommand}). */
  name: string;
  /** `--tab` enforcement class. Defaults to `"none"`. */
  tab: TabRequirement;
  /** Whether `--jq` is supported (currently only `site`). */
  jq: boolean;
  /** Raw argv is forwarded to a child subsystem instead of parsed strictly. */
  passthrough?: "site" | "daemon";
  /** Hidden from user-facing help (background worker commands). */
  internal?: boolean;
  /**
   * Reserved: commands that are CLI-only and should not be exposed through
   * the hub clip / MCP surface. Populated by later issues; the current hub
   * registration is driven independently by `packages/shared`.
   */
  cliOnly?: boolean;
  /** Reserved: declared subcommands (e.g. `network requests|route|...`). */
  subcommands?: readonly string[];
  /** Subcommands that require `--tab` in standalone CLI mode (e.g. `record start`, `auth login`). */
  subcommandTabRequired?: readonly string[];
}

/** Value type of a global parser flag. */
export type FlagKind = "string" | "int" | "nonneg-int" | "positive-number" | "nonnegative-number" | "timeout-ms" | "boolean";

/**
 * One parser token. Short aliases (`-d`, `-s`, `-h`, ...) are separate specs
 * sharing the same `field`. The `name` always includes leading dashes.
 */
export interface FlagSpec {
  name: string;
  field: string;
  kind: FlagKind;
  /** `--jq` implies `--json` output. */
  alsoJson?: boolean;
  /** Collect repeated occurrences into an array (`--header`). */
  repeatable?: boolean;
}

export const COMMON_OPTIONS: HelpLine[] = [
  ["--json", "以 JSON 格式输出"],
];

const TAB_OPTION: HelpLine = ["--tab <tabId>", "标签页短 ID（open 输出，必需）"];
const WAIT_FOR_OPTION: HelpLine = ["--wait-for <js>", "等待布尔 JS 表达式为真（导航/渲染完成）"];
const WAIT_NETWORK_IDLE_OPTION: HelpLine = ["--wait-network-idle", "等待连续 500ms 无在途网络请求"];
const WAIT_TIMEOUT_OPTION: HelpLine = ["--timeout <ms>", "等待总超时，默认 5000，最大 2147483647"];

const COMMAND_HELP_RAW: Record<string, CommandHelpEntry> = {
  open: {
    usage: [
      "bb-browser open [url] [--tab <tabId>] [--wait-for <js>] [--wait-network-idle] [--timeout <ms>]",
    ],
    summary: "打开 URL。省略 --tab 且省略 url 时创建 about:blank 空白标签页；输出 tab 短 ID 供后续命令使用。",
    args: [["url", "要打开的 URL（http/https/about:blank 等；省略 --tab 时可省略以创建空白页）"]],
    options: [
      ["--tab <tabId>", "在已有标签页中打开（不新建）"],
      WAIT_FOR_OPTION,
      WAIT_NETWORK_IDLE_OPTION,
      WAIT_TIMEOUT_OPTION,
    ],
    notes: [
      "等待超时只表示页面条件未在时限内满足：新标签页已创建并保留，不会自动关闭。",
      "错误输出会带上该标签页 ID：--json 的 error.tab（及不同的完整 target id 时的 error.tabId），文本模式的 tab: <id>。",
      "可带该 ID 继续等待/检查，或用 bb-browser close --tab <id> 关闭。",
    ],
  },
  batch: {
    usage: [
      'bb-browser batch "<cmd1>" "<cmd2>" ... [--continue-on-error] [--timeout <ms>] [--tab <tabId>]',
      "bb-browser batch --stdin [--continue-on-error] [--timeout <ms>] [--tab <tabId>]",
    ],
    summary: "在单次 CLI 调用与单次 daemon POST /batch 请求中顺序执行多条命令；自动将 open 返回的 tab ID 传递给后续省略 --tab 的步骤。",
    args: [["commands...", "按顺序执行的命令字符串列表（使用 --stdin 时省略）"]],
    options: [
      ["--stdin", "从标准输入读取命令（支持 JSONL 请求对象/参数数组或每行一条命令）"],
      ["--continue-on-error", "某步失败后继续执行后续步骤（默认遇错即停）"],
      ["--timeout <ms>", "整个批处理的总超时时间（毫秒）"],
      ["--tab <tabId>", "为未显式指定 --tab 的步骤提供默认标签页短 ID"],
    ],
  },
  goto: {
    usage: ["bb-browser goto <url> --tab <tabId> [--wait-for <js>] [--wait-network-idle] [--timeout <ms>]"],
    summary: "在当前标签页导航到新 URL，保留标签页上下文。",
    args: [["url", "目标 URL"]],
    options: [
      WAIT_FOR_OPTION,
      WAIT_NETWORK_IDLE_OPTION,
      WAIT_TIMEOUT_OPTION,
      TAB_OPTION,
    ],
  },
  snap: {
    usage: ["bb-browser snap [options] --tab <tabId>"],
    summary: "获取页面可访问性树快照，返回可交互元素的 ref（别名：snapshot）。",
    options: [
      ["-i, --interactive", "只输出可交互元素"],
      ["-c, --compact", "移除空结构节点"],
      ["-d, --depth <n>", "限制树深度"],
      ["-s, --selector <sel>", "限定 CSS 选择器范围"],
      ["--diff", "与该标签页最近一次兼容快照比较，只输出新增/删除/变化行"],
      WAIT_FOR_OPTION,
      WAIT_NETWORK_IDLE_OPTION,
      WAIT_TIMEOUT_OPTION,
      TAB_OPTION,
    ],
  },
  click: {
    usage: ["bb-browser click <ref> --tab <tabId> [--force] [--wait-for <js>] [--wait-network-idle] [--timeout <ms>]"],
    summary: "点击快照 ref 对应的元素；点击触发导航时可等待新文档渲染完成。",
    args: [["ref", "快照中的元素 ref（如 @3）"]],
    options: [
      ["--force", "跳过可见性、禁用和遮挡等可操作性检查"],
      WAIT_FOR_OPTION,
      WAIT_NETWORK_IDLE_OPTION,
      WAIT_TIMEOUT_OPTION,
      TAB_OPTION,
    ],
  },
  dblclick: {
    usage: [
      "bb-browser dblclick <ref> [--button left|right|middle] --tab <tabId> [--force] [--wait-for <js>] [--wait-network-idle] [--timeout <ms>]",
    ],
    summary: "双击快照 ref 对应的元素（默认左键，clickCount 1→2）；触发导航时可等待新文档渲染完成。",
    args: [["ref", "快照中的元素 ref（如 @3）"]],
    options: [
      ["--button <button>", "鼠标按键：left（默认）、right、middle"],
      ["--force", "跳过可见性、禁用和遮挡等可操作性检查"],
      WAIT_FOR_OPTION,
      WAIT_NETWORK_IDLE_OPTION,
      WAIT_TIMEOUT_OPTION,
      TAB_OPTION,
    ],
  },
  drag: {
    usage: ["bb-browser drag <sourceRef> <targetRef> [--button left|right|middle] --tab <tabId>"],
    summary: "从源元素按下并插值移动到目标元素后释放，用于 HTML5 拖放、滑块、画布等手势。",
    args: [
      ["sourceRef", "拖拽起点元素的 ref"],
      ["targetRef", "拖拽终点元素的 ref"],
    ],
    options: [
      ["--button <button>", "鼠标按键：left（默认）、right、middle"],
      TAB_OPTION,
    ],
  },
  mouse: {
    usage: [
      "bb-browser mouse move <x> <y> --tab <tabId>",
      "bb-browser mouse down [x] [y] [--button left|right|middle] --tab <tabId>",
      "bb-browser mouse up [x] [y] [--button left|right|middle] --tab <tabId>",
      "bb-browser mouse wheel <deltaX> <deltaY> [x] [y] --tab <tabId>",
    ],
    summary: "原始鼠标输入：移动、按下、释放或滚轮；省略坐标时复用上一次指针位置。",
    args: [
      ["action", "子动作：move | down | up | wheel"],
      ["x y", "视口坐标（move 必填；down/up 可省略以复用上次位置）"],
      ["deltaX deltaY", "滚轮增量（wheel 必填）"],
    ],
    options: [
      ["--button <button>", "down/up 使用的按键：left（默认）、right、middle"],
      TAB_OPTION,
    ],
    notes: [
      "这是不绑定元素 ref 的底层指针原语，远程 Hub 调用默认关闭（敏感命令）；本地 CLI 不受影响。",
    ],
  },
  hover: {
    usage: ["bb-browser hover <ref> --tab <tabId>"],
    summary: "悬停在快照 ref 对应的元素上。",
    args: [["ref", "快照中的元素 ref"]],
    options: [TAB_OPTION],
  },
  fill: {
    usage: ["bb-browser fill <ref> <text> --tab <tabId> [--force] [--wait-for <js>] [--wait-network-idle] [--timeout <ms>]"],
    summary: "清空输入框并填入新文本。",
    args: [
      ["ref", "快照中的元素 ref"],
      ["text", "要填入的文本"],
    ],
    options: [
      ["--force", "跳过可见性、禁用、只读等可操作性检查"],
      WAIT_FOR_OPTION,
      WAIT_NETWORK_IDLE_OPTION,
      WAIT_TIMEOUT_OPTION,
      TAB_OPTION,
    ],
  },
  type: {
    usage: ["bb-browser type <ref> <text> --tab <tabId> [--force] [--wait-for <js>] [--wait-network-idle] [--timeout <ms>]"],
    summary: "向输入框逐字符输入文本（不清空已有内容）。",
    args: [
      ["ref", "快照中的元素 ref"],
      ["text", "要输入的文本"],
    ],
    options: [
      ["--force", "跳过可见性、禁用、只读等可操作性检查"],
      WAIT_FOR_OPTION,
      WAIT_NETWORK_IDLE_OPTION,
      WAIT_TIMEOUT_OPTION,
      TAB_OPTION,
    ],
  },
  check: {
    usage: ["bb-browser check <ref> --tab <tabId>"],
    summary: "勾选复选框。",
    args: [["ref", "快照中的元素 ref"]],
    options: [TAB_OPTION],
  },
  uncheck: {
    usage: ["bb-browser uncheck <ref> --tab <tabId>"],
    summary: "取消勾选复选框。",
    args: [["ref", "快照中的元素 ref"]],
    options: [TAB_OPTION],
  },
  select: {
    usage: ["bb-browser select <ref> <value> --tab <tabId>"],
    summary: "在原生下拉框中选择指定值。",
    args: [
      ["ref", "快照中的元素 ref"],
      ["value", "选项值"],
    ],
    options: [TAB_OPTION],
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
      TAB_OPTION,
    ],
  },
  download: {
    usage: [
      "bb-browser download <url|ref> <path> [--timeout <ms>] --tab <tabId>",
      "bb-browser download wait <path> [--timeout <ms>] [--since <seq>] --tab <tabId>",
      "bb-browser download list [--since <seq>] --tab <tabId>",
    ],
    summary: "下载页面图片或浏览器触发的下载文件到本地（支持图片 URL、<img> ref、触发下载的元素 ref，以及 wait/list 子命令）。",
    args: [
      ["url|ref", "图片 URL、<img> ref，或触发浏览器下载的链接/按钮 ref"],
      ["path", "输出文件路径"],
    ],
    options: [
      ["--timeout <ms>", "等待浏览器下载完成的超时（毫秒，默认 30000）"],
      ["--since <seq>", "wait/list：仅匹配指定 seq 之后的下载事件"],
      TAB_OPTION,
    ],
  },
  eval: {
    usage: [
      'bb-browser eval "<js>" [--tab <tabId> | --domain <host>] [--args <json>] [--timeout <ms>] [--scoped]',
      'bb-browser eval --file <path> [--tab <tabId> | --domain <host>] [--args <json>] [--timeout <ms>] [--scoped]',
      'bb-browser eval --stdin [--tab <tabId> | --domain <host>] [--args <json>] [--timeout <ms>] [--scoped]',
      'bb-browser eval - [--tab <tabId> | --domain <host>] [--args <json>] [--timeout <ms>] [--scoped]',
    ],
    summary: "在页面上下文执行 JavaScript（支持 await Promise）。默认共享当前 tab 的页面顶层作用域，顶层 const/let/class 会持久保留，重复声明报 SyntaxError；可用 IIFE 包裹或加 --scoped 隔离。",
    args: [["script", "要执行的 JavaScript 源码；传 - 表示从标准输入读取（等价 --stdin）。与 --file/--stdin 互斥"]],
    options: [
      ["--tab <tabId>", "标签页短 ID（与 --domain 二选一）"],
      ["--domain <host>", "按域名自动路由到匹配的标签页（或新建）"],
      ["--file <path>", "从 UTF-8 文件读取脚本（自动去除开头 BOM）；与位置参数、--stdin 互斥，文件路径不会发给 daemon"],
      ["--stdin", "从标准输入读取脚本（与位置参数、--file 互斥）；请用管道传入，TTY 终端下请改用 --file"],
      ["--args <json>", "作为 IIFE 第一个参数传入的 JSON"],
      ["--timeout <ms>", "单条 eval 的执行超时（毫秒），默认 30000；可用 BB_BROWSER_TIMEOUT 修改默认值"],
      ["--scoped", "在独立函数作用域内执行：顶层 const/let/class/var 不持久保留到页面，可重复声明同名变量（默认共享页面顶层作用域）"],
    ],
    notes: [
      "脚本来源四选一：位置参数、--file、--stdin 或位置参数 -；同时给出多个来源会报用法错误。",
      "文件或标准输入为空（或仅含空白）时直接报错，不会执行空脚本；脚本请求体超过 daemon 约 1 MiB 上限时在发送前报错，请拆分脚本。",
      "--file/--stdin/- 仅用于直接执行的 eval；batch --stdin 读取的是命令流，batch 内的 eval 仍请使用内联脚本。",
    ],
  },
  wait: {
    usage: [
      "bb-browser wait <selector> [--state visible|hidden|attached|detached] [--timeout <ms>] --tab <tabId>",
      "bb-browser wait <ms>",
      "bb-browser wait --text <substring> [--timeout <ms>] --tab <tabId>",
      "bb-browser wait --url <pattern> [--timeout <ms>] --tab <tabId>",
      "bb-browser wait --load <load|domcontentloaded|networkidle> [--timeout <ms>] --tab <tabId>",
      'bb-browser wait --fn "<js>" [--timeout <ms>] --tab <tabId>',
    ],
    summary: "等待页面元素状态、可见文本、URL 模式、加载状态、布尔 JS 条件或固定毫秒数。六种模式互斥。",
    args: [
      ["selector|ms", "CSS 选择器，或纯数字毫秒延迟（非负整数，上限 2147483647）"],
    ],
    options: [
      ["--state <state>", "选择器目标状态：visible（默认）| hidden | attached | detached"],
      ["--text <str>", "等待页面可见文本（document.body.innerText）包含指定子串"],
      ["--url <pattern>", "等待 window.location.href 匹配 glob（*、?）或包含子串"],
      ["--load <state>", "等待文档加载状态：load | domcontentloaded | networkidle"],
      ["--fn <js>", "轮询布尔 JavaScript 表达式（支持 await Promise）直到为真"],
      WAIT_TIMEOUT_OPTION,
      TAB_OPTION,
    ],
    notes: [
      "固定毫秒模式（wait <ms>）为纯本地等待，不需要 --tab，也不会拉起 daemon；其余模式均需 --tab。",
      "超时默认 5000ms，最大 2147483647ms；超时或条件不满足时退出码为 1。",
    ],
  },
  get: {
    usage: [
      "bb-browser get <text|url|title|value|html> [ref] --tab <tabId>",
      "bb-browser get attr <name> <ref> --tab <tabId>",
      "bb-browser get count <selector> --tab <tabId>",
      "bb-browser get box <ref|selector> --tab <tabId>",
    ],
    summary: "获取元素文本/任意属性/数量/边界框或页面级信息（url、title）。",
    args: [
      ["attribute", "text | url | title | value | html | attr | count | box"],
      ["args", "对应 ref、属性名或 CSS 选择器（url/title 可省略）"],
    ],
    options: [
      ["-s, --selector <sel>", "用于 get count / get box 的 CSS 选择器"],
      TAB_OPTION,
    ],
  },
  read: {
    usage: [
      "bb-browser read --tab <tabId> [--selector <sel>] [--outline] [--filter <pattern>] [--raw] [--json]",
      "bb-browser read <url> [--llms index|full] [--require-md] [--outline] [--filter <pattern>] [--raw] [--json]",
    ],
    summary: "提取页面可读 Markdown：传 --tab 时从活动标签页提取主内容并去除导航/脚本样板；传 URL 时直连获取（不启动 Chrome），支持 Accept: text/markdown 协商、.md 回退、llms.txt 发现与 HTML 可读性提取。",
    args: [
      ["url", "可选目标 URL；传入时直接通过 HTTP 获取（不启动 Chrome），省略时需配合 --tab"],
    ],
    options: [
      ["--tab <tabId>", "标签页短 ID（省略 url 时必需）"],
      ["--outline", "仅输出 Markdown 标题大纲树"],
      ["--filter <pattern>", "仅保留匹配正则或关键字的章节"],
      ["-s, --selector <sel>", "限定活动标签页提取的 CSS 选择器范围"],
      ["--raw", "返回未加工的原始 Markdown 或 HTML 文本"],
      ["--llms <index|full>", "向上发现最近的 llms.txt（index）或 llms-full.txt（full）（仅直连 URL 模式）"],
      ["--require-md", "仅接受原生 Markdown 或 .md 回退，无法获取时直接失败（仅直连 URL 模式）"],
      ["--timeout <ms>", "直连 URL 请求超时（毫秒，默认 15000）"],
      ["--allowed-domains <list>", "逗号分隔的允许域名白名单（作用于初始 URL 与每次重定向）"],
      ["--content-boundaries", "使用随机 nonce 边界包裹返回的不可信页面内容"],
    ],
  },
  find: {
    usage: [
      "bb-browser find <role|text|label|testid|css> <query> [action] [action-args...] --tab <tabId>",
      "bb-browser find role <role> [--name <accessible-name>] [--exact] [--nth <i>] [action ...]",
    ],
    summary:
      "按 CSS、文本、ARIA 角色、关联 label 或 test id 查找元素；不带 action 时返回匹配列表，带 action 时对命中元素执行 click/fill/type/check/select/get 等操作。",
    args: [
      ["kind", "定位种类：role | text | label | testid | css"],
      ["query", "查询值（角色名、可见文本、label 文本、test id 或 CSS 选择器）"],
      ["action", "可选动作：click/dblclick/hover/fill/type/check/uncheck/select/get"],
      ["action-args", "动作参数（fill/type 的文本、select 的值、get 的属性名）"],
    ],
    options: [
      ["--name <name>", "role 定位的 accessible name 过滤（默认子串、大小写不敏感）"],
      ["--exact", "文本/名称精确匹配（默认归一化空白后的子串匹配）"],
      ["--nth <i>", "带 action 时选择第几个匹配（0 起始，默认 0）；不能与快照 ref 同用"],
      ["--limit <n>", "无 action 时返回的最大条数（默认 50，上限 500）"],
      TAB_OPTION,
    ],
    notes: [
      "文本匹配默认取最深命中元素；label 定位返回关联的表单控件本身（含包裹式 label）。",
      "匹配多个且未指定 --nth 时，action 默认作用于第 0 个并在警告中列出候选。",
      "无匹配时返回成功空列表（matches: []），不报错；非法 CSS 或越界 --nth 才报错。",
    ],
  },
  clipboard: {
    usage: [
      "bb-browser clipboard read --tab <tabId>",
      "bb-browser clipboard write <text> --tab <tabId>",
    ],
    summary: "通过页面 Clipboard API 读取或写入剪贴板文本（需要安全上下文 https:// 或 http://localhost）。",
    args: [
      ["action", "read | write"],
      ["text", "要写入剪贴板的文本（仅 write 必需）"],
    ],
    options: [TAB_OPTION],
  },
  screenshot: {
    usage: ["bb-browser screenshot [path] [options] --tab <tabId>"],
    summary: "截取当前页面、指定元素或整页并保存为图片（默认 PNG）。",
    args: [["path", "输出文件路径（默认写入系统临时目录，扩展名随 --format）"]],
    options: [
      ["--full", "截取整页（包含视口外内容）；与 --ref 互斥"],
      ["--ref <ref>", "只截取指定元素（snapshot 中的编号，可带 @ 前缀）；与 --full 互斥"],
      ["--format <png|jpeg|webp>", "输出图片格式，默认 png（jpeg 也接受 jpg 别名）"],
      ["--quality <0-100>", "JPEG/WebP 压缩质量；PNG 无损，不支持该选项"],
      ["--annotate", "在截图上叠加可交互元素编号并输出 ref 图例"],
      ["--if-changed", "与该标签页上次基线 PNG 做像素比对，无变化时跳过落盘并省略 dataUrl"],
      ["--threshold <0-1>", "像素变化比例阈值（0-1，默认 0），配合 --if-changed 使用"],
      ["--wait-for <js>", "截图前轮询布尔 JS 表达式，直到为真"],
      ["--wait-network-idle", "截图前等待网络空闲（连续 500ms 无在途请求）"],
      ["--timeout <ms>", "--wait-for / --wait-network-idle 的总超时，默认 5000，最大 2147483647"],
      TAB_OPTION,
    ],
  },
  diff: {
    usage: [
      "bb-browser diff screenshot --baseline <file> [--output <diff.png>] [--threshold <0-1>] [--full|--ref <ref>|--selector <sel>] --tab <tabId>",
      "bb-browser diff url <url1> <url2> --screenshot [--output <diff.png>] [--threshold <0-1>] [--full]",
    ],
    summary: "在像素级比对当前页面截图与基线 PNG，或比对两个 URL 的视觉渲染差异并输出红色高亮差异图。",
    args: [
      ["subcommand", "screenshot | url"],
      ["url1", "第一个目标 URL（仅 diff url 使用）"],
      ["url2", "第二个目标 URL（仅 diff url 使用）"],
    ],
    options: [
      ["--baseline <file>", "本地基线 PNG 文件路径（diff screenshot 必需）"],
      ["--output <diff.png>", "红色高亮差异图 PNG 的输出路径（默认写入系统临时目录）"],
      ["--threshold <0-1>", "像素变化比例阈值（0-1，默认 0）"],
      ["--screenshot", "对两个 URL 执行视觉截图比对（diff url 必需）"],
      ["--full", "截取整页（包含视口外内容）；与 --ref / --selector 互斥"],
      ["--ref <ref>", "只截取指定元素（diff screenshot）；与 --full / --selector 互斥"],
      ["--selector <sel>", "只截取匹配 CSS 选择器的元素（diff screenshot）；与 --full / --ref 互斥"],
      ["--tab <tabId>", "标签页短 ID（diff screenshot 必需，diff url 不需要）"],
    ],
  },
  pdf: {
    usage: ["bb-browser pdf [path] [options] --tab <tabId>"],
    summary: "把当前页面打印为 PDF 并保存到本地（远程 Hub 默认禁用）。",
    args: [["path", "输出 PDF 文件路径（默认写入系统临时目录）"]],
    options: [
      ["--landscape", "横向排版（默认纵向）"],
      ["--print-background", "打印背景色与图片（默认不打印）"],
      ["--header-footer", "输出页眉页脚（默认不输出）"],
      ["--prefer-css-page-size", "优先使用页面 CSS @page 尺寸（忽略纸张宽高）"],
      ["--scale <n>", "打印缩放比例（正数，默认 1）"],
      ["--paper-width <in>", "纸张宽度（英寸，正数）"],
      ["--paper-height <in>", "纸张高度（英寸，正数）"],
      ["--margin-top <in>", "上页边距（英寸，非负数）"],
      ["--margin-bottom <in>", "下页边距（英寸，非负数）"],
      ["--margin-left <in>", "左页边距（英寸，非负数）"],
      ["--margin-right <in>", "右页边距（英寸，非负数）"],
      ["--page-ranges <ranges>", "打印页码范围，如 1-3,5"],
      TAB_OPTION,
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
      ["--wait-network-idle", "发送按键前等待网络空闲（连续 500ms 无在途请求）"],
      ["--timeout <ms>", "--wait-for / --wait-network-idle 的总超时，默认 5000，最大 2147483647"],
      TAB_OPTION,
    ],
  },
  scroll: {
    usage: [
      "bb-browser scroll <up|down|left|right> [pixels] [--selector <sel>] --tab <tabId>",
      "bb-browser scroll into-view <ref|selector> --tab <tabId>",
    ],
    summary: "滚动页面、指定 CSS 选择器容器，或将元素滚动到视口中央。",
    args: [
      ["direction", "滚动方向：up | down | left | right | into-view"],
      ["pixels|target", "滚动像素数（方向滚动）或目标元素 ref/selector（into-view）"],
    ],
    options: [
      ["-s, --selector <sel>", "指定要滚动的容器 CSS 选择器（或 into-view 的目标选择器）"],
      TAB_OPTION,
    ],
    notes: [
      "默认在视口中心向上查找可滚动容器，并穿透 open shadow root；到边界或没有可滚容器时文本模式输出警告（退出码仍为 0），JSON 中 scrollOffset.scrolled 为 false。",
      "方向滚动的 --selector 支持简单选择器命中 shadow root 内容器；跨 shadow 边界的后代组合选择器（如 host main）受 CSS 限制无法匹配。scroll into-view 建议使用 snap 得到的 @N ref 或 text=/role= 等结构化 locator；裸 CSS 选择器不能跨 shadow 边界解析。",
    ],
  },
  resize: {
    usage: [
      "bb-browser resize <width> <height> [--scale <n>] [--mobile] --tab <tabId>",
    ],
    summary: "通过 CDP 设备指标模拟调整当前标签页视口尺寸（CSS 像素）。",
    args: [
      ["width", "视口宽度（正整数，CSS 像素）"],
      ["height", "视口高度（正整数，CSS 像素）"],
    ],
    options: [
      ["--scale <n>", "设备像素比 DPR（正数，允许小数，如 2.625；默认 1）"],
      ["--mobile", "按移动端视口行为模拟（mobile=true）"],
      TAB_OPTION,
    ],
    notes: [
      "仅在显式调用时才会发送 Emulation.setDeviceMetricsOverride；未设置过模拟的标签页在 attach/重连时不会产生任何 Emulation 调用。",
      "重置视口与其它模拟项请使用 emulate --reset。",
    ],
  },
  emulate: {
    usage: [
      "bb-browser emulate [--device <name>] [--color-scheme <light|dark|no-preference>] [--reduced-motion <reduce|no-preference>] [--media <screen|print>] [--mobile] [--scale <n>] [--reset] --tab <tabId>",
    ],
    summary: "模拟命名设备、移动端触控视口，或 CSS 媒体特性（配色方案、减弱动效、媒体类型）；--reset 清除全部模拟覆盖。",
    args: [],
    options: [
      ["--device <name>", "命名设备预设（大小写不敏感）：iPhone 15、iPhone 15 Pro、iPhone 14、iPhone SE、Pixel 7、iPad Pro 11；同时设置视口、UA 与触控"],
      ["--color-scheme <scheme>", "模拟 prefers-color-scheme：light、dark 或 no-preference"],
      ["--reduced-motion <motion>", "模拟 prefers-reduced-motion：reduce 或 no-preference"],
      ["--media <type>", "模拟 CSS media type：screen 或 print"],
      ["--mobile", "启用移动端视口与触控模拟（无 --device/历史视口时使用默认移动视口 390x844@2）"],
      ["--scale <n>", "覆盖设备像素比 DPR（正数；需配合 --device、--mobile 或此前的 resize）"],
      ["--reset", "清除当前标签页的全部模拟覆盖（视口、UA、触控、CSS 媒体）；不能与其它选项同时使用"],
      TAB_OPTION,
    ],
    notes: [
      "多次调用的媒体特性（配色方案、减弱动效、media）按字段增量合并，未指定的项保持不变。",
      "远程 Hub 调用默认被拒绝（敏感命令）；本地 CLI 不受影响，需显式设置 BB_ALLOW_SENSITIVE_REMOTE=1 才允许远程调用。",
    ],
  },
  back: {
    usage: ["bb-browser back --tab <tabId>"],
    summary: "浏览器后退。",
    options: [TAB_OPTION],
  },
  forward: {
    usage: ["bb-browser forward --tab <tabId>"],
    summary: "浏览器前进。",
    options: [TAB_OPTION],
  },
  reload: {
    usage: ["bb-browser reload --tab <tabId>"],
    summary: "刷新当前标签页。",
    options: [TAB_OPTION],
  },
  close: {
    usage: ["bb-browser close --tab <tabId>"],
    summary: "关闭当前标签页。",
    options: [TAB_OPTION],
  },
  tab: {
    usage: [
      "bb-browser tab [list]",
      "bb-browser tab new [url] [--isolated-context <name>]",
      "bb-browser tab select <ref>",
    ],
    summary: "列出、新建或切换标签页；ref 可为短 ID、targetId 或索引。",
    options: [
      ["--isolated-context <name>", "tab new：在独立的 CDP BrowserContext 会话中创建新标签页"],
    ],
  },
  session: {
    usage: [
      "bb-browser session [list]",
      "bb-browser session close <name>",
      "bb-browser session close-all",
    ],
    summary: "列出或关闭隔离的命名浏览器上下文会话（配合全局 --session <name> 使用）。",
    args: [
      ["subcommand", "list | close <name> | close-all"],
    ],
  },
  auth: {
    usage: [
      "bb-browser auth save <profile> --url <url> --username <user> [--password <pass>]",
      "bb-browser auth login <profile> --tab <tabId> [--no-submit]",
      "bb-browser auth list",
      "bb-browser auth delete <profile>",
    ],
    summary: "管理 AES-256-GCM 加密凭证库，并在校验页面 origin 匹配后安全填充登录表单。",
    options: [
      ["--url <url>", "save：目标登录页 URL（用于 origin 校验）"],
      ["--username <user>", "save：用户名"],
      ["--password <pass>", "save：密码（也可通过 BB_AUTH_PASSWORD 环境变量或标准输入传入）"],
      ["--username-selector <sel>", "save：自定义用户名输入框 CSS 选择器"],
      ["--password-selector <sel>", "save：自定义密码输入框 CSS 选择器"],
      ["--submit-selector <sel>", "save：自定义提交按钮 CSS 选择器"],
      ["--no-submit", "login：仅填充凭证，不自动提交表单"],
      TAB_OPTION,
    ],
  },
  status: {
    usage: ["bb-browser status"],
    summary: "查看受管浏览器与 daemon 状态。",
  },
  doctor: {
    usage: [
      "bb-browser doctor [--json] [--cdp-url <url>] [--cdp-headers <json>] [--cdp-host <host>] [--port <n>]",
    ],
    summary:
      "只读诊断本机 Node、配置目录权限、浏览器/CDP、daemon 与 site adapter；不启动 daemon/Chrome、不写文件。存在 fail 检查项时退出码为 1。",
    options: [
      [
        "--cdp-url <url>",
        "显式指定待诊断的 CDP URL（支持 http/https/ws/wss）；优先级高于 --cdp-host 与 BB_BROWSER_CDP_URL",
      ],
      [
        "--cdp-headers <json>",
        "附加到远端 CDP 探测请求的自定义请求头（JSON 对象或逗号分隔 Key: Value）",
      ],
      ["--cdp-host <host>", "显式指定待诊断的 Chrome CDP host；不指定时只做本地只读探测"],
      ["--port <n>", "显式指定待诊断的 CDP 端口（也可由 --cdp-host 配套使用）"],
    ],
    notes: [
      "检查项分为 ok / warn / fail / info；只有 fail 会让退出码为 1，warn 与 info 不影响退出码。",
      "显式传入 --cdp-url、--cdp-host 或 --port 表示指定要诊断的目标，该目标不可达或格式非法记为 fail；未指定时本地没有存活 CDP 仅为 info（首次浏览器命令仍会按需发现/启动）。",
      "doctor 不拉起 daemon 或 Chrome、不创建/修改文件、不执行 git 网络操作；daemon 凭证 token、URL 凭据与 --cdp-headers 密钥不会出现在输出中。",
      "远端 CDP 不可达时会按协议给出 curl/HTTPS/WebSocket 或 WSL2 netsh portproxy 修复指引。",
    ],
  },
  frame: {
    usage: [
      "bb-browser frame list --tab <tabId>",
      "bb-browser frame <target> --tab <tabId>",
      "bb-browser frame main --tab <tabId>",
    ],
    summary: "列出页面所有 frame，或切换到匹配的 iframe（支持同源、跨域 OOPIF 与嵌套）；frame main 回到主 frame。",
    args: [["target", "list | main | iframe 的 CSS 选择器、元素 ref（@3）、name 或 URL"]],
    options: [TAB_OPTION],
  },
  dialog: {
    usage: [
      "bb-browser dialog <accept|dismiss> [text] --tab <tabId>",
      "bb-browser dialog status --tab <tabId>",
      "bb-browser dialog disarm --tab <tabId>",
    ],
    summary: "处理、检查或解除浏览器原生对话框处理器（默认自动接受未装配的 alert/beforeunload）。",
    args: [
      ["action", "accept | dismiss | status | disarm"],
      ["text", "prompt 对话框的输入文本（可选，仅 accept）"],
    ],
    options: [TAB_OPTION],
  },
  network: {
    usage: [
      "bb-browser network requests [filter] [options] --tab <tabId>",
      "bb-browser network route <pattern> [--abort | --body <json> [--status <n>]] [--header <Name: Value>]... [--resource-type <type>] --tab <tabId>",
      "bb-browser network unroute [pattern] [--resource-type <type>] --tab <tabId>",
      "bb-browser network routes --tab <tabId>",
      "bb-browser network offline <on|off> --tab <tabId>",
      "bb-browser network clear --tab <tabId>",
    ],
    summary: "查看、拦截、切换离线模式或清空当前标签页的网络请求。",
    options: [
      ["--with-body", "requests：附带请求/响应 body（文本模式只预览前 200 字符，完整内容用 --json）。响应体在查询时实时获取，reload/导航后可能已被 CDP 回收而缺失（bodyError），需在请求完成后、导航前查询"],
      ["--exclude-static", "requests：排除静态资源"],
      ["--method <method>", "requests：按 HTTP 方法过滤"],
      ["--status <code|4xx|5xx>", "requests 按状态码过滤；route 设置 mock 状态码"],
      ["--abort", "route：直接阻断匹配的请求"],
      ["--body <json>", "route：用指定 JSON 作为响应 body"],
      ["--header <Name: Value>", "route：设置 mock 响应头（可重复）"],
      ["--resource-type <type>", "route/unroute：按 CDP 资源类型过滤（如 Fetch、XHR、Script、Image）"],
      ["--since <seq>", "requests：从指定 seq 起增量查询"],
      ["--filter <str>", "requests：按 URL/文字过滤"],
      ["--limit <n>", "requests：限制返回条数"],
      TAB_OPTION,
    ],
    notes: [
      "--with-body 在查询时才调用 Network.getResponseBody；请求完成后若发生 reload/导航，CDP 可能已回收该响应资源，此时 responseBody 缺失、仅返回 bodyError（如 “No resource with given identifier found”）。请在提交/请求完成后、导航前立即查询，或在跳转前把响应体保存到文件；文本模式会以醒目警告说明原因与建议，--json 仍原样保留 bodyError 字段。",
    ],
  },
  console: {
    usage: ["bb-browser console [--clear] [--since <seq>] --tab <tabId>"],
    summary: "查看或清空页面控制台消息。",
    options: [
      ["--clear", "清空控制台记录"],
      ["--since <seq>", "从指定 seq 起增量查询"],
      TAB_OPTION,
    ],
  },
  errors: {
    usage: ["bb-browser errors [--clear] [--since <seq>] --tab <tabId>"],
    summary: "查看或清空页面 JS 错误。",
    options: [
      ["--clear", "清空错误记录"],
      ["--since <seq>", "从指定 seq 起增量查询"],
      TAB_OPTION,
    ],
  },
  cookies: {
    usage: [
      "bb-browser cookies [list] [--filter <str>] --tab <tabId>",
      "bb-browser cookies get <name> [--url <url>|--domain <domain>] [--path <path>] --tab <tabId>",
      "bb-browser cookies set <name> <value> [--url <url>|--domain <domain>] [--path <path>] [--expires <unix-seconds>] [--same-site strict|lax|none] [--secure] [--http-only] --tab <tabId>",
      "bb-browser cookies delete <name> [--url <url>|--domain <domain>] [--path <path>] --tab <tabId>",
      "bb-browser cookies clear [--all] [--url <url>|--domain <domain>] [--path <path>] --tab <tabId>",
    ],
    summary: "列出、读取、写入、删除或清理 cookies；默认清理范围为当前页面 origin。",
    args: [
      ["list|get|set|delete|clear", "子命令（默认 list）"],
      ["name", "cookie 名称"],
      ["value", "set 时的 cookie 值"],
    ],
    options: [
      ["--filter <str>", "list：按名称/域名/值过滤"],
      ["--url <url>", "cookie URL 作用域"],
      ["--domain <domain>", "cookie 域名作用域"],
      ["--path <path>", "cookie path（默认 /）"],
      ["--expires <seconds>", "过期时间（Unix 秒，0 为会话 cookie）"],
      ["--same-site <policy>", "strict、lax 或 none"],
      ["--secure", "仅通过 HTTPS 发送"],
      ["--http-only", "禁止 JavaScript 读取"],
      ["--all", "clear：清理整个浏览器上下文，而不只是当前 origin"],
      TAB_OPTION,
    ],
  },
  storage: {
    usage: [
      "bb-browser storage list [--type local|session] [--origin <origin>] --tab <tabId>",
      "bb-browser storage get <key> [--type local|session] [--origin <origin>] --tab <tabId>",
      "bb-browser storage set <key> <value> [--type local|session] [--origin <origin>] --tab <tabId>",
      "bb-browser storage delete <key> [--type local|session] [--origin <origin>] --tab <tabId>",
      "bb-browser storage clear [--type local|session] [--origin <origin>] --tab <tabId>",
    ],
    summary: "读写、删除或清理当前 origin 的 localStorage/sessionStorage。",
    args: [
      ["list|get|set|delete|clear", "子命令"],
      ["key", "storage 键名"],
      ["value", "set 时的键值"],
    ],
    options: [
      ["--type <local|session>", "存储类型，默认 local"],
      ["--origin <origin>", "目标 origin，默认当前 tab 的 HTTP(S) origin"],
      TAB_OPTION,
    ],
  },
  state: {
    usage: [
      "bb-browser state save [name] --tab <tabId>",
      "bb-browser state load <name> --tab <tabId>",
    ],
    summary: "保存或恢复 cookies 与 localStorage 快照；文件仅写入 $BB_BROWSER_HOME/state-snapshots/（不通过 Hub DataCommand 暴露）。",
    args: [
      ["save|load", "子命令"],
      ["name", "快照文件名或托管目录内相对路径；save 省略时自动生成"],
    ],
    options: [TAB_OPTION],
  },
  source: {
    usage: ["bb-browser source grep <pattern> --tab <tabId>"],
    summary: "搜索已加载的 JS 源码。",
    args: [
      ["grep", "子命令"],
      ["pattern", "要搜索的文本/正则"],
    ],
    options: [TAB_OPTION],
  },
  trace: {
    usage: [
      "bb-browser trace start [--screenshots] [--snapshots] [--tab <tabId>]",
      "bb-browser trace events [--since <seq>] [--type <t>] [--filter <str>] [--limit <n>] [--exclude-static] [--tab <tabId>]",
      "bb-browser trace body <requestId> [--tab <tabId>]",
      "bb-browser trace stop [path]",
      "bb-browser trace export [path]",
      "bb-browser trace status",
    ],
    summary: "录制、导出并查询操作 + 网络 + 导航 + 控制台/错误的统一时间线（--tab 可选）。",
    options: [
      ["--screenshots", "start：为每个操作自动采集视口截图（落盘到临时目录）"],
      ["--snapshots", "start：为每个操作自动采集可访问性快照（落盘到临时目录）"],
      ["--since <seq>", "events：从指定 seq 起查询"],
      ["--type <t>", "events：过滤事件类型（action/request/response/navigation/console/error）"],
      ["--filter <str>", "events：URL 或文字过滤"],
      ["--limit <n>", "events：限制返回条数"],
      ["--exclude-static", "events：排除静态资源"],
      ["--request-id <id>", "body：请求 ID"],
    ],
  },
  record: {
    usage: [
      "bb-browser record start [path] [--cursor] --tab <tabId>",
      "bb-browser record stop [--tab <tabId>]",
      "bb-browser record status [--tab <tabId>]",
    ],
    summary: "通过 CDP Page.startScreencast + 宿主机 ffmpeg 录制标签页屏幕视频（.webm / .mp4）。",
    args: [
      ["action", "start | stop | status"],
      ["path", "输出视频路径（默认写入 PINIX_HOME/data/browser/recordings/*.webm）"],
    ],
    options: [
      ["--cursor", "start：在录制期间绘制可视化光标指示器"],
      ["--tab <tabId>", "标签页短 ID（start 必需；stop/status 可选）"],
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
      ["--raw-envelope", "保留 adapter 返回的原始 __pinix_site_result carrier 元数据（默认自动解包 data）"],
    ],
    notes: [
      '报告问题: gh issue create --repo ID-VerNe/bb-browser --title "[adapter-name] 描述"',
      '     或: bb-browser site github/issue-create ID-VerNe/bb-browser --title "[adapter-name] 描述"',
      "贡献社区: https://github.com/ID-VerNe/bb-sites",
    ],
  },
  daemon: {
    usage: [
      "bb-browser daemon start [daemon options]",
      "bb-browser daemon status",
      "bb-browser daemon stop | shutdown",
      "bb-browser daemon --foreground [daemon options]",
      "bb-browser daemon run [daemon options]",
    ],
    summary:
      "管理后台 daemon。daemon start 会将安全与连接选项透传给新启动的后台 daemon；" +
      "--foreground / run 在当前终端前台运行（日志直接输出），" +
      "适用于会清理后台子进程的沙箱 / Windows Job Object，或交给进程管理器托管。",
    options: [
      ["--foreground", "前台运行 daemon（等同 daemon run）"],
      ["-p, --port <port>", "HTTP 端口（透传 daemon，默认 19824）"],
      ["--host <host>", "HTTP 监听地址（透传 daemon）"],
      ["--cdp-port <port>", "Chrome CDP 端口（透传 daemon）"],
      ["--cdp-host <host>", "Chrome CDP host（透传 daemon）"],
      ["--cdp-url <url>", "远程/云端 CDP URL（http://、https://、ws://、wss://，也可设 BB_BROWSER_CDP_URL）"],
      ["--cdp-ws-url <url>", "Browser-level CDP WebSocket URL"],
      ["--cdp-headers <headers>", "远程 CDP 自定义请求头（JSON 或逗号分隔 Key:Value，也可设 BB_BROWSER_CDP_HEADERS）"],
      ["--headless", "以无头模式启动受管 Chrome（--headless=new，也可设 BB_CHROME_HEADLESS=1）"],
      ["--proxy <url>", "为受管 Chrome 配置代理服务器（--proxy-server，也可设 BB_CHROME_PROXY）"],
      ["--proxy-bypass <list>", "代理绕过规则列表（--proxy-bypass-list，也可设 BB_CHROME_PROXY_BYPASS）"],
      ["--executable-path <path>", "指定自定义 Chrome/Chromium 可执行文件路径（也可设 BB_CHROME_EXECUTABLE_PATH）"],
      ["--no-chrome", "不自动管理 Chrome"],
      ["--token <token>", "Bearer 认证 token（透传 daemon）"],
      ["--hub <url>", "启用 Hub 模式（透传 daemon）"],
      ["--hub-token <token>", "Hub 认证 token（透传 daemon）"],
      ["--allowed-domains <list>", "逗号分隔的允许域名白名单（如 example.com,*.example.com，也可设 BB_ALLOWED_DOMAINS）"],
      ["--content-boundaries", "使用每进程随机 nonce 边界包裹 snap/get/eval 返回的页面内容（也可设 BB_CONTENT_BOUNDARIES=1）"],
    ],
    notes: [
      "不带额外参数调用 daemon start 会复用已运行的健康 daemon。",
      "若运行中的 daemon 与请求的 --allowed-domains 或 --content-boundaries 策略不一致，daemon start 会失败退出；需先执行 bb-browser daemon stop 再重新启动以切换安全策略。",
    ],
  },
  config: {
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
    options: COMMON_OPTIONS,
  },
  mcp: {
    usage: [
      "bb-browser mcp [--group <groups>] [--session <name>] [--port <n>] [--cdp-host <host>]",
      "bb-browser --mcp [--group <groups>] [--session <name>] [--port <n>] [--cdp-host <host>]",
    ],
    summary: "启动原生 stdio MCP server（JSON-RPC 2.0），供 Claude Code、Cursor 等 MCP 客户端直接调用浏览器与 site 工具。",
    options: [
      ["--group <groups>", "仅暴露指定工具组（逗号分隔：navigate,observe,interact,tab,frame,site,debug）"],
      ["--session <name>", "绑定默认隔离会话名称（也可设 BB_BROWSER_SESSION）"],
      ["--port <n>", "指定 Chrome CDP 端口"],
      ["--cdp-host <host>", "指定 Chrome CDP host（默认 127.0.0.1）"],
    ],
    notes: [
      "stdout 严格保留给 MCP JSON-RPC 帧，内部日志与诊断信息输出到 stderr。",
      "收到 stdin EOF、SIGINT 或 SIGTERM 时干净退出，不会终止后台共享 daemon。",
    ],
  },
  skills: {
    usage: [
      "bb-browser skills [list] [--json]",
      "bb-browser skills get <name> [--ref <file>] [--json]",
      "bb-browser skills install [name|all] [--target agents|claude|all] [--global] [--dir <path>] [--force] [--json]",
    ],
    summary: "查看随 npm 包内置的 Agent skill 文档，并离线安装到各 Agent 的 skills 目录；无需启动 daemon 或 Chrome。",
    args: [
      ["subcommand", "list（默认）| get | install"],
      ["name", "skill 名称（list/get 必需；install 可省略或传 all 安装全部）"],
      ["file", "get 时读取的 references/ 下文件名，如 site-system.md（省略则输出 SKILL.md）"],
    ],
    options: [
      ["--ref <file>", "get：读取 references/ 下的指定参考文件（禁止路径穿越）"],
      ["--target <agents|claude|all>", "install：安装目标，默认 agents；agents 写 .agents/skills，claude 写 .claude/skills，all 两者都写"],
      ["--global", "install：安装到用户主目录（~/.agents/skills、~/.claude/skills），默认安装到当前项目"],
      ["--dir <path>", "install：自定义 skills 父目录（最终写入 <dir>/<name>）；不能与 --target/--global 同时使用"],
      ["--force", "install：目标已存在且内容不同时先删除再覆盖；默认预检冲突并整体中止"],
    ],
    notes: [
      "install 会先预检全部目标：内容一致记为 unchanged（幂等成功），存在差异且未加 --force 时整体中止、不产生半写。",
      "skill 随 npm 包发布；源码仓库中位于 skills/ 目录。别名 skill 等价于 skills。",
    ],
  },
  profiles: {
    usage: ["bb-browser profiles [--json]"],
    summary: "列出本机发现的 Chrome、Chromium、Edge、Brave 配置文件（只读，不启动 daemon 或浏览器）。",
    notes: [
      "读取各浏览器的 Local State 列出配置文件名称与目录名，可配合全局选项 --profile <name|path> 复用登录态。",
      "命名配置（如 --profile \"Work\" 或 --profile chrome:Work）会以只读临时快照启动，不影响当前运行中的浏览器。",
      "传入路径（如 --profile ~/.bb-profiles/staging）会直接使用持久目录保存登录态。",
    ],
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

// ---------------------------------------------------------------------------
// Cross-cutting command semantics.
// ---------------------------------------------------------------------------

/**
 * Commands that require `--tab` at the top-level dispatch guard. This is the
 * historical `TAB_REQUIRED_COMMANDS` set in `index.ts` (34 entries after
 * #288 added dblclick/drag/mouse, #289 added resize/emulate, #294 added pdf and
 * #298 added find).
 */
const TAB_REQUIRED_NAMES = new Set([
  "snap", "screenshot", "pdf", "get", "find", "download", "clipboard",
  "click", "dblclick", "drag", "mouse", "hover", "fill", "type",
  "check", "uncheck", "select", "upload",
  "press", "scroll", "resize", "emulate", "back", "forward", "reload", "close",
  "frame", "dialog", "network", "console", "errors",
  "goto", "cookies", "storage", "state", "source",
]);

/** `eval` accepts either `--tab` or `--domain`; the XOR check is in its case. */
const TAB_OR_DOMAIN_NAMES = new Set(["eval"]);

/**
 * Commands that accept/forward `--tab` but never enforce it at the top level.
 * `auth login` enforces its own tab requirement inside `commands/auth.ts`.
 */
const OPTIONAL_TAB_NAMES = new Set([
  "open", "batch", "read", "tab", "auth", "trace", "record", "site", "diff",
]);

/** Commands supporting `--jq` output filtering (currently only `site`). */
const JQ_SUPPORTED_NAMES = new Set(["site"]);

/**
 * CLI-only commands: handled entirely in the local CLI and never registered
 * with the daemon / Hub clip / MCP surface. `mcp` is the historical example
 * (#332); `skills` is the offline bundled-skill command (#287); `wait` is the
 * client-side readiness poller (#290) whose conditions reuse existing
 * `eval`/`network` daemon calls but never add a daemon protocol method;
 * `doctor` is a strictly read-only local environment diagnostic (#291).
 */
const CLI_ONLY_NAMES = new Set(["mcp", "skills", "wait", "doctor", "profiles"]);

/** Declared subcommands for commands that have them (help/discovery only). */
const SUBCOMMANDS: Record<string, readonly string[]> = {
  skills: ["list", "get", "install"],
  diff: ["screenshot", "url"],
};

/** Subcommands that require `--tab` in standalone CLI mode. */
const SUBCOMMAND_TAB_REQUIRED: Record<string, readonly string[]> = {
  record: ["start"],
  auth: ["login"],
  diff: ["screenshot"],
};

/** Commands whose argv after the command token is forwarded verbatim. */
const RAW_PASSTHROUGH: Record<string, "site" | "daemon"> = {
  site: "site",
  daemon: "daemon",
};

function tabRequirementFor(name: string): TabRequirement {
  if (TAB_REQUIRED_NAMES.has(name)) return "required";
  if (TAB_OR_DOMAIN_NAMES.has(name)) return "tab-or-domain";
  if (OPTIONAL_TAB_NAMES.has(name)) return "optional";
  return "none";
}

/**
 * The full registry: historical help data plus derived semantic fields.
 * Insertion order is preserved (it is the help-key order asserted by tests).
 */
export const COMMAND_REGISTRY: Record<string, CommandDefinition> =
  Object.fromEntries(
    Object.entries(COMMAND_HELP_RAW).map(([name, help]) => [
      name,
      {
        name,
        ...help,
        tab: tabRequirementFor(name),
        jq: JQ_SUPPORTED_NAMES.has(name),
        ...(CLI_ONLY_NAMES.has(name) ? { cliOnly: true } : {}),
        ...(SUBCOMMANDS[name] ? { subcommands: SUBCOMMANDS[name] } : {}),
        ...(SUBCOMMAND_TAB_REQUIRED[name]
          ? { subcommandTabRequired: SUBCOMMAND_TAB_REQUIRED[name] }
          : {}),
        ...(RAW_PASSTHROUGH[name]
          ? { passthrough: RAW_PASSTHROUGH[name] }
          : {}),
      },
    ]),
  );

export const COMMAND_NAMES: readonly string[] = Object.keys(COMMAND_REGISTRY);

/** Commands with a user-facing help page (all non-internal entries). */
export const CLI_COMMAND_HELP_KEYS: readonly string[] = COMMAND_NAMES.filter(
  (name) => COMMAND_REGISTRY[name]?.internal !== true,
);

export function getCommandDefinition(
  command: string | null | undefined,
): CommandDefinition | undefined {
  if (!command) return undefined;
  return COMMAND_REGISTRY[normalizeCommand(command)];
}

export function isKnownCommand(command: string | null | undefined): boolean {
  return getCommandDefinition(command) !== undefined;
}

export function isTabRequired(command: string | null | undefined): boolean {
  return getCommandDefinition(command)?.tab === "required";
}

export function isSubcommandTabRequired(
  command: string | null | undefined,
  subcommand: string | null | undefined,
): boolean {
  if (!subcommand) return false;
  const required = getCommandDefinition(command)?.subcommandTabRequired;
  return required ? required.includes(subcommand) : false;
}

export function isTabOrDomainCommand(command: string | null | undefined): boolean {
  return getCommandDefinition(command)?.tab === "tab-or-domain";
}

export function isJqSupportedCommand(command: string | null | undefined): boolean {
  return getCommandDefinition(command)?.jq === true;
}

export function getPassthroughMode(
  command: string | null | undefined,
): "site" | "daemon" | undefined {
  return getCommandDefinition(command)?.passthrough;
}

// ---------------------------------------------------------------------------
// Global parser flags.
// ---------------------------------------------------------------------------

function toInt(raw: string): number {
  return parseInt(raw, 10);
}

/** Strict 0-based selector index parser for `--nth` (#182). */
export function parseNonNegativeIndex(raw: string): number {
  const value = Number(raw);
  if (raw.trim() === "" || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(
      `--nth must be a non-negative integer, got ${JSON.stringify(raw)}`,
    );
  }
  return value;
}

/** Positive finite number parser for `--scale` (DPR may be fractional, e.g. 2.625). */
export function parsePositiveNumber(raw: string): number {
  const value = Number(raw);
  if (raw.trim() === "" || !Number.isFinite(value) || value <= 0) {
    throw new Error(
      `--scale must be a positive number, got ${JSON.stringify(raw)}`,
    );
  }
  return value;
}

/** Non-negative finite fractional number parser for PDF margins (0 is allowed). */
export function parseNonNegativeNumber(raw: string): number {
  const value = Number(raw);
  if (raw.trim() === "" || !Number.isFinite(value) || value < 0) {
    throw new Error(
      `expected a non-negative number, got ${JSON.stringify(raw)}`,
    );
  }
  return value;
}

/**
 * Flat declaration of every global parser token. Short aliases (`-d`, `-s`,
 * `-h`, ...) are separate entries sharing the same `field`. `timeout-ms`
 * keeps the raw string and is range-validated later by `parseTimeoutMs`
 * (same behavior as before).
 */
export const FLAG_SPECS: readonly FlagSpec[] = [
  // Value flags (historical `VALUE_FLAGS` order).
  { name: "--jq", field: "jq", kind: "string", alsoJson: true },
  { name: "--port", field: "port", kind: "int" },
  { name: "--cdp-host", field: "cdpHost", kind: "string" },
  { name: "--cdp-url", field: "cdpUrl", kind: "string" },
  { name: "--cdp-headers", field: "cdpHeaders", kind: "string" },
  { name: "--proxy", field: "proxy", kind: "string" },
  { name: "--proxy-bypass", field: "proxyBypass", kind: "string" },
  { name: "--executable-path", field: "executablePath", kind: "string" },
  { name: "--profile", field: "profile", kind: "string" },
  { name: "--depth", field: "depth", kind: "int" },
  { name: "-d", field: "depth", kind: "int" },
  { name: "--selector", field: "selector", kind: "string" },
  { name: "-s", field: "selector", kind: "string" },
  { name: "--days", field: "days", kind: "int" },
  { name: "--id", field: "id", kind: "string" },
  { name: "--tab", field: "tab", kind: "string" },
  { name: "--domain", field: "domain", kind: "string" },
  { name: "--wait-for", field: "waitFor", kind: "string" },
  { name: "--timeout", field: "timeoutRaw", kind: "timeout-ms" },
  // `wait` command condition flags (CLI-only; `--url` is shared with auth).
  { name: "--state", field: "state", kind: "string" },
  { name: "--text", field: "text", kind: "string" },
  { name: "--load", field: "load", kind: "string" },
  { name: "--fn", field: "fn", kind: "string" },
  { name: "--nth", field: "nth", kind: "nonneg-int" },
  { name: "--args", field: "args", kind: "string" },
  { name: "--since", field: "since", kind: "string" },
  { name: "--method", field: "method", kind: "string" },
  { name: "--status", field: "status", kind: "string" },
  { name: "--type", field: "type", kind: "string" },
  { name: "--filter", field: "filter", kind: "string" },
  { name: "--limit", field: "limit", kind: "int" },
  { name: "--name", field: "name", kind: "string" },
  { name: "--request-id", field: "request-id", kind: "string" },
  { name: "--body", field: "body", kind: "string" },
  { name: "--session", field: "session", kind: "string" },
  { name: "--isolated-context", field: "isolatedContext", kind: "string" },
  { name: "--allowed-domains", field: "allowedDomains", kind: "string" },
  { name: "--url", field: "url", kind: "string" },
  { name: "--username", field: "username", kind: "string" },
  { name: "--password", field: "password", kind: "string" },
  { name: "--username-selector", field: "usernameSelector", kind: "string" },
  { name: "--password-selector", field: "passwordSelector", kind: "string" },
  { name: "--submit-selector", field: "submitSelector", kind: "string" },
  { name: "--header", field: "headers", kind: "string", repeatable: true },
  { name: "--resource-type", field: "resourceType", kind: "string" },
  { name: "--group", field: "group", kind: "string" },
  { name: "--button", field: "button", kind: "string" },
  { name: "--llms", field: "llms", kind: "string" },
  { name: "--target", field: "target", kind: "string" },
  { name: "--dir", field: "dir", kind: "string" },
  { name: "--ref", field: "ref", kind: "string" },
  { name: "--scale", field: "scale", kind: "positive-number" },
  { name: "--device", field: "device", kind: "string" },
  { name: "--color-scheme", field: "colorScheme", kind: "string" },
  { name: "--reduced-motion", field: "reducedMotion", kind: "string" },
  { name: "--media", field: "media", kind: "string" },
  { name: "--format", field: "format", kind: "string" },
  { name: "--quality", field: "quality", kind: "int" },
  { name: "--threshold", field: "threshold", kind: "string" },
  { name: "--baseline", field: "baseline", kind: "string" },
  { name: "--output", field: "output", kind: "string" },
  { name: "--paper-width", field: "paperWidth", kind: "positive-number" },
  { name: "--paper-height", field: "paperHeight", kind: "positive-number" },
  { name: "--margin-top", field: "marginTop", kind: "nonnegative-number" },
  { name: "--margin-bottom", field: "marginBottom", kind: "nonnegative-number" },
  { name: "--margin-left", field: "marginLeft", kind: "nonnegative-number" },
  { name: "--margin-right", field: "marginRight", kind: "nonnegative-number" },
  { name: "--page-ranges", field: "pageRanges", kind: "string" },
  { name: "--path", field: "cookiePath", kind: "string" },
  { name: "--file", field: "file", kind: "string" },
  { name: "--expires", field: "expires", kind: "int" },
  { name: "--same-site", field: "sameSite", kind: "string" },
  { name: "--origin", field: "origin", kind: "string" },

  // Boolean flags (historical `BOOLEAN_FLAGS` order).
  { name: "--json", field: "json", kind: "boolean" },
  { name: "--raw-envelope", field: "rawEnvelope", kind: "boolean" },
  { name: "--help", field: "help", kind: "boolean" },
  { name: "-h", field: "help", kind: "boolean" },
  { name: "--version", field: "version", kind: "boolean" },
  { name: "-v", field: "version", kind: "boolean" },
  { name: "--no-auto-update", field: "noAutoUpdate", kind: "boolean" },
  { name: "--interactive", field: "interactive", kind: "boolean" },
  { name: "-i", field: "interactive", kind: "boolean" },
  { name: "--compact", field: "compact", kind: "boolean" },
  { name: "-c", field: "compact", kind: "boolean" },
  { name: "--diff", field: "diff", kind: "boolean" },
  { name: "--full", field: "full", kind: "boolean" },
  { name: "--annotate", field: "annotate", kind: "boolean" },
  { name: "--if-changed", field: "ifChanged", kind: "boolean" },
  { name: "--screenshot", field: "screenshot", kind: "boolean" },
  { name: "--scoped", field: "scoped", kind: "boolean" },
  { name: "--wait-network-idle", field: "waitNetworkIdle", kind: "boolean" },
  { name: "--exclude-static", field: "excludeStatic", kind: "boolean" },
  { name: "--abort", field: "abort", kind: "boolean" },
  { name: "--with-body", field: "withBody", kind: "boolean" },
  { name: "--clear", field: "clear", kind: "boolean" },
  { name: "--content-boundaries", field: "contentBoundaries", kind: "boolean" },
  { name: "--no-submit", field: "noSubmit", kind: "boolean" },
  { name: "--screenshots", field: "screenshots", kind: "boolean" },
  { name: "--snapshots", field: "snapshots", kind: "boolean" },
  { name: "--cursor", field: "cursor", kind: "boolean" },
  { name: "--stdin", field: "stdin", kind: "boolean" },
  { name: "--continue-on-error", field: "continueOnError", kind: "boolean" },
  { name: "--force", field: "force", kind: "boolean" },
  { name: "--global", field: "global", kind: "boolean" },
  { name: "--mcp", field: "mcp", kind: "boolean" },
  { name: "--outline", field: "outline", kind: "boolean" },
  { name: "--raw", field: "raw", kind: "boolean" },
  { name: "--require-md", field: "requireMd", kind: "boolean" },
  { name: "--mobile", field: "mobile", kind: "boolean" },
  { name: "--reset", field: "reset", kind: "boolean" },
  { name: "--landscape", field: "landscape", kind: "boolean" },
  { name: "--print-background", field: "printBackground", kind: "boolean" },
  { name: "--header-footer", field: "headerFooter", kind: "boolean" },
  { name: "--prefer-css-page-size", field: "preferCssPageSize", kind: "boolean" },
  { name: "--secure", field: "secure", kind: "boolean" },
  { name: "--http-only", field: "httpOnly", kind: "boolean" },
  { name: "--all", field: "all", kind: "boolean" },
  { name: "--exact", field: "exact", kind: "boolean" },
  { name: "--headless", field: "headless", kind: "boolean" },
];

export interface ValueFlagSpec {
  field: string;
  parse?: (raw: string) => number;
  /** `--jq` implies `--json` output. */
  alsoJson?: boolean;
  /** Collect all occurrences into an array instead of overwriting. */
  repeatable?: boolean;
}

export interface BooleanFlagSpec {
  field: string;
}

function buildValueFlags(): Record<string, ValueFlagSpec> {
  const map: Record<string, ValueFlagSpec> = {};
  for (const spec of FLAG_SPECS) {
    if (spec.kind === "boolean") continue;
    map[spec.name] = {
      field: spec.field,
      ...(spec.kind === "int" ? { parse: toInt } : {}),
      ...(spec.kind === "nonneg-int" ? { parse: parseNonNegativeIndex } : {}),
      ...(spec.kind === "positive-number" ? { parse: parsePositiveNumber } : {}),
      ...(spec.kind === "nonnegative-number" ? { parse: parseNonNegativeNumber } : {}),
      ...(spec.alsoJson ? { alsoJson: true } : {}),
      ...(spec.repeatable ? { repeatable: true } : {}),
    };
  }
  return map;
}

/** Token → value-flag mapping consumed by `parseArgs` (same keys as before). */
export const VALUE_FLAGS: Record<string, ValueFlagSpec> = buildValueFlags();

function buildBooleanFlags(): Record<string, BooleanFlagSpec> {
  const map: Record<string, BooleanFlagSpec> = {};
  for (const spec of FLAG_SPECS) {
    if (spec.kind !== "boolean") continue;
    map[spec.name] = { field: spec.field };
  }
  return map;
}

/** Token → boolean-flag mapping consumed by `parseArgs` (same keys as before). */
export const BOOLEAN_FLAGS: Record<string, BooleanFlagSpec> = buildBooleanFlags();

/**
 * Bare long flag names (without leading `--`) that take a value in the global
 * CLI parser, automatically derived from {@link FLAG_SPECS} so the site
 * raw-argv parser stays in sync whenever a new global flag is added.
 */
export const SITE_VALUE_FLAGS: ReadonlySet<string> = new Set(
  FLAG_SPECS.filter((spec) => spec.kind !== "boolean" && spec.name.startsWith("--")).map(
    (spec) => spec.name.slice(2),
  ),
);

/** Bare long boolean flag names (without leading `--`), derived from {@link FLAG_SPECS}. */
export const SITE_BOOLEAN_FLAGS: ReadonlySet<string> = new Set(
  FLAG_SPECS.filter((spec) => spec.kind === "boolean" && spec.name.startsWith("--")).map(
    (spec) => spec.name.slice(2),
  ),
);

/** Bare short value flag names (without leading `-`), derived from {@link FLAG_SPECS}. */
export const SITE_SHORT_VALUE_FLAGS: ReadonlySet<string> = new Set(
  FLAG_SPECS.filter(
    (spec) => spec.kind !== "boolean" && spec.name.startsWith("-") && !spec.name.startsWith("--"),
  ).map((spec) => spec.name.slice(1)),
);

/** Bare short boolean flag names (without leading `-`), derived from {@link FLAG_SPECS}. */
export const SITE_SHORT_BOOLEAN_FLAGS: ReadonlySet<string> = new Set(
  FLAG_SPECS.filter(
    (spec) => spec.kind === "boolean" && spec.name.startsWith("-") && !spec.name.startsWith("--"),
  ).map((spec) => spec.name.slice(1)),
);

/**
 * Classify a long (`--...`) token that is not a recognized global flag.
 *
 * The runtime intentionally keeps unknown tokens as positional arguments
 * (#158, including `--bogus` and JS expressions such as `--x`) and does NOT
 * reject them. This classifier is exposed for registry consistency tests and
 * as the extension point for a future opt-in strict mode (follow-up to #296;
 * see the PR description for why it is not enabled in this wave).
 */
export function classifyUnknownLongFlag(token: string): string | undefined {
  if (!token.startsWith("--") || token === "--") return undefined;
  const eq = token.indexOf("=");
  const name = eq === -1 ? token : token.slice(0, eq);
  if (Object.hasOwn(VALUE_FLAGS, name) || Object.hasOwn(BOOLEAN_FLAGS, name)) {
    return undefined;
  }
  return name;
}
