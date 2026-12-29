/**
 * clipboard 命令 - 读写浏览器剪贴板
 * 用法：
 *   bb-browser clipboard read --tab <tabId>
 *   bb-browser clipboard write <text> --tab <tabId>
 */

import type { Request, Response } from "@bb-browser/shared";
import { sendCommand, type SendCommandOptions } from "../client.js";
import { CliUsageError, unwrapCommandResponse } from "../cli-errors.js";
import { printResultWarning } from "../result-warning.js";
import { emitJsonResponse } from "../json-output.js";
import type { ParsedArgs } from "../parse-args.js";
import {
  createParsedArgs,
  resolveTabId,
  type RequestBuildDefaults,
} from "../request-builder-utils.js";

export type ClipboardAction = "read" | "write";

export interface ClipboardOptions {
  json?: boolean;
  tabId?: string | number;
  /** Test seams — production uses the real daemon client and discovery. */
  send?: (request: Request) => Promise<Response>;
  ensure?: () => Promise<void>;
}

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

  const send =
    options.send ??
    ((request: Request, sendOptions?: SendCommandOptions) =>
      sendCommand(request, { ...sendOptions, ensure: options.ensure }));
  const response: Response = await send(request);
  const result = unwrapCommandResponse(response, "clipboard failed");

  if (options.json) {
    emitJsonResponse(response, { pretty: true });
  } else if (action === "read") {
    console.log(result.value ?? "");
    printResultWarning(response);
  } else {
    console.log("已写入剪贴板");
    printResultWarning(response);
  }
}
