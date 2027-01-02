/**
 * English overlay for the one-off usage/argument errors thrown from the
 * `index.ts` dispatch layer (issue #361).
 *
 * The Chinese source strings stay exactly as they are: `zh-CN` always returns
 * the input unchanged, so existing Chinese CLI snapshots and spawn-based
 * e2e assertions are byte-identical. In `en` mode the renderer maps each
 * static line through {@link USAGE_LINE_EN} and handles the two lines that
 * interpolate a runtime value via explicit patterns.
 *
 * Command-module level usage errors (e.g. `auth`/`cookies`/`session`/
 * `storage` subcommand validation) are out of scope for #361 and are not
 * mapped here; unknown lines pass through unchanged.
 */

import type { Locale } from "./i18n.js";

/** Exact full-line translations for static index.ts usage messages. */
export const USAGE_LINE_EN: Record<string, string> = {
  // --jq gate
  "用法：bb-browser site <adapter> [args] --jq <expr>":
    "Usage: bb-browser site <adapter> [args] --jq <expr>",

  // open
  "错误：缺少 URL 参数": "Error: Missing URL parameter",
  "用法：bb-browser open [url] [--tab current|<tabId>]":
    "Usage: bb-browser open [url] [--tab current|<tabId>]",

  // goto
  "用法：bb-browser goto <url> --tab <tabId>":
    "Usage: bb-browser goto <url> --tab <tabId>",

  // click / hover / check / uncheck / dblclick
  "错误：缺少 ref 参数": "Error: Missing ref parameter",
  "用法：bb-browser click <ref> --tab <tabId>":
    "Usage: bb-browser click <ref> --tab <tabId>",
  "用法：bb-browser dblclick <ref> --tab <tabId>":
    "Usage: bb-browser dblclick <ref> --tab <tabId>",

  // drag
  "错误：缺少源/目标 ref 参数":
    "Error: Missing source/target ref parameters",
  "用法：bb-browser drag <sourceRef> <targetRef> --tab <tabId>":
    "Usage: bb-browser drag <sourceRef> <targetRef> --tab <tabId>",

  // mouse
  "错误：缺少 mouse 子动作": "Error: Missing mouse sub-action",
  "用法：bb-browser mouse <move|down|up|wheel> ... --tab <tabId>":
    "Usage: bb-browser mouse <move|down|up|wheel> ... --tab <tabId>",

  // fill / type / select
  "用法：bb-browser fill <ref> <text> --tab <tabId>":
    "Usage: bb-browser fill <ref> <text> --tab <tabId>",
  "用法：bb-browser type <ref> <text> --tab <tabId>":
    "Usage: bb-browser type <ref> <text> --tab <tabId>",
  "用法：bb-browser select <ref> <value> --tab <tabId>":
    "Usage: bb-browser select <ref> <value> --tab <tabId>",

  // upload
  "错误：缺少 ref 或 selector 参数":
    "Error: Missing ref or selector parameter",
  "错误：缺少待上传的文件路径": "Error: Missing file path(s) to upload",
  "用法：bb-browser upload <ref|selector> <file-paths...> [--nth <index>] --tab <tabId>":
    "Usage: bb-browser upload <ref|selector> <file-paths...> [--nth <index>] --tab <tabId>",

  // download
  "错误：缺少输出路径": "Error: Missing output path",
  "用法：bb-browser download wait <path> [--timeout <ms>] [--since <seq>] --tab <tabId>":
    "Usage: bb-browser download wait <path> [--timeout <ms>] [--since <seq>] --tab <tabId>",
  "错误：缺少图片 URL/ref 或输出路径":
    "Error: Missing image URL/ref or output path",
  "用法：bb-browser download <url|ref> <path> [--timeout <ms>] --tab <tabId>":
    "Usage: bb-browser download <url|ref> <path> [--timeout <ms>] --tab <tabId>",

  // eval
  "用法：bb-browser eval <script> | --file <path> | --stdin | - [--tab <tabId> | --domain <host>] [--args <json>] [--timeout <ms>] [--scoped]":
    "Usage: bb-browser eval <script> | --file <path> | --stdin | - [--tab <tabId> | --domain <host>] [--args <json>] [--timeout <ms>] [--scoped]",

  // read
  "用法：bb-browser read [url] [--tab <tabId>] [--outline] [--filter <pattern>] [--selector <sel>] [--raw] [--llms index|full] [--require-md]":
    "Usage: bb-browser read [url] [--tab <tabId>] [--outline] [--filter <pattern>] [--selector <sel>] [--raw] [--llms index|full] [--require-md]",

  // get
  "用法：bb-browser get <text|url|title|value|html|attr|count|box> [args...] --tab <tabId>":
    "Usage: bb-browser get <text|url|title|value|html|attr|count|box> [args...] --tab <tabId>",
  "用法：bb-browser get attr <name> <ref> --tab <tabId>":
    "Usage: bb-browser get attr <name> <ref> --tab <tabId>",
  "用法：bb-browser get count <selector> --tab <tabId>":
    "Usage: bb-browser get count <selector> --tab <tabId>",
  "用法：bb-browser get box <ref|selector> --tab <tabId>":
    "Usage: bb-browser get box <ref|selector> --tab <tabId>",
  "支持的属性：text, url, title, value, html, attr, count, box":
    "Supported properties: text, url, title, value, html, attr, count, box",

  // find
  "用法：bb-browser find <role|text|label|testid|css> <query> [action] [action-args...] --tab <tabId>":
    "Usage: bb-browser find <role|text|label|testid|css> <query> [action] [action-args...] --tab <tabId>",

  // clipboard
  "用法：bb-browser clipboard <read|write> [text] --tab <tabId>":
    "Usage: bb-browser clipboard <read|write> [text] --tab <tabId>",

  // press
  "用法：bb-browser press <key> --tab <tabId>":
    "Usage: bb-browser press <key> --tab <tabId>",

  // scroll
  "用法：bb-browser scroll <up|down|left|right> [pixels] [--selector <sel>] --tab <tabId>":
    "Usage: bb-browser scroll <up|down|left|right> [pixels] [--selector <sel>] --tab <tabId>",

  // frame / dialog
  "用法：bb-browser frame list --tab <tabId>":
    "Usage: bb-browser frame list --tab <tabId>",
  "用法：bb-browser dialog <accept|dismiss|status|disarm> [text] --tab <tabId>":
    "Usage: bb-browser dialog <accept|dismiss|status|disarm> [text] --tab <tabId>",

  // source / trace / record
  "用法：bb-browser source grep <pattern> --tab <tabId>":
    "Usage: bb-browser source grep <pattern> --tab <tabId>",
  "用法：bb-browser trace <start|stop|export|status|events|body> [path|requestId] [--tab <tabId>]":
    "Usage: bb-browser trace <start|stop|export|status|events|body> [path|requestId] [--tab <tabId>]",
  "用法：bb-browser record <start|stop|status> [path] [--cursor] [--tab <tabId>]":
    "Usage: bb-browser record <start|stop|status> [path] [--cursor] [--tab <tabId>]",
};

