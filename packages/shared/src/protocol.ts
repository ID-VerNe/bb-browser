/**
 * bb-browser 通信协议 — CLI ↔ Daemon ↔ Chrome CDP
 */

/** 鼠标按键 */
export type MouseButton = "left" | "right" | "middle";

/** 支持的操作类型 */
export type ActionType =
  | "open"
  | "snap"
  | "click"
  | "dblclick"
  | "drag"
  | "mouse"
  | "hover"
  | "fill"
  | "type"
  | "check"
  | "uncheck"
  | "select"
  | "get"
  | "screenshot"
  | "diff"
  | "pdf"
  | "close"
  | "press"
  | "scroll"
  | "resize"
  | "emulate"
  | "back"
  | "forward"
  | "reload"
  | "eval"
  | "tab_list"
  | "tab_new"
  | "tab_select"
  | "frame"
  | "frame_main"
  | "frame_list"
  | "dialog"
  | "network"
  | "console"
  | "errors"
  | "trace"
  | "site_run"
  | "site_list"
  | "site_info"
  | "site_search"
  | "goto"
  | "cookies"
  | "source"
  | "upload"
  | "download"
  | "clipboard"
  | "session_list"
  | "session_close"
  | "session_close_all"
  | "auth"
  | "record"
  | "read"
  | "storage"
  | "state"
  | "find";

