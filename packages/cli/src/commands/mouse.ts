/**
 * mouse 命令 - 底层鼠标指针操作
 * 用法：
 *   bb-browser mouse move <x> <y> --tab <tabId>
 *   bb-browser mouse down [button] --tab <tabId>
 *   bb-browser mouse up [button] --tab <tabId>
 *   bb-browser mouse wheel <deltaY> [deltaX] --tab <tabId>
 */

import type { MouseButton, Request, Response } from "@bb-browser/shared";
import { sendCommand } from "../client.js";
import { ensureDaemonRunning } from "../daemon-manager.js";
import { CliUsageError } from "../cli-errors.js";

export interface MouseOptions {
  json?: boolean;
  tabId?: string | number;
  button?: string;
}

const VALID_BUTTONS = new Set<MouseButton>(["left", "middle", "right"]);

function parseFiniteArg(raw: string | undefined, label: string, usage: string): number {
  if (raw === undefined || raw.trim() === "") {
    throw new CliUsageError(`错误：缺少 ${label} 参数`, usage);
  }
  const value = Number(raw);
  if (!Number.isFinite(value)) {
    throw new CliUsageError(`错误：无效的 ${label} 数值 "${raw}"`, usage);
  }
  return value;
}

function parseButtonArg(raw: string | undefined): MouseButton {
  if (raw === undefined) return "left";
  if (!VALID_BUTTONS.has(raw as MouseButton)) {
    throw new CliUsageError(
      `错误：无效的鼠标按键 "${raw}"`,
      "支持的按键：left, middle, right",
    );
  }
  return raw as MouseButton;
}

export async function mouseCommand(
  action: string | undefined,
  args: string[],
  options: MouseOptions = {},
): Promise<void> {
  const usage = "用法：bb-browser mouse <move <x> <y> | down [button] | up [button] | wheel <deltaY> [deltaX]> --tab <tabId>";
  if (!action) {
    throw new CliUsageError("错误：缺少 mouse 子命令", usage);
  }

  let request: Request;
  let summary: string;

  switch (action) {
    case "move": {
      const moveUsage = "用法：bb-browser mouse move <x> <y> --tab <tabId>";
      const x = parseFiniteArg(args[0], "x", moveUsage);
      const y = parseFiniteArg(args[1], "y", moveUsage);
      request = { method: "mouse", action: "move", x, y, tabId: options.tabId };
      summary = `已移动鼠标到 (${x}, ${y})`;
      break;
    }

    case "down":
    case "up": {
      const button = parseButtonArg(options.button ?? args[0]);
      request = { method: "mouse", action, button, tabId: options.tabId };
      summary = action === "down" ? `已按下鼠标 (${button})` : `已释放鼠标 (${button})`;
      break;
    }

    case "wheel": {
      const wheelUsage = "用法：bb-browser mouse wheel <deltaY> [deltaX] --tab <tabId>";
      const deltaY = parseFiniteArg(args[0], "deltaY", wheelUsage);
      const deltaX = args[1] !== undefined ? parseFiniteArg(args[1], "deltaX", wheelUsage) : 0;
      request = { method: "mouse", action: "wheel", deltaX, deltaY, tabId: options.tabId };
      summary = `已滚轮滚动 (deltaX=${deltaX}, deltaY=${deltaY})`;
      break;
    }

    default:
      throw new CliUsageError(`错误：未知的 mouse 子命令 "${action}"`, usage);
  }

  await ensureDaemonRunning();

  const response: Response = await sendCommand(request);

  if (options.json) {
    console.log(JSON.stringify(response, null, 2));
  } else {
    if (response.result) {
      console.log(summary);
    } else {
      console.error(`错误: ${response.error?.message}`);
      process.exit(1);
    }
  }
}
