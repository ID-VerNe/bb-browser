/**
 * dblclick 命令 - 双击元素
 * 用法：bb-browser dblclick <ref> [--button left|right|middle]
 */

import type { Request } from "@bb-browser/shared";
import { CliUsageError } from "../cli-errors.js";
import {
  executeDaemonCommand,
  resolveDaemonSender,
  type DaemonCommandOptions,
} from "../daemon-command.js";
import { emitJsonResponse } from "../json-output.js";
import type { ParsedArgs } from "../parse-args.js";
import { parseRef } from "../ref-utils.js";
import {
  createParsedArgs,
  rejectBatchOnlyFlags,
  resolveTabId,
  type RequestBuildDefaults,
} from "../request-builder-utils.js";
import { resolveWaitTimeout, waitForCommandReadiness } from "../wait-for.js";
import { printInputReplayWarning } from "./input-replay.js";
import { parseMouseButton } from "./mouse-args.js";

export interface DblclickOptions extends DaemonCommandOptions {
  waitFor?: string;
  waitNetworkIdle?: boolean;
  force?: boolean;
  timeoutMs?: number;
  button?: string;
}

/** Pure request builder for `dblclick <ref>`. */
export function buildDblclickRequest(
  parsed: ParsedArgs,
  defaults: RequestBuildDefaults = {},
): Request {
  rejectBatchOnlyFlags("dblclick", parsed, defaults);
  const ref = parsed.args[0];
  if (!ref) {
    throw new CliUsageError(
      "缺少 ref 参数",
      "用法：bb-browser dblclick <ref> --tab <tabId>",
    );
  }
  const button = parseMouseButton(parsed.flags.button);
  const tabId = resolveTabId(parsed, defaults);
  return {
    method: "dblclick",
    ref: parseRef(ref),
    ...(parsed.flags.force ? { force: true } : {}),
    ...(button ? { button } : {}),
    ...(tabId !== undefined ? { tabId } : {}),
  };
}

export async function dblclickCommand(
  ref: string,
  options: DblclickOptions = {},
): Promise<void> {
  const request = buildDblclickRequest(
    createParsedArgs("dblclick", ref ? [ref] : [], {
      waitFor: options.waitFor,
      waitNetworkIdle: options.waitNetworkIdle,
      force: options.force,
      button: options.button,
    }),
    { defaultTabId: options.tabId },
  );

  const timeoutMs = resolveWaitTimeout(options.timeoutMs);

  const send = resolveDaemonSender(options);
  const { response, result } = await executeDaemonCommand(request, options, {
    fallbackError: "dblclick failed",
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
    const role = result.role ?? "element";
    const name = result.name;
    if (name) {
      console.log(`已双击: ${role} "${name}"`);
    } else {
      console.log(`已双击: ${role}`);
    }
    printInputReplayWarning(result.replay);
  }
}
