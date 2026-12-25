/**
 * get 命令 - 获取页面或元素信息
 * 用法：
 *   bb-browser get text <ref>   获取元素文本
 *   bb-browser get url          获取当前页面 URL
 *   bb-browser get title        获取页面标题
 *   bb-browser get value <ref>  获取元素 value
 *   bb-browser get html <ref>   获取元素 HTML
 */

import type { Request, Response } from "@bb-browser/shared";
import { sendCommand } from "../client.js";
import { printResultWarning } from "../result-warning.js";
import { ensureDaemonRunning } from "../daemon-manager.js";
import { applyTargetToRequest, validateNthOption } from "../target-args.js";

export interface GetOptions {
  json?: boolean;
  tabId?: string | number;
  nth?: number;
  send?: (request: Request) => Promise<Response>;
  ensure?: () => Promise<void>;
}

/** 支持的 get 属性类型 */
export type GetAttribute = "text" | "url" | "title" | "value" | "html";

export async function getCommand(
  attribute: GetAttribute,
  target: string | undefined,
  options: GetOptions = {}
): Promise<void> {
  if ((attribute === "text" || attribute === "value" || attribute === "html") && !target) {
    throw new Error(`get ${attribute} 需要 ref 或 selector 参数，如: get ${attribute} @5 或 get ${attribute} "h1.title"`);
  }

  const request: Request = {
    method: "get",
    attribute,
    tabId: options.tabId,
  };
  if (target) {
    applyTargetToRequest(request, target, options.nth);
  } else if (options.nth !== undefined) {
    validateNthOption(options.nth, false);
    throw new Error("--nth 需要配合 CSS 选择器使用");
  }

  await (options.ensure ?? ensureDaemonRunning)();

  const response: Response = await (options.send ?? sendCommand)(request);

  if (options.json) {
    console.log(JSON.stringify(response, null, 2));
    if (!response.result && response.error) process.exitCode = 1;
  } else {
    if (response.result) {
      const value = response.result?.value ?? "";
      console.log(value);
      printResultWarning(response);
    } else {
      console.error(`错误: ${response.error?.message}`);
      process.exit(1);
    }
  }
}
