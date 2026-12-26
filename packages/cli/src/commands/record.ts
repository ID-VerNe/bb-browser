/**
 * record 命令 - 录制标签页屏幕视频（CDP Page.startScreencast + ffmpeg）
 * 用法：
 *   bb-browser record start [path] [--cursor] --tab <tabId>
 *   bb-browser record stop [--tab <tabId>]
 *   bb-browser record status [--tab <tabId>]
 */

import path from "node:path";
import type { Request, Response } from "@bb-browser/shared";
import { sendCommand } from "../client.js";
import { emitJsonResponse } from "../json-output.js";
import { unwrapCommandResponse } from "../cli-errors.js";

export interface RecordOptions {
  json?: boolean;
  tabId?: string | number;
  cursor?: boolean;
  fps?: number;
  maxWidth?: number;
  maxHeight?: number;
  /** Test seam — production uses the real daemon client. */
  send?: (request: Request) => Promise<Response>;
}

export async function recordCommand(
  subCommand: "start" | "stop" | "status",
  outputPath?: string,
  options: RecordOptions = {},
): Promise<void> {
  const request: Request = {
    method: "record",
    action: subCommand,
    tabId: options.tabId,
    ...(subCommand === "start" && outputPath
      ? { path: path.resolve(process.cwd(), outputPath) }
      : {}),
    ...(subCommand === "start" && options.cursor ? { cursor: true } : {}),
    ...(subCommand === "start" && options.fps !== undefined ? { fps: options.fps } : {}),
    ...(subCommand === "start" && options.maxWidth !== undefined ? { maxWidth: options.maxWidth } : {}),
    ...(subCommand === "start" && options.maxHeight !== undefined ? { maxHeight: options.maxHeight } : {}),
  };

  const send = options.send ?? sendCommand;
  const response = await send(request);
  const data = unwrapCommandResponse(response, "Record command failed");

  if (options.json) {
    emitJsonResponse(response);
    return;
  }

  const status = data.recordStatus;
  switch (subCommand) {
    case "start": {
      console.log(`Recording started: ${status?.path ?? outputPath ?? "(default)"}`);
      if (status?.tab) {
        console.log(`Tab: ${status.tab}${status.cursor ? " (cursor overlay enabled)" : ""}`);
      }
      break;
    }
    case "stop": {
      const durationSec = status?.durationMs !== undefined ? `${(status.durationMs / 1000).toFixed(1)}s` : "?";
      console.log(
        `Recording stopped: ${status?.path ?? "(unknown)"} (${status?.frames ?? 0} frames, ${durationSec})`,
      );
      break;
    }
    case "status": {
      if (status?.recording) {
        const durationSec = status.durationMs !== undefined ? `${(status.durationMs / 1000).toFixed(1)}s` : "?";
        console.log(
          `Recording (${status.frames ?? 0} frames, ${durationSec}) -> ${status.path ?? "(unknown)"}`,
        );
      } else {
        console.log("Not recording");
      }
      break;
    }
  }
}
