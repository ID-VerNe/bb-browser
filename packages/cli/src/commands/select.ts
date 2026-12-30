/**
 * select 命令 - 在下拉框中选择选项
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

export interface SelectOptions {
  json?: boolean;
  tabId?: string | number;
  /** Test seams — production uses the real daemon client and discovery. */
  send?: (request: Request) => Promise<Response>;
  ensure?: () => Promise<void>;
}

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

  const send =
    options.send ??
    ((request: Request, sendOptions?: SendCommandOptions) =>
      sendCommand(request, { ...sendOptions, ensure: options.ensure }));
  const response: Response = await send(request);
  const result = unwrapCommandResponse(response, "select failed", { json: options.json });

  if (options.json) {
    emitJsonResponse(response, { pretty: true });
  } else {
    const selectedValue = result.value ?? value;
    console.log(`已选择: "${selectedValue}"`);
  }
}
