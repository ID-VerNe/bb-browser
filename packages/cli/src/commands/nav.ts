/**
 * 导航命令 - back/forward/reload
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

export interface NavOptions {
  json?: boolean;
  tabId?: string | number;
  /** Test seams — production uses the real daemon client and discovery. */
  send?: (request: Request) => Promise<Response>;
  ensure?: () => Promise<void>;
}

function buildNavRequest(
  method: "back" | "forward" | "reload",
  parsed: ParsedArgs,
  defaults: RequestBuildDefaults = {},
): Request {
  const tabId = resolveTabId(parsed, defaults);
  return {
    method,
    ...(tabId !== undefined ? { tabId } : {}),
  };
}

export function buildBackRequest(parsed: ParsedArgs, defaults?: RequestBuildDefaults): Request {
  return buildNavRequest("back", parsed, defaults);
}

export function buildForwardRequest(parsed: ParsedArgs, defaults?: RequestBuildDefaults): Request {
  return buildNavRequest("forward", parsed, defaults);
}

export function buildReloadRequest(parsed: ParsedArgs, defaults?: RequestBuildDefaults): Request {
  return buildNavRequest("reload", parsed, defaults);
}

export async function backCommand(options: NavOptions = {}): Promise<void> {
  const request = buildBackRequest(createParsedArgs("back"), { defaultTabId: options.tabId });

  const send =
    options.send ??
    ((request: Request, sendOptions?: SendCommandOptions) =>
      sendCommand(request, { ...sendOptions, ensure: options.ensure }));
  const response: Response = await send(request);
  const result = unwrapCommandResponse(response, "back failed", { json: options.json });

  if (options.json) {
    emitJsonResponse(response, { pretty: true });
  } else {
    const url = result.url ?? "";
    if (url) {
      console.log(`后退至: ${url}`);
    } else {
      console.log("已后退");
    }
  }
}

export async function forwardCommand(options: NavOptions = {}): Promise<void> {
  const request = buildForwardRequest(createParsedArgs("forward"), { defaultTabId: options.tabId });

  const send =
    options.send ??
    ((request: Request, sendOptions?: SendCommandOptions) =>
      sendCommand(request, { ...sendOptions, ensure: options.ensure }));
  const response: Response = await send(request);
  const result = unwrapCommandResponse(response, "forward failed", { json: options.json });

  if (options.json) {
    emitJsonResponse(response, { pretty: true });
  } else {
    const url = result.url ?? "";
    if (url) {
      console.log(`前进至: ${url}`);
    } else {
      console.log("已前进");
    }
  }
}

export async function reloadCommand(options: NavOptions = {}): Promise<void> {
  const request = buildReloadRequest(createParsedArgs("reload"), { defaultTabId: options.tabId });

  const send =
    options.send ??
    ((request: Request, sendOptions?: SendCommandOptions) =>
      sendCommand(request, { ...sendOptions, ensure: options.ensure }));
  const response: Response = await send(request);
  const result = unwrapCommandResponse(response, "reload failed", { json: options.json });

  if (options.json) {
    emitJsonResponse(response, { pretty: true });
  } else {
    const title = result.title ?? "";
    if (title) {
      console.log(`已刷新: "${title}"`);
    } else {
      console.log("已刷新页面");
    }
  }
}
