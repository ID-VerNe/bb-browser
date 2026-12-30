/**
 * console 命令 - 查看控制台消息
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

export interface ConsoleOptions extends DaemonSendSeam {
  clear?: boolean;
  since?: string;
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
  const { result, handledJson } = await executeDaemonCommand(request, options, {
    fallbackError: "Console command failed",
    jsonMode: "compact",
  });
  if (handledJson) return;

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
