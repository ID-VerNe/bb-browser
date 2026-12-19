/**
 * CLI 用法 / 参数校验错误的统一渲染（#160 §2）。
 *
 * 与 main catch 块的既有 JSON 契约保持一致：JSON 错误写到 stdout，形状
 * `{ error: { message } }`；文本错误写到 stderr，退出码 1。命令内部抛出的
 * `CliUsageError` 由 main catch 统一走这里，避免各分支各自 `console.error`
 * 绕过 `--json` 机器可读错误契约。
 */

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

/** JSON 错误载荷（沿用 main catch 块 `{ error: { message } }` 形状）。 */
export function renderCliErrorJson(message: string): string {
  return JSON.stringify({ error: { message } });
}

/** 文本错误行（保留无 `--json` 路径的原有 stderr 输出）。 */
export function renderCliUsageText(error: CliUsageError): string[] {
  return error.usage ? [error.message, error.usage] : [error.message];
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