/**
 * Pattern translators for lines containing an interpolated runtime value.
 * Each returns the English line or `null` when the pattern does not match.
 */
const USAGE_PATTERNS: ReadonlyArray<{
  match: RegExp;
  translate: (m: RegExpMatchArray) => string;
}> = [
  {
    // `--jq 仅支持 site 命令（当前命令: ${command}）`
    match: /^--jq 仅支持 site 命令（当前命令: (.+)）$/,
    translate: (m) => `--jq is only supported by the site command (current command: ${m[1]})`,
  },
  {
    // `错误：未知属性 "${subCommand}"`
    match: /^错误：未知属性 "(.+)"$/,
    translate: (m) => `Error: Unknown property "${m[1]}"`,
  },
];

/**
 * Localize a single CLI usage/error line. For `zh-CN` (and any non-en locale)
 * the input is returned unchanged. In `en`, exact overlays and interpolated
 * patterns are applied; lines that are already English or unknown pass
 * through verbatim.
 */
export function translateCliUsageLine(line: string, locale: Locale): string {
  if (locale !== "en") return line;
  const exact = USAGE_LINE_EN[line];
  if (exact !== undefined) return exact;
  for (const { match, translate } of USAGE_PATTERNS) {
    const m = line.match(match);
    if (m) return translate(m);
  }
  return line;
}

