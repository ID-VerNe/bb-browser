/**
 * CLI 用法 / 参数校验错误的统一渲染（#160 §2）。
 *
 * 与 main catch 块的既有 JSON 契约保持一致：JSON 错误写到 stdout，形状
 * `{ error: { message } }`；文本错误写到 stderr，退出码 1。命令内部抛出的
 * `CliUsageError` 由 main catch 统一走这里，避免各分支各自 `console.error`
 * 绕过 `--json` 机器可读错误契约。
 */

import { getCliLocale, type Locale } from "./i18n.js";

/**
 * 参数校验 / 用法错误。`usage` 是可选的第二行用法提示，文本路径原样打印，
 * JSON 错误只携带 `message`（与现有 catch 块形状一致）。
 */
export class CliUsageError extends Error {
  readonly usage?: string;

  constructor(message: string, usage?: string) {
    super(message);
    this.name = "CliUsageError";
    this.usage = usage;
  }
}

/**
 * 命令执行失败时可附带的机器可读上下文（#208）。
 *
 * 典型场景：`open` 已经创建并导航了新标签页，但随后的 `--wait-for` 超时；
 * 此时错误消息之外还需要把 tab 短 ID 交还给调用方，否则 tab 会成为无法
 * `close` / 继续等待的孤儿。字段均为可选；空值不输出到 JSON。
 */
export interface CliErrorContext {
  /** daemon 分配的短标签页 ID（如 `abcd`）。 */
  tab?: string;
  /** 完整 CDP target id，仅在与短 ID 不同且可用时附带。 */
  tabId?: string;
}

/**
 * 命令已开始执行（通常已产生副作用，如创建 tab）后抛出的失败。
 *
 * 与 `CliUsageError` 区分：它不是参数校验问题，因此不走用法提示渲染；
 * `context` 会被顶层 catch 合并进 JSON 错误对象，并在文本模式追加 `tab:` 行。
 * 原始错误通过 `cause` 保留（如 wait-for 的超时错误）。
 */
export class CliCommandError extends Error {
  readonly context: CliErrorContext;

  constructor(message: string, context: CliErrorContext = {}, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "CliCommandError";
    this.context = context;
  }
}

/**
 * 从任意抛出值中提取 tab 上下文。
 *
 * 优先读取 `CliCommandError.context`；同时兼容命令代码直接在裸 Error 上
 * 附加 `tab` / `tabId` 字段的写法，方便后续命令（click/snap 等）复用同一
 * 渲染通道而不必强制改用包装类。
 */
export function extractCliErrorContext(error: unknown): CliErrorContext | undefined {
  if (!error || typeof error !== "object") return undefined;

  const record = error as {
    context?: unknown;
    tab?: unknown;
    tabId?: unknown;
  };
  const source: Record<string, unknown> =
    record.context && typeof record.context === "object"
      ? (record.context as Record<string, unknown>)
      : record;

  const tab = typeof source.tab === "string" && source.tab.length > 0 ? source.tab : undefined;
  const tabId =
    typeof source.tabId === "string" && source.tabId.length > 0 ? source.tabId : undefined;

  return tab || tabId ? { tab, tabId } : undefined;
}

/**
 * 从原始 argv 检测是否表达了 JSON 输出意图。
 *
 * 解析阶段（`--full=maybe` 这类布尔值非法）还拿不到 `ParsedArgs`，只能看
 * 原始 token；`--jq` 按解析规则隐含 `--json`，一并视为 JSON 意图。
 */
export function argvWantsJson(argv: string[]): boolean {
  for (const token of argv) {
    if (token === "--json" || token === "--jq") return true;
    if (token === "--json=true") return true;
    if (token.startsWith("--jq=")) return true;
  }
  return false;
}

/** 支持 `--jq` 过滤的命令集合（#160 §3）。 */
const JQ_SUPPORTED_COMMANDS = new Set(["site"]);

export function isJqSupportedCommand(command: string | null | undefined): boolean {
  return command !== null && command !== undefined && JQ_SUPPORTED_COMMANDS.has(command);
}

/**
 * JSON 错误载荷（沿用 main catch 块 `{ error: { message } }` 形状）。
 *
 * 有 `context` 且字段非空时，把 `tab` / `tabId` 合并进同一个 `error` 对象；
 * 无 context（含 `undefined`）时输出与历史完全一致，便于既有调用方与快照测试。
 */
export function renderCliErrorJson(message: string, context?: CliErrorContext): string {
  const error: Record<string, unknown> = { message };
  if (context?.tab) error.tab = context.tab;
  // tabId is the full target id; when it duplicates the short id there is no
  // second identifier to expose.
  if (context?.tabId && context.tabId !== context.tab) error.tabId = context.tabId;
  return JSON.stringify({ error });
}

/** 文本错误行（保留无 `--json` 路径的原有 stderr 输出）。 */
export function renderCliUsageText(error: CliUsageError): string[] {
  return error.usage ? [error.message, error.usage] : [error.message];
}

const FAILURE_PREFIX: Record<Locale, string> = {
  en: "Error: ",
  "zh-CN": "错误：",
};

/**
 * 通用命令失败的文本行：首行根据解析后的语言渲染前缀（`Error: ` / `错误：`），
 * 仅在携带 tab 上下文时追加一行可直接复制的 `tab: <id>`（#208）。
 */
export function renderCliFailureLines(
  message: string,
  context?: CliErrorContext,
  locale: Locale = getCliLocale(),
): string[] {
  const lines = [`${FAILURE_PREFIX[locale]}${message}`];
  if (context?.tab) lines.push(`tab: ${context.tab}`);
  return lines;
}

/**
 * 渲染顶层通用 catch 的命令失败并返回进程退出码（始终为 1）。
 *
 * `--json` 时错误写到 stdout（单行 JSON，含可选 tab 字段）；文本模式写到
 * stderr。与 `reportCliUsageError` 一样不调用 `process.exit`，由调用方设置
 * `process.exitCode`，避免打断后台更新 worker 的收尾。
 */
export function reportCommandFailure(error: unknown, json: boolean): number {
  const message = error instanceof Error ? error.message : String(error);
  const context = extractCliErrorContext(error);

  if (json) {
    console.log(renderCliErrorJson(message, context));
  } else {
    for (const line of renderCliFailureLines(message, context)) {
      console.error(line);
    }
  }
  return 1;
}

/**
 * 渲染一个用法错误到 stdout/stderr，并返回退出码。
 * 文本路径行为与改动前完全一致：多行 stderr，退出码 1。
 */
export function reportCliUsageError(error: CliUsageError, json: boolean): number {
  if (json) {
    console.log(renderCliErrorJson(error.message));
  } else {
    for (const line of renderCliUsageText(error)) {
      console.error(line);
    }
  }
  return 1;
}
