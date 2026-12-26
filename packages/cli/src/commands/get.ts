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
import { unwrapCommandResponse } from "../cli-errors.js";
import { printResultWarning } from "../result-warning.js";
import { ensureDaemonRunning } from "../daemon-manager.js";
import { emitJsonResponse } from "../json-output.js";

export interface GetOptions {
  json?: boolean;
  tabId?: string | number;
  selector?: string;
  /** Test seams — production uses the real daemon client and discovery. */
  send?: (request: Request) => Promise<Response>;
  ensure?: () => Promise<void>;
}

/** 支持的 get 属性类型（内置属性或任意 HTML 属性名） */
export type GetAttribute = "text" | "url" | "title" | "value" | "html" | "count" | "box" | (string & {});

function parseRef(ref: string): string {
  return ref.startsWith("@") ? ref.slice(1) : ref;
}

function isLikelyRef(target: string): boolean {
  return target.startsWith("@") || /^\d+$/.test(target);
}

export async function getCommand(
  attribute: GetAttribute,
  ref: string | undefined,
  options: GetOptions = {}
): Promise<void> {
  if ((attribute === "text" || attribute === "value" || attribute === "html") && !ref) {
    throw new Error(`get ${attribute} 需要 ref 参数，如: get ${attribute} @5`);
  }
  if (attribute === "count") {
    const selector = options.selector ?? ref;
    if (!selector) {
      throw new Error("get count 需要 selector 参数，如: get count \".item\"");
    }
    const ensure = options.ensure ?? ensureDaemonRunning;
    await ensure();

    const request: Request = {
      method: "get",
      attribute: "count",
      selector,
      tabId: options.tabId,
    };

    const send = options.send ?? sendCommand;
    const response: Response = await send(request);
    const result = unwrapCommandResponse(response, "get failed");

    if (options.json) {
      emitJsonResponse(response, { pretty: true });
    } else {
      console.log(String(result.count ?? 0));
      printResultWarning(response);
    }
    return;
  }

  if (attribute === "box") {
    const target = ref ?? options.selector;
    if (!target) {
      throw new Error("get box 需要 ref 或 selector 参数，如: get box @5 或 get box \"#submit\"");
    }
    const ensure = options.ensure ?? ensureDaemonRunning;
    await ensure();

    const useSelector = options.selector !== undefined && ref === undefined
      ? true
      : !isLikelyRef(target);
    const request: Request = {
      method: "get",
      attribute: "box",
      ...(useSelector ? { selector: target } : { ref: parseRef(target) }),
      tabId: options.tabId,
    };

    const send = options.send ?? sendCommand;
    const response: Response = await send(request);
    const result = unwrapCommandResponse(response, "get failed");

    if (options.json) {
      emitJsonResponse(response, { pretty: true });
    } else {
      const box = result.box;
      if (box) {
        console.log(`x=${box.x} y=${box.y} width=${box.width} height=${box.height}`);
      } else {
        console.log("");
      }
      printResultWarning(response);
    }
    return;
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
  const result = unwrapCommandResponse(response, "get failed");

  if (options.json) {
    emitJsonResponse(response, { pretty: true });
  } else {
    const value = result.value ?? "";
    console.log(value);
    printResultWarning(response);
  }
}
