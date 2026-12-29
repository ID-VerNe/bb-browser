/**
 * fill 命令 - 填充输入框
 * 用法：bb-browser fill <ref> <text>
 */

import type { Request, Response } from "@bb-browser/shared";
import { sendCommand } from "../client.js";
import { CliUsageError, unwrapCommandResponse } from "../cli-errors.js";
import { ensureDaemon } from "../daemon-manager.js";
import { emitJsonResponse } from "../json-output.js";
import type { ParsedArgs } from "../parse-args.js";
import { parseRef } from "../ref-utils.js";
import {
  createParsedArgs,
  resolveTabId,
  type RequestBuildDefaults,
} from "../request-builder-utils.js";

export interface FillOptions {
  json?: boolean;
  tabId?: string | number;
  /** Bypass pre-dispatch actionability checks (visibility, disabled, read-only). */
  force?: boolean;
  /** Test seams — production uses the real daemon client and discovery. */
  send?: (request: Request) => Promise<Response>;
  ensure?: () => Promise<void>;
}

/** Pure request builder for `fill <ref> <text>`. */
export function buildFillRequest(
  parsed: ParsedArgs,
  defaults: RequestBuildDefaults = {},
): Request {
  const ref = parsed.args[0];
  const text = parsed.args[1];
  if (!ref) throw new CliUsageError("缺少 ref 参数");
  if (text === undefined || text === null) throw new CliUsageError("缺少 text 参数");
  const tabId = resolveTabId(parsed, defaults);
  return {
    method: "fill",
    ref: parseRef(ref),
    text,
    ...(parsed.flags.force ? { force: true } : {}),
    ...(tabId !== undefined ? { tabId } : {}),
  };
}

export async function fillCommand(
  ref: string,
  text: string,
  options: FillOptions = {}
): Promise<void> {
  const args = text !== undefined && text !== null ? [ref, text] : ref ? [ref] : [];
  const request = buildFillRequest(
    createParsedArgs("fill", args, { force: options.force }),
    { defaultTabId: options.tabId },
  );

  const ensure = options.ensure ?? ensureDaemon;
  await ensure();

  const send = options.send ?? sendCommand;
  const response: Response = await send(request);
  unwrapCommandResponse(response, "fill failed");

  if (options.json) {
    emitJsonResponse(response, { pretty: true });
  } else {
    console.log(`已填充内容: "${text}"`);
  }
}
