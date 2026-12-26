/**
 * clipboard 命令 - 读写浏览器剪贴板
 * 用法：
 *   bb-browser clipboard read --tab <tabId>
 *   bb-browser clipboard write <text> --tab <tabId>
 */

import type { Request, Response } from "@bb-browser/shared";
import { sendCommand } from "../client.js";
import { unwrapCommandResponse } from "../cli-errors.js";
import { printResultWarning } from "../result-warning.js";
import { ensureDaemonRunning } from "../daemon-manager.js";
import { emitJsonResponse } from "../json-output.js";

export type ClipboardAction = "read" | "write";

export interface ClipboardOptions {
  json?: boolean;
  tabId?: string | number;
  /** Test seams — production uses the real daemon client and discovery. */
  send?: (request: Request) => Promise<Response>;
  ensure?: () => Promise<void>;
}

export async function clipboardCommand(
  action: string,
  text?: string,
  options: ClipboardOptions = {},
): Promise<void> {
  if (action !== "read" && action !== "write") {
    throw new Error("请使用 'clipboard read' 或 'clipboard write <text>'");
  }
  if (action === "write" && text === undefined) {
    throw new Error("clipboard write 需要 <text> 参数，如: clipboard write \"Hello\"");
  }

  const ensure = options.ensure ?? ensureDaemonRunning;
  await ensure();

  const request: Request = {
    method: "clipboard",
    action,
    ...(action === "write" ? { text } : {}),
    tabId: options.tabId,
  };

  const send = options.send ?? sendCommand;
  const response: Response = await send(request);
  const result = unwrapCommandResponse(response, "clipboard failed");

  if (options.json) {
    emitJsonResponse(response, { pretty: true });
  } else if (action === "read") {
    console.log(result.value ?? "");
    printResultWarning(response);
  } else {
    console.log("已写入剪贴板");
    printResultWarning(response);
  }
}