/** 请求类型 */
export interface Request {
  /** 操作类型 */
  method: ActionType;
  /** 目标 URL（open 无 --tab 时可省略，创建 about:blank） */
  url?: string;
  /** 元素引用（click, fill, get 操作时使用） */
  ref?: string;
  /** 拖拽目标元素引用（drag 命令使用） */
  targetRef?: string;
  /** 鼠标按键（dblclick/drag/mouse 使用，默认 left） */
  button?: MouseButton;
  /** 原始指针坐标（mouse move/down/up 使用；省略时复用上次指针位置） */
  x?: number;
  y?: number;
  /** 滚轮增量（mouse wheel 使用） */
  deltaX?: number;
  deltaY?: number;
  /** 输入文本（fill 操作时使用） */
  text?: string;
  /** 获取属性类型（get 操作时使用） */
  attribute?: string;
  /** 截图保存路径（screenshot 操作时使用） */
  path?: string;
  /** 是否只输出可交互元素（snapshot 命令使用） */
  interactive?: boolean;
  /** 移除空结构节点（snapshot 命令使用） */
  compact?: boolean;
  /** 限制树深度（snapshot 命令使用） */
  maxDepth?: number;
  /** 与该 tab 最近一次兼容快照比较并返回增量（snap --diff） */
  diff?: boolean;
  /** JavaScript 代码（eval 命令使用） */
  script?: string;
  /** 目标域名（eval 命令使用，自动路由到匹配的 Tab 或新建） */
  domain?: string;
  /** 传递给脚本的参数对象（eval 命令使用，JSON 序列化后注入脚本） */
  args?: Record<string, unknown>;
  /** 单次 eval 的执行超时覆盖（毫秒）；缺省使用 COMMAND_TIMEOUT（BB_BROWSER_TIMEOUT，默认 30000） */
  timeoutMs?: number;
  /** eval 在隔离的函数作用域中执行，顶层 const/let/class/var 不持久保留到页面（默认共享页面顶层作用域） */
  scoped?: boolean;
  /** 选项值（select 命令使用）；cookie/storage set 的写入值也复用该字段 */
  value?: string;
  /** cookie/storage 项名称 */
  name?: string;
  /** cookie path（区别于截图/下载/快照文件的 path） */
  cookiePath?: string;
  /** cookie 过期时间（Unix 秒；0 表示会话 cookie） */
  expires?: number;
  /** cookie SameSite 策略 */
  sameSite?: "strict" | "lax" | "none";
  /** 写入 cookie 是否仅安全传输 */
  secure?: boolean;
  /** 写入 cookie 是否禁止脚本读取 */
  httpOnly?: boolean;
  /** 清理 cookie 时是否作用于整个浏览器上下文（默认仅当前 origin） */
  all?: boolean;
  /** web storage 类型 */
  storageType?: "local" | "session";
  /** web storage / state 快照的目标 origin */
  origin?: string;
  /** 标签页索引（tab 命令使用） */
  index?: number;
  /** 标签页 ID（tab 命令使用，优先于 index） */
  tabId?: number | string;
  /** CSS 选择器（frame 命令使用，定位 iframe） */
  selector?: string;
  /** dialog 响应类型（dialog 命令使用） */
  dialogResponse?: "accept" | "dismiss" | "status" | "disarm";
  /** prompt 对话框的输入文本（dialog accept 时可选） */
  promptText?: string;
  /** Sub-command action (used by network, console, errors, trace, source) */
  action?: string;
  /** Search pattern (used by source grep) */
  pattern?: string;
  /** network route 选项 */
  routeOptions?: {
    abort?: boolean;
    body?: string;
    status?: number;
    headers?: Record<string, string>;
    resourceType?: string;
  };
  /** network offline 模式开关 */
  offline?: boolean;
  /** trace start 是否捕获每步截图 */
  screenshots?: boolean;
  /** trace start 是否捕获每步快照 */
  snapshots?: boolean;
  /** record start 是否叠加光标/点击高亮 */
  cursor?: boolean;
  /** record start 帧率上限（默认 25） */
  fps?: number;
  /** record start 最大宽度（默认 1280） */
  maxWidth?: number;
  /** record start 最大高度（默认 720） */
  maxHeight?: number;
  /** 过滤字符串（network requests, console 使用） */
  filter?: string;
  /** network requests 是否包含 body/headers */
  withBody?: boolean;
  /** Request ID for trace body command */
  requestId?: string;
  /** Event type filter for trace events (action/request/response/navigation) */
  traceType?: string;
  /** 按键名（press 命令使用） */
  key?: string;
  /** 修饰键列表（press 命令使用） */
  modifiers?: string[];
  /** 滚动方向（scroll 命令使用） */
  direction?: string;
  /** 滚动距离（scroll 命令使用） */
  pixels?: number;
  /** 视口宽度（CSS 像素，resize 命令使用） */
  width?: number;
  /** 视口高度（CSS 像素，resize 命令使用） */
  height?: number;
  /** 设备像素比 / DPR（resize/emulate 命令使用） */
  deviceScaleFactor?: number;
  /** 是否模拟移动端视口/触控（resize/emulate 命令使用） */
  mobile?: boolean;
  /** 预设设备名称（emulate 命令使用，如 "iPhone 15"、"Pixel 7"） */
  device?: string;
  /** CSS prefers-color-scheme 模拟（emulate 命令使用：light/dark/no-preference） */
  colorScheme?: string;
  /** CSS prefers-reduced-motion 模拟（emulate 命令使用：reduce/no-preference） */
  reducedMotion?: string;
  /** CSS media type 模拟（emulate 命令使用：screen/print） */
  media?: string;
  /** 重置当前 tab 的所有模拟设置（emulate --reset 使用） */
  reset?: boolean;
  /** 增量查询起点（observation 命令使用，支持 seq 数值或 "last_action"） */
  since?: number | "last_action";
  /** HTTP 方法过滤（network requests 使用） */
  httpMethod?: string;
  /** HTTP 状态码过滤（network requests 使用，支持 "4xx"/"5xx" 或具体数字） */
  status?: string;
  /** 返回条数限制（observation 命令使用） */
  limit?: number;
  /** Site adapter 名称（site_run, site_info 命令使用） */
  siteName?: string;
  /** Site adapter 参数（site_run 命令使用） */
  siteArgs?: Record<string, string>;
  /** 保留原始 __pinix_site_result carrier 而非默认解包 data（site_run 命令使用） */
  rawEnvelope?: boolean;
  /** 搜索查询字符串（site_search 命令使用） */
  query?: string;
  /** 是否包含 base64 数据（screenshot 命令使用） */
  includeBase64?: boolean;
  /** 是否截取整页（screenshot 命令使用） */
  fullPage?: boolean;
  /** 是否在截图上叠加交互元素编号标注并返回 ref 列表（screenshot 命令使用） */
  annotate?: boolean;
  /** 截图格式：png（默认）/ jpeg / webp（screenshot 命令使用） */
  format?: "png" | "jpeg" | "webp";
  /** 有损压缩质量 0-100，仅对 jpeg/webp 生效（screenshot 命令使用） */
  quality?: number;
  /** 与该 tab 上次截图基线做像素比对，无变化时跳过落盘并省略 dataUrl（screenshot --if-changed） */
  ifChanged?: boolean;
  /** 像素变化比例阈值 0-1（screenshot --if-changed / diff 使用，默认 0） */
  threshold?: number;
  /** 本地基线 PNG 文件路径（diff screenshot 使用，仅本地 CLI 允许） */
  baseline?: string;
  /** Base64 编码的基线 PNG 载荷（diff screenshot 使用，远程 Hub 与本地均支持，上限 16 MB） */
  baselineBase64?: string;
  /** diff url 的第一个目标 URL */
  url1?: string;
  /** diff url 的第二个目标 URL */
  url2?: string;
  /** diff url 是否进行视觉截图比对（--screenshot） */
  screenshot?: boolean;
  /** PDF 横向排版（pdf 命令使用，默认 false） */
  landscape?: boolean;
  /** 输出页眉页脚（pdf 命令使用，默认 false） */
  displayHeaderFooter?: boolean;
  /** 打印背景色与图片（pdf 命令使用，默认 false） */
  printBackground?: boolean;
  /** 遵循页面 CSS 的 @page 尺寸（pdf 命令使用，默认 false） */
  preferCSSPageSize?: boolean;
  /** 打印缩放比例（pdf 命令使用，默认 1） */
  scale?: number;
  /** 纸张宽度（英寸，pdf 命令使用） */
  paperWidth?: number;
  /** 纸张高度（英寸，pdf 命令使用） */
  paperHeight?: number;
  /** 上页边距（英寸，pdf 命令使用） */
  marginTop?: number;
  /** 下页边距（英寸，pdf 命令使用） */
  marginBottom?: number;
  /** 左页边距（英寸，pdf 命令使用） */
  marginLeft?: number;
  /** 右页边距（英寸，pdf 命令使用） */
  marginRight?: number;
  /** 打印页码范围，如 "1-3,5"（pdf 命令使用） */
  pageRanges?: string;
  /** 排除静态资源（trace events / network requests 使用） */
  excludeStatic?: boolean;
  /** 本地文件物理绝对路径列表（upload 操作时使用，支持数组、逗号分隔字符串或单个路径） */
  files?: string[] | string;
  /** 选择器命中多个元素时选择第几个（0 起始，upload/find/交互命令使用；#182、#298） */
  nth?: number;
  /**
   * 结构化 locator 字符串（#298），如 `css=#submit`、`text=Submit`、
   * `role=button`、`label=Email`、`testid=login`、`ref=12`。
   * 优先级高于 `selector` 与位置 `ref`；缺省可由位置参数自动判别。
   */
  locator?: string;
  /** `find` 子命令的 locator 种类（role/text/label/testid/css） */
  findKind?: FindLocatorKind;
  /** `find` 子命令的查询文本（role 名、可见文本、label、testid、CSS） */
  findQuery?: string;
  /** `find role` 按 accessible name 过滤（可与 exact 组合） */
  findName?: string;
  /** `find` 文本/名称是否精确匹配（默认子串、归一化空白、大小写不敏感） */
  findExact?: boolean;
  /** `find` 命中数量上限（默认 50，最大 500） */
  findLimit?: number;
  /** `find` 带 action 时要委托执行的交互命令（click/fill/type/...） */
  findAction?: string;
  /** `find` 委托 action 的位置参数（fill/type 的文本、select 的值等） */
  findActionArgs?: string[];
  /** Named isolated session (maps to a dedicated CDP BrowserContext) */
  session?: string;
  /** Isolated context name for `tab_new --isolated-context <name>` */
  isolatedContext?: string;
  /** Auth vault profile name (used by `auth` command) */
  profile?: string;
  /** Auth username (used by `auth save`) */
  username?: string;
  /** Auth password (used by `auth save` — never logged or echoed) */
  password?: string;
  /** Optional CSS selector for username field (used by `auth save`) */
  usernameSelector?: string;
  /** Optional CSS selector for password field (used by `auth save`) */
  passwordSelector?: string;
  /** Optional CSS selector for submit button (used by `auth save`) */
  submitSelector?: string;
  /** Skip auto-submitting the login form during `auth login` */
  noSubmit?: boolean;
  /** Bypass pre-dispatch actionability checks (click, fill, type) */
  force?: boolean;
  /** Return only the heading outline tree (read command) */
  outline?: boolean;
  /** Return unprocessed Markdown or HTML text (read command) */
  raw?: boolean;
  /** Discover nearest-ancestor llms.txt ("index") or llms-full.txt ("full") (read command) */
  llms?: "index" | "full";
  /** Fail if Markdown cannot be obtained directly (read command) */
  requireMd?: boolean;
}