/** The GitHub CLI missing-install hint printed by the `star` command. */
export function starGhHint(locale: Locale): string {
  return locale === "en"
    ? "GitHub CLI is required; install it and sign in: https://cli.github.com"
    : "需要先安装并登录 GitHub CLI: https://cli.github.com";
}

export interface IndexMessages {
  errorPrefix: string;
  hintPrefix: string;
  profileConflictCdpUrl: (isProfile: boolean) => string;
  profileConflictNonLoopbackCdpHost: (isProfile: boolean, host: string) => string;
  profileConflictCdpWsUrl: (isProfile: boolean) => string;
  profileConflictNoChrome: (isProfile: boolean) => string;
  profileConflictEnvCdpUrl: () => string;
  profileConflictEnvWsCdpUrl: string;
  profileConflictEnvNonLoopbackCdpUrl: (host: string) => string;
  jqOnlySite: (command: string) => string;
  jqUsage: string;
  missingTab: string;
  missingUrl: string;
  openUsage: string;
  gotoUsage: string;
  missingRef: string;
  clickUsage: string;
  dblclickUsage: string;
  missingDragRefs: string;
  dragUsage: string;
  missingMouseAction: string;
  mouseUsage: string;
  fillUsage: string;
  typeUsage: string;
  selectUsage: string;
  missingUploadTarget: string;
  missingUploadFiles: string;
  uploadUsage: string;
  missingOutputPath: string;
  downloadWaitUsage: string;
  missingDownloadArgs: string;
  downloadUsage: string;
  evalUsage: string;
  missingTabOrDomain: string;
  missingTabOrUrl: string;
  readUsage: string;
  getUsage: string;
  getAttrUsage: string;
  getCountUsage: string;
  getBoxUsage: string;
  unknownGetAttr: (attr: string) => string;
  supportedGetAttrs: string;
  findUsage: string;
  clipboardUsage: string;
  pressUsage: string;
  scrollUsage: string;
  scrollIntoViewUsage: string;
  frameListUsage: string;
  frameOtherUsage: string;
  dialogUsage: string;
  sourceGrepUsage: string;
  traceUsage: string;
  recordUsage: string;
  starSuccess: (repo: string) => string;
  starAlreadyOrFailed: (repo: string) => string;
  starThanks: string;
  unknownCommand: (command: string) => string;
  unknownCommandHint: string;
}

const MANAGED_FLAGS_LABEL_EN =
  "managed launch flags (--headless/--proxy/--proxy-bypass/--executable-path)";
const MANAGED_FLAGS_LABEL_ZH =
  "托管启动参数（--headless/--proxy/--proxy-bypass/--executable-path）";

