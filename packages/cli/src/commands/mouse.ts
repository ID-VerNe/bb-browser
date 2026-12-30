/**
 * mouse 命令 - 原始鼠标输入
 * 用法：
 *   bb-browser mouse move <x> <y>
 *   bb-browser mouse down [x] [y] [--button left|right|middle]
 *   bb-browser mouse up [x] [y] [--button left|right|middle]
 *   bb-browser mouse wheel <deltaX> <deltaY> [x] [y]
 *
 * 省略坐标时 daemon 复用上一次指针位置（tab.lastPointer）。
 */

import type { Request } from "@bb-browser/shared";
import { CliUsageError } from "../cli-errors.js";
import {
  executeDaemonCommand,
  type DaemonCommandOptions,
} from "../daemon-command.js";
import type { ParsedArgs } from "../parse-args.js";
import {
  createParsedArgs,
  rejectBatchOnlyFlags,
  resolveTabId,
  type RequestBuildDefaults,
} from "../request-builder-utils.js";
import { parseFiniteNumber, parseMouseButton } from "./mouse-args.js";

export type MouseSubAction = "move" | "down" | "up" | "wheel";

const VALID_ACTIONS: MouseSubAction[] = ["move", "down", "up", "wheel"];

export interface MouseOptions extends DaemonCommandOptions {
  button?: string;
}

function requireCoordinatePair(
  x: number | undefined,
  y: number | undefined,
): { x?: number; y?: number } {
  if ((x === undefined) !== (y === undefined)) {
    throw new CliUsageError("x 和 y 必须成对提供（或都省略以复用上一次位置）");
  }
  return x === undefined ? {} : { x, y };
}

/** Pure request builder for `mouse <action> ...`. */
export function buildMouseRequest(
  parsed: ParsedArgs,
  defaults: RequestBuildDefaults = {},
): Request {
  rejectBatchOnlyFlags("mouse", parsed, defaults);
  const action = parsed.args[0];
  if (!action) {
    throw new CliUsageError(
      "缺少子动作参数",
      "用法：bb-browser mouse <move|down|up|wheel> ... --tab <tabId>",
    );
  }
  if (!VALID_ACTIONS.includes(action as MouseSubAction)) {
    throw new CliUsageError(
      `未知 mouse 子动作: ${action}（支持 ${VALID_ACTIONS.join("|")}）`,
    );
  }
  const button = parseMouseButton(parsed.flags.button);
  const tabId = resolveTabId(parsed, defaults);

  const request: Request = {
    method: "mouse",
    action,
    ...(button ? { button } : {}),
    ...(tabId !== undefined ? { tabId } : {}),
  };

  if (action === "wheel") {
    const deltaX = parseFiniteNumber(parsed.args[1], "deltaX");
    const deltaY = parseFiniteNumber(parsed.args[2], "deltaY");
    if (deltaX === undefined || deltaY === undefined) {
      throw new CliUsageError(
        "wheel 需要两个滚轮增量参数：mouse wheel <deltaX> <deltaY> [x] [y]",
      );
    }
    request.deltaX = deltaX;
    request.deltaY = deltaY;
    const x = parseFiniteNumber(parsed.args[3], "x");
    const y = parseFiniteNumber(parsed.args[4], "y");
    Object.assign(request, requireCoordinatePair(x, y));
  } else {
    // move / down / up: x, y are the first two positional args.
    const x = parseFiniteNumber(parsed.args[1], "x");
    const y = parseFiniteNumber(parsed.args[2], "y");
    if (action === "move" && (x === undefined || y === undefined)) {
      throw new CliUsageError("move 需要坐标参数：mouse move <x> <y>");
    }
    Object.assign(request, requireCoordinatePair(x, y));
  }

  return request;
}

export async function mouseCommand(
  args: string[],
  options: MouseOptions = {},
): Promise<void> {
  const request = buildMouseRequest(
    createParsedArgs("mouse", args, { button: options.button }),
    { defaultTabId: options.tabId },
  );

  const { handledJson } = await executeDaemonCommand(request, options, {
    fallbackError: "mouse failed",
    jsonMode: "pretty",
  });
  if (handledJson) return;

  const action = request.action;
  if (action === "move") {
    console.log(`已移动鼠标到 (${request.x}, ${request.y})`);
  } else if (action === "wheel") {
    console.log(`已滚动滚轮 (${request.deltaX}, ${request.deltaY})`);
  } else {
    const button = request.button ?? "left";
    console.log(`已${action === "down" ? "按下" : "释放"}${button}鼠标键`);
  }
}
