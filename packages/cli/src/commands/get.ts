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
import { sendCommand, type SendCommandOptions } from "../client.js";
import { CliUsageError, unwrapCommandResponse } from "../cli-errors.js";
import { printResultWarning } from "../result-warning.js";
import { emitJsonResponse } from "../json-output.js";
import type { ParsedArgs } from "../parse-args.js";
import { isRef, parseRef } from "../ref-utils.js";
import {
  createParsedArgs,
  resolveTabId,
  type RequestBuildDefaults,
} from "../request-builder-utils.js";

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

const BUILTIN_GET_ATTRIBUTES = new Set(["text", "url", "title", "value", "html"]);

/** Pure request builder for `get <text|url|title|value|html|attr|count|box> [args...]`. */
export function buildGetRequest(
  parsed: ParsedArgs,
  defaults: RequestBuildDefaults = {},
): Request {
  const subCommand = parsed.args[0];
  if (!subCommand) {
    throw new CliUsageError(
      "用法：bb-browser get <text|url|title|value|html|attr|count|box> [args...] --tab <tabId>",
    );
  }

  const tabId = resolveTabId(parsed, defaults);

  if (subCommand === "attr") {
    const attrName = parsed.args[1];
    const ref = parsed.args[2];
    if (!attrName || !ref) {
      throw new CliUsageError("用法：bb-browser get attr <name> <ref> --tab <tabId>");
    }
    return {
      method: "get",
      attribute: attrName,
      ref: parseRef(ref),
      ...(tabId !== undefined ? { tabId } : {}),
    };
  }

  if (subCommand === "count") {
    const selector = parsed.flags.selector ?? parsed.args[1];
    if (!selector) {
      throw new CliUsageError("get count 需要 selector 参数，如: get count \".item\"");
    }
    return {
      method: "get",
      attribute: "count",
      selector,
      ...(tabId !== undefined ? { tabId } : {}),
    };
  }

  if (subCommand === "box") {
    const refArg = parsed.args[1];
    const target = refArg ?? parsed.flags.selector;
    if (!target) {
      throw new CliUsageError("get box 需要 ref 或 selector 参数，如: get box @5 或 get box \"#submit\"");
    }
    const useSelector =
      parsed.flags.selector !== undefined && refArg === undefined
        ? true
        : !isRef(target);
    return {
      method: "get",
      attribute: "box",
      ...(useSelector ? { selector: target } : { ref: parseRef(target) }),
      ...(tabId !== undefined ? { tabId } : {}),
    };
  }

  if (!BUILTIN_GET_ATTRIBUTES.has(subCommand)) {
    throw new CliUsageError(
      `错误：未知属性 "${subCommand}"`,
      "支持的属性：text, url, title, value, html, attr, count, box",
    );
  }

  const ref = parsed.args[1];
  if ((subCommand === "text" || subCommand === "value" || subCommand === "html") && !ref) {
    throw new CliUsageError(`get ${subCommand} 需要 ref 参数，如: get ${subCommand} @5`);
  }

  return {
    method: "get",
    attribute: subCommand,
    ...(ref !== undefined ? { ref: parseRef(ref) } : {}),
    ...(tabId !== undefined ? { tabId } : {}),
  };
}

export async function getCommand(
  attribute: GetAttribute,
  ref: string | undefined,
  options: GetOptions = {}
): Promise<void> {
  const isCustomAttr =
    !BUILTIN_GET_ATTRIBUTES.has(attribute) && attribute !== "count" && attribute !== "box";
  const args = isCustomAttr
    ? ref !== undefined
      ? ["attr", attribute, ref]
      : ["attr", attribute]
    : ref !== undefined
      ? [attribute, ref]
      : [attribute];

  const request = buildGetRequest(
    createParsedArgs("get", args, { selector: options.selector }),
    { defaultTabId: options.tabId },
  );

  const send =
    options.send ??
    ((request: Request, sendOptions?: SendCommandOptions) =>
      sendCommand(request, { ...sendOptions, ensure: options.ensure }));
  const response: Response = await send(request);
  const result = unwrapCommandResponse(response, "get failed");

  if (options.json) {
    emitJsonResponse(response, { pretty: true });
    return;
  }

  if (request.attribute === "count") {
    console.log(String(result.count ?? 0));
    printResultWarning(response);
  } else if (request.attribute === "box") {
    const box = result.box;
    if (box) {
      console.log(`x=${box.x} y=${box.y} width=${box.width} height=${box.height}`);
    } else {
      console.log("");
    }
    printResultWarning(response);
  } else {
    const value = result.value ?? "";
    console.log(value);
    printResultWarning(response);
  }
}
