/**
 * frame 命令 - 切换到 iframe 或返回主 frame
 */

import type { FrameListEntry, Request } from "@bb-browser/shared";
import { CliUsageError } from "../cli-errors.js";
import { executeDaemonCommand, type DaemonCommandOptions } from "../daemon-command.js";
import type { ParsedArgs } from "../parse-args.js";
import {
  createParsedArgs,
  resolveTabId,
  type RequestBuildDefaults,
} from "../request-builder-utils.js";

export type FrameOptions = DaemonCommandOptions;

/** Pure request builder for `frame <list|main|target>` shared by standalone CLI and batch. */
export function buildFrameRequest(
  parsed: ParsedArgs,
  defaults: RequestBuildDefaults = {},
): Request {
  const selectorOrSub = parsed.args[0];
  if (!selectorOrSub) {
    throw new CliUsageError(
      "缺少 selector 参数",
      "用法：bb-browser frame <list|main|target> --tab <tabId>",
    );
  }
  const tabId = resolveTabId(parsed, defaults);
  if (selectorOrSub === "list") {
    return {
      method: "frame_list",
      ...(tabId !== undefined ? { tabId } : {}),
    };
  }
  if (selectorOrSub === "main") {
    return {
      method: "frame_main",
      ...(tabId !== undefined ? { tabId } : {}),
    };
  }
  return {
    method: "frame",
    selector: selectorOrSub,
    ...(tabId !== undefined ? { tabId } : {}),
  };
}

export async function frameCommand(selector: string, options: FrameOptions = {}): Promise<void> {
  if (!selector) throw new CliUsageError("缺少 selector 参数");
  const request = buildFrameRequest(createParsedArgs("frame", [selector]), {
    defaultTabId: options.tabId,
  });

  const { result, handledJson } = await executeDaemonCommand(request, options, {
    fallbackError: "frame failed",
    jsonMode: "pretty",
  });
  if (handledJson) return;

  const frameInfo = result.frameInfo;
  const originTag = frameInfo?.origin ? ` [${frameInfo.origin}]` : "";
  if (frameInfo?.url) {
    console.log(`已切换到 frame: ${selector} (${frameInfo.url})${originTag}`);
  } else {
    console.log(`已切换到 frame: ${selector}${originTag}`);
  }
}

export async function frameMainCommand(options: FrameOptions = {}): Promise<void> {
  const request = buildFrameRequest(createParsedArgs("frame", ["main"]), {
    defaultTabId: options.tabId,
  });

  const { handledJson } = await executeDaemonCommand(request, options, {
    fallbackError: "frame main failed",
    jsonMode: "pretty",
  });
  if (!handledJson) {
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
  const request = buildFrameRequest(createParsedArgs("frame", ["list"]), {
    defaultTabId: options.tabId,
  });

  const { result, handledJson } = await executeDaemonCommand(request, options, {
    fallbackError: "frame list failed",
    jsonMode: "pretty",
  });
  if (handledJson) return;

  const frames = result.frames ?? [];
  if (frames.length === 0) {
    console.log("未找到 frame");
    return;
  }
  for (const frame of frames) {
    console.log(formatFrameLine(frame));
  }
}
