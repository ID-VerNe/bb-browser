/**
 * goto 命令 - 在当前 tab 中导航到新 URL（保持 tab 上下文）
 *
 * 用法：
 *   bb-browser goto <url> --tab <tabId>
 */

import { normalizeNavigationUrl, type Request, type Response } from "@bb-browser/shared";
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
import { resolveWaitTimeout, waitForCommandReadiness } from "../wait-for.js";

export interface GotoOptions {
  json?: boolean;
  tabId?: string | number;
  /** Poll a boolean JS expression after navigation completes. */
  waitFor?: string;
  /** Wait for network idle after navigation. */
  waitNetworkIdle?: boolean;
  /** Shared timeout budget for the wait flags (default 5000ms). */
  timeoutMs?: number;
  /** Test seams — production uses the real daemon client and discovery. */
  send?: (request: Request) => Promise<Response>;
  ensure?: () => Promise<void>;
}

/** Pure request builder for `goto <url> [--tab <tabId>]`. */
export function buildGotoRequest(
  parsed: ParsedArgs,
  defaults: RequestBuildDefaults = {},
): Request {
  const url = parsed.args[0];
  if (!url) {
    throw new CliUsageError(
      "Missing URL parameter",
      "用法：bb-browser goto <url> --tab <tabId>",
    );
  }
  const tabId = resolveTabId(parsed, defaults);
  return {
    method: "goto",
    url: normalizeNavigationUrl(url),
    ...(tabId !== undefined ? { tabId } : {}),
  };
}

export async function gotoCommand(
  url: string,
  options: GotoOptions = {}
): Promise<void> {
  const request = buildGotoRequest(createParsedArgs("goto", url ? [url] : []), {
    defaultTabId: options.tabId,
  });

  const timeoutMs = resolveWaitTimeout(options.timeoutMs);

  const send =
    options.send ??
    ((request: Request, sendOptions?: SendCommandOptions) =>
      sendCommand(request, { ...sendOptions, ensure: options.ensure }));
  const response: Response = await send(request);
  const result = unwrapCommandResponse(response, "goto failed");

  if (options.waitFor || options.waitNetworkIdle) {
    await waitForCommandReadiness({
      tabId: result.tab ?? options.tabId,
      timeoutMs,
      send,
      waitFor: options.waitFor,
      waitNetworkIdle: options.waitNetworkIdle,
      retryTransientErrors: true,
    });
  }

  if (options.json) {
    emitJsonResponse(response, { pretty: true });
  } else {
    console.log(`tab: ${result.tab}`);
    console.log(`url: ${result.url}`);
    printResultWarning(response);
  }
}
