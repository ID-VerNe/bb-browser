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
import { resolveWaitTimeout, waitForCommandReadiness, type CommandSender } from "../wait-for.js";

export interface GotoOptions {
  json?: boolean;
  tabId?: string | number;
  /** Boolean JS expression polled after navigation starts. */
  waitFor?: string;
  /** Wait until the tab has no in-flight network requests for a short window. */
  waitNetworkIdle?: boolean;
  timeoutMs?: number;
  /** Test seams — production uses the real daemon client and discovery. */
  send?: CommandSender;
  ensure?: () => Promise<void>;
}

export async function gotoCommand(
  url: string,
  options: GotoOptions = {}
): Promise<void> {
  if (!url) {
    throw new Error("Missing URL parameter");
  }

  const timeoutMs = resolveWaitTimeout(options.timeoutMs);
  const ensure = options.ensure ?? ensureDaemonRunning;
  await ensure();

  const request: Request = {
    method: "goto",
    url,
    tabId: options.tabId,
  };

  const send = options.send ?? sendCommand;
  const response: Response = await send(request);

  if (response.result && (options.waitFor || options.waitNetworkIdle)) {
    await waitForCommandReadiness({
      tabId: response.result.tab ?? options.tabId,
      timeoutMs,
      send,
      waitFor: options.waitFor,
      waitNetworkIdle: options.waitNetworkIdle,
      retryTransientErrors: true,
    });
  }

  if (options.json) {
    console.log(JSON.stringify(response, null, 2));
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
