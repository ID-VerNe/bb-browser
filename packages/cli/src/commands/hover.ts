/**
 * hover 命令 - 悬停在元素上
 * 用法：bb-browser hover <ref>
 */

import type { Request, Response } from "@bb-browser/shared";
import { sendCommand, type SendCommandOptions } from "../client.js";
import { CliUsageError, unwrapCommandResponse } from "../cli-errors.js";
import { emitJsonResponse } from "../json-output.js";
import type { ParsedArgs } from "../parse-args.js";
import { parseRef } from "../ref-utils.js";
import {
  createParsedArgs,
  resolveTabId,
  type RequestBuildDefaults,
} from "../request-builder-utils.js";

export interface HoverOptions {
  json?: boolean;
  tabId?: string | number;
  /** Test seams — production uses the real daemon client and discovery. */
  send?: (request: Request) => Promise<Response>;
  ensure?: () => Promise<void>;
}

/** Pure request builder for `hover <ref>`. */
export function buildHoverRequest(
  parsed: ParsedArgs,
  defaults: RequestBuildDefaults = {},
): Request {
  const ref = parsed.args[0];
  if (!ref) {
    throw new CliUsageError("缺少 ref 参数");
  }
  const tabId = resolveTabId(parsed, defaults);
  return {
    method: "hover",
    ref: parseRef(ref),
    ...(tabId !== undefined ? { tabId } : {}),
  };
}

export async function hoverCommand(
  ref: string,
  options: HoverOptions = {}
): Promise<void> {
  const request = buildHoverRequest(createParsedArgs("hover", ref ? [ref] : []), {
    defaultTabId: options.tabId,
  });

  const send =
    options.send ??
    ((request: Request, sendOptions?: SendCommandOptions) =>
      sendCommand(request, { ...sendOptions, ensure: options.ensure }));
  const response: Response = await send(request);
  const result = unwrapCommandResponse(response, "hover failed", { json: options.json });

  if (options.json) {
    emitJsonResponse(response, { pretty: true });
  } else {
    const role = result.role ?? "element";
    const name = result.name;
    if (name) {
      console.log(`已悬停: ${role} "${name}"`);
    } else {
      console.log(`已悬停: ${role}`);
    }
  }
}
