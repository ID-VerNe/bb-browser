/**
 * check/uncheck 命令 - 勾选/取消勾选复选框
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

export type CheckOptions = DaemonCommandOptions;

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

  const { handledJson } = await executeDaemonCommand(request, options, {
    fallbackError: "check failed",
    jsonMode: "pretty",
  });
  if (!handledJson) {
    console.log("已勾选");
  }
}

export async function uncheckCommand(ref: string, options: CheckOptions = {}): Promise<void> {
  const request = buildUncheckRequest(createParsedArgs("uncheck", ref ? [ref] : []), {
    defaultTabId: options.tabId,
  });

  const { handledJson } = await executeDaemonCommand(request, options, {
    fallbackError: "uncheck failed",
    jsonMode: "pretty",
  });
  if (!handledJson) {
    console.log("已取消勾选");
  }
}
