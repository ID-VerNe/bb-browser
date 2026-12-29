/**
 * eval 命令 - 在页面上下文中执行 JavaScript
 *
 * 支持 --domain 自动路由到匹配的 Tab（或新建），以及 --args 传递 JSON 参数。
 * --timeout 覆盖该条 eval 的执行超时（#183）：daemon 会在该预算内返回可读的
 * 超时错误，CLI 传输层多等一小段宽限，让 daemon 的错误先到达。
 */

import {
  COMMAND_TIMEOUT,
  DaemonTimeoutError,
  formatEvalTimeoutMessage,
  type Request,
  type Response,
} from "@bb-browser/shared";
import { sendCommand, type SendCommandOptions } from "../client.js";
import { CliUsageError, unwrapCommandResponse } from "../cli-errors.js";
import { printResultWarning } from "../result-warning.js";
import type { ParsedArgs } from "../parse-args.js";
import {
  createParsedArgs,
  resolveTabId,
  type RequestBuildDefaults,
} from "../request-builder-utils.js";
import { MAX_TIMEOUT_MS, parseTimeoutMs } from "../timeout.js";

/** Extra HTTP wait beyond the eval budget so the daemon's timeout error wins. */
const EVAL_TRANSPORT_GRACE_MS = 2000;

export interface EvalOptions {
  json?: boolean;
  tabId?: string | number;
  domain?: string;
  args?: string;
  timeoutMs?: number;
  /** Run the script in an isolated function scope (#181). */
  scoped?: boolean;
  /** Test seams — production uses the real daemon client and discovery. */
  send?: (request: Request, options?: { timeoutMs?: number }) => Promise<Response>;
  ensure?: () => Promise<void>;
}

/** Pure request builder for `eval <script> [--tab] [--domain] [--args] [--timeout] [--scoped]`. */
export function buildEvalRequest(
  parsed: ParsedArgs,
  defaults: RequestBuildDefaults = {},
): Request {
  const script = parsed.args[0];
  if (!script) throw new CliUsageError("缺少 script 参数");

  let evalTimeoutMs: number | undefined;
  if (parsed.flags.timeoutRaw !== undefined) {
    evalTimeoutMs = parseTimeoutMs(parsed.flags.timeoutRaw);
  }

  let evalArgs: Record<string, unknown> | undefined;
  if (parsed.flags.args !== undefined) {
    try {
      evalArgs = JSON.parse(parsed.flags.args) as Record<string, unknown>;
    } catch {
      throw new CliUsageError(`--args must be valid JSON: ${parsed.flags.args}`);
    }
  }

  const resolvedTab = resolveTabId(parsed, defaults);
  const evalTab = parsed.flags.domain && !parsed.flags.tab ? undefined : resolvedTab;

  return {
    method: "eval",
    script,
    ...(evalTab !== undefined ? { tabId: evalTab } : {}),
    ...(parsed.flags.domain ? { domain: parsed.flags.domain } : {}),
    ...(evalArgs !== undefined ? { args: evalArgs } : {}),
    ...(evalTimeoutMs !== undefined ? { timeoutMs: evalTimeoutMs } : {}),
    ...(parsed.flags.scoped ? { scoped: true } : {}),
  };
}

export async function evalCommand(
  script: string,
  options: EvalOptions = {}
): Promise<void> {
  if (!script) throw new CliUsageError("缺少 script 参数");

  if (
    options.timeoutMs !== undefined &&
    (!Number.isSafeInteger(options.timeoutMs) ||
      options.timeoutMs < 0 ||
      options.timeoutMs > MAX_TIMEOUT_MS)
  ) {
    throw new CliUsageError(
      `--timeout must be a safe integer between 0 and ${MAX_TIMEOUT_MS}ms, got ${JSON.stringify(options.timeoutMs)}`,
    );
  }

  const request = buildEvalRequest(
    createParsedArgs("eval", [script], {
      domain: options.domain,
      args: options.args,
      timeoutRaw: options.timeoutMs !== undefined ? String(options.timeoutMs) : undefined,
      scoped: options.scoped,
    }),
    { defaultTabId: options.tabId },
  );
  if (options.tabId !== undefined && options.domain !== undefined) {
    request.tabId = options.tabId;
  }

  const send =
    options.send ??
    ((request: Request, sendOptions?: SendCommandOptions) =>
      sendCommand(request, { ...sendOptions, ensure: options.ensure }));
  const effectiveTimeoutMs = options.timeoutMs ?? COMMAND_TIMEOUT;
  const transportTimeout = Math.min(
    effectiveTimeoutMs + EVAL_TRANSPORT_GRACE_MS,
    MAX_TIMEOUT_MS,
  );

  let response: Response;
  try {
    response = await send(request, { timeoutMs: transportTimeout });
  } catch (error) {
    // The daemon did not answer within its own budget plus grace (hung daemon
    // or an older daemon that ignored timeoutMs). Report the same actionable
    // message the daemon would have sent.
    if (
      error instanceof DaemonTimeoutError ||
      (error instanceof Error && error.name === "DaemonTimeoutError")
    ) {
      throw new Error(formatEvalTimeoutMessage(effectiveTimeoutMs));
    }
    throw error;
  }

  const data = unwrapCommandResponse(response, "eval failed");

  if (options.json) {
    console.log(JSON.stringify(response, null, 2));
  } else {
    const result = data.result;
    if (result !== undefined) {
      if (typeof result === "object" && result !== null) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        console.log(result);
      }
    } else {
      console.log("undefined");
    }
    printResultWarning(response);
  }
}
