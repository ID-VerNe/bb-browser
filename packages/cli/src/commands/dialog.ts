/**
 * dialog 命令 - 处理浏览器对话框
 */

import type { Request, Response } from "@bb-browser/shared";
import { sendCommand } from "../client.js";
import { ensureDaemonRunning } from "../daemon-manager.js";
import { emitJsonResponse } from "../json-output.js";

export interface DialogOptions {
  json?: boolean;
  tabId?: string | number;
  /** Test seams — production uses the real daemon client and discovery. */
  send?: (request: Request) => Promise<Response>;
  ensure?: () => Promise<void>;
}

export async function dialogCommand(
  subCommand: string,
  promptText?: string,
  options: DialogOptions = {}
): Promise<void> {
  if (!subCommand || !["accept", "dismiss"].includes(subCommand)) {
    throw new Error("请使用 'dialog accept [text]' 或 'dialog dismiss'");
  }

  const ensure = options.ensure ?? ensureDaemonRunning;
  await ensure();

  const request: Request = {
    method: "dialog",
    dialogResponse: subCommand as "accept" | "dismiss",
    promptText: subCommand === "accept" ? promptText : undefined,
    tabId: options.tabId,
  };

  const send = options.send ?? sendCommand;
  const response: Response = await send(request);

  if (options.json) {
    emitJsonResponse(response, { pretty: true });
  } else {
    if (response.result) {
      const dialogInfo = response.result?.dialogInfo;
      if (!dialogInfo) {
        console.log("对话框已处理");
      } else if (dialogInfo.handled === true) {
        const action = subCommand === "accept" ? "已接受" : "已拒绝";
        console.log(`${action}对话框（${dialogInfo.type}）: "${dialogInfo.message}"`);
      } else {
        // armed：只是装上了处理器，对话框还没发生，不能说成"已接受"
        console.log(
          `已装配对话框处理器（${subCommand}），将在下一次对话框弹出时自动处理`
        );
      }
    } else {
      console.error(`错误: ${response.error?.message}`);
      process.exit(1);
    }
  }
}
