/**
 * check/uncheck 命令 - 勾选/取消勾选复选框
 */

import type { Request, Response } from "@bb-browser/shared";
import { sendCommand } from "../client.js";
import { ensureDaemonRunning } from "../daemon-manager.js";
import { applyTargetToRequest, printTargetWarning } from "../target-args.js";

export interface CheckOptions {
  json?: boolean;
  tabId?: string | number;
  nth?: number;
  send?: (request: Request) => Promise<Response>;
  ensure?: () => Promise<void>;
}

export async function checkCommand(target: string, options: CheckOptions = {}): Promise<void> {
  if (!target) throw new Error("缺少 ref 或 selector 参数");
  const request: Request = { method: "check", tabId: options.tabId };
  applyTargetToRequest(request, target, options.nth);

  await (options.ensure ?? ensureDaemonRunning)();
  const response: Response = await (options.send ?? sendCommand)(request);

  if (options.json) {
    console.log(JSON.stringify(response, null, 2));
    // --json changes the output format only; a failed check must still be a
    // non-zero exit so scripts cannot mistake it for success.
    if (!response.result && response.error) process.exitCode = 1;
  } else {
    if (response.result) {
      printTargetWarning(response);
      console.log("已勾选");
    } else {
      console.error(`错误: ${response.error?.message}`);
      process.exit(1);
    }
  }
}

export async function uncheckCommand(target: string, options: CheckOptions = {}): Promise<void> {
  if (!target) throw new Error("缺少 ref 或 selector 参数");
  const request: Request = { method: "uncheck", tabId: options.tabId };
  applyTargetToRequest(request, target, options.nth);

  await (options.ensure ?? ensureDaemonRunning)();
  const response: Response = await (options.send ?? sendCommand)(request);

  if (options.json) {
    console.log(JSON.stringify(response, null, 2));
    if (!response.result && response.error) process.exitCode = 1;
  } else {
    if (response.result) {
      printTargetWarning(response);
      console.log("已取消勾选");
    } else {
      console.error(`错误: ${response.error?.message}`);
      process.exit(1);
    }
  }
}
