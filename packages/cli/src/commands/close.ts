/**
 * close 命令 - 关闭标签页
 * 用法：bb-browser close --tab <tabId>
 */

import type { Request } from "@bb-browser/shared";
import { executeDaemonCommand, type DaemonCommandOptions } from "../daemon-command.js";
import type { ParsedArgs } from "../parse-args.js";
import {
  createParsedArgs,
  resolveTabId,
  type RequestBuildDefaults,
} from "../request-builder-utils.js";

export type CloseOptions = DaemonCommandOptions;

/** Pure request builder for `close [--tab <tabId>]`. */
export function buildCloseRequest(
  parsed: ParsedArgs,
  defaults: RequestBuildDefaults = {},
): Request {
  const tabId = resolveTabId(parsed, defaults);
  return {
    method: "close",
    ...(tabId !== undefined ? { tabId } : {}),
  };
}

export async function closeCommand(options: CloseOptions = {}): Promise<void> {
  const request = buildCloseRequest(createParsedArgs("close"), {
    defaultTabId: options.tabId,
  });

  const { result, handledJson } = await executeDaemonCommand(request, options, {
    fallbackError: "close failed",
    jsonMode: "pretty",
  });
  if (handledJson) return;

  const title = result.title ?? "";
  if (title) {
    console.log(`已关闭: "${title}"`);
  } else {
    console.log("已关闭标签页");
  }
}
