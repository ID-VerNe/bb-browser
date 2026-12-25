/**
 * state 命令 - 保存或恢复浏览器会话状态快照（Playwright storageState 兼容格式）
 *
 * 用法：
 *   bb-browser state save <path> [--tab <tabId>]
 *   bb-browser state load <path> [--tab <tabId>]
 */

import path from "node:path";
import type { Request, Response } from "@bb-browser/shared";
import { sendCommand } from "../client.js";
import { CliUsageError } from "../cli-errors.js";

export interface StateOptions {
  json?: boolean;
  tabId?: string | number;
}

export async function stateCommand(
  args: string[] = [],
  options: StateOptions = {},
): Promise<void> {
  const action = args[0]?.toLowerCase();
  if (action !== "save" && action !== "load") {
    throw new CliUsageError("用法：bb-browser state <save|load> <path> [--tab <tabId>]");
  }
  const rawPath = args[1];
  if (!rawPath) {
    throw new CliUsageError(`用法：bb-browser state ${action} <path> [--tab <tabId>]`);
  }

  const resolvedPath = path.resolve(process.cwd(), rawPath);

  const request: Request = {
    method: "state",
    action,
    path: resolvedPath,
    ...(options.tabId !== undefined ? { tabId: options.tabId } : {}),
  };

  const response: Response = await sendCommand(request);

  if (options.json) {
    console.log(JSON.stringify(response));
    if (response.error) {
      process.exitCode = 1;
    }
    return;
  }

  if (response.error) {
    throw new Error(response.error.message || `State ${action} failed`);
  }

  const state = response.result?.state;
  if (action === "save") {
    console.log(
      `Saved state to ${state?.path ?? resolvedPath} (${state?.cookieCount ?? 0} cookies, ${state?.originCount ?? 0} origins)`,
    );
    const warning =
      response.result?.warning ??
      "Snapshot contains live session credentials (cookies and localStorage). Do not commit or share this file.";
    console.error(`Warning: ${warning}`);
    return;
  }

  console.log(
    `Loaded state from ${state?.path ?? resolvedPath} (${state?.cookieCount ?? 0} cookies, ${state?.originCount ?? 0} origins, ${state?.storageEntriesRestored ?? 0} storage entries)`,
  );
}