export const INDEX_MESSAGES: Record<Locale, IndexMessages> = {
  en: {
    errorPrefix: "Error: ",
    hintPrefix: "Hint: ",
    profileConflictCdpUrl: (isProfile) =>
      `${isProfile ? "--profile" : MANAGED_FLAGS_LABEL_EN} cannot be combined with --cdp-url because an explicit CDP endpoint ${isProfile ? "cannot launch a local profile directory" : "cannot apply to an external browser endpoint"}.`,
    profileConflictNonLoopbackCdpHost: (isProfile, host) =>
      `${isProfile ? "--profile" : MANAGED_FLAGS_LABEL_EN} cannot be combined with non-loopback --cdp-host (${host}) because remote browsers ${isProfile ? "cannot mount local profile directories" : "cannot apply local Chrome launch flags"}.`,
    profileConflictCdpWsUrl: (isProfile) =>
      `${isProfile ? "--profile" : MANAGED_FLAGS_LABEL_EN} cannot be combined with --cdp-ws-url because an explicit WebSocket endpoint ${isProfile ? "cannot launch a local profile directory" : "cannot apply to an external browser endpoint"}.`,
    profileConflictNoChrome: (isProfile) =>
      `${isProfile ? "--profile" : MANAGED_FLAGS_LABEL_EN} cannot be combined with --no-chrome because an external browser ${isProfile ? "cannot launch a local profile directory" : "cannot apply to an external browser endpoint"}.`,
    profileConflictEnvCdpUrl: () =>
      `${MANAGED_FLAGS_LABEL_EN} cannot be combined with BB_BROWSER_CDP_URL because an explicit CDP endpoint cannot apply to an external browser endpoint.`,
    profileConflictEnvWsCdpUrl:
      "--profile cannot be combined with a WebSocket BB_BROWSER_CDP_URL because an explicit WebSocket endpoint cannot launch a local profile directory.",
    profileConflictEnvNonLoopbackCdpUrl: (host) =>
      `--profile cannot be combined with non-loopback BB_BROWSER_CDP_URL (${host}) because remote browsers cannot mount local profile directories.`,
    jqOnlySite: (command) => `--jq is only supported by the site command (current command: ${command})`,
    jqUsage: "Usage: bb-browser site <adapter> [args] --jq <expr>",
    missingTab: "Missing --tab. Run 'bb-browser tab list' to see open tabs.",
    missingUrl: "Error: Missing URL parameter",
    openUsage: "Usage: bb-browser open [url] [--tab current|<tabId>]",
    gotoUsage: "Usage: bb-browser goto <url> --tab <tabId>",
    missingRef: "Error: Missing ref parameter",
    clickUsage: "Usage: bb-browser click <ref> --tab <tabId>",
    dblclickUsage: "Usage: bb-browser dblclick <ref> --tab <tabId>",
    missingDragRefs: "Error: Missing source/target ref parameters",
    dragUsage: "Usage: bb-browser drag <sourceRef> <targetRef> --tab <tabId>",
    missingMouseAction: "Error: Missing mouse sub-action",
    mouseUsage: "Usage: bb-browser mouse <move|down|up|wheel> ... --tab <tabId>",
    fillUsage: "Usage: bb-browser fill <ref> <text> --tab <tabId>",
    typeUsage: "Usage: bb-browser type <ref> <text> --tab <tabId>",
    selectUsage: "Usage: bb-browser select <ref> <value> --tab <tabId>",
    missingUploadTarget: "Error: Missing ref or selector parameter",
    missingUploadFiles: "Error: Missing file path(s) to upload",
    uploadUsage: "Usage: bb-browser upload <ref|selector> <file-paths...> [--nth <index>] --tab <tabId>",
    missingOutputPath: "Error: Missing output path",
    downloadWaitUsage: "Usage: bb-browser download wait <path> [--timeout <ms>] [--since <seq>] --tab <tabId>",
    missingDownloadArgs: "Error: Missing image URL/ref or output path",
    downloadUsage: "Usage: bb-browser download <url|ref> <path> [--timeout <ms>] --tab <tabId>",
    evalUsage:
      "Usage: bb-browser eval <script> | --file <path> | --stdin | - [--tab <tabId> | --domain <host>] [--args <json>] [--timeout <ms>] [--scoped]",
    missingTabOrDomain: "Missing --tab or --domain. Run 'bb-browser tab list' to see open tabs.",
    missingTabOrUrl:
      "Missing --tab or <url>. Run 'bb-browser tab list' to see open tabs, or pass a URL directly.",
    readUsage:
      "Usage: bb-browser read [url] [--tab <tabId>] [--outline] [--filter <pattern>] [--selector <sel>] [--raw] [--llms index|full] [--require-md]",
    getUsage: "Usage: bb-browser get <text|url|title|value|html|attr|count|box> [args...] --tab <tabId>",
    getAttrUsage: "Usage: bb-browser get attr <name> <ref> --tab <tabId>",
    getCountUsage: "Usage: bb-browser get count <selector> --tab <tabId>",
    getBoxUsage: "Usage: bb-browser get box <ref|selector> --tab <tabId>",
    unknownGetAttr: (attr) => `Error: Unknown property "${attr}"`,
    supportedGetAttrs: "Supported properties: text, url, title, value, html, attr, count, box",
    findUsage:
      "Usage: bb-browser find <role|text|label|testid|css> <query> [action] [action-args...] --tab <tabId>",
    clipboardUsage: "Usage: bb-browser clipboard <read|write> [text] --tab <tabId>",
    pressUsage: "Usage: bb-browser press <key> --tab <tabId>",
    scrollUsage: "Usage: bb-browser scroll <up|down|left|right> [pixels] [--selector <sel>] --tab <tabId>",
    scrollIntoViewUsage: "      bb-browser scroll into-view <ref|selector> --tab <tabId>",
    frameListUsage: "Usage: bb-browser frame list --tab <tabId>",
    frameOtherUsage:
      "      bb-browser frame <target> --tab <tabId>\n      bb-browser frame main --tab <tabId>",
    dialogUsage: "Usage: bb-browser dialog <accept|dismiss|status|disarm> [text] --tab <tabId>",
    sourceGrepUsage: "Usage: bb-browser source grep <pattern> --tab <tabId>",
    traceUsage:
      "Usage: bb-browser trace <start|stop|export|status|events|body> [path|requestId] [--tab <tabId>]",
    recordUsage: "Usage: bb-browser record <start|stop|status> [path] [--cursor] [--tab <tabId>]",
    starSuccess: (repo) => `Starred ${repo}`,
    starAlreadyOrFailed: (repo) => `Already starred or failed: ${repo}`,
    starThanks: "\nThanks for your support!",
    unknownCommand: (command) => `Unknown command "${command}"`,
    unknownCommandHint: "Run bb-browser --help to see available commands",
  },
  "zh-CN": {
    errorPrefix: "错误：",
    hintPrefix: "提示：",
    profileConflictCdpUrl: (isProfile) =>
      `${isProfile ? "--profile" : MANAGED_FLAGS_LABEL_ZH} 不能与 --cdp-url 同时使用：显式指定的 CDP 端点${isProfile ? "无法启动本地 profile 目录" : "无法应用到本地托管启动参数"}。`,
    profileConflictNonLoopbackCdpHost: (isProfile, host) =>
      `${isProfile ? "--profile" : MANAGED_FLAGS_LABEL_ZH} 不能与非回环 --cdp-host（${host}）同时使用：远程浏览器${isProfile ? "无法挂载本地 profile 目录" : "无法应用本地 Chrome 启动参数"}。`,
    profileConflictCdpWsUrl: (isProfile) =>
      `${isProfile ? "--profile" : MANAGED_FLAGS_LABEL_ZH} 不能与 --cdp-ws-url 同时使用：显式指定的 WebSocket 端点${isProfile ? "无法启动本地 profile 目录" : "无法应用到本地托管启动参数"}。`,
    profileConflictNoChrome: (isProfile) =>
      `${isProfile ? "--profile" : MANAGED_FLAGS_LABEL_ZH} 不能与 --no-chrome 同时使用：外部浏览器${isProfile ? "无法启动本地 profile 目录" : "无法应用到本地托管启动参数"}。`,
    profileConflictEnvCdpUrl: () =>
      `${MANAGED_FLAGS_LABEL_ZH} 不能与 BB_BROWSER_CDP_URL 同时使用：显式指定的 CDP 端点无法应用到本地托管启动参数。`,
    profileConflictEnvWsCdpUrl:
      "--profile 不能与 WebSocket 形式的 BB_BROWSER_CDP_URL 同时使用：显式指定的 WebSocket 端点无法启动本地 profile 目录。",
    profileConflictEnvNonLoopbackCdpUrl: (host) =>
      `--profile 不能与非回环 BB_BROWSER_CDP_URL（${host}）同时使用：远程浏览器无法挂载本地 profile 目录。`,
    jqOnlySite: (command) => `--jq 仅支持 site 命令（当前命令: ${command}）`,
    jqUsage: "用法：bb-browser site <adapter> [args] --jq <expr>",
    missingTab: "缺少 --tab 参数。请先运行 'bb-browser tab list' 查看已打开的标签页。",
    missingUrl: "错误：缺少 URL 参数",
    openUsage: "用法：bb-browser open [url] [--tab current|<tabId>]",
    gotoUsage: "用法：bb-browser goto <url> --tab <tabId>",
    missingRef: "错误：缺少 ref 参数",
    clickUsage: "用法：bb-browser click <ref> --tab <tabId>",
    dblclickUsage: "用法：bb-browser dblclick <ref> --tab <tabId>",
    missingDragRefs: "错误：缺少源/目标 ref 参数",
    dragUsage: "用法：bb-browser drag <sourceRef> <targetRef> --tab <tabId>",
    missingMouseAction: "错误：缺少 mouse 子动作",
    mouseUsage: "用法：bb-browser mouse <move|down|up|wheel> ... --tab <tabId>",
    fillUsage: "用法：bb-browser fill <ref> <text> --tab <tabId>",
    typeUsage: "用法：bb-browser type <ref> <text> --tab <tabId>",
    selectUsage: "用法：bb-browser select <ref> <value> --tab <tabId>",
    missingUploadTarget: "错误：缺少 ref 或 selector 参数",
    missingUploadFiles: "错误：缺少待上传的文件路径",
    uploadUsage: "用法：bb-browser upload <ref|selector> <file-paths...> [--nth <index>] --tab <tabId>",
    missingOutputPath: "错误：缺少输出路径",
    downloadWaitUsage: "用法：bb-browser download wait <path> [--timeout <ms>] [--since <seq>] --tab <tabId>",
    missingDownloadArgs: "错误：缺少图片 URL/ref 或输出路径",
    downloadUsage: "用法：bb-browser download <url|ref> <path> [--timeout <ms>] --tab <tabId>",
    evalUsage:
      "用法：bb-browser eval <script> | --file <path> | --stdin | - [--tab <tabId> | --domain <host>] [--args <json>] [--timeout <ms>] [--scoped]",
    missingTabOrDomain: "缺少 --tab 或 --domain 参数。请先运行 'bb-browser tab list' 查看已打开的标签页。",
    missingTabOrUrl:
      "缺少 --tab 或 <url> 参数。请先运行 'bb-browser tab list' 查看已打开的标签页，或直接传入 URL。",
    readUsage:
      "用法：bb-browser read [url] [--tab <tabId>] [--outline] [--filter <pattern>] [--selector <sel>] [--raw] [--llms index|full] [--require-md]",
    getUsage: "用法：bb-browser get <text|url|title|value|html|attr|count|box> [args...] --tab <tabId>",
    getAttrUsage: "用法：bb-browser get attr <name> <ref> --tab <tabId>",
    getCountUsage: "用法：bb-browser get count <selector> --tab <tabId>",
    getBoxUsage: "用法：bb-browser get box <ref|selector> --tab <tabId>",
    unknownGetAttr: (attr) => `错误：未知属性 "${attr}"`,
    supportedGetAttrs: "支持的属性：text, url, title, value, html, attr, count, box",
    findUsage:
      "用法：bb-browser find <role|text|label|testid|css> <query> [action] [action-args...] --tab <tabId>",
    clipboardUsage: "用法：bb-browser clipboard <read|write> [text] --tab <tabId>",
    pressUsage: "用法：bb-browser press <key> --tab <tabId>",
    scrollUsage: "用法：bb-browser scroll <up|down|left|right> [pixels] [--selector <sel>] --tab <tabId>",
    scrollIntoViewUsage: "      bb-browser scroll into-view <ref|selector> --tab <tabId>",
    frameListUsage: "用法：bb-browser frame list --tab <tabId>",
    frameOtherUsage:
      "      bb-browser frame <target> --tab <tabId>\n      bb-browser frame main --tab <tabId>",
    dialogUsage: "用法：bb-browser dialog <accept|dismiss|status|disarm> [text] --tab <tabId>",
    sourceGrepUsage: "用法：bb-browser source grep <pattern> --tab <tabId>",
    traceUsage:
      "用法：bb-browser trace <start|stop|export|status|events|body> [path|requestId] [--tab <tabId>]",
    recordUsage: "用法：bb-browser record <start|stop|status> [path] [--cursor] [--tab <tabId>]",
    starSuccess: (repo) => `已 Star ${repo}`,
    starAlreadyOrFailed: (repo) => `已 Star 过或操作失败：${repo}`,
    starThanks: "\n感谢你的支持！",
    unknownCommand: (command) => `错误：未知命令 "${command}"`,
    unknownCommandHint: "运行 bb-browser --help 查看可用命令",
  },
};
