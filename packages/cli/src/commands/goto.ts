/**
 * goto 命令 - 在当前 tab 中导航到新 URL（保持 tab 上下文）
 *
 * 用法：
 *   bb-browser goto <url> --tab <tabId>
 */

import { normalizeNavigationUrl, type Request } from "@bb-browser/shared";
import { CliUsageError } from "../cli-errors.js";
import {
  executeDaemonCommand,
  resolveDaemonSender,
  type DaemonCommandOptions,
} from "../daemon-command.js";
import { emitJsonResponse } from "../json-output.js";
import type { ParsedArgs } from "../parse-args.js";
import {
  createParsedArgs,
  resolveTabId,
  type RequestBuildDefaults,
} from "../request-builder-utils.js";
import { resolveWaitTimeout, waitForCommandReadiness } from "../wait-for.js";

export interface GotoOptions extends DaemonCommandOptions {
  /** Poll a boolean JS expression after navigation completes. */
  waitFor?: string;
  /** Wait for network idle after navigation. */
  waitNetworkIdle?: boolean;
  /** Shared timeout budget for the wait flags (default 5000ms). */
  timeoutMs?: number;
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

  const send = resolveDaemonSender(options);
  const { response, result } = await executeDaemonCommand(request, options, {
    fallbackError: "goto failed",
    send,
  });

  if (options.waitFor || options.waitNetworkIdle) {
    await waitForCommandReadiness({
      tabId: result.tab ?? options.tabId,
      timeoutMs,
      send,
      waitFor: options.waitFor,
      waitNetworkIdle: options.waitNetworkIdle,
      retryTransientErrors: true,
      json: options.json,
    });
  }

  if (options.json) {
    emitJsonResponse(response, { pretty: true });
  } else {
    console.log(`tab: ${result.tab}`);
    console.log(`url: ${result.url}`);
  }
}
