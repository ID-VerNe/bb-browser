/**
 * check/uncheck 命令 - 勾选/取消勾选复选框
 */

import type { Request, Response } from "@bb-browser/shared";
import { sendCommand, type SendCommandOptions } from "../client.js";
import { CliUsageError, unwrapCommandResponse } from "../cli-errors.js";
import type { ParsedArgs } from "../parse-args.js";
import { parseRef } from "../ref-utils.js";
import {
  createParsedArgs,
  resolveTabId,
  type RequestBuildDefaults,
} from "../request-builder-utils.js";

export interface CheckOptions {
  json?: boolean;
  tabId?: string | number;
  /** Test seams — production uses the real daemon client and discovery. */
  send?: (request: Request) => Promise<Response>;
  ensure?: () => Promise<void>;
}

function buildToggleCheckRequest(
  method: "check" | "uncheck",
  parsed: ParsedArgs,
  defaults: RequestBuildDefaults = {},
): Request {
  const ref = parsed.args[0];
  if (!ref) throw new CliUsageError("缺少 ref 参数");
  const tabId = resolveTabId(parsed, defaults);
  return {
    method,
    ref: parseRef(ref),
    ...(tabId !== undefined ? { tabId } : {}),
  };
}

export function buildCheckRequest(parsed: ParsedArgs, defaults?: RequestBuildDefaults): Request {
  return buildToggleCheckRequest("check", parsed, defaults);
}

export function buildUncheckRequest(parsed: ParsedArgs, defaults?: RequestBuildDefaults): Request {
  return buildToggleCheckRequest("uncheck", parsed, defaults);
}

export async function checkCommand(ref: string, options: CheckOptions = {}): Promise<void> {
  const request = buildCheckRequest(createParsedArgs("check", ref ? [ref] : []), {
    defaultTabId: options.tabId,
  });

  const send =
    options.send ??
    ((request: Request, sendOptions?: SendCommandOptions) =>
      sendCommand(request, { ...sendOptions, ensure: options.ensure }));
  const response: Response = await send(request);
  unwrapCommandResponse(response, "check failed", { json: options.json });

  if (options.json) {
    console.log(JSON.stringify(response, null, 2));
  } else {
    console.log("已勾选");
  }
}

export async function uncheckCommand(ref: string, options: CheckOptions = {}): Promise<void> {
  const request = buildUncheckRequest(createParsedArgs("uncheck", ref ? [ref] : []), {
    defaultTabId: options.tabId,
  });

  const send =
    options.send ??
    ((request: Request, sendOptions?: SendCommandOptions) =>
      sendCommand(request, { ...sendOptions, ensure: options.ensure }));
  const response: Response = await send(request);
  unwrapCommandResponse(response, "uncheck failed", { json: options.json });

  if (options.json) {
    console.log(JSON.stringify(response, null, 2));
  } else {
    console.log("已取消勾选");
  }
}
