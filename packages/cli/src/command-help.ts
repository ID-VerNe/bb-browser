/**
 * Per-command help rendering for `bb-browser <command> --help`.
 *
 * The declarative command data (usage/summary/args/options/notes) and the
 * cross-cutting semantics (`--tab`, `--jq`, passthrough) live in
 * `command-registry.ts`. This module only renders a registry entry; the
 * global HELP_TEXT overview stays in `index.ts`.
 *
 * The rendered layout is intentionally unchanged (same section titles,
 * column padding, trailing common options) so existing help snapshots and
 * substring assertions remain valid.
 */

import { normalizeCommand } from "./command-alias.js";
import {
  COMMAND_REGISTRY,
  CLI_COMMAND_HELP_KEYS,
  COMMON_OPTIONS,
  type CommandHelpEntry,
  type HelpLine,
} from "./command-registry.js";
import { getCliLocale, type Locale } from "./i18n.js";

/**
 * English overlay for help chrome and cross-command option descriptions.
 *
 * The registry keeps a single Chinese source of truth (the parser and Hub
 * JSON schema consume it unchanged). In `en` mode the renderer replaces the
 * section titles and any description present in this table; command-specific
 * descriptions not yet translated fall back to the Chinese source. New
 * shared strings should be added here; the i18n test asserts every overlay
 * key still matches a registry string.
 */
const SECTION_TITLES: Record<Locale, { usage: string; args: string; options: string; notes: string; common: string }> = {
  en: { usage: "Usage", args: "Arguments", options: "Options", notes: "Notes", common: "Common options" },
  "zh-CN": { usage: "用法", args: "参数", options: "选项", notes: "说明", common: "通用选项" },
};

const DESCRIPTION_EN: Record<string, string> = {
  "以 JSON 格式输出": "Output as JSON",
  "标签页短 ID（open 输出，必需）": "Short tab ID (printed by open; required)",
  "等待布尔 JS 表达式为真（导航/渲染完成）": "Wait until a boolean JS expression is true (navigation/render complete)",
  "等待连续 500ms 无在途网络请求": "Wait until no network requests are in flight for 500ms",
  "等待总超时，默认 5000，最大 2147483647": "Total wait timeout; default 5000ms, max 2147483647",
  "滚动页面、指定 CSS 选择器容器，或将元素滚动到视口中央。":
    "Scroll the page, a container matched by a CSS selector, or scroll an element into the viewport center.",
  "滚动方向：up | down | left | right | into-view":
    "Scroll direction: up | down | left | right | into-view",
  "滚动像素数（方向滚动）或目标元素 ref/selector（into-view）":
    "Pixels to scroll (directional) or the target element ref/selector (into-view)",
  "指定要滚动的容器 CSS 选择器（或 into-view 的目标选择器）":
    "CSS selector of the container to scroll (or the target selector for into-view)",
  "默认在视口中心向上查找可滚动容器，并穿透 open shadow root；到边界或没有可滚容器时文本模式输出警告（退出码仍为 0），JSON 中 scrollOffset.scrolled 为 false。":
    "By default it looks for a scrollable container near the viewport center and pierces open shadow roots; at the boundary or with no scrollable container, text mode prints a warning (exit code stays 0) and JSON reports scrollOffset.scrolled=false.",
  "方向滚动的 --selector 支持简单选择器命中 shadow root 内容器；跨 shadow 边界的后代组合选择器（如 host main）受 CSS 限制无法匹配。scroll into-view 建议使用 snap 得到的 @N ref 或 text=/role= 等结构化 locator；裸 CSS 选择器不能跨 shadow 边界解析。":
    "For directional scroll, --selector matches simple selectors inside shadow roots; descendant combinators crossing the shadow boundary (e.g. host main) cannot match because of CSS limits. For scroll into-view prefer a @N ref from snap or a structured locator such as text=/role=; bare CSS selectors cannot resolve across the shadow boundary.",
  // #356 eval script sources
  "要执行的 JavaScript 源码；传 - 表示从标准输入读取（等价 --stdin）。与 --file/--stdin 互斥":
    "JavaScript source to execute; pass `-` to read from stdin (equivalent to --stdin). Mutually exclusive with --file/--stdin.",
  "从 UTF-8 文件读取脚本（自动去除开头 BOM）；与位置参数、--stdin 互斥，文件路径不会发给 daemon":
    "Read the script from a UTF-8 file (leading BOM stripped); mutually exclusive with a positional script and --stdin. The file path is not sent to the daemon.",
  "从标准输入读取脚本（与位置参数、--file 互斥）；请用管道传入，TTY 终端下请改用 --file":
    "Read the script from stdin (mutually exclusive with a positional script and --file); pipe it in. In a TTY use --file instead.",
  "脚本来源四选一：位置参数、--file、--stdin 或位置参数 -；同时给出多个来源会报用法错误。":
    "Exactly one script source: a positional argument, --file, --stdin, or positional `-`. Providing more than one is a usage error.",
  "文件或标准输入为空（或仅含空白）时直接报错，不会执行空脚本；脚本请求体超过 daemon 约 1 MiB 上限时在发送前报错，请拆分脚本。":
    "An empty or whitespace-only file/stdin input errors instead of running an empty script; a request body over the daemon's ~1 MiB limit errors before sending — split the script.",
  "--file/--stdin/- 仅用于直接执行的 eval；batch --stdin 读取的是命令流，batch 内的 eval 仍请使用内联脚本。":
    "--file/--stdin/- apply to a direct `eval`; `batch --stdin` reads a command stream, and eval inside batch still takes an inline script.",
  // #358 network --with-body response lifetime after reload/navigation
  "requests：附带请求/响应 body（文本模式只预览前 200 字符，完整内容用 --json）。响应体在查询时实时获取，reload/导航后可能已被 CDP 回收而缺失（bodyError），需在请求完成后、导航前查询":
    "requests: include request/response bodies (text mode previews only the first 200 characters; use --json for the full content). Bodies are fetched at query time; after reload/navigation CDP may have released the response resource, so the body can be missing with only a bodyError. Query immediately after the request completes and before navigation.",
  "--with-body 在查询时才调用 Network.getResponseBody；请求完成后若发生 reload/导航，CDP 可能已回收该响应资源，此时 responseBody 缺失、仅返回 bodyError（如 “No resource with given identifier found”）。请在提交/请求完成后、导航前立即查询，或在跳转前把响应体保存到文件；文本模式会以醒目警告说明原因与建议，--json 仍原样保留 bodyError 字段。":
    "--with-body calls Network.getResponseBody at query time. If a reload/navigation happens after the request completes, CDP may have released the response resource, leaving responseBody absent and only bodyError (e.g. \"No resource with given identifier found\"). Query immediately after the request finishes and before navigating, or save the body to a file before the page jumps. Text mode prints a prominent warning with the cause and next steps; --json keeps the raw bodyError field unchanged.",
};

