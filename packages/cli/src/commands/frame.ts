/**
 * frame 命令 - 切换到 iframe 或返回主 frame
 */

import type { FrameListEntry, Request, Response } from "@bb-browser/shared";
import { sendCommand } from "../client.js";
import { unwrapCommandResponse } from "../cli-errors.js";
import { ensureDaemonRunning } from "../daemon-manager.js";
import { emitJsonResponse } from "../json-output.js";

export interface FrameOptions {
  json?: boolean;
  tabId?: string | number;
  /** Test seams — production uses the real daemon client and discovery. */
  send?: (request: Request) => Promise<Response>;
  ensure?: () => Promise<void>;
}

export async function frameCommand(selector: string, options: FrameOptions = {}): Promise<void> {
  if (!selector) throw new Error("缺少 selector 参数");
  const ensure = options.ensure ?? ensureDaemonRunning;
  await ensure();

  const request: Request = { method: "frame", selector, tabId: options.tabId };
  const send = options.send ?? sendCommand;
  const response: Response = await send(request);
  const result = unwrapCommandResponse(response, "frame failed");

  if (options.json) {
    emitJsonResponse(response, { pretty: true });
  } else {
    const frameInfo = result.frameInfo;
    const originTag = frameInfo?.origin ? ` [${frameInfo.origin}]` : "";
    if (frameInfo?.url) {
      console.log(`已切换到 frame: ${selector} (${frameInfo.url})${originTag}`);
    } else {
      console.log(`已切换到 frame: ${selector}${originTag}`);
    }
  }
}

export async function frameMainCommand(options: FrameOptions = {}): Promise<void> {
  const ensure = options.ensure ?? ensureDaemonRunning;
  await ensure();

  const request: Request = { method: "frame_main", tabId: options.tabId };
  const send = options.send ?? sendCommand;
  const response: Response = await send(request);
  unwrapCommandResponse(response, "frame main failed");

  if (options.json) {
    emitJsonResponse(response, { pretty: true });
  } else {
    console.log("已返回主 frame");
  }
}

function formatFrameLine(frame: FrameListEntry): string {
  const indent = "  ".repeat(Math.max(0, frame.depth));
  const activeMark = frame.isActive ? "* " : "  ";
  const roleTag = frame.isMain ? "main" : frame.origin;
  const namePart = frame.name ? ` name=${JSON.stringify(frame.name)}` : "";
  const urlPart = frame.url || "about:blank";
  return `${indent}${activeMark}[${roleTag}] ${frame.frameId}${namePart} ${urlPart}`;
}

export async function frameListCommand(options: FrameOptions = {}): Promise<void> {
  const ensure = options.ensure ?? ensureDaemonRunning;
  await ensure();

  const request: Request = { method: "frame_list", tabId: options.tabId };
  const send = options.send ?? sendCommand;
  const response: Response = await send(request);
  const result = unwrapCommandResponse(response, "frame list failed");

  if (options.json) {
    emitJsonResponse(response, { pretty: true });
  } else {
    const frames = result.frames ?? [];
    if (frames.length === 0) {
      console.log("未找到 frame");
      return;
    }
    for (const frame of frames) {
      console.log(formatFrameLine(frame));
    }
  }
}