/**
 * 跨 root 链的一步。
 *
 * XPath 只能在自己那个 root（document 或 shadow root）里解析，跨不过 shadow
 * 边界，也跨不过 iframe 边界。所以位于这些边界内的元素带的不是一条路径，而是
 * 一串：第一段从顶层 document 解析，之后每段从上一段元素的 `shadowRoot` 或
 * `contentDocument` 解析 —— 由上一段的 `kind` 决定走哪个。
 */
export interface RootChainStep {
  /** 从本段解析出的元素往下进入哪个 root；最后一段没有 kind。 */
  kind?: "shadow" | "frame";
  /** 本元素在自己 root 内的完整路径（`tag[n]`，n 为同名兄弟序号）。 */
  path: string;
}

/** 元素引用信息 */
export interface RefInfo {
  /** CDP backendDOMNodeId（主定位方式） */
  backendDOMNodeId?: number;
  /** 元素的 XPath（向后兼容） */
  xpath?: string;
  /**
   * 跨 root 链：元素位于 Shadow DOM 或 iframe 内部时使用。为 `undefined` 时
   * `xpath` 本身就是完整的，直接用它。
   */
  rootChain?: RootChainStep[];
  /** 可访问性角色 */
  role: string;
  /** 可访问名称 */
  name?: string;
  /** 标签名 */
  tagName?: string;
  /** 所属 frame ID（在激活 iframe 中执行 snap 时记录） */
  frameId?: string;
}

