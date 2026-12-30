/**
 * close 命令 - 关闭标签页
 * 用法：bb-browser close --tab <tabId>
 */

import type { Request, Response } from "@bb-browser/shared";
import { sendCommand, type SendCommandOptions } from "../client.js";
import { unwrapCommandResponse } from "../cli-errors.js";
import { emitJsonResponse } from "../json-output.js";
import type { ParsedArgs } from "../parse-args.js";
import {
  createParsedArgs,
  resolveTabId,
  type RequestBuildDefaults,
} from "../request-builder-utils.js";

export interface CloseOptions {
  json?: boolean;
  tabId?: string | number;
  /** Test seams — production uses the real daemon client and discovery. */
  send?: (request: Request) => Promise<Response>;
  ensure?: () => Promise<void>;
}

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

  const send =
    options.send ??
    ((request: Request, sendOptions?: SendCommandOptions) =>
      sendCommand(request, { ...sendOptions, ensure: options.ensure }));
  const response: Response = await send(request);
  const result = unwrapCommandResponse(response, "close failed", { json: options.json });

  if (options.json) {
    emitJsonResponse(response, { pretty: true });
  } else {
    const title = result.title ?? "";
    if (title) {
      console.log(`已关闭: "${title}"`);
    } else {
      console.log("已关闭标签页");
    }
  }
}
