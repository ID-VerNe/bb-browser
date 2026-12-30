/**
 * hover 命令 - 悬停在元素上
 * 用法：bb-browser hover <ref>
 */

import type { Request } from "@bb-browser/shared";
import { CliUsageError } from "../cli-errors.js";
import { executeDaemonCommand, type DaemonCommandOptions } from "../daemon-command.js";
import type { ParsedArgs } from "../parse-args.js";
import { parseRef } from "../ref-utils.js";
import {
  createParsedArgs,
  resolveTabId,
  type RequestBuildDefaults,
} from "../request-builder-utils.js";

export type HoverOptions = DaemonCommandOptions;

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

  const { result, handledJson } = await executeDaemonCommand(request, options, {
    fallbackError: "hover failed",
    jsonMode: "pretty",
  });
  if (handledJson) return;

  const role = result.role ?? "element";
  const name = result.name;
  if (name) {
    console.log(`已悬停: ${role} "${name}"`);
  } else {
    console.log(`已悬停: ${role}`);
  }
}