/** `find` 支持的 locator 种类（#298） */
export type FindLocatorKind = "css" | "text" | "role" | "label" | "testid";

/** `find` 命令返回的单个匹配元素描述（#298） */
export interface FindMatch {
  /** 0 起始的文档顺序索引 */
  index: number;
  /** HTML 标签名（小写） */
  tag?: string;
  /** 计算后的 ARIA role */
  role?: string;
  /** 可访问名称 */
  name?: string;
  /** 截断后的可见文本 */
  text?: string;
  /** 是否可见（有尺寸且未被 display/visibility 隐藏） */
  visible?: boolean;
  /** 相对当前 frame 视口的边界框 */
  box?: { x: number; y: number; width: number; height: number };
  /** 元素 id（如有），便于构造 CSS 选择器 */
  id?: string;
}

/** `find` 命令结果（无 action 时） */
export interface FindResult {
  /** 命中的元素（已按 limit 截断） */
  matches: FindMatch[];
  /** 截断前的总命中数 */
  matchCount: number;
  /** 实际返回条数上限 */
  limit: number;
  /** 是否因 limit 被截断 */
  truncated?: boolean;
  /** 多匹配/截断等非致命提示 */
  warning?: string;
}

/** Frame 列表项（frame_list 命令返回） */
export interface FrameListEntry {
  /** CDP frame ID */
  frameId: string;
  /** 父 frame ID（主 frame 省略） */
  parentFrameId?: string;
  /** frame 的 name 属性 */
  name: string;
  /** frame 当前 URL */
  url: string;
  /** 与主 frame 的同源状态 */
  origin: "same-origin" | "cross-origin";
  /** 是否为主 frame */
  isMain: boolean;
  /** 是否为当前激活的 frame */
  isActive: boolean;
  /** 嵌套深度（主 frame 为 0） */
  depth: number;
  /** 所属 CDP session ID（OOPIF 子 session 时返回） */
  sessionId?: string;
}

/** 标签页信息 */
export interface TabInfo {
  /** 标签页在窗口中的索引（0-based） */
  index: number;
  /** 标签页 URL */
  url: string;
  /** 标签页标题 */
  title: string;
  /** 是否是当前活动标签页 */
  active: boolean;
  /** 标签页 ID（CDP targetId 或 extension tabId） */
  tabId: number | string;
  /** 短标签页 ID（daemon 模式） */
  tab?: string;
}

/** Snapshot 命令返回的数据 */
export interface SnapshotData {
  /** 文本格式的可访问性树；`--diff` 命中增量时可能为空字符串 */
  snapshot: string;
  /** 元素引用映射，key 为 ref ID */
  refs: Record<string, RefInfo>;
  /** 当前快照的 tab 内单调版本号（`r1`、`r2` ...） */
  revision?: string;
  /** 本次 diff 比较的基线版本号；无基线或回退完整快照时省略 */
  baseRevision?: string;
  /** unified 风格的快照增量；无变化时为空字符串 */
  diff?: string;
  /** 本次快照相对基线是否发生可观察变化 */
  changed?: boolean;
  /** diff 中新增的归一化快照行数量 */
  added?: number;
  /** diff 中删除的归一化快照行数量 */
  removed?: number;
  /** 无法进行增量比较、已回退完整快照的原因 */
  fallbackReason?: string;
}

/** 网络请求信息 */
export interface NetworkRequestInfo {
  requestId: string;
  url: string;
  method: string;
  type: string;
  timestamp: number;
  status?: number;
  statusText?: string;
  failed?: boolean;
  failureReason?: string;
  requestHeaders?: Record<string, string>;
  requestBody?: string;
  requestBodyTruncated?: boolean;
  responseHeaders?: Record<string, string>;
  responseBody?: string;
  responseBodyBase64?: boolean;
  responseBodyTruncated?: boolean;
  mimeType?: string;
  bodyError?: string;
}

/** 控制台消息 */
export interface ConsoleMessageInfo {
  type: 'log' | 'info' | 'warn' | 'error' | 'debug';
  text: string;
  timestamp: number;
  url?: string;
  lineNumber?: number;
}

/** JS 错误信息 */
export interface JSErrorInfo {
  message: string;
  url?: string;
  lineNumber?: number;
  columnNumber?: number;
  stackTrace?: string;
  timestamp: number;
}

/** Cookie 信息（本地 CLI --json 可包含 value；远程 Hub 默认拒绝 cookies） */
export interface CookieInfo {
  name: string;
  value: string;
  domain: string;
  path: string;
  expires: number;
  httpOnly: boolean;
  secure: boolean;
  sameSite?: "Strict" | "Lax" | "None";
}

