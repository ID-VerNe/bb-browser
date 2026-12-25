/**
 * 导航命令 - back/forward/reload
 */

import type { Request, Response } from "@bb-browser/shared";
import { sendCommand } from "../client.js";
import { unwrapCommandResponse } from "../cli-errors.js";
import { ensureDaemonRunning } from "../daemon-manager.js";
import { emitJsonResponse } from "../json-output.js";

export interface NavOptions {
  json?: boolean;
  tabId?: string | number;
  /** Test seams — production uses the real daemon client and discovery. */
  send?: (request: Request) => Promise<Response>;
  ensure?: () => Promise<void>;
}

export async function backCommand(options: NavOptions = {}): Promise<void> {
  const ensure = options.ensure ?? ensureDaemonRunning;
  await ensure();

  const request: Request = {
    method: "back",
    tabId: options.tabId,
  };

  const send = options.send ?? sendCommand;
  const response: Response = await send(request);
  const result = unwrapCommandResponse(response, "back failed");

  if (options.json) {
    emitJsonResponse(response, { pretty: true });
  } else {
    const url = result.url ?? "";
    if (url) {
      console.log(`后退至: ${url}`);
    } else {
      console.log("已后退");
    }
  }
}

export async function forwardCommand(options: NavOptions = {}): Promise<void> {
  const ensure = options.ensure ?? ensureDaemonRunning;
  await ensure();

  const request: Request = {
    method: "forward",
    tabId: options.tabId,
  };

  const send = options.send ?? sendCommand;
  const response: Response = await send(request);
  const result = unwrapCommandResponse(response, "forward failed");

  if (options.json) {
    emitJsonResponse(response, { pretty: true });
  } else {
    const url = result.url ?? "";
    if (url) {
      console.log(`前进至: ${url}`);
    } else {
      console.log("已前进");
    }
  }
}

export async function reloadCommand(options: NavOptions = {}): Promise<void> {
  const ensure = options.ensure ?? ensureDaemonRunning;
  await ensure();

  const request: Request = {
    method: "reload",
    tabId: options.tabId,
  };

  const send = options.send ?? sendCommand;
  const response: Response = await send(request);
  const result = unwrapCommandResponse(response, "reload failed");

  if (options.json) {
    emitJsonResponse(response, { pretty: true });
  } else {
    const title = result.title ?? "";
    if (title) {
      console.log(`已刷新: "${title}"`);
    } else {
      console.log("已刷新页面");
    }
  }
}
