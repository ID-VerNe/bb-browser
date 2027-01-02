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
  type DaemonCommandOptions,
  type ReadinessWaitOptions,
} from "../daemon-command.js";
import type { ParsedArgs } from "../parse-args.js";
import {
  createParsedArgs,
  resolveTabId,
  type RequestBuildDefaults,
} from "../request-builder-utils.js";

export interface GotoOptions extends DaemonCommandOptions, ReadinessWaitOptions {}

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
  options: GotoOptions = {},
): Promise<void> {
  const request = buildGotoRequest(createParsedArgs("goto", url ? [url] : []), {
    defaultTabId: options.tabId,
  });

  const { result, handledJson } = await executeDaemonCommand(request, options, {
    fallbackError: "goto failed",
    jsonMode: "pretty",
    readiness: { phase: "after" },
  });

  if (!handledJson) {
    console.log(`tab: ${result.tab}`);
    console.log(`url: ${result.url}`);
  }
}
