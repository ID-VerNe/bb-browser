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
import { sendCommand } from "../client.js";
import { printResultWarning } from "../result-warning.js";
import { ensureDaemonRunning } from "../daemon-manager.js";
import { MAX_TIMEOUT_MS } from "../timeout.js";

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

export async function evalCommand(
  script: string,
  options: EvalOptions = {}
): Promise<void> {
  if (!script) throw new Error("缺少 script 参数");

  if (
    options.timeoutMs !== undefined &&
    (!Number.isSafeInteger(options.timeoutMs) ||
      options.timeoutMs < 0 ||
      options.timeoutMs > MAX_TIMEOUT_MS)
  ) {
    throw new Error(
      `--timeout must be a safe integer between 0 and ${MAX_TIMEOUT_MS}ms, got ${JSON.stringify(options.timeoutMs)}`,
    );
  }

  // Parse --args as JSON
  let args: Record<string, unknown> | undefined;
  if (options.args) {
    try {
      args = JSON.parse(options.args);
    } catch {
      throw new Error(`--args must be valid JSON: ${options.args}`);
    }
  }

  const ensure = options.ensure ?? ensureDaemonRunning;
  await ensure();

  const request: Request = {
    method: "eval",
    script,
    ...(options.tabId !== undefined ? { tabId: options.tabId } : {}),
    ...(options.domain ? { domain: options.domain } : {}),
    ...(args !== undefined ? { args } : {}),
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.scoped ? { scoped: true } : {}),
  };

  const send = options.send ?? sendCommand;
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

  if (options.json) {
    console.log(JSON.stringify(response, null, 2));
    // --json changes the output format only; a failed eval must still exit
    // non-zero so scripts cannot mistake it for success.
    if (!response.result && response.error) process.exitCode = 1;
  } else {
    if (response.result) {
      const result = response.result?.result;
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
    } else {
      console.error(`错误: ${response.error?.message}`);
      process.exit(1);
    }
  }
}
