/**
 * type 命令 - 在元素中逐字符输入文本（不清空原有内容）
 * 用法：bb-browser type <ref> <text>
 */

import type { Request, Response } from "@bb-browser/shared";
import { sendCommand } from "../client.js";
import { ensureDaemonRunning } from "../daemon-manager.js";
import { applyTargetToRequest, printTargetWarning } from "../target-args.js";

export interface TypeOptions {
  json?: boolean;
  tabId?: string | number;
  nth?: number;
  send?: (request: Request) => Promise<Response>;
  ensure?: () => Promise<void>;
}

export async function typeCommand(
  target: string,
  text: string,
  options: TypeOptions = {}
): Promise<void> {
  if (!target) throw new Error("缺少 ref 或 selector 参数");
  if (text === undefined || text === null) throw new Error("缺少 text 参数");

  const request: Request = {
    method: "type",
    text,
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
      console.log(`已输入内容: "${text}"`);
    } else {
      console.error(`错误: ${response.error?.message}`);
      process.exit(1);
    }
  }
}