/** Web storage 键值对 */
export interface StorageEntry {
  name: string;
  value: string;
}

/** Playwright storageState 兼容的 origin 存储片段 */
export interface StateOrigin {
  origin: string;
  localStorage: StorageEntry[];
}

/** 敏感浏览器状态快照；仅保存在 daemon 托管目录，不通过远程响应回传值 */
export interface BrowserStateSnapshot {
  version: 1;
  savedAt: string;
  origin?: string;
  cookies: CookieInfo[];
  origins: StateOrigin[];
}

/** state save/load 的非敏感结果摘要 */
export interface StateSnapshotResult {
  action: "save" | "load";
  path?: string;
  uri?: string;
  origin?: string;
  cookieCount: number;
  storageCount: number;
  restoredCookieCount?: number;
  restoredStorageCount?: number;
  skipped?: number;
}

// ---------------------------------------------------------------------------
// Trace — unified timeline of actions + network + navigation
// ---------------------------------------------------------------------------

/** Base fields shared by all trace entries */
interface TraceEntryBase {
  /** Global monotonic seq */
  seq: number;
  /** Millisecond timestamp (Date.now()) */
  ts: number;
  /** Tab shortId where the event occurred */
  tab: string;
}

/** User action (bb-browser command or human interaction) */
export interface TraceAction extends TraceEntryBase {
  type: 'action';
  /** Whether this action came from a bb-browser command or human interaction */
  source: 'command' | 'human';
  /** Action name: click, fill, type, press, scroll, select, check, open, ... */
  action: string;
  /** Element ref from snapshot */
  ref?: number;
  /** CSS selector (for human-captured events) */
  selector?: string;
  /** Structured locator string (css=/text=/role=/label=/testid=/ref=, #298) */
  locator?: string;
  /** Visible text of the target element (truncated) */
  text?: string;
  /** Accessibility role */
  role?: string;
  /** HTML tag name */
  tag?: string;
  /** Input value (fill/type) */
  value?: string;
  /** Key name (press) */
  key?: string;
  /** Scroll direction */
  direction?: string;
  /** URL (for open/navigation actions) */
  url?: string;
  /** Relative path to step screenshot inside trace bundle */
  screenshot?: string;
  /** Relative path to step accessibility snapshot inside trace bundle */
  snapshot?: string;
}

/** Network request sent */
export interface TraceRequest extends TraceEntryBase {
  type: 'request';
  requestId: string;
  method: string;
  url: string;
  /** Resource type: XHR, Fetch, Document, Script, ... */
  resourceType: string;
  headers?: Record<string, string>;
  /** POST body */
  body?: string;
  /** Seq of the action that likely triggered this request */
  triggerSeq?: number;
}

/** Network response received */
export interface TraceResponse extends TraceEntryBase {
  type: 'response';
  /** Matches TraceRequest.requestId */
  requestId: string;
  status: number;
  mimeType?: string;
  bodySize?: number;
}

/** Page navigation */
export interface TraceNavigation extends TraceEntryBase {
  type: 'navigation';
  url: string;
  /** URL before navigation */
  from?: string;
}

/** Console message captured during trace */
export interface TraceConsole extends TraceEntryBase {
  type: 'console';
  level: 'log' | 'info' | 'warn' | 'error' | 'debug';
  text: string;
  url?: string;
  lineNumber?: number;
}

/** JavaScript error captured during trace */
export interface TraceError extends TraceEntryBase {
  type: 'error';
  message: string;
  url?: string;
  lineNumber?: number;
  columnNumber?: number;
  stackTrace?: string;
}

/** Union of all trace entry types */
export type TraceEntry =
  | TraceAction
  | TraceRequest
  | TraceResponse
  | TraceNavigation
  | TraceConsole
  | TraceError;

/** Trace session status */
export interface TraceStatus {
  /** Whether recording is active */
  recording: boolean;
  /** Total event count in the timeline */
  eventCount: number;
  /** Tabs being traced */
  tracedTabs?: string[];
  /** Whether per-action screenshots are enabled */
  screenshots?: boolean;
  /** Whether per-action snapshots are enabled */
  snapshots?: boolean;
  /** Exported bundle path when trace stop/export wrote to disk */
  exportPath?: string;
}

/** Active network route rule summary */
export interface NetworkRouteInfo {
  pattern: string;
  action: "abort" | "fulfill" | "continue";
  status: number;
  headers: Record<string, string>;
  resourceType?: string;
  body?: string;
}

/** Browser-managed download entry */
export interface DownloadEntry {
  guid: string;
  url: string;
  suggestedFilename: string;
  state: "inProgress" | "completed" | "canceled";
  receivedBytes: number;
  totalBytes: number;
  seq: number;
  tab?: string;
  stagingPath?: string;
  startedAt: number;
  completedAt?: number;
}

