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
import { emitJsonResponse } from "../json-output.js";

export interface GetOptions {
  json?: boolean;
  tabId?: string | number;
  /** Test seams — production uses the real daemon client and discovery. */
  send?: (request: Request) => Promise<Response>;
  ensure?: () => Promise<void>;
}

/** 支持的 get 属性类型 */
export type GetAttribute = "text" | "url" | "title" | "value" | "html";

function parseRef(ref: string): string {
  return ref.startsWith("@") ? ref.slice(1) : ref;
}

export async function getCommand(
  attribute: GetAttribute,
  ref: string | undefined,
  options: GetOptions = {}
): Promise<void> {
  if (attribute === "text" && !ref) {
    throw new Error("get text 需要 ref 参数，如: get text @5");
  }

  const ensure = options.ensure ?? ensureDaemonRunning;
  await ensure();

  const request: Request = {
    method: "get",
    attribute,
    ref: ref ? parseRef(ref) : undefined,
    tabId: options.tabId,
  };

  const send = options.send ?? sendCommand;
  const response: Response = await send(request);

  if (options.json) {
    emitJsonResponse(response, { pretty: true });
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
