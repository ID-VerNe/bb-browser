/**
 * goto 命令 - 在当前 tab 中导航到新 URL（保持 tab 上下文）
 *
 * 用法：
 *   bb-browser goto <url> --tab <tabId>
 */

import type { Request, Response } from "@bb-browser/shared";
import { sendCommand } from "../client.js";
import { printResultWarning } from "../result-warning.js";
import { ensureDaemonRunning } from "../daemon-manager.js";
import { emitJsonResponse } from "../json-output.js";

export interface GotoOptions {
  json?: boolean;
  tabId?: string | number;
  /** Test seams — production uses the real daemon client and discovery. */
  send?: (request: Request) => Promise<Response>;
  ensure?: () => Promise<void>;
}

export async function gotoCommand(
  url: string,
  options: GotoOptions = {}
): Promise<void> {
  if (!url) {
    throw new Error("Missing URL parameter");
  }

  const ensure = options.ensure ?? ensureDaemonRunning;
  await ensure();

  const request: Request = {
    method: "goto",
    url,
    tabId: options.tabId,
  };

  const send = options.send ?? sendCommand;
  const response: Response = await send(request);

  if (options.json) {
    emitJsonResponse(response, { pretty: true });
  } else {
    if (response.result) {
      console.log(`tab: ${response.result.tab}`);
      console.log(`url: ${response.result.url}`);
      printResultWarning(response);
    } else {
      console.error(`Error: ${response.error?.message}`);
      process.exit(1);
    }
  }
}
