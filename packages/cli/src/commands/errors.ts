/**
 * errors 命令 - 查看 JS 错误
 */

import type { Request, Response } from "@bb-browser/shared";
import { sendCommand } from "../client.js";
import { emitJsonResponse } from "../json-output.js";
import { unwrapCommandResponse } from "../cli-errors.js";

export interface ErrorsOptions {
  json?: boolean;
  clear?: boolean;
  tabId?: string | number;
  since?: string;
  /** Test seam — production uses the real daemon client. */
  send?: (request: Request) => Promise<Response>;
}

export async function errorsCommand(options: ErrorsOptions = {}): Promise<void> {
  let since: Request["since"];
  if (options.since) {
    const num = parseInt(options.since, 10);
    since = (!isNaN(num) && String(num) === options.since)
      ? num
      : (options.since as Request["since"]);
  }

  const request: Request = {
    method: "errors",
    action: options.clear ? "clear" : "get",
    tabId: options.tabId,
    since,
  };
  const send = options.send ?? sendCommand;
  const response = await send(request);
  const result = unwrapCommandResponse(response, "Errors command failed");

  if (options.json) {
    emitJsonResponse(response);
    return;
  }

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
