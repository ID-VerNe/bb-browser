/**
 * clipboard 命令 - 读写浏览器剪贴板
 * 用法：
 *   bb-browser clipboard read --tab <tabId>
 *   bb-browser clipboard write <text> --tab <tabId>
 */

import type { Request } from "@bb-browser/shared";
import { CliUsageError } from "../cli-errors.js";
import { executeDaemonCommand, type DaemonCommandOptions } from "../daemon-command.js";
import type { ParsedArgs } from "../parse-args.js";
import {
  createParsedArgs,
  resolveTabId,
  type RequestBuildDefaults,
} from "../request-builder-utils.js";

export type ClipboardOptions = DaemonCommandOptions;

/** Pure request builder for `clipboard <read|write> [text]`. */
export function buildClipboardRequest(
  parsed: ParsedArgs,
  defaults: RequestBuildDefaults = {},
): Request {
  const action = parsed.args[0];
  if (action !== "read" && action !== "write") {
    throw new CliUsageError("请使用 'clipboard read' 或 'clipboard write <text>'");
  }
  const text = parsed.args.length > 1 ? parsed.args.slice(1).join(" ") : undefined;
  if (action === "write" && text === undefined) {
    throw new CliUsageError("clipboard write 需要 <text> 参数，如: clipboard write \"Hello\"");
  }
  const tabId = resolveTabId(parsed, defaults);
  return {
    method: "clipboard",
    action,
    ...(action === "write" ? { text } : {}),
    ...(tabId !== undefined ? { tabId } : {}),
  };
}

export async function clipboardCommand(
  action: string,
  text?: string,
  options: ClipboardOptions = {},
): Promise<void> {
  const args = text !== undefined ? [action, text] : [action];
  const request = buildClipboardRequest(createParsedArgs("clipboard", args), {
    defaultTabId: options.tabId,
  });

  const { result, handledJson } = await executeDaemonCommand(request, options, {
    fallbackError: "clipboard failed",
    jsonMode: "pretty",
  });
  if (handledJson) return;

  if (action === "read") {
    console.log(result.value ?? "");
  } else {
    console.log("已写入剪贴板");
  }
}
