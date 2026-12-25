/**
 * close 命令 - 关闭标签页
 * 用法：bb-browser close --tab <tabId>
 */

import type { Request, Response } from "@bb-browser/shared";
import { sendCommand } from "../client.js";
import { ensureDaemonRunning } from "../daemon-manager.js";
import { emitJsonResponse } from "../json-output.js";

export interface CloseOptions {
  json?: boolean;
  tabId?: string | number;
  /** Test seams — production uses the real daemon client and discovery. */
  send?: (request: Request) => Promise<Response>;
  ensure?: () => Promise<void>;
}

export async function closeCommand(options: CloseOptions = {}): Promise<void> {
  const ensure = options.ensure ?? ensureDaemonRunning;
  await ensure();

  const request: Request = {
    method: "close",
    tabId: options.tabId,
  };

  const send = options.send ?? sendCommand;
  const response: Response = await send(request);

  if (options.json) {
    emitJsonResponse(response, { pretty: true });
  } else {
    if (response.result) {
      const title = response.result?.title ?? "";
      if (title) {
        console.log(`已关闭: "${title}"`);
      } else {
        console.log("已关闭标签页");
      }
    } else {
      console.error(`错误: ${response.error?.message}`);
      process.exit(1);
    }
  }
}
