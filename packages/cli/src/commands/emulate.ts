/**
 * emulate 命令 - 模拟设备、移动端触控与 CSS 媒体特性
 * 用法：bb-browser emulate [--device <name>] [--color-scheme <...>]
 *                          [--reduced-motion <...>] [--media <screen|print>]
 *                          [--mobile] [--scale <n>] [--reset] --tab <tabId>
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

export interface EmulateOptions {
  json?: boolean;
  tabId?: string | number;
  device?: string;
  colorScheme?: string;
  reducedMotion?: string;
  media?: string;
  mobile?: boolean;
  scale?: number;
  reset?: boolean;
  /** Test seams. */
  send?: (request: Request) => Promise<Response>;
  ensure?: () => Promise<void>;
}

const VALID_COLOR_SCHEMES: readonly string[] = ["light", "dark", "no-preference"];
const VALID_REDUCED_MOTIONS: readonly string[] = ["reduce", "no-preference"];
const VALID_MEDIA_TYPES: readonly string[] = ["screen", "print"];

function parsePositiveScale(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  const num = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(num) || num <= 0) {
    throw new CliUsageError(`无效的 --scale: ${String(value)}（需要正数）`);
  }
  return num;
}

/** Pure request builder for `emulate [...]` and `emulate --reset`. */
export function buildEmulateRequest(
  parsed: ParsedArgs,
  defaults: RequestBuildDefaults = {},
): Request {
  const f = parsed.flags;
  const scale = parsePositiveScale(f.scale);

  const hasOverrides =
    f.device !== undefined ||
    f.colorScheme !== undefined ||
    f.reducedMotion !== undefined ||
    f.media !== undefined ||
    f.mobile !== undefined ||
    scale !== undefined;

  if (f.reset === true) {
    if (hasOverrides) {
      throw new CliUsageError("--reset 不能与其他 emulate 选项同时使用");
    }
  } else if (!hasOverrides) {
    throw new CliUsageError(
      "缺少模拟选项：请指定 --device、--color-scheme、--reduced-motion、--media、--mobile、--scale 或 --reset",
    );
  }

  if (f.colorScheme !== undefined && !VALID_COLOR_SCHEMES.includes(f.colorScheme)) {
    throw new CliUsageError(
      `无效的 --color-scheme: ${f.colorScheme}，支持: ${VALID_COLOR_SCHEMES.join(", ")}`,
    );
  }
  if (
    f.reducedMotion !== undefined &&
    !VALID_REDUCED_MOTIONS.includes(f.reducedMotion)
  ) {
    throw new CliUsageError(
      `无效的 --reduced-motion: ${f.reducedMotion}，支持: ${VALID_REDUCED_MOTIONS.join(", ")}`,
    );
  }
  if (f.media !== undefined && !VALID_MEDIA_TYPES.includes(f.media)) {
    throw new CliUsageError(
      `无效的 --media: ${f.media}，支持: ${VALID_MEDIA_TYPES.join(", ")}`,
    );
  }
  if (f.device !== undefined && f.device.trim() === "") {
    throw new CliUsageError("无效的 --device: 设备名称不能为空");
  }

  const tabId = resolveTabId(parsed, defaults);

  return {
    method: "emulate",
    ...(f.device !== undefined ? { device: f.device } : {}),
    ...(f.colorScheme !== undefined ? { colorScheme: f.colorScheme } : {}),
    ...(f.reducedMotion !== undefined ? { reducedMotion: f.reducedMotion } : {}),
    ...(f.media !== undefined ? { media: f.media } : {}),
    ...(f.mobile !== undefined ? { mobile: f.mobile } : {}),
    ...(scale !== undefined ? { deviceScaleFactor: scale } : {}),
    ...(f.reset !== undefined ? { reset: f.reset } : {}),
    ...(tabId !== undefined ? { tabId } : {}),
  };
}

export async function emulateCommand(
  options: EmulateOptions = {},
): Promise<void> {
  const request = buildEmulateRequest(
    createParsedArgs("emulate", [], {
      device: options.device,
      colorScheme: options.colorScheme,
      reducedMotion: options.reducedMotion,
      media: options.media,
      mobile: options.mobile,
      scale: options.scale,
      reset: options.reset,
    }),
    { defaultTabId: options.tabId },
  );

  const send =
    options.send ??
    ((request: Request, sendOptions?: SendCommandOptions) =>
      sendCommand(request, { ...sendOptions, ensure: options.ensure }));
  const response: Response = await send(request);
  const result = unwrapCommandResponse(response, "emulate failed");

  if (options.json) {
    emitJsonResponse(response, { pretty: true });
    return;
  }

  const emu = result.emulation;
  if (emu?.reset) {
    console.log("已重置模拟设置");
    printResultWarning(response);
    return;
  }

  const parts: string[] = [];
  if (emu?.device) parts.push(`device=${emu.device}`);
  if (emu?.viewport) {
    parts.push(
      `viewport=${emu.viewport.width}x${emu.viewport.height}@${emu.viewport.deviceScaleFactor}x`,
    );
  }
  if (emu?.hasTouch !== undefined) parts.push(`touch=${emu.hasTouch}`);
  if (emu?.colorScheme) parts.push(`color-scheme=${emu.colorScheme}`);
  if (emu?.reducedMotion) parts.push(`reduced-motion=${emu.reducedMotion}`);
  if (emu?.media) parts.push(`media=${emu.media}`);
  console.log(
    `已应用模拟设置${parts.length > 0 ? `: ${parts.join(", ")}` : ""}`,
  );
  printResultWarning(response);
}