function translateDescription(description: string, locale: Locale): string {
  if (locale !== "en") return description;
  return DESCRIPTION_EN[description] ?? description;
}

/**
 * Compatibility view of the help data. New code should use
 * `COMMAND_REGISTRY` (which also carries tab/jq/passthrough metadata).
 */
export const COMMAND_HELP: Record<string, CommandHelpEntry> = Object.fromEntries(
  Object.entries(COMMAND_REGISTRY).map(([name, entry]) => [name, entry]),
);

function renderSection(title: string, lines: HelpLine[], locale: Locale): string[] {
  const width = Math.max(...lines.map(([flag]) => flag.length)) + 2;
  return [
    "",
    `${title}:`,
    ...lines.map(
      ([flag, description]) =>
        `  ${flag.padEnd(width)}${translateDescription(description, locale)}`,
    ),
  ];
}

export function renderCommandHelp(
  entry: CommandHelpEntry,
  locale: Locale = getCliLocale(),
): string {
  const titles = SECTION_TITLES[locale];
  const lines: string[] = [
    translateDescription(entry.summary, locale),
    "",
    `${titles.usage}:`,
  ];
  for (const usage of entry.usage) lines.push(`  ${usage}`);
  if (entry.args?.length) lines.push(...renderSection(titles.args, entry.args, locale));
  if (entry.options?.length) lines.push(...renderSection(titles.options, entry.options, locale));
  if (entry.notes?.length) {
    lines.push("", `${titles.notes}:`);
    for (const note of entry.notes) lines.push(`  ${translateDescription(note, locale)}`);
  }
  lines.push(...renderSection(titles.common, COMMON_OPTIONS, locale));
  return lines.join("\n");
}

export function getCommandHelp(
  command: string | null | undefined,
  locale: Locale = getCliLocale(),
): string | null {
  if (!command) return null;
  const entry = COMMAND_REGISTRY[normalizeCommand(command)];
  return entry ? renderCommandHelp(entry, locale) : null;
}

/** Commands that have a dedicated help page (for tests / discovery). */
export { CLI_COMMAND_HELP_KEYS };
