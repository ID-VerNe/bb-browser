/**
 * type 命令 - 在元素中逐字符输入文本（不清空原有内容）
 * 用法：bb-browser type <ref> <text>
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

export interface TypeOptions {
  json?: boolean;
  tabId?: string | number;
  /** Bypass pre-dispatch actionability checks (visibility, disabled, read-only). */
  force?: boolean;
  /** Test seams — production uses the real daemon client and discovery. */
  send?: (request: Request) => Promise<Response>;
  ensure?: () => Promise<void>;
}

/** Pure request builder for `type <ref> <text>`. */
export function buildTypeRequest(
  parsed: ParsedArgs,
  defaults: RequestBuildDefaults = {},
): Request {
  const ref = parsed.args[0];
  const text = parsed.args[1];
  if (!ref) throw new CliUsageError("缺少 ref 参数");
  if (text === undefined || text === null) throw new CliUsageError("缺少 text 参数");
  const tabId = resolveTabId(parsed, defaults);
  return {
    method: "type",
    ref: parseRef(ref),
    text,
    ...(parsed.flags.force ? { force: true } : {}),
    ...(tabId !== undefined ? { tabId } : {}),
  };
}

export async function typeCommand(
  ref: string,
  text: string,
  options: TypeOptions = {}
): Promise<void> {
  const args = text !== undefined && text !== null ? [ref, text] : ref ? [ref] : [];
  const request = buildTypeRequest(
    createParsedArgs("type", args, { force: options.force }),
    { defaultTabId: options.tabId },
  );

  const ensure = options.ensure ?? ensureDaemon;
  await ensure();

  const send = options.send ?? sendCommand;
  const response: Response = await send(request);
  unwrapCommandResponse(response, "type failed");

  if (options.json) {
    emitJsonResponse(response, { pretty: true });
  } else {
    console.log(`已输入内容: "${text}"`);
  }
}
