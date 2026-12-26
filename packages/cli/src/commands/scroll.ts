/**
 * scroll 命令 - 滚动页面
 * 用法：bb-browser scroll <direction> [pixels]
 */

import type { Request, Response } from "@bb-browser/shared";
import { sendCommand } from "../client.js";
import { unwrapCommandResponse } from "../cli-errors.js";
import { printResultWarning } from "../result-warning.js";
import { ensureDaemonRunning } from "../daemon-manager.js";
import { emitJsonResponse } from "../json-output.js";

export interface ScrollOptions {
  json?: boolean;
  tabId?: string | number;
  selector?: string;
  /** Test seams — production uses the real daemon client and discovery. */
  send?: (request: Request) => Promise<Response>;
  ensure?: () => Promise<void>;
}

export type ScrollDirection = "up" | "down" | "left" | "right" | "into-view";

const VALID_DIRECTIONS: ScrollDirection[] = ["up", "down", "left", "right", "into-view"];
const DEFAULT_PIXELS = 300;

function isLikelyRef(target: string): boolean {
  return target.startsWith("@") || /^\d+$/.test(target);
}

export async function scrollCommand(
  direction: string,
  pixelsOrTarget?: string,
  options: ScrollOptions = {}
): Promise<void> {
  if (!direction) throw new Error("缺少 direction 参数");

  if (!VALID_DIRECTIONS.includes(direction as ScrollDirection)) {
    throw new Error(`无效的滚动方向: ${direction}，支持: ${VALID_DIRECTIONS.join(", ")}`);
  }

  if (direction === "into-view") {
    const target = pixelsOrTarget ?? options.selector;
    if (!target) {
      throw new Error("scroll into-view 需要 <ref|selector> 参数，如: scroll into-view @5");
    }

    const ensure = options.ensure ?? ensureDaemonRunning;
    await ensure();

    const useSelector = options.selector !== undefined && pixelsOrTarget === undefined
      ? true
      : !isLikelyRef(target);
    const request: Request = {
      method: "scroll",
      direction: "into-view",
      ...(useSelector
        ? { selector: target }
        : { ref: target.startsWith("@") ? target.slice(1) : target }),
      tabId: options.tabId,
    };

    const send = options.send ?? sendCommand;
    const response: Response = await send(request);
    unwrapCommandResponse(response, "scroll failed");

    if (options.json) {
      emitJsonResponse(response, { pretty: true });
    } else {
      console.log(`已滚动到目标元素: ${target}`);
      printResultWarning(response);
    }
    return;
  }

  let pixelValue = DEFAULT_PIXELS;
  if (pixelsOrTarget !== undefined) {
    // Strict positive integer: reject "-100", "100abc", "3.5", "0", "" and
    // unsafe integers before any daemon work (#158). parseInt used to accept
    // the leading digits ("100abc" -> 100, "-100" -> default 300 when dropped).
    if (!/^\d+$/.test(pixelsOrTarget)) {
      throw new Error(`无效的像素值: ${pixelsOrTarget}`);
    }
    pixelValue = Number(pixelsOrTarget);
    if (!Number.isSafeInteger(pixelValue) || pixelValue <= 0) {
      throw new Error(`无效的像素值: ${pixelsOrTarget}`);
    }
  }

  const ensure = options.ensure ?? ensureDaemonRunning;
  await ensure();

  const request: Request = {
    method: "scroll",
    direction: direction as ScrollDirection,
    pixels: pixelValue,
    ...(options.selector !== undefined ? { selector: options.selector } : {}),
    tabId: options.tabId,
  };

  const send = options.send ?? sendCommand;
  const response: Response = await send(request);
  unwrapCommandResponse(response, "scroll failed");

  if (options.json) {
    emitJsonResponse(response, { pretty: true });
  } else {
    const suffix = options.selector ? ` (${options.selector})` : "";
    console.log(`已滚动: ${direction} ${pixelValue}px${suffix}`);
    printResultWarning(response);
  }
}
