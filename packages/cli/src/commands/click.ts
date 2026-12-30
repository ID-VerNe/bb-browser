/**
 * click 命令 - 点击元素
 * 用法：bb-browser click <ref>
 */

import type { Request, Response } from "@bb-browser/shared";
import { sendCommand, type SendCommandOptions } from "../client.js";
import { CliUsageError, unwrapCommandResponse } from "../cli-errors.js";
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

export interface ClickOptions {
  json?: boolean;
  tabId?: string | number;
  /** Boolean JS expression polled after the click triggers navigation. */
  waitFor?: string;
  /** Wait until the tab has no in-flight network requests for a short window. */
  waitNetworkIdle?: boolean;
  /** Bypass pre-dispatch actionability checks (visibility, disabled, obstruction). */
  force?: boolean;
  timeoutMs?: number;
  /** Test seams — production uses the real daemon client and discovery. */
  send?: (request: Request) => Promise<Response>;
  ensure?: () => Promise<void>;
}

/** Pure request builder for `click <ref>`. */
export function buildClickRequest(
  parsed: ParsedArgs,
  defaults: RequestBuildDefaults = {},
): Request {
  rejectBatchOnlyFlags("click", parsed, defaults);
  const ref = parsed.args[0];
  if (!ref) {
    throw new CliUsageError(
      "缺少 ref 参数",
      "用法：bb-browser click <ref> --tab <tabId>",
    );
  }
  const tabId = resolveTabId(parsed, defaults);
  return {
    method: "click",
    ref: parseRef(ref),
    ...(parsed.flags.force ? { force: true } : {}),
    ...(tabId !== undefined ? { tabId } : {}),
  };
}

/** Printed to stderr when a hidden-tab replay could not be confirmed (#36). */

export async function clickCommand(
  ref: string,
  options: ClickOptions = {}
): Promise<void> {
  const request = buildClickRequest(
    createParsedArgs("click", ref ? [ref] : [], {
      waitFor: options.waitFor,
      waitNetworkIdle: options.waitNetworkIdle,
      force: options.force,
    }),
    { defaultTabId: options.tabId },
  );

  const timeoutMs = resolveWaitTimeout(options.timeoutMs);

  const send =
    options.send ??
    ((request: Request, sendOptions?: SendCommandOptions) =>
      sendCommand(request, { ...sendOptions, ensure: options.ensure }));
  const response: Response = await send(request);

  const result = unwrapCommandResponse(response, "click failed", { json: options.json });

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
    console.log(JSON.stringify(response, null, 2));
  } else {
    {
      const role = result.role ?? "element";
      const name = result.name;
      if (name) {
        console.log(`已点击: ${role} "${name}"`);
      } else {
        console.log(`已点击: ${role}`);
      }
      // Only present when the daemon had to replay a press that a hidden tab
      // dropped. A replay that did not land is not a command failure — the
      // press was dispatched — but staying silent would report a click that
      // never reached the page as successful (#36).
      printInputReplayWarning(result.replay);
    }
  }
}
