/**
 * CLI 用法 / 参数校验错误的统一渲染（#160 §2）。
 *
 * 与 main catch 块的既有 JSON 契约保持一致：JSON 错误写到 stdout，形状
 * `{ error: { message } }`；文本错误写到 stderr，退出码 1。命令内部抛出的
 * `CliUsageError` 由 main catch 统一走这里，避免各分支各自 `console.error`
 * 绕过 `--json` 机器可读错误契约。
 */

import {
  DaemonHttpError,
  type Response,
  type ResponseData,
  type ResponseError,
} from "@bb-browser/shared";
import { isJqSupportedCommand } from "./command-registry.js";
import { getCliLocale, type Locale } from "./i18n.js";
import { printResultWarning } from "./result-warning.js";
import { translateCliUsageLine } from "./usage-copy.js";

// `--jq` 支持的命令集合由 command-registry 的 `jq` 元数据统一维护
// （当前仅 `site`，#160 §3）。此处保留同名导出供既有调用方与测试使用。
export { isJqSupportedCommand };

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
 * 典型场景：
 * - `open` 已创建并导航新标签页，但随后的 `--wait-for` 超时，需交还 `tab`/`tabId`；
 * - daemon HTTP 503 或结构化错误返回 `hint` / `connectionState` / `chromeState` /
 *   `launchCommand` / `action` / `reportHint`。
 * 字段均为可选；空值不输出到 JSON。
 */
export interface CliErrorContext {
  /** 机器可读错误码（如 hidden / disabled / covered / read_only / not_editable） */
  code?: string;
  /** daemon 分配的短标签页 ID（如 `abcd`）。 */
  tab?: string;
  /** 完整 CDP target id，仅在与短 ID 不同且可用时附带。 */
  tabId?: string;
  /** 人类可读恢复提示 */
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
  /** `site update` 失败时的更新模式（pull / clone） */
  updateMode?: string;
}

/**
 * 命令已开始执行（通常已产生副作用，如创建 tab）后抛出的失败。
 *
 * 与 `CliUsageError` 区分：它不是参数校验问题，因此不走用法提示渲染；
 * `context` 会被顶层 catch 合并进 JSON 错误对象，并在文本模式追加可读提示行。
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

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function buildCliErrorContext(source: Record<string, unknown>): CliErrorContext | undefined {
  const code = nonEmptyString(source.code);
  const tab = nonEmptyString(source.tab);
  const tabId = nonEmptyString(source.tabId);
  const hint = nonEmptyString(source.hint);
  const connectionState = nonEmptyString(source.connectionState);
  const chromeState = nonEmptyString(source.chromeState);
  const launchCommand = nonEmptyString(source.launchCommand);
  const action = nonEmptyString(source.action);
  const reportHint = nonEmptyString(source.reportHint);
  const updateMode = nonEmptyString(source.updateMode);

  const context: CliErrorContext = {};
  if (code) context.code = code;
  if (tab) context.tab = tab;
  if (tabId) context.tabId = tabId;
  if (hint) context.hint = hint;
  if (connectionState) context.connectionState = connectionState;
  if (chromeState) context.chromeState = chromeState;
  if (launchCommand) context.launchCommand = launchCommand;
  if (action) context.action = action;
  if (reportHint) context.reportHint = reportHint;
  if (updateMode) context.updateMode = updateMode;

  return Object.keys(context).length > 0 ? context : undefined;
}

/**
 * 从 daemon 的 `ResponseError` 构造 `CliCommandError`，保留全部结构化字段。
 */
export function cliErrorFromResponseError(
  error?: ResponseError,
  fallbackMessage = "Command failed",
  extraContext?: CliErrorContext,
): CliCommandError {
  const message = nonEmptyString(error?.message) ?? fallbackMessage;
  const fromResponse = error
    ? buildCliErrorContext(error as unknown as Record<string, unknown>)
    : undefined;
  const merged: CliErrorContext = {
    ...fromResponse,
    ...extraContext,
  };
  return new CliCommandError(message, merged);
}

export interface UnwrapCommandResponseOptions {
  /** Explicit JSON/jq output mode (overrides global CLI output mode). */
  json?: boolean;
  /** Suppress automatic stderr warning output for internal callers. */
  suppressWarning?: boolean;
  /** Explicit locale override for warning prefix. */
  locale?: Locale;
}

/**
 * 校验 daemon `Response`：若存在 `response.error` 或缺少 `response.result`，
 * 抛出携带结构化上下文的 `CliCommandError`，交由顶层统一渲染与设置退出码。
 *
 * 在人类可读文本模式下自动把 `response.result.warning` 输出到 stderr，
 * 避免单个命令遗漏 `printResultWarning` 而吞掉一次性对话框或页面警告。
 */
