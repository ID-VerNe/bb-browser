/**
 * Top-level `bb-browser --help` overview (#299).
 *
 * Per-command help is rendered by `command-help.ts` from `command-registry.ts`;
 * this is the global command index. The Chinese text is the historical
 * default; `en` is a full translation. Both are static (no interpolation
 * besides the version-independent layout), so the locale is resolved at call
 * time via `getHelpText()`.
 */

import { getCliLocale, type Locale } from "./i18n.js";

const HELP_TEXT_ZH = `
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
  site list [platform]         列出所有 adapter（可按平台过滤）
  site search <query...>      按关键词搜索 adapter（多词 AND）
  site info <name>             查看 adapter 用法（参数、返回值、示例）
  site <name> [args]           运行 adapter
  site update                  更新社区 adapter 库
  guide                        如何把任何网站变成 adapter
  star                         ⭐ Star bb-browser on GitHub

浏览器操作：
  open [url] [--tab]           打开 URL（省略 url 创建 about:blank；新 tab 或指定 tab；支持等待选项）
  batch "<cmd1>" "<cmd2>" ...  单次请求顺序执行多条命令（支持 --stdin / --continue-on-error）
  goto <url> --tab <id>        在当前 tab 导航到新 URL（保持上下文；支持等待选项）
  snap [-i] [-c] [-d <n>] [--diff] 获取页面快照 (--tab required；别名 snapshot；支持等待选项)
  click <ref>                  点击元素 (--tab required；支持导航后等待选项)
  dblclick <ref> [--button]    双击元素 (--tab required)
  drag <src> <target> [--button] 拖拽元素到另一元素 (--tab required)
  mouse <move|down|up|wheel>  原始鼠标坐标/按键/滚轮事件 (--tab required)
  hover <ref>                  悬停元素 (--tab required)
  fill <ref> <text>            填充输入框 (--tab required；支持等待选项)
  type <ref> <text>            逐字符输入 (--tab required；支持等待选项)
  check/uncheck <ref>          勾选/取消复选框 (--tab required)
  select <ref> <val>           下拉框选择 (--tab required)
  upload <ref|sel> <files...>  上传本地文件 (--tab required)
  press <key>                  发送按键/组合键（Control+a、Ctrl+V；Ctrl+V 不保证原生粘贴）(--tab required；支持等待选项)
  clipboard <read|write> [txt] 读写页面剪贴板文本 (--tab required)
  scroll <dir> [px] [-s sel]   滚动页面或容器 (--tab required)
  scroll into-view <ref|sel>   滚动直到目标元素进入视口 (--tab required)

页面信息：
  read [url] [options]         提取页面可读 Markdown（活动 tab 需 --tab；传 URL 时直连不启动 Chrome，支持 --llms/--outline/--filter）
  get text|url|title|value|html|attr|count|box [args...]
                               获取页面内容、任意属性、元素数量或边界框 (--tab required)
  screenshot [path] [--full|--ref <r>] [--format] [--quality] [--annotate]
                               截图/元素裁剪/整页/标注 (--tab required；支持 --wait-for/--wait-network-idle)
  pdf [path] [--landscape] [--print-background] [--scale] [--paper-*] [--margin-*]
                               打印当前页面为 PDF (--tab required)
  download <url|ref> <path>    下载页面图片或触发浏览器下载到本地 (--tab required)
  download wait <path>         等待浏览器下载完成并保存到指定路径 (--tab required)
  download list                列出已追踪的浏览器下载 (--tab required)
  eval "<js>"|--file f|--stdin|- [--domain d]  执行 JavaScript（--tab or --domain；复杂脚本用 --file/--stdin 避免引号转义）
  wait <sel|ms> [--state s]   等待元素状态/文本/URL/加载/JS 条件或固定毫秒（纯毫秒无需 --tab）

标签页与会话：
  tab [list|new|select]        管理标签页（tab new --isolated-context <name> [url]）
  tab select <ref>             切换到指定标签页（短 ID / targetId / 索引）
  session [list|close|close-all]  管理隔离浏览器上下文会话
  profiles [--json]            列出本机发现的 Chrome/Chromium/Edge/Brave 配置文件
  auth <save|login|list|delete>   AES-256-GCM 加密凭证库与登录表单填充
  close                        关闭标签页 (--tab required)
  status                       查看受管浏览器状态

导航：
  back / forward / reload      后退 / 前进 / 刷新 (--tab required)

Frame / 对话框：
  frame list                   列出页面所有 frame（含同源、跨域 OOPIF 与嵌套）(--tab required)
  frame <target>               切换到 iframe（支持 CSS 选择器、ref、name 或 URL）(--tab required)
  frame main                   回到主 frame (--tab required)
  dialog accept [text]         先 arm 再触发；已有待处理对话框时直接接受它 (--tab required)
  dialog dismiss               先 arm 再触发；已有待处理对话框时直接取消它 (--tab required)
  dialog status                查看待处理对话框、已装配处理器与自动接受状态 (--tab required)
  dialog disarm                解除已装配的对话框处理器（不影响已打开弹窗）(--tab required)

调试：
  network requests [filter]    查看网络请求 (--tab required)
  network route <pattern> [--abort | --body <json> [--status <n>]]
                               拦截请求：阻断或改写响应 (--tab required)
  network unroute [pattern]    移除拦截规则 (--tab required)
  network routes               列出当前活跃的拦截规则 (--tab required)
  network offline <on|off>     切换标签页离线模拟模式 (--tab required)
  network clear                清空请求记录 (--tab required)
  cookies <list|get|set|delete|clear>  管理 cookies (--tab required)
  storage <list|get|set|delete|clear> 管理 localStorage/sessionStorage (--tab required)
  state save|load <name>       保存/恢复 cookies+localStorage 快照 (--tab required)
  source grep <pattern>        搜索已加载 JS 源码 (--tab required)
  console [--clear]            查看/清空控制台 (--tab required)
  errors [--clear]             查看/清空 JS 错误 (--tab required)
  trace start [--screenshots] [--snapshots] [--tab <id>]
                               录制操作+网络的统一时间线
  trace events [--type action|request] 查看时间线（支持 --since/--filter/--tab）
  trace body <requestId>       获取某个请求的 response body
  trace stop [path]            停止录制（数据保留；传 path 时同时导出）
  trace export [path]          导出时间线数据包
  trace status                 查看录制状态
  record start [path] [--cursor] --tab <id>
                               录制标签页屏幕视频（.webm/.mp4；start 需 --tab）
  record stop|status [--tab <id>]  停止录制或查看录制状态
  daemon [start|status|stop|shutdown]  管理 daemon
  daemon --foreground|run [daemon opts] 前台运行 daemon（沙箱/Job Object/进程管理器）
  mcp [--http-port <n>] [--group <g>] 启动原生 MCP server（默认 stdio；传 --http-port 启用 Streamable HTTP /mcp）

配置：
  config [list]                查看本机配置（更新检查间隔等）
  config get update-interval   查看更新检查间隔（默认 6h）
  config set update-interval <duration>  设置更新检查间隔（30m/6h/1d，范围 1m~30d）
  config unset update-interval 恢复默认 6h
  config get lang              查看 CLI 语言（en / zh-CN）
  config set lang <en|zh-CN>   设置 CLI 语言
  config unset lang            清除语言设置（回退到环境变量/默认）

诊断：
  doctor [--json] [--cdp-host <h>] [--port <n>]
                               只读检查 Node/目录权限/浏览器/CDP/daemon/site；不启动浏览器、不写文件，有失败项时退出码 1

内置技能（离线可用，无需 daemon/Chrome）：
  skills list [--json]         列出随包发布的 Agent skill（名称、描述、参考文件数）
  skills get <name> [--ref f] 原样输出 SKILL.md 或 references/<file>
  skills install [name|all]    安装到 .agents/skills（--target claude|all、--global、--dir、--force）

选项：
  --json               以 JSON 格式输出
  --port <n>           指定 Chrome CDP 端口
  --cdp-host <host>    指定 Chrome CDP host（默认 127.0.0.1；WSL2 连 Windows 侧 Chrome）
  --cdp-url <url>      指定远程/云端 CDP URL（http/https/ws/wss，也可设 BB_BROWSER_CDP_URL）
  --cdp-headers <hdrs> 指定远程 CDP 自定义请求头（JSON 或 Key:Value，也可设 BB_BROWSER_CDP_HEADERS）
  --headless           以无头模式启动受管 Chrome（--headless=new，也可设 BB_CHROME_HEADLESS=1）
  --proxy <url>        为受管 Chrome 配置代理服务器（也可设 BB_CHROME_PROXY）
  --proxy-bypass <l>   配置代理绕过列表（也可设 BB_CHROME_PROXY_BYPASS）
  --executable-path <p> 指定自定义 Chrome/Chromium 路径（也可设 BB_CHROME_EXECUTABLE_PATH）
  --profile <name|path> 复用本机命名浏览器配置（只读快照）或自定义持久目录（也可设 BB_BROWSER_PROFILE）
  --jq <expr>          对 adapter JSON 结果应用 jq 过滤（仅 site 命令支持）
  -i, --interactive    只输出可交互元素（snap 命令）
  -c, --compact        移除空结构节点（snap 命令）
  -d, --depth <n>      限制树深度（snap 命令）
  -s, --selector <sel> 限定 CSS 选择器范围（snap 命令）
      --diff           与该标签页最近一次兼容快照比较（snap 命令）
  --tab <tabId>        指定操作的标签页 ID
  --session <name>     使用隔离的命名会话（也可设 BB_BROWSER_SESSION）
  --since <seq>        增量查询（network/console/errors/trace events）
  --type <t>           过滤事件类型（trace events: action/request/response）；storage 可指定 local/session
  --filter <str>       URL 或文字过滤（trace events/network requests/cookies）
  --domain <d>         cookie 域名作用域
  --path <p>           cookie path 作用域
  --expires <sec>      cookie 过期 Unix 秒（0 为会话 cookie）
  --same-site <p>      cookie SameSite：strict/lax/none
  --secure             仅 HTTPS 发送 cookie
  --http-only          禁止 JavaScript 读取 cookie
  --all                clear 时清理整个浏览器上下文
  --origin <o>         storage 目标 origin
  --exclude-static     排除静态资源（trace events/network requests）
  --limit <n>          限制返回条数
  --request-id <id>    请求 ID（trace body）
  --wait-for <js>      open/goto/snap/click/dblclick/fill/type/press 轮询布尔表达式（异步内容就绪等）
  --timeout <ms>       --wait-for/--wait-network-idle 超时（默认 5000），或 eval 单条执行超时（默认 30000；上限 2147483647）
  --full               screenshot 截取整页（与 --ref 互斥）
  --ref <ref>          screenshot 只截取指定元素（与 --full 互斥）
  --format <png|jpeg|webp>  screenshot 图片格式（默认 png）
  --quality <0-100>    screenshot jpeg/webp 压缩质量
  --wait-network-idle  open/goto/snap/click/dblclick/fill/type/press/screenshot 等待网络空闲（连续 500ms 无在途请求）
  --state <s>          wait：选择器目标状态 visible|hidden|attached|detached（默认 visible）
  --text <str>         wait：等待可见文本包含子串
  --url <pattern>      wait：等待 URL 匹配 glob（*、?）或子串
  --load <s>           wait：等待 load|domcontentloaded|networkidle
  --fn <js>            wait：轮询布尔 JS 表达式直到为真
  --help, -h           显示帮助（bb-browser <command> --help 查看单命令选项）
  --version, -v        显示版本号
  --mcp                无其他命令时启动 MCP server（等价于 bb-browser mcp）
  --group <groups>     MCP 模式限定暴露的工具组（逗号分隔，如 navigate,observe,interact,site）
  --http-port <n>      MCP Streamable HTTP 监听端口（提供 /mcp 端点）
  --host <host>        MCP HTTP 监听地址（默认 127.0.0.1）
  --allowed-hosts <h>  MCP HTTP 允许的 Host 请求头白名单（逗号分隔）
  --image-responses <m> MCP screenshot 图片返回策略：allow（默认）/omit/only
  --no-auto-update     禁用后台自动更新（也可设 BB_BROWSER_NO_AUTO_UPDATE=1）
`.trim();

