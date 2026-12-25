/**
 * scroll 命令 - 滚动页面
 * 用法：bb-browser scroll <direction> [pixels]
 */

import type { Request, Response } from "@bb-browser/shared";
import { sendCommand } from "../client.js";
import { ensureDaemonRunning } from "../daemon-manager.js";
import { emitJsonResponse } from "../json-output.js";

export interface ScrollOptions {
  json?: boolean;
  tabId?: string | number;
  /** Test seams — production uses the real daemon client and discovery. */
  send?: (request: Request) => Promise<Response>;
  ensure?: () => Promise<void>;
}

export type ScrollDirection = "up" | "down" | "left" | "right";

const VALID_DIRECTIONS: ScrollDirection[] = ["up", "down", "left", "right"];
const DEFAULT_PIXELS = 300;

export async function scrollCommand(
  direction: string,
  pixels?: string,
  options: ScrollOptions = {}
): Promise<void> {
  if (!direction) throw new Error("缺少 direction 参数");

  if (!VALID_DIRECTIONS.includes(direction as ScrollDirection)) {
    throw new Error(`无效的滚动方向: ${direction}，支持: ${VALID_DIRECTIONS.join(", ")}`);
  }

  let pixelValue = DEFAULT_PIXELS;
  if (pixels !== undefined) {
    // Strict positive integer: reject "-100", "100abc", "3.5", "0", "" and
    // unsafe integers before any daemon work (#158). parseInt used to accept
    // the leading digits ("100abc" -> 100, "-100" -> default 300 when dropped).
    if (!/^\d+$/.test(pixels)) {
      throw new Error(`无效的像素值: ${pixels}`);
    }
    pixelValue = Number(pixels);
    if (!Number.isSafeInteger(pixelValue) || pixelValue <= 0) {
      throw new Error(`无效的像素值: ${pixels}`);
    }
  }

  const ensure = options.ensure ?? ensureDaemonRunning;
  await ensure();

  const request: Request = {
    method: "scroll",
    direction: direction as ScrollDirection,
    pixels: pixelValue,
    tabId: options.tabId,
  };

  const send = options.send ?? sendCommand;
  const response: Response = await send(request);

  if (options.json) {
    emitJsonResponse(response, { pretty: true });
  } else {
    if (response.result) {
      console.log(`已滚动: ${direction} ${pixelValue}px`);
    } else {
      console.error(`错误: ${response.error?.message}`);
      process.exit(1);
    }
  }
}