export function unwrapCommandResponse(
  response: Response,
  fallbackMessage = "Command failed",
  options: UnwrapCommandResponseOptions = {},
): ResponseData {
  if (response.error || !response.result) {
    throw cliErrorFromResponseError(response.error, fallbackMessage);
  }
  if (!options.suppressWarning) {
    printResultWarning(response, {
      json: options.json,
      locale: options.locale,
    });
  }
  return response.result;
}

/**
 * 从任意抛出值中提取结构化错误上下文。
 *
 * 支持 `CliCommandError.context`、`DaemonHttpError`（含跨 bundle 同名实例）
 * 以及直接在 Error 上附加结构化字段的写法。
 */
export function extractCliErrorContext(error: unknown): CliErrorContext | undefined {
  if (!error || typeof error !== "object") return undefined;

  if (error instanceof DaemonHttpError) {
    return buildCliErrorContext({
      hint: error.hint,
      connectionState: error.connectionState,
      chromeState: error.chromeState,
      launchCommand: error.launchCommand,
      action: error.action,
      reportHint: error.reportHint,
    });
  }

  const record = error as Record<string, unknown>;
  const source: Record<string, unknown> =
    record.context && typeof record.context === "object" && !Array.isArray(record.context)
      ? (record.context as Record<string, unknown>)
      : record;

  return buildCliErrorContext(source);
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

// `--jq` 支持判定已迁移到 command-registry.ts（`jq` 元数据），并在文件
// 顶部 re-export 为同名 isJqSupportedCommand。

/**
 * JSON 错误载荷（沿用 main catch 块 `{ error: { message } }` 形状）。
 *
 * 有 `context` 且字段非空时，把结构化字段平铺合并进同一个 `error` 对象；
 * 无 context（含 `undefined`）时输出与历史完全一致，便于既有调用方与快照测试。
 */
export function renderCliErrorJson(message: string, context?: CliErrorContext): string {
  const error: Record<string, unknown> = { message };
  if (context?.code) error.code = context.code;
  if (context?.tab) error.tab = context.tab;
  // tabId is the full target id; when it duplicates the short id there is no
  // second identifier to expose.
  if (context?.tabId && context.tabId !== context.tab) error.tabId = context.tabId;
  if (context?.hint) error.hint = context.hint;
  if (context?.connectionState) error.connectionState = context.connectionState;
  if (context?.chromeState) error.chromeState = context.chromeState;
  if (context?.launchCommand) error.launchCommand = context.launchCommand;
  if (context?.action) error.action = context.action;
  if (context?.reportHint) error.reportHint = context.reportHint;
  if (context?.updateMode) error.updateMode = context.updateMode;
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
 * 通用命令失败的文本行：首行按当前语言渲染前缀（历史为 `错误：<message>`），
 * 随后按需追加 `Hint:`、`Launch:`、`Action:`、`Report:` 与 `tab:` 行。
 * 结构化恢复标签保持英文，便于脚本与既有快照匹配。
 */
export function renderCliFailureLines(
  message: string,
  context?: CliErrorContext,
  locale: Locale = getCliLocale(),
): string[] {
  let displayMessage = message;
  if (context?.hint && displayMessage.endsWith(`\n${context.hint}`)) {
    displayMessage = displayMessage.slice(0, -(context.hint.length + 1));
  }
  const lines = [`${FAILURE_PREFIX[locale]}${displayMessage}`];
  if (context?.hint) lines.push(`Hint: ${context.hint}`);
  if (context?.launchCommand) lines.push(`Launch: ${context.launchCommand}`);
  if (context?.action) lines.push(`Action: ${context.action}`);
  if (context?.reportHint) lines.push(`Report: ${context.reportHint}`);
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
 *
 * #361：`en` 下把 index 分发层抛出的中文用法行翻译成英文（见 usage-copy）；
 * `zh-CN` 恒等返回，未登记的行（含命令模块内部错误）原样输出。
 */
export function reportCliUsageError(
  error: CliUsageError,
  json: boolean,
  locale: Locale = getCliLocale(),
): number {
  const message = translateCliUsageLine(error.message, locale);
  const usage = error.usage
    ? translateCliUsageLine(error.usage, locale)
    : undefined;

  if (json) {
    console.log(renderCliErrorJson(message));
  } else {
    for (const line of usage ? [message, usage] : [message]) {
      console.error(line);
    }
  }
  return 1;
}