const HELP_TEXT_EN = `
bb-browser - AI Agent browser automation tool

Install:
  npm install -g @id-verne/bb-browser

Tip: for most data-fetching tasks use the site commands directly instead of driving the browser manually:
  bb-browser site list                    List all available commands
  bb-browser site twitter/search "AI"     Example: search tweets

Usage:
  bb-browser <command> [options]

Get started:
  site recommend               Recommend adapters you may need (based on history)
  site list [platform]         List all adapters (optionally filtered by platform)
  site search <query...>      Search adapters by keywords (multi-word AND)
  site info <name>             Show adapter usage (args, return values, examples)
  site <name> [args]           Run an adapter
  site update                  Update the community adapter repository
  guide                        How to turn any website into an adapter
  star                         Star bb-browser on GitHub

Browser actions:
  open [url] [--tab]           Open a URL (omit url for about:blank; new or specified tab; wait options supported)
  batch "<cmd1>" "<cmd2>" ...  Run multiple commands in order in one request (--stdin / --continue-on-error)
  goto <url> --tab <id>        Navigate the current tab to a new URL (context preserved; wait options supported)
  snap [-i] [-c] [-d <n>] [--diff] Get a page snapshot (--tab required; alias snapshot; wait options supported)
  click <ref>                  Click an element (--tab required; post-navigation wait options supported)
  dblclick <ref> [--button]    Double-click an element (--tab required)
  drag <src> <target> [--button] Drag an element onto another (--tab required)
  mouse <move|down|up|wheel>   Raw mouse coordinates/buttons/wheel events (--tab required)
  hover <ref>                  Hover an element (--tab required)
  fill <ref> <text>            Fill an input (--tab required; wait options supported)
  type <ref> <text>            Type text character by character (--tab required; wait options supported)
  check/uncheck <ref>          Check/uncheck a checkbox (--tab required)
  select <ref> <val>           Select a dropdown option (--tab required)
  upload <ref|sel> <files...>  Upload local files (--tab required)
  press <key>                  Send a key/combination (Control+a, Ctrl+V; native paste not guaranteed for Ctrl+V) (--tab required; wait options supported)
  clipboard <read|write> [txt]  Read/write page clipboard text (--tab required)
  scroll <dir> [px] [-s sel]   Scroll the page or a container (--tab required)
  scroll into-view <ref|sel>   Scroll until the target element is in view (--tab required)

Page info:
  read [url] [options]         Extract readable Markdown (active tab requires --tab; direct URL skips Chrome; supports --llms/--outline/--filter)
  get text|url|title|value|html|attr|count|box [args...]
                               Get page content, arbitrary attributes, element counts, or bounding boxes (--tab required)
  screenshot [path] [--full|--ref <r>] [--format] [--quality] [--annotate]
                               Screenshot/element crop/full page/annotated (--tab required; supports --wait-for/--wait-network-idle)
  pdf [path] [--landscape] [--print-background] [--scale] [--paper-*] [--margin-*]
                               Print the current page to PDF (--tab required)
  download <url|ref> <path>    Download a page image or browser-triggered file locally (--tab required)
  download wait <path>         Wait for a browser download and save to path (--tab required)
  download list                List tracked browser downloads (--tab required)
  eval "<js>"|--file f|--stdin|- [--domain d]  Execute JavaScript (--tab or --domain; use --file/--stdin for complex scripts)
  wait <sel|ms> [--state s]   Wait for element state/text/URL/load/JS condition or a fixed ms (plain ms needs no --tab)

Tabs and sessions:
  tab [list|new|select]        Manage tabs (tab new --isolated-context <name> [url])
  tab select <ref>             Switch to a tab (short ID / targetId / index)
  session [list|close|close-all] Manage isolated browser-context sessions
  profiles [--json]            List discovered local Chrome/Chromium/Edge/Brave profiles
  auth <save|login|list|delete>  AES-256-GCM encrypted credential vault and login-form filling
  close                        Close a tab (--tab required)
  status                       Show managed browser status

Navigation:
  back / forward / reload      Back / forward / reload (--tab required)

Frames and dialogs:
  frame list                   List all frames (same-origin, cross-origin OOPIF, nested) (--tab required)
  frame <target>               Switch to an iframe (CSS selector, ref, name, or URL) (--tab required)
  frame main                   Return to the main frame (--tab required)
  dialog accept [text]         Arm then trigger; accept a pending dialog directly if one exists (--tab required)
  dialog dismiss               Arm then trigger; dismiss a pending dialog directly if one exists (--tab required)
  dialog status                Show pending dialogs, installed handlers, and auto-accept state (--tab required)
  dialog disarm                Disarm installed dialog handlers (does not affect already-open dialogs) (--tab required)

Debugging:
  network requests [filter]    Inspect network requests (--tab required)
  network route <pattern> [--abort | --body <json> [--status <n>]]
                               Intercept requests: abort or rewrite responses (--tab required)
  network unroute [pattern]    Remove interception rules (--tab required)
  network routes               List active interception rules (--tab required)
  network offline <on|off>     Toggle tab offline emulation mode (--tab required)
  network clear                Clear request records (--tab required)
  cookies <list|get|set|delete|clear>  Manage cookies (--tab required)
  storage <list|get|set|delete|clear> Manage localStorage/sessionStorage (--tab required)
  state save|load <name>       Save/restore cookies+localStorage snapshots (--tab required)
  source grep <pattern>        Search loaded JS source (--tab required)
  console [--clear]            View/clear the console (--tab required)
  errors [--clear]             View/clear JS errors (--tab required)
  trace start [--screenshots] [--snapshots] [--tab <id>]
                               Record a unified timeline of actions+network
  trace events [--type action|request] View the timeline (supports --since/--filter/--tab)
  trace body <requestId>       Get the response body of a request
  trace stop [path]            Stop recording (data is retained; pass path to export)
  trace export [path]          Export the trace bundle
  trace status                 Show recording status
  record start [path] [--cursor] --tab <id>
                               Record tab screen video (.webm/.mp4; --tab required for start)
  record stop|status [--tab <id>]  Stop recording or show recording status
  daemon [start|status|stop|shutdown]  Manage the daemon
  daemon --foreground|run [daemon opts] Run the daemon in the foreground (sandbox/Job Object/process manager)
  mcp [--http-port <n>] [--group <g>] Start the native MCP server (stdio by default; --http-port enables Streamable HTTP /mcp)

Config:
  config [list]                Show local config (update interval, language, etc.)
  config get update-interval   Show the update-check interval (default 6h)
  config set update-interval <duration> Set the interval (30m/6h/1d, range 1m~30d)
  config unset update-interval Restore the default 6h
  config get lang              Show the CLI language (en / zh-CN)
  config set lang <en|zh-CN>   Set the CLI language
  config unset lang            Clear the language setting (fall back to env vars/default)

Diagnostics:
  doctor [--json] [--cdp-host <h>] [--port <n>]
                               Read-only checks for Node/dir permissions/browser/CDP/daemon/site; does not start the browser or write files; exit code 1 when any check fails

Built-in skills (offline; no daemon/Chrome needed):
  skills list [--json]         List shipped Agent skills (name, description, reference file count)
  skills get <name> [--ref f]  Print SKILL.md or references/<file> verbatim
  skills install [name|all]    Install into .agents/skills (--target claude|all, --global, --dir, --force)

Options:
  --json               Output as JSON
  --port <n>           Chrome CDP port
  --cdp-host <host>    Chrome CDP host (default 127.0.0.1; WSL2 connecting to Windows-side Chrome)
  --cdp-url <url>      Remote/cloud CDP URL (http/https/ws/wss; or set BB_BROWSER_CDP_URL)
  --cdp-headers <hdrs> Custom HTTP/WebSocket headers for remote CDP (JSON or Key:Value; or set BB_BROWSER_CDP_HEADERS)
  --headless           Launch managed Chrome in headless mode (--headless=new; or set BB_CHROME_HEADLESS=1)
  --proxy <url>        Proxy server URL for managed Chrome (or set BB_CHROME_PROXY)
  --proxy-bypass <l>   Proxy bypass list for managed Chrome (or set BB_CHROME_PROXY_BYPASS)
  --executable-path <p> Custom Chrome/Chromium executable path (or set BB_CHROME_EXECUTABLE_PATH)
  --profile <name|path> Reuse a named local browser profile (lock-safe snapshot) or a custom persistent directory (or set BB_BROWSER_PROFILE)
  --jq <expr>          Apply a jq filter to adapter JSON output (site commands only)
  -i, --interactive    Output only interactive elements (snap)
  -c, --compact        Remove empty structural nodes (snap)
  -d, --depth <n>      Limit tree depth (snap)
  -s, --selector <sel> Restrict to a CSS selector scope (snap)
      --diff           Compare against the latest compatible snapshot of this tab (snap)
  --tab <tabId>        Target tab ID
  --session <name>     Use an isolated named session (or set BB_BROWSER_SESSION)
  --since <seq>        Incremental query (network/console/errors/trace events)
  --type <t>           Filter event type (trace events: action/request/response); storage may specify local/session
  --filter <str>       URL or text filter (trace events/network requests/cookies)
  --domain <d>         Cookie domain scope
  --path <p>           Cookie path scope
  --expires <sec>      Cookie expiry as Unix seconds (0 for a session cookie)
  --same-site <p>      Cookie SameSite: strict/lax/none
  --secure             Send cookie over HTTPS only
  --http-only          Prevent JavaScript from reading the cookie
  --all                Clear the whole browser context on clear
  --origin <o>         Storage target origin
  --exclude-static     Exclude static resources (trace events/network requests)
  --limit <n>          Limit the number of returned items
  --request-id <id>    Request ID (trace body)
  --wait-for <js>      Poll a boolean expression for open/goto/snap/click/dblclick/fill/type/press (e.g. async content ready)
  --timeout <ms>       Timeout for --wait-for/--wait-network-idle (default 5000), or a single eval execution timeout (default 30000; max 2147483647)
  --full               Screenshot the full page (mutually exclusive with --ref)
  --ref <ref>          Screenshot only the specified element (mutually exclusive with --full)
  --format <png|jpeg|webp> Screenshot image format (default png)
  --quality <0-100>    JPEG/WebP compression quality
  --wait-network-idle  Wait for network idle for open/goto/snap/click/dblclick/fill/type/press/screenshot (500ms with no in-flight requests)
  --state <s>          wait: target element state visible|hidden|attached|detached (default visible)
  --text <str>         wait: wait until visible text contains the substring
  --url <pattern>      wait: wait until the URL matches a glob (*, ?) or substring
  --load <s>           wait: wait for load|domcontentloaded|networkidle
  --fn <js>            wait: poll a boolean JS expression until true
  --help, -h           Show help (bb-browser <command> --help for per-command options)
  --version, -v        Show version
  --mcp                Start the MCP server when no other command is given (equivalent to bb-browser mcp)
  --group <groups>     Restrict exposed tool groups in MCP mode (comma-separated, e.g. navigate,observe,interact,site)
  --http-port <n>      Streamable HTTP listen port for MCP (serves /mcp)
  --host <host>        MCP HTTP bind address (default 127.0.0.1)
  --allowed-hosts <h>  Comma-separated Host header allowlist for MCP HTTP mode
  --image-responses <m> MCP screenshot image payload mode: allow (default), omit, or only
  --no-auto-update     Disable background auto-update (or set BB_BROWSER_NO_AUTO_UPDATE=1)
`.trim();

export function getHelpText(locale: Locale = getCliLocale()): string {
  return locale === "en" ? HELP_TEXT_EN : HELP_TEXT_ZH;
}
