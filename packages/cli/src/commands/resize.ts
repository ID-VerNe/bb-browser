/**
 * resize 命令 - 调整当前标签页视口尺寸（CDP device metrics emulation）
 * 用法：bb-browser resize <width> <height> [--scale <n>] [--mobile] --tab <tabId>
 */

import type { Request, Response } from "@bb-browser/shared";
import { sendCommand, type SendCommandOptions } from "../client.js";
import { CliUsageError, unwrapCommandResponse } from "../cli-errors.js";
import { printResultWarning } from "../result-warning.js";
import { emitJsonResponse } from "../json-output.js";
import type { ParsedArgs } from "../parse-args.js";
import {
  createParsedArgs,
  resolveTabId,
  type RequestBuildDefaults,
} from "../request-builder-utils.js";

export interface ResizeOptions {
  json?: boolean;
  tabId?: string | number;
  scale?: number;
  mobile?: boolean;
  /** Test seams — production uses the real daemon client and discovery. */
  send?: (request: Request) => Promise<Response>;
  ensure?: () => Promise<void>;
}

const USAGE =
  "用法：bb-browser resize <width> <height> [--scale <n>] [--mobile] --tab <tabId>";

function parsePositiveIntArg(raw: string | undefined, label: string): number {
  if (raw === undefined || !/^\d+$/.test(raw)) {
    throw new CliUsageError(`无效的 ${label}: ${String(raw)}（需要正整数）`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new CliUsageError(`无效的 ${label}: ${raw}（需要正整数）`);
  }
  return value;
}

function parsePositiveScale(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  const num = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(num) || num <= 0) {
    throw new CliUsageError(`无效的 --scale: ${String(value)}（需要正数）`);
  }
  return num;
}

/** Pure request builder for `resize <width> <height> [--scale n] [--mobile]`. */
export function buildResizeRequest(
  parsed: ParsedArgs,
  defaults: RequestBuildDefaults = {},
): Request {
  const widthRaw = parsed.args[0];
  const heightRaw = parsed.args[1];
  if (widthRaw === undefined || heightRaw === undefined) {
    throw new CliUsageError(USAGE);
  }
  const width = parsePositiveIntArg(widthRaw, "width");
  const height = parsePositiveIntArg(heightRaw, "height");
  const scale = parsePositiveScale(parsed.flags.scale);
  const tabId = resolveTabId(parsed, defaults);

  return {
    method: "resize",
    width,
    height,
    ...(scale !== undefined ? { deviceScaleFactor: scale } : {}),
    ...(parsed.flags.mobile !== undefined
      ? { mobile: parsed.flags.mobile }
      : {}),
    ...(tabId !== undefined ? { tabId } : {}),
  };
}

export async function resizeCommand(
  widthRaw: string,
  heightRaw: string,
  options: ResizeOptions = {},
): Promise<void> {
  const request = buildResizeRequest(
    createParsedArgs("resize", [widthRaw, heightRaw], {
      scale: options.scale,
      mobile: options.mobile,
    }),
    { defaultTabId: options.tabId },
  );

  const send =
    options.send ??
    ((request: Request, sendOptions?: SendCommandOptions) =>
      sendCommand(request, { ...sendOptions, ensure: options.ensure }));
  const response: Response = await send(request);
  const result = unwrapCommandResponse(response, "resize failed");

  if (options.json) {
    emitJsonResponse(response, { pretty: true });
    return;
  }

  const vp = result.viewport;
  const w = vp?.width ?? request.width;
  const h = vp?.height ?? request.height;
  const scale = vp?.deviceScaleFactor ?? request.deviceScaleFactor ?? 1;
  const mobile = vp?.mobile ?? request.mobile ?? false;
  const extras: string[] = [];
  if (scale !== 1) extras.push(`scale=${scale}`);
  if (mobile) extras.push("mobile");
  const suffix = extras.length > 0 ? ` (${extras.join(", ")})` : "";
  console.log(`已调整视口: ${w}x${h}${suffix}`);
  printResultWarning(response);
}
