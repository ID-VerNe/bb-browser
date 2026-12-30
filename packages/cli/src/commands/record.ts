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
import { CliUsageError, unwrapCommandResponse } from "../cli-errors.js";
import type { ParsedArgs } from "../parse-args.js";
import {
  createParsedArgs,
  resolveTabId,
  type RequestBuildDefaults,
} from "../request-builder-utils.js";

export type RecordSubCommand = "start" | "stop" | "status";

const VALID_RECORD_SUBCOMMANDS = new Set<RecordSubCommand>(["start", "stop", "status"]);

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

/** Pure request builder for `record <start|stop|status> [path] [--cursor]`. */
export function buildRecordRequest(
  parsed: ParsedArgs,
  defaults: RequestBuildDefaults = {},
): Request {
  const subCommand = parsed.args[0] as RecordSubCommand | undefined;
  if (!subCommand || !VALID_RECORD_SUBCOMMANDS.has(subCommand)) {
    throw new CliUsageError(
      "用法：bb-browser record <start|stop|status> [path] [--cursor] [--tab <tabId>]",
    );
  }

  const outputPath = subCommand === "start" ? parsed.args[1] : undefined;
  const tabId = resolveTabId(parsed, defaults);
  if (subCommand === "start" && defaults.mode !== "batch" && !tabId) {
    throw new CliUsageError(
      "错误：record start 需要指定 --tab <tabId>",
      "用法：bb-browser record start [path] [--cursor] --tab <tabId>",
    );
  }

  return {
    method: "record",
    action: subCommand,
    ...(tabId !== undefined ? { tabId } : {}),
    ...(outputPath ? { path: path.resolve(process.cwd(), outputPath) } : {}),
    ...(subCommand === "start" && parsed.flags.cursor ? { cursor: true } : {}),
  };
}

export async function recordCommand(
  subCommand: RecordSubCommand,
  outputPath?: string,
  options: RecordOptions = {},
): Promise<void> {
  const args = subCommand === "start" && outputPath !== undefined ? [subCommand, outputPath] : [subCommand];
  const baseRequest = buildRecordRequest(
    createParsedArgs("record", args, {
      cursor: options.cursor,
    }),
    { defaultTabId: options.tabId },
  );
  const request: Request = {
    ...baseRequest,
    ...(subCommand === "start" && options.fps !== undefined ? { fps: options.fps } : {}),
    ...(subCommand === "start" && options.maxWidth !== undefined ? { maxWidth: options.maxWidth } : {}),
    ...(subCommand === "start" && options.maxHeight !== undefined ? { maxHeight: options.maxHeight } : {}),
  };

  const send = options.send ?? sendCommand;
  const response = await send(request);
  const data = unwrapCommandResponse(response, "Record command failed", { json: options.json });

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
