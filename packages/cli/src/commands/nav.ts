/**
 * 导航命令 - back/forward/reload
 */

import type { Request } from "@bb-browser/shared";
import { executeDaemonCommand, type DaemonCommandOptions } from "../daemon-command.js";
import type { ParsedArgs } from "../parse-args.js";
import {
  createParsedArgs,
  resolveTabId,
  type RequestBuildDefaults,
} from "../request-builder-utils.js";

export type NavOptions = DaemonCommandOptions;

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

  const { result, handledJson } = await executeDaemonCommand(request, options, {
    fallbackError: "back failed",
    jsonMode: "pretty",
  });
  if (handledJson) return;

  const url = result.url ?? "";
  if (url) {
    console.log(`后退至: ${url}`);
  } else {
    console.log("已后退");
  }
}

export async function forwardCommand(options: NavOptions = {}): Promise<void> {
  const request = buildForwardRequest(createParsedArgs("forward"), { defaultTabId: options.tabId });

  const { result, handledJson } = await executeDaemonCommand(request, options, {
    fallbackError: "forward failed",
    jsonMode: "pretty",
  });
  if (handledJson) return;

  const url = result.url ?? "";
  if (url) {
    console.log(`前进至: ${url}`);
  } else {
    console.log("已前进");
  }
}

export async function reloadCommand(options: NavOptions = {}): Promise<void> {
  const request = buildReloadRequest(createParsedArgs("reload"), { defaultTabId: options.tabId });

  const { result, handledJson } = await executeDaemonCommand(request, options, {
    fallbackError: "reload failed",
    jsonMode: "pretty",
  });
  if (handledJson) return;

  const title = result.title ?? "";
  if (title) {
    console.log(`已刷新: "${title}"`);
  } else {
    console.log("已刷新页面");
  }
}
