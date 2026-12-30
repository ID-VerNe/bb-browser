/**
 * select 命令 - 在下拉框中选择选项
 */

import type { Request } from "@bb-browser/shared";
import { CliUsageError } from "../cli-errors.js";
import {
  executeDaemonCommand,
  type DaemonCommandOptions,
} from "../daemon-command.js";
import type { ParsedArgs } from "../parse-args.js";
import { parseRef } from "../ref-utils.js";
import {
  createParsedArgs,
  resolveTabId,
  type RequestBuildDefaults,
} from "../request-builder-utils.js";

export type SelectOptions = DaemonCommandOptions;

/** Pure request builder for `select <ref> <value>`. */
export function buildSelectRequest(
  parsed: ParsedArgs,
  defaults: RequestBuildDefaults = {},
): Request {
  const ref = parsed.args[0];
  const value = parsed.args[1];
  if (!ref) throw new CliUsageError("缺少 ref 参数");
  if (value === undefined || value === null) throw new CliUsageError("缺少 value 参数");
  const tabId = resolveTabId(parsed, defaults);
  return {
    method: "select",
    ref: parseRef(ref),
    value,
    ...(tabId !== undefined ? { tabId } : {}),
  };
}

export async function selectCommand(
  ref: string,
  value: string,
  options: SelectOptions = {}
): Promise<void> {
  const args = value !== undefined && value !== null ? [ref, value] : ref ? [ref] : [];
  const request = buildSelectRequest(createParsedArgs("select", args), {
    defaultTabId: options.tabId,
  });

  const { result, handledJson } = await executeDaemonCommand(request, options, {
    fallbackError: "select failed",
    jsonMode: "pretty",
  });
  if (handledJson) return;

  const selectedValue = result.value ?? value;
  console.log(`已选择: "${selectedValue}"`);
}
