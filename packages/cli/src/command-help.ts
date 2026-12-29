/**
 * Per-command help for `bb-browser <command> --help`.
 *
 * The global HELP_TEXT stays the overview; this module answers what one
 * command accepts so `screenshot --help` (and friends) no longer dumps the
 * whole CLI manual (#145).
 */

import { normalizeCommand } from "./command-alias.js";

type HelpLine = [flag: string, description: string];

interface CommandHelpEntry {
  usage: string[];
  summary: string;
  args?: HelpLine[];
  options?: HelpLine[];
  /** Optional free-form notes rendered after options (e.g. timeout semantics). */
  notes?: string[];
}

const COMMON_OPTIONS: HelpLine[] = [
  ["--json", "以 JSON 格式输出"],
];

const TAB_OPTION: HelpLine = ["--tab <tabId>", "标签页短 ID（open 输出，必需）"];
const WAIT_FOR_OPTION: HelpLine = ["--wait-for <js>", "等待布尔 JS 表达式为真（导航/渲染完成）"];
const WAIT_NETWORK_IDLE_OPTION: HelpLine = ["--wait-network-idle", "等待连续 500ms 无在途网络请求"];
const WAIT_TIMEOUT_OPTION: HelpLine = ["--timeout <ms>", "等待总超时，默认 5000，最大 2147483647"];

export const COMMAND_HELP: Record<string, CommandHelpEntry> = {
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
    usage: ["bb-browser goto <url> --tab <tabId>"],
    summary: "在当前标签页导航到新 URL，保留标签页上下文。",
    args: [["url", "目标 URL"]],
    options: [TAB_OPTION],
  },
  snap: {
    usage: ["bb-browser snap [options] --tab <tabId>"],
    summary: "获取页面可访问性树快照，返回可交互元素的 ref（别名：snapshot）。",
    options: [
      ["-i, --interactive", "只输出可交互元素"],
      ["-c, --compact", "移除空结构节点"],
      ["-d, --depth <n>", "限制树深度"],
      ["-s, --selector <sel>", "限定 CSS 选择器范围"],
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
  hover: {
    usage: ["bb-browser hover <ref> --tab <tabId>"],
    summary: "悬停在快照 ref 对应的元素上。",
    args: [["ref", "快照中的元素 ref"]],
    options: [TAB_OPTION],
  },
  fill: {
    usage: ["bb-browser fill <ref> <text> --tab <tabId> [--force]"],
    summary: "清空输入框并填入新文本。",
    args: [
      ["ref", "快照中的元素 ref"],
      ["text", "要填入的文本"],
    ],
    options: [
      ["--force", "跳过可见性、禁用、只读等可操作性检查"],
      TAB_OPTION,
    ],
  },
  type: {
    usage: ["bb-browser type <ref> <text> --tab <tabId> [--force]"],
    summary: "向输入框逐字符输入文本（不清空已有内容）。",
    args: [
      ["ref", "快照中的元素 ref"],
      ["text", "要输入的文本"],
    ],
    options: [
      ["--force", "跳过可见性、禁用、只读等可操作性检查"],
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
    summary: "截取当前页面并保存为 PNG。",
    args: [["path", "输出文件路径（默认写入系统临时目录）"]],
    options: [
      ["--full", "截取整页（包含视口外内容）"],
      ["--annotate", "在截图上叠加可交互元素编号并输出 ref 图例"],
      ["--wait-for <js>", "截图前轮询布尔 JS 表达式，直到为真"],
      ["--wait-network-idle", "截图前等待网络空闲（连续 500ms 无在途请求）"],
      ["--timeout <ms>", "--wait-for / --wait-network-idle 的总超时，默认 5000，最大 2147483647"],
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
      ["--timeout <ms>", "--wait-for 的超时，默认 5000，最大 2147483647"],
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
      ["--with-body", "requests：附带请求/响应 body（文本模式只预览前 200 字符，完整内容用 --json）"],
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
    usage: ["bb-browser cookies [--filter <str>] --tab <tabId>"],
    summary: "查看当前页面可访问的 cookies。",
    options: [
      ["--filter <str>", "按名称/值/域名过滤"],
      TAB_OPTION,
    ],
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
      "bb-browser record start [path] [--cursor] [--tab <tabId>]",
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
      TAB_OPTION,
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
      ["--cdp-ws-url <url>", "Browser-level CDP WebSocket URL"],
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
  guide: {
    usage: ["bb-browser guide"],
    summary: "查看如何把任意网站封装成 site adapter。",
  },
  star: {
    usage: ["bb-browser star"],
    summary: "给维护中的 fork 仓库点 Star（需要已登录 gh）。",
  },
};

function renderSection(title: string, lines: HelpLine[]): string[] {
  const width = Math.max(...lines.map(([flag]) => flag.length)) + 2;
  return [
    "",
    `${title}:`,
    ...lines.map(([flag, description]) => `  ${flag.padEnd(width)}${description}`),
  ];
}

export function renderCommandHelp(entry: CommandHelpEntry): string {
  const lines: string[] = [entry.summary, "", "用法:"];
  for (const usage of entry.usage) lines.push(`  ${usage}`);
  if (entry.args?.length) lines.push(...renderSection("参数", entry.args));
  if (entry.options?.length) lines.push(...renderSection("选项", entry.options));
  if (entry.notes?.length) {
    lines.push("", "说明:");
    for (const note of entry.notes) lines.push(`  ${note}`);
  }
  lines.push(...renderSection("通用选项", COMMON_OPTIONS));
  return lines.join("\n");
}

export function getCommandHelp(command: string | null | undefined): string | null {
  if (!command) return null;
  const entry = COMMAND_HELP[normalizeCommand(command)];
  return entry ? renderCommandHelp(entry) : null;
}

/** Commands that have a dedicated help page (for tests / discovery). */
export const CLI_COMMAND_HELP_KEYS = Object.keys(COMMAND_HELP);
