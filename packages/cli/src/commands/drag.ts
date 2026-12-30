/**
 * drag 命令 - 从源元素拖到目标元素
 * 用法：bb-browser drag <sourceRef> <targetRef> [--button left|right|middle]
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
import { printInputReplayWarning } from "./input-replay.js";
import { parseMouseButton } from "./mouse-args.js";

export interface DragOptions {
  json?: boolean;
  tabId?: string | number;
  button?: string;
  send?: (request: Request) => Promise<Response>;
  ensure?: () => Promise<void>;
}

/** Pure request builder for `drag <sourceRef> <targetRef>`. */
export function buildDragRequest(
  parsed: ParsedArgs,
  defaults: RequestBuildDefaults = {},
): Request {
  rejectBatchOnlyFlags("drag", parsed, defaults);
  const source = parsed.args[0];
  const target = parsed.args[1];
  if (!source) {
    throw new CliUsageError(
      "缺少源元素 ref 参数",
      "用法：bb-browser drag <sourceRef> <targetRef> --tab <tabId>",
    );
  }
  if (!target) {
    throw new CliUsageError(
      "缺少目标元素 ref 参数",
      "用法：bb-browser drag <sourceRef> <targetRef> --tab <tabId>",
    );
  }
  const button = parseMouseButton(parsed.flags.button);
  const tabId = resolveTabId(parsed, defaults);
  return {
    method: "drag",
    ref: parseRef(source),
    targetRef: parseRef(target),
    ...(button ? { button } : {}),
    ...(tabId !== undefined ? { tabId } : {}),
  };
}

export async function dragCommand(
  sourceRef: string,
  targetRef: string,
  options: DragOptions = {},
): Promise<void> {
  const request = buildDragRequest(
    createParsedArgs("drag", [sourceRef, targetRef], { button: options.button }),
    { defaultTabId: options.tabId },
  );

  const send =
    options.send ??
    ((request: Request, sendOptions?: SendCommandOptions) =>
      sendCommand(request, { ...sendOptions, ensure: options.ensure }));
  const response: Response = await send(request);
  const result = unwrapCommandResponse(response, "drag failed", { json: options.json });

  if (options.json) {
    console.log(JSON.stringify(response, null, 2));
  } else {
    const role = result.role ?? "element";
    const name = result.name;
    if (name) {
      console.log(`已拖拽: ${role} "${name}" -> ${targetRef}`);
    } else {
      console.log(`已拖拽: ${role} -> ${targetRef}`);
    }
    printInputReplayWarning(result.replay);
  }
}
