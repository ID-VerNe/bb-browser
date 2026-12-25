/**
 * emulate 命令 - 模拟设备、移动端触控与 CSS 媒体特性
 * 用法：bb-browser emulate [--device <name>] [--color-scheme <light|dark|no-preference>]
 *                          [--reduced-motion <reduce|no-preference>] [--media <screen|print>]
 *                          [--mobile] [--scale <n>] [--reset] --tab <tabId>
 */

import type { Request, Response } from "@bb-browser/shared";
import { sendCommand } from "../client.js";
import { ensureDaemonRunning } from "../daemon-manager.js";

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
}

const VALID_COLOR_SCHEMES = ["light", "dark", "no-preference"];
const VALID_REDUCED_MOTIONS = ["reduce", "no-preference"];
const VALID_MEDIA_TYPES = ["screen", "print"];

export async function emulateCommand(options: EmulateOptions = {}): Promise<void> {
  const hasOverrides =
    options.device !== undefined ||
    options.colorScheme !== undefined ||
    options.reducedMotion !== undefined ||
    options.media !== undefined ||
    options.mobile !== undefined ||
    options.scale !== undefined;

  if (options.reset) {
    if (hasOverrides) {
      throw new Error("--reset 不能与其他 emulate 选项同时使用");
    }
  } else if (!hasOverrides) {
    throw new Error(
      "缺少模拟选项：请指定 --device、--color-scheme、--reduced-motion、--media、--mobile、--scale 或 --reset",
    );
  }

  if (options.colorScheme !== undefined && !VALID_COLOR_SCHEMES.includes(options.colorScheme)) {
    throw new Error(
      `无效的 --color-scheme: ${options.colorScheme}，支持: ${VALID_COLOR_SCHEMES.join(", ")}`,
    );
  }

  if (options.reducedMotion !== undefined && !VALID_REDUCED_MOTIONS.includes(options.reducedMotion)) {
    throw new Error(
      `无效的 --reduced-motion: ${options.reducedMotion}，支持: ${VALID_REDUCED_MOTIONS.join(", ")}`,
    );
  }

  if (options.media !== undefined && !VALID_MEDIA_TYPES.includes(options.media)) {
    throw new Error(
      `无效的 --media: ${options.media}，支持: ${VALID_MEDIA_TYPES.join(", ")}`,
    );
  }

  if (options.scale !== undefined && (!Number.isFinite(options.scale) || options.scale <= 0)) {
    throw new Error(`无效的 --scale: ${options.scale}（需要正数）`);
  }

  await ensureDaemonRunning();

  const request: Request = {
    method: "emulate",
    ...(options.device !== undefined ? { device: options.device } : {}),
    ...(options.colorScheme !== undefined ? { colorScheme: options.colorScheme } : {}),
    ...(options.reducedMotion !== undefined ? { reducedMotion: options.reducedMotion } : {}),
    ...(options.media !== undefined ? { media: options.media } : {}),
    ...(options.mobile !== undefined ? { mobile: options.mobile } : {}),
    ...(options.scale !== undefined ? { deviceScaleFactor: options.scale } : {}),
    ...(options.reset !== undefined ? { reset: options.reset } : {}),
    tabId: options.tabId,
  };

  const response: Response = await sendCommand(request);

  if (options.json) {
    console.log(JSON.stringify(response, null, 2));
  } else if (response.result) {
    const emu = response.result.emulation;
    if (emu?.reset) {
      console.log("已重置模拟设置");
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
    console.log(`已应用模拟设置${parts.length > 0 ? `: ${parts.join(", ")}` : ""}`);
  } else {
    console.error(`错误: ${response.error?.message}`);
    process.exit(1);
  }
}
