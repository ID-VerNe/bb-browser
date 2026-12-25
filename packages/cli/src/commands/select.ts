/**
 * select 命令 - 在下拉框中选择选项
 */

import type { Request, Response } from "@bb-browser/shared";
import { sendCommand } from "../client.js";
import { ensureDaemonRunning } from "../daemon-manager.js";
import { applyTargetToRequest, printTargetWarning } from "../target-args.js";

export interface SelectOptions {
  json?: boolean;
  tabId?: string | number;
  nth?: number;
  send?: (request: Request) => Promise<Response>;
  ensure?: () => Promise<void>;
}

export async function selectCommand(
  target: string,
  value: string,
  options: SelectOptions = {}
): Promise<void> {
  if (!target) throw new Error("缺少 ref 或 selector 参数");
  if (value === undefined || value === null) throw new Error("缺少 value 参数");

  const request: Request = {
    method: "select",
    value,
    tabId: options.tabId,
  };
  applyTargetToRequest(request, target, options.nth);

  await (options.ensure ?? ensureDaemonRunning)();

  const response: Response = await (options.send ?? sendCommand)(request);

  if (options.json) {
    console.log(JSON.stringify(response, null, 2));
    if (!response.result && response.error) process.exitCode = 1;
  } else {
    if (response.result) {
      printTargetWarning(response);
      console.log(`已选择: "${value}"`);
    } else {
      console.error(`错误: ${response.error?.message}`);
      process.exit(1);
    }
  }
}
