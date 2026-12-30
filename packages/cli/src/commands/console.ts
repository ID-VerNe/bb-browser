/**
 * console 命令 - 查看控制台消息
 */

import type { Request, Response } from "@bb-browser/shared";
import { sendCommand } from "../client.js";
import { emitJsonResponse } from "../json-output.js";
import { unwrapCommandResponse } from "../cli-errors.js";
import type { ParsedArgs } from "../parse-args.js";
import {
  createParsedArgs,
  parseSinceValue,
  resolveTabId,
  type RequestBuildDefaults,
} from "../request-builder-utils.js";

export interface ConsoleOptions {
  json?: boolean;
  clear?: boolean;
  tabId?: string | number;
  since?: string;
  /** Test seam — production uses the real daemon client. */
  send?: (request: Request) => Promise<Response>;
}

/** Pure request builder for `console [--clear] [--since <seq>]`. */
export function buildConsoleRequest(
  parsed: ParsedArgs,
  defaults: RequestBuildDefaults = {},
): Request {
  const since = parseSinceValue(parsed.flags.since);
  const tabId = resolveTabId(parsed, defaults);
  return {
    method: "console",
    action: parsed.flags.clear ? "clear" : "get",
    ...(since !== undefined ? { since } : {}),
    ...(tabId !== undefined ? { tabId } : {}),
  };
}

export async function consoleCommand(options: ConsoleOptions = {}): Promise<void> {
  const request = buildConsoleRequest(
    createParsedArgs("console", [], {
      clear: options.clear,
      since: options.since,
    }),
    { defaultTabId: options.tabId },
  );
  const send = options.send ?? sendCommand;
  const response = await send(request);
  const result = unwrapCommandResponse(response, "Console command failed", { json: options.json });

  if (options.json) {
    emitJsonResponse(response);
    return;
  }

  if (options.clear) {
    console.log("已清空控制台消息");
    return;
  }

  const messages = result.consoleMessages || [];
  
  if (messages.length === 0) {
    console.log("没有控制台消息");
    console.log("提示: console 命令会自动开始监控");
    if (result.cursor !== undefined) {
      console.log(`cursor: ${result.cursor}`);
    }
    return;
  }

  console.log(`控制台消息 (${messages.length} 条):\n`);

  const typeColors: Record<string, string> = {
    log: "",
    info: "[INFO]",
    warn: "[WARN]",
    error: "[ERROR]",
    debug: "[DEBUG]",
  };

  for (const msg of messages) {
    const prefix = typeColors[msg.type] || `[${msg.type.toUpperCase()}]`;
    const location = msg.url ? ` (${msg.url}${msg.lineNumber ? `:${msg.lineNumber}` : ""})` : "";
    
    if (prefix) {
      console.log(`${prefix} ${msg.text}${location}`);
    } else {
      console.log(`${msg.text}${location}`);
    }
  }
  if (result.cursor !== undefined) {
    console.log(`cursor: ${result.cursor}`);
  }
}
