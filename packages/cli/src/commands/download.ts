/**
 * download 命令 - 下载页面图片或浏览器触发的下载文件到本地
 * 用法：
 *   bb-browser download <url|ref> <path> [--timeout <ms>] --tab <id>
 *   bb-browser download wait <path> [--timeout <ms>] [--since <seq>] --tab <id>
 *   bb-browser download list [--since <seq>] --tab <id>
 */

import path from "node:path";
import type { Request, Response } from "@bb-browser/shared";
import { sendCommand, type SendCommandOptions } from "../client.js";
import { CliUsageError, unwrapCommandResponse } from "../cli-errors.js";
import { emitJsonResponse } from "../json-output.js";
import type { ParsedArgs } from "../parse-args.js";
import { isRef, parseRef } from "../ref-utils.js";
import {
  createParsedArgs,
  parseSinceValue,
  resolveTabId,
  type RequestBuildDefaults,
} from "../request-builder-utils.js";
import { parseTimeoutMs } from "../timeout.js";

export interface DownloadOptions {
  json?: boolean;
  tabId?: string | number;
  timeoutMs?: number;
  since?: string;
  /** Test seams — production uses the real daemon client and discovery. */
  send?: (request: Request, options?: SendCommandOptions) => Promise<Response>;
  ensure?: () => Promise<void>;
}

/** Pure request builder for `download <list|wait|url|ref>` shared by standalone CLI and batch. */
export function buildDownloadRequest(
  parsed: ParsedArgs,
  defaults: RequestBuildDefaults = {},
): Request {
  const source = parsed.args[0];
  const outputPath = parsed.args[1];
  if (!source) {
    throw new CliUsageError(
      "缺少图片 URL 或元素 ref",
      "用法：bb-browser download <url|ref> <path> [--timeout <ms>] --tab <tabId>",
    );
  }

  const tabId = resolveTabId(parsed, defaults);
  const since = parseSinceValue(parsed.flags.since);
  const timeoutMs =
    parsed.flags.timeoutRaw !== undefined
      ? parseTimeoutMs(parsed.flags.timeoutRaw)
      : undefined;

  if (source === "list") {
    return {
      method: "download",
      action: "list",
      ...(since !== undefined ? { since } : {}),
      ...(tabId !== undefined ? { tabId } : {}),
    };
  }

  if (source === "wait") {
    if (!outputPath) {
      throw new CliUsageError(
        "缺少输出路径",
        "用法：bb-browser download wait <path> [--timeout <ms>] [--since <seq>] --tab <tabId>",
      );
    }
    return {
      method: "download",
      action: "wait",
      path: path.resolve(process.cwd(), outputPath),
      ...(since !== undefined ? { since } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      ...(tabId !== undefined ? { tabId } : {}),
    };
  }

  if (!outputPath) {
    throw new CliUsageError(
      "缺少输出路径",
      "用法：bb-browser download <url|ref> <path> [--timeout <ms>] --tab <tabId>",
    );
  }

  return {
    method: "download",
    ...(isRef(source) ? { ref: parseRef(source) } : { url: source }),
    path: path.resolve(process.cwd(), outputPath),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(tabId !== undefined ? { tabId } : {}),
  };
}

export async function downloadCommand(
  source: string,
  outputPath?: string,
  options: DownloadOptions = {}
): Promise<void> {
  const args = outputPath !== undefined ? [source, outputPath] : [source];
  const request = buildDownloadRequest(
    createParsedArgs("download", args, {
      since: options.since,
      timeoutRaw: options.timeoutMs !== undefined ? String(options.timeoutMs) : undefined,
    }),
    { defaultTabId: options.tabId },
  );

  const send =
    options.send ??
    ((request: Request, sendOptions?: SendCommandOptions) =>
      sendCommand(request, { ...sendOptions, ensure: options.ensure }));
  const transportOptions: SendCommandOptions | undefined =
    request.timeoutMs !== undefined
      ? { timeoutMs: request.timeoutMs + 5_000 }
      : undefined;

  if (request.action === "list") {
    const response = await send(request);
    const result = unwrapCommandResponse(response, "download list failed", { json: options.json });
    if (options.json) {
      emitJsonResponse(response, { pretty: true });
      return;
    }
    const items = result.downloads ?? [];
    if (items.length === 0) {
      console.log("没有下载记录");
    } else {
      console.log(`下载记录 (${items.length} 条):`);
      for (const item of items) {
        const sizeInfo = item.totalBytes > 0
          ? `${item.receivedBytes}/${item.totalBytes} bytes`
          : `${item.receivedBytes} bytes`;
        console.log(
          `  [${item.seq}] ${item.state}  ${item.suggestedFilename || item.guid} (${sizeInfo})  ${item.url}`,
        );
      }
    }
    return;
  }

  if (request.action === "wait") {
    const response = transportOptions ? await send(request, transportOptions) : await send(request);
    const result = unwrapCommandResponse(response, "download wait failed", { json: options.json });
    if (options.json) {
      emitJsonResponse(response, { pretty: true });
    } else {
      const info = result.downloadedFile;
      console.log(
        `已下载文件至: ${info?.path ?? request.path} (${info?.bytes ?? "?"} bytes${info?.suggestedFilename ? `, ${info.suggestedFilename}` : ""})`,
      );
    }
    return;
  }

  const response: Response = transportOptions
    ? await send(request, transportOptions)
    : await send(request);
  const result = unwrapCommandResponse(response, "download failed", { json: options.json });

  if (options.json) {
    emitJsonResponse(response, { pretty: true });
  } else if (result.downloadedFile) {
    const info = result.downloadedFile;
    console.log(
      `已下载文件至: ${info.path} (${info.bytes} bytes${info.suggestedFilename ? `, ${info.suggestedFilename}` : ""})`,
    );
  } else {
    const info = result.downloadedImage;
    console.log(`已下载图片至: ${info?.path ?? request.path} (${info?.bytes ?? "?"} bytes)`);
  }
}
