/**
 * resize 命令 - 调整当前标签页视口尺寸
 * 用法：bb-browser resize <width> <height> [--scale <n>] [--mobile] --tab <tabId>
 */

import type { Request, Response } from "@bb-browser/shared";
import { sendCommand } from "../client.js";
import { ensureDaemonRunning } from "../daemon-manager.js";

export interface ResizeOptions {
  json?: boolean;
  tabId?: string | number;
  scale?: number;
  mobile?: boolean;
}

function parsePositiveIntArg(raw: string, label: string): number {
  if (!/^\d+$/.test(raw)) {
    throw new Error(`无效的 ${label}: ${raw}（需要正整数）`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`无效的 ${label}: ${raw}（需要正整数）`);
  }
  return value;
}

export async function resizeCommand(
  widthRaw: string,
  heightRaw: string,
  options: ResizeOptions = {},
): Promise<void> {
  if (!widthRaw || !heightRaw) {
    throw new Error("用法：bb-browser resize <width> <height> [--scale <n>] [--mobile] --tab <tabId>");
  }

  const width = parsePositiveIntArg(widthRaw, "width");
  const height = parsePositiveIntArg(heightRaw, "height");

  if (options.scale !== undefined) {
    if (!Number.isFinite(options.scale) || options.scale <= 0) {
      throw new Error(`无效的 --scale: ${options.scale}（需要正数）`);
    }
  }

  await ensureDaemonRunning();

  const request: Request = {
    method: "resize",
    width,
    height,
    ...(options.scale !== undefined ? { deviceScaleFactor: options.scale } : {}),
    ...(options.mobile !== undefined ? { mobile: options.mobile } : {}),
    tabId: options.tabId,
  };

  const response: Response = await sendCommand(request);

  if (options.json) {
    console.log(JSON.stringify(response, null, 2));
  } else if (response.result) {
    const vp = response.result.viewport;
    const w = vp?.width ?? width;
    const h = vp?.height ?? height;
    const scale = vp?.deviceScaleFactor ?? options.scale ?? 1;
    const mobile = vp?.mobile ?? options.mobile ?? false;
    const extras: string[] = [];
    if (scale !== 1) extras.push(`scale=${scale}`);
    if (mobile) extras.push("mobile");
    const suffix = extras.length > 0 ? ` (${extras.join(", ")})` : "";
    console.log(`已调整视口: ${w}x${h}${suffix}`);
  } else {
    console.error(`错误: ${response.error?.message}`);
    process.exit(1);
  }
}
