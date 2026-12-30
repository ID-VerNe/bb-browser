/**
 * dialog 命令 - 处理浏览器对话框
 */

import type { Request, Response } from "@bb-browser/shared";
import { sendCommand, type SendCommandOptions } from "../client.js";
import { CliUsageError, unwrapCommandResponse } from "../cli-errors.js";
import { emitJsonResponse } from "../json-output.js";
import type { ParsedArgs } from "../parse-args.js";
import {
  createParsedArgs,
  resolveTabId,
  type RequestBuildDefaults,
} from "../request-builder-utils.js";

export interface DialogOptions {
  json?: boolean;
  tabId?: string | number;
  /** Test seams — production uses the real daemon client and discovery. */
  send?: (request: Request) => Promise<Response>;
  ensure?: () => Promise<void>;
}

export type DialogSubCommand = "accept" | "dismiss" | "status" | "disarm";

const VALID_DIALOG_SUBCOMMANDS = new Set<DialogSubCommand>([
  "accept",
  "dismiss",
  "status",
  "disarm",
]);

/** Pure request builder for `dialog <accept|dismiss|status|disarm> [text]`. */
export function buildDialogRequest(
  parsed: ParsedArgs,
  defaults: RequestBuildDefaults = {},
): Request {
  const subCommand = parsed.args[0];
  if (!subCommand || !VALID_DIALOG_SUBCOMMANDS.has(subCommand as DialogSubCommand)) {
    throw new CliUsageError(
      "请使用 'dialog accept [text]'、'dialog dismiss'、'dialog status' 或 'dialog disarm'",
    );
  }
  const promptText = subCommand === "accept" ? parsed.args[1] : undefined;
  const tabId = resolveTabId(parsed, defaults);
  return {
    method: "dialog",
    dialogResponse: subCommand as DialogSubCommand,
    ...(promptText !== undefined ? { promptText } : {}),
    ...(tabId !== undefined ? { tabId } : {}),
  };
}

export async function dialogCommand(
  subCommand: string,
  promptText?: string,
  options: DialogOptions = {}
): Promise<void> {
  const args = promptText !== undefined ? [subCommand, promptText] : [subCommand];
  const request = buildDialogRequest(createParsedArgs("dialog", args), {
    defaultTabId: options.tabId,
  });

  const send =
    options.send ??
    ((request: Request, sendOptions?: SendCommandOptions) =>
      sendCommand(request, { ...sendOptions, ensure: options.ensure }));
  const response: Response = await send(request);
  const result = unwrapCommandResponse(response, "dialog failed", { json: options.json });

  if (options.json) {
    emitJsonResponse(response, { pretty: true });
  } else if (subCommand === "status") {
    const info = result.dialogInfo;
    const pending = info?.pendingDialog;
    const handler = info?.dialogHandler;
    const autoDialog = info?.autoDialog ?? true;
    console.log(
      pending
        ? `待处理对话框: ${pending.type} (${JSON.stringify(pending.message)})`
        : "待处理对话框: 无",
    );
    if (handler) {
      const actionLabel = handler.accept ? "accept" : "dismiss";
      const promptLabel =
        handler.promptText !== undefined ? ` (promptText: ${JSON.stringify(handler.promptText)})` : "";
      console.log(`已装配处理器: ${actionLabel}${promptLabel}`);
    } else {
      console.log("已装配处理器: 无");
    }
    console.log(`自动接受安全对话框 (alert/beforeunload): ${autoDialog ? "已启用" : "已禁用"}`);
  } else if (subCommand === "disarm") {
    if (result.dialogInfo?.wasArmed) {
      console.log("已解除对话框处理器");
    } else {
      console.log("当前没有已装配的对话框处理器");
    }
  } else {
    const dialogInfo = result.dialogInfo;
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
  }
}