/** Completed browser-managed download metadata */
export interface DownloadedFileInfo {
  path: string;
  bytes: number;
  suggestedFilename: string;
  url: string;
  guid: string;
}

/** Screencast video recording status */
export interface RecordStatus {
  recording: boolean;
  path?: string;
  format?: "webm" | "mp4";
  tab?: string;
  frames?: number;
  durationMs?: number;
  cursor?: boolean;
}

/** Active named session summary (returned by session_list) */
export interface SessionInfo {
  name: string;
  browserContextId: string;
  tabCount: number;
  currentTargetId?: string;
}

/** Masked auth vault profile summary (never includes password) */
export interface AuthProfileSummary {
  name: string;
  url: string;
  origin: string;
  username: string;
  hasPassword: true;
  usernameSelector?: string;
  passwordSelector?: string;
  submitSelector?: string;
  createdAt: string;
  updatedAt: string;
}

/** Heading entry returned in structured read --outline / --json output */
export interface ReadOutlineItem {
  level: number;
  text: string;
}

/** 响应数据 */
export interface ResponseData {
  /** 页面标题 */
  title?: string;
  /** 当前 URL */
  url?: string;
  /** Tab ID */
  tabId?: number | string;
  /** 短标签页 ID（daemon 模式） */
  tab?: string;
  /** 全局操作序号 */
  seq?: number;
  /** 交互元素的 ARIA 角色（click / hover 操作返回） */
  role?: string;
  /** 交互元素的可访问名称（click / hover 操作返回） */
  name?: string;
  /** 观测查询游标（用于 since 增量查询） */
  cursor?: number;
  /** Snapshot 数据（snapshot 操作返回） */
  snapshotData?: SnapshotData;
  /** 获取的文本或属性值（get 操作返回） */
  value?: string;
  /** 匹配元素数量（get count 操作返回） */
  count?: number;
  /** find 命令命中的元素列表（#298） */
  matches?: FindMatch[];
  /** find 命令截断前的总命中数（#298） */
  matchCount?: number;
  /** find 实际使用的条数上限（#298） */
  findLimit?: number;
  /** find 是否因上限截断（#298） */
  truncated?: boolean;
  /** 元素边界框（get box 操作返回） */
  box?: {
    x: number;
    y: number;
    width: number;
    height: number;
  };
  /** 回读确认后的目标状态（check / uncheck 操作返回） */
  checked?: boolean;
  /** 截图路径（screenshot 操作返回） */
  screenshotPath?: string;
  /** 本地保存的 PDF 路径（pdf 命令的 CLI JSON 输出） */
  pdfPath?: string;
  /** 截图在 pinix 数据区的 URI（screenshot/pdf 操作返回，`pinix://…`） */
  path?: string;
  /** 截图 data URL（screenshot 操作返回） */
  dataUrl?: string;
  /** 是否为整页截图（screenshot 操作返回；供 --full 检测旧 daemon） */
  fullPage?: boolean;
  /** 是否已绘制交互元素编号标注（screenshot 操作返回；供 --annotate 检测旧 daemon） */
  annotated?: boolean;
  /** 实际输出格式：截图为 png/jpeg/webp（默认 png），pdf 命令为 pdf */
  format?: "png" | "jpeg" | "webp" | "pdf";
  /** 截图是否超出阈值发生变化（screenshot --if-changed / diff 返回） */
  changed?: boolean;
  /** 按 tab 单调递增的截图基线版本号（s1, s2, ...；screenshot --if-changed 返回） */
  revision?: string;
  /** 差异像素占比（0-1；screenshot --if-changed / diff 返回） */
  pixelChangeRatio?: number;
  /** 存在像素差异的像素总数（diff / screenshot --if-changed 返回） */
  diffPixels?: number;
  /** 比较画布的总像素数（diff / screenshot --if-changed 返回） */
  totalPixels?: number;
  /** 本地保存的差异图 PNG 路径（diff 命令的 CLI JSON 输出） */
  diffPath?: string;
  /** 比较画布宽度（像素；diff 返回） */
  width?: number;
  /** 比较画布高度（像素；diff 返回） */
  height?: number;
  /** eval 执行结果 */
  result?: unknown;
  /** 标签页列表（tab_list 命令返回） */
  tabs?: TabInfo[];
  /** 当前活动标签页索引（tab_list 命令返回） */
  activeIndex?: number;
  /** 目标已成为 Chrome 的活动标签页（tab_select 命令返回） */
  activated?: boolean;
  /** 激活后窗口位置已还原（tab_select 命令返回） */
  windowRestored?: boolean;
  /**
   * tab_select 之后目标 tab 的 document.visibilityState。
   * `unknown` 表示读取失败；`activated` 只说明 CDP activate 成功，不等于可交互。
   */
  visibility?: "visible" | "hidden" | "prerender" | "unknown";
  /**
   * 命令已完成但有需要调用方知道的限制（例如离屏窗口下 tab_select 后仍 hidden）。
   * 出现这个字段时不要推断 `activated` 代表页面可交互。
   */
  warning?: string;
  /**
   * 硬激活重放的落地结论（click 命令返回，仅当「探针未命中 + hidden」兜底被
   * 触发时出现）。
   *
   * - `delivered`：第二个探针确认重放落到页面。
   * - `unverified`：重放已派发，页面也已 `visible`，但探针没看到。这**不是**
   *   丢弃：页面在自己的 capture 监听里 `stopImmediatePropagation()` 会让探针
   *   失明而点击照样落地（实测如此），所以不要据此重试。
   * - `dropped`：开关打开后页面仍是 `hidden`（或 `prerender`），重放很可能没有
   *   送达。`visibility` 只是代理判据（隐藏文档在 toggle 之后仍可能收输入），
   *   所以重试前应先确认页面状态。
   * - `unknown`：读不到（导航销毁了执行上下文、探针装不上）。
   * - `skipped`：焦点模拟开不起来，重放根本没发（页面上只有最初那一次点击）。
   */
  replay?: "delivered" | "unverified" | "dropped" | "unknown" | "skipped";
  /** Frame 信息（frame 命令返回） */
  frameInfo?: {
    /** iframe 的 CSS 选择器 / 目标标识 */
    selector?: string;
    /** iframe 的 name 属性 */
    name?: string;
    /** iframe 的 URL */
    url?: string;
    /** frame ID */
    frameId?: string | number;
    /** 与主 frame 的同源状态 */
    origin?: "same-origin" | "cross-origin";
  };
  /** Frame 树列表（frame_list 命令返回） */
  frames?: FrameListEntry[];
  /** dialog 信息（dialog 命令返回） */
  dialogInfo?: {
    /** 对话框类型：alert, confirm, prompt, beforeunload, armed, none, disarmed */
    type: string;
    /** 对话框消息 */
    message: string;
    /** 是否成功处理 */
    handled: boolean;
    /** 当前待处理的对话框（dialog status 返回） */
    pendingDialog?: { type: string; message: string } | null;
    /** 当前已装配的对话框处理器（dialog status 返回） */
    dialogHandler?: { accept: boolean; promptText?: string } | null;
    /** 是否启用自动接受安全对话框（dialog status 返回） */
    autoDialog?: boolean;
    /** disarm 前是否已有装配的处理器（dialog disarm 返回） */
    wasArmed?: boolean;
  };
  /** 网络请求列表（network requests 命令返回） */
  networkRequests?: NetworkRequestInfo[];
  /** 尚未完成的网络请求数（network requests 返回，供 --wait-network-idle 使用） */
  pendingRequests?: number;
  /** 网络路由规则数量（network route/unroute/routes 命令返回） */
  routeCount?: number;
  /** 当前激活的网络拦截规则列表（network routes 命令返回） */
  networkRoutes?: NetworkRouteInfo[];
  /** 当前离线模拟状态（network offline 命令返回） */
  offline?: boolean;
  /** 当前视口尺寸设置（resize 命令返回） */
  viewport?: {
    width: number;
    height: number;
    deviceScaleFactor: number;
    mobile: boolean;
  };
  /** 当前模拟设置状态（emulate 命令返回；reset 时为 { reset: true }） */
  emulation?: {
    device?: string;
    viewport?: {
      width: number;
      height: number;
      deviceScaleFactor: number;
      mobile: boolean;
    };
    userAgent?: string;
    hasTouch?: boolean;
    colorScheme?: string;
    reducedMotion?: string;
    media?: string;
    reset?: boolean;
  };
  /** 控制台消息列表（console 命令返回） */
  consoleMessages?: ConsoleMessageInfo[];
  /** JS 错误列表（errors 命令返回） */
  jsErrors?: JSErrorInfo[];
  /** Trace timeline entries (trace events/stop command) */
  traceEvents?: TraceEntry[];
  /** Trace session status */
  traceStatus?: TraceStatus;
  /** Trace response body (trace body command) */
  traceBody?: { requestId: string; body: string; base64Encoded: boolean; requestBody?: string };
  /** Exported trace bundle path (trace stop / trace export) */
  traceExportPath?: string;
  /** Screencast video recording status (record start/stop/status) */
  recordStatus?: RecordStatus;
  /** Cookies for the current page (cookies command) */
  cookies?: CookieInfo[];
  /** Web storage entries (storage command) */
  storageEntries?: StorageEntry[];
  /** Subcommand result name (cookie/storage mutations) */
  action?: string;
  /** Cookie domain in mutation results */
  domain?: string;
  /** Whether a mutation succeeded */
  success?: boolean;
  /** Whether clear targeted the whole browser context */
  all?: boolean;
  /** Result metadata for cookie/storage mutations */
  storageResult?: {
    action: string;
    type?: "local" | "session";
    origin?: string;
    count?: number;
    deleted?: boolean;
    cleared?: boolean;
  };
  /** State snapshot save result (no cookie/storage values are returned) */
  stateResult?: StateSnapshotResult;
  /** Source grep results (source command) */
  sourceResults?: Array<{ url: string; matches: string[] }>;
  /** 上传的文件路径列表（upload 命令返回） */
  files?: string[];
  /** upload 选择器匹配到的元素总数（按选择器定位时返回；#182） */
  selectorMatches?: number;
  /** upload 实际选中的匹配索引（默认 0 或 --nth；#182） */
  selectorIndex?: number;
  /** 下载的图片信息（download 命令返回） */
  downloadedImage?: { path: string; bytes: number; mimeType: string };
  /** 浏览器触发下载的文件信息（download <ref> / download wait 返回） */
  downloadedFile?: DownloadedFileInfo;
  /** 追踪到的浏览器下载列表（download list 返回） */
  downloads?: DownloadEntry[];
  /** 滚动结果（scroll 命令返回）：是否真的发生位移 + 当前滚动偏移 */
  scrollOffset?: {
    /** 本次滚动是否产生了位移（没有可滚容器时为 false） */
    scrolled: boolean;
    /** 被滚动容器的横向偏移（页面级滚动时即 window.scrollX） */
    x: number;
    /** 被滚动容器的纵向偏移（页面级滚动时即 window.scrollY） */
    y: number;
  };
  /** Active named sessions (session_list command) */
  sessions?: SessionInfo[];
  /** Closed session names (session_close / session_close_all commands) */
  closedSessions?: string[];
  /** Masked auth vault profiles (auth list command) */
  authProfiles?: AuthProfileSummary[];
  /** Masked auth action result (auth save / login / delete) */
  authResult?: {
    profile: string;
    origin?: string;
    username?: string;
    submitted?: boolean;
    deleted?: boolean;
  };
  /** Extracted Markdown, outline, or raw text (read command) */
  content?: string;
  /** How readable content was obtained (read command) or site adapter origin (site_info) */
  source?: "markdown" | "md-fallback" | "llms-index" | "llms-full" | "html" | "text" | "tab" | "raw" | "local" | "community";
  /** Structured heading tree extracted from Markdown (read command) */
  outline?: ReadOutlineItem[];
  /** HTTP Content-Type of directly fetched resource (read command) */
  contentType?: string;
}

