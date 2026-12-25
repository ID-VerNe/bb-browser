/**
 * hover 命令 - 悬停在元素上
 * 用法：bb-browser hover <ref>
 */

import type { Request, Response } from "@bb-browser/shared";
import { sendCommand } from "../client.js";
import { ensureDaemonRunning } from "../daemon-manager.js";
import { applyTargetToRequest, printTargetWarning } from "../target-args.js";

export interface HoverOptions {
  json?: boolean;
  tabId?: string | number;
  nth?: number;
  send?: (request: Request) => Promise<Response>;
  ensure?: () => Promise<void>;
}

export async function hoverCommand(
  target: string,
  options: HoverOptions = {}
): Promise<void> {
  if (!target) {
    throw new Error("缺少 ref 或 selector 参数");
  }

  const request: Request = {
    method: "hover",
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
      const role = (response.result as Record<string, unknown>)?.role ?? "element";
      const name = (response.result as Record<string, unknown>)?.name;
      if (name) {
        console.log(`已悬停: ${role} "${name}"`);
      } else {
        console.log(`已悬停: ${role}`);
      }
    } else {
      console.error(`错误: ${response.error?.message}`);
      process.exit(1);
    }
  }
}
