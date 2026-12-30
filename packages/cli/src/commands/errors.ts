/**
 * errors 命令 - 查看 JS 错误
 */

import type { Request } from "@bb-browser/shared";
import {
  executeDaemonCommand,
  type DaemonSendSeam,
} from "../daemon-command.js";
import type { ParsedArgs } from "../parse-args.js";
import {
  createParsedArgs,
  parseSinceValue,
  resolveTabId,
  type RequestBuildDefaults,
} from "../request-builder-utils.js";

export interface ErrorsOptions extends DaemonSendSeam {
  clear?: boolean;
  since?: string;
}

/** Pure request builder for `errors [--clear] [--since <seq>]`. */
export function buildErrorsRequest(
  parsed: ParsedArgs,
  defaults: RequestBuildDefaults = {},
): Request {
  const since = parseSinceValue(parsed.flags.since);
  const tabId = resolveTabId(parsed, defaults);
  return {
    method: "errors",
    action: parsed.flags.clear ? "clear" : "get",
    ...(since !== undefined ? { since } : {}),
    ...(tabId !== undefined ? { tabId } : {}),
  };
}

export async function errorsCommand(options: ErrorsOptions = {}): Promise<void> {
  const request = buildErrorsRequest(
    createParsedArgs("errors", [], {
      clear: options.clear,
      since: options.since,
    }),
    { defaultTabId: options.tabId },
  );
  const { result, handledJson } = await executeDaemonCommand(request, options, {
    fallbackError: "Errors command failed",
    jsonMode: "compact",
  });
  if (handledJson) return;

  if (options.clear) {
    console.log("已清空 JS 错误记录");
    return;
  }

  const errors = result.jsErrors || [];
  
  if (errors.length === 0) {
    console.log("没有 JS 错误");
    console.log("提示: errors 命令会自动开始监控");
    if (result.cursor !== undefined) {
      console.log(`cursor: ${result.cursor}`);
    }
    return;
  }

  console.log(`JS 错误 (${errors.length} 条):\n`);

  for (const err of errors) {
    console.log(`[ERROR] ${err.message}`);
    if (err.url) {
      console.log(`  位置: ${err.url}:${err.lineNumber || 0}:${err.columnNumber || 0}`);
    }
    if (err.stackTrace) {
      console.log(`  堆栈:`);
      console.log(err.stackTrace.split('\n').map(line => `    ${line}`).join('\n'));
    }
    console.log("");
  }
  if (result.cursor !== undefined) {
    console.log(`cursor: ${result.cursor}`);
  }
}