/** 错误信息 */
export interface ResponseError {
  /** 技术原因 */
  message: string;
  /** 机器可读错误码（如 hidden / disabled / covered / read_only / not_editable） */
  code?: string;
  /** 人类可读提示 */
  hint?: string;
  /** CDP 连接状态 */
  connectionState?: string;
  /** 托管 Chrome 状态 */
  chromeState?: string;
  /** 可直接执行的 Chrome 启动命令 */
  launchCommand?: string;
  /** 建议用户执行的恢复命令 */
  action?: string;
  /** adapter 报错时的反馈提示 */
  reportHint?: string;
}

/** 响应类型 — result 和 error 互斥 */
export interface Response {
  /** 成功时返回的数据 */
  result?: ResponseData;
  /** 失败时的错误信息 */
  error?: ResponseError;
}

/** 批量命令请求（POST /batch） */
export interface BatchRequest {
  /** 按顺序执行的命令列表 */
  commands: Request[];
  /** 某一步失败后是否继续执行后续步骤（默认 false，遇错即停） */
  continueOnError?: boolean;
  /** 整个 batch 的总超时时间（毫秒）；缺省按步骤超时之和与默认上限自动推导 */
  timeoutMs?: number;
}

/** 批量命令中单步的执行结果 */
export interface BatchStepResult {
  /** 步骤索引（0-based） */
  index: number;
  /** 本步执行的命令方法名 */
  method: ActionType;
  /** 是否成功（无 error 且有 result） */
  ok: boolean;
  /** 成功时返回的数据 */
  result?: ResponseData;
  /** 失败时的错误信息 */
  error?: ResponseError;
  /** 本步耗时（毫秒） */
  durationMs: number;
}

/** 批量命令响应（POST /batch） */
export interface BatchResponse {
  /** 是否全部步骤均成功且未触发 batch 级超时 */
  ok: boolean;
  /** 按执行顺序返回的步骤结果（遇错即停时仅包含已执行步骤） */
  results: BatchStepResult[];
  /** 请求中的总步骤数 */
  total: number;
  /** 成功步骤数 */
  succeeded: number;
  /** 失败步骤数 */
  failed: number;
  /** 是否因遇错或总超时而提前终止 */
  stoppedEarly?: boolean;
  /** 若因 batch 级别超时中断，附带顶层错误说明 */
  error?: ResponseError;
}

