/**
 * source 命令 - 搜索已加载的 JavaScript 源码
 *
 * 用法：
 *   bb-browser source grep <pattern> --tab <tabId>
 */

import type { Request, Response } from "@bb-browser/shared";
import { sendCommand } from "../client.js";
import { emitJsonResponse } from "../json-output.js";
import { CliUsageError, unwrapCommandResponse } from "../cli-errors.js";
import type { ParsedArgs } from "../parse-args.js";
import {
  createParsedArgs,
  resolveTabId,
  type RequestBuildDefaults,
} from "../request-builder-utils.js";

export interface SourceOptions {
  json?: boolean;
  tabId?: string | number;
  /** Test seam — production uses the real daemon client. */
  send?: (request: Request) => Promise<Response>;
}

/** Pure request builder for `source grep <pattern>`. */
export function buildSourceRequest(
  parsed: ParsedArgs,
  defaults: RequestBuildDefaults = {},
): Request {
  const action = parsed.args[0];
  const pattern = parsed.args[1];
  if (!action || !pattern) {
    throw new CliUsageError("用法：bb-browser source grep <pattern> --tab <tabId>");
  }
  const tabId = resolveTabId(parsed, defaults);
  return {
    method: "source",
    action,
    pattern,
    ...(tabId !== undefined ? { tabId } : {}),
  };
}

export async function sourceCommand(
  subCommand: string,
  pattern: string,
  options: SourceOptions = {}
): Promise<void> {
  const request = buildSourceRequest(createParsedArgs("source", [subCommand, pattern]), {
    defaultTabId: options.tabId,
  });

  const send = options.send ?? sendCommand;
  const response: Response = await send(request);
  const data = unwrapCommandResponse(response, "Source command failed", { json: options.json });

  if (options.json) {
    emitJsonResponse(response);
    return;
  }

  const results = (data as any)?.sourceResults || [];

  if (results.length === 0) {
    console.log(`No matches found for "${pattern}"`);
    return;
  }

  let totalMatches = 0;
  for (const result of results) {
    totalMatches += result.matches.length;
    console.log(`=== ${result.url} (${result.matches.length} matches) ===`);
    for (const match of result.matches) {
      console.log(`  ${match}`);
    }
    console.log("");
  }

  console.log(`${totalMatches} matches in ${results.length} files`);
}
