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
import { unwrapCommandResponse } from "../cli-errors.js";
import { ensureDaemonRunning } from "../daemon-manager.js";
import { emitJsonResponse } from "../json-output.js";

export interface DownloadOptions {
  json?: boolean;
  tabId?: string | number;
  timeoutMs?: number;
  since?: string;
  /** Test seams — production uses the real daemon client and discovery. */
  send?: (request: Request, options?: SendCommandOptions) => Promise<Response>;
  ensure?: () => Promise<void>;
}

function isRef(target: string): boolean {
  return target.startsWith("@") || /^\d+$/.test(target);
}

function parseSince(raw?: string): Request["since"] {
  if (!raw) return undefined;
  const num = parseInt(raw, 10);
  return !isNaN(num) && String(num) === raw ? num : (raw as Request["since"]);
}

export async function downloadCommand(
  source: string,
  outputPath?: string,
  options: DownloadOptions = {}
): Promise<void> {
  if (!source) throw new Error("缺少图片 URL 或元素 ref");

  const ensure = options.ensure ?? ensureDaemonRunning;
  const send = options.send ?? sendCommand;
  const transportOptions: SendCommandOptions | undefined =
    options.timeoutMs !== undefined
      ? { timeoutMs: options.timeoutMs + 5_000 }
      : undefined;

  if (source === "list") {
    await ensure();
    const request: Request = {
      method: "download",
      action: "list",
      tabId: options.tabId,
      since: parseSince(options.since),
    };
    const response = await send(request);
    const result = unwrapCommandResponse(response, "download list failed");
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

  if (source === "wait") {
    if (!outputPath) throw new Error("缺少输出路径");
    const absolutePath = path.resolve(process.cwd(), outputPath);
    await ensure();
    const request: Request = {
      method: "download",
      action: "wait",
      tabId: options.tabId,
      path: absolutePath,
      since: parseSince(options.since),
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    };
    const response = transportOptions ? await send(request, transportOptions) : await send(request);
    const result = unwrapCommandResponse(response, "download wait failed");
    if (options.json) {
      emitJsonResponse(response, { pretty: true });
    } else {
      const info = result.downloadedFile;
      console.log(
        `已下载文件至: ${info?.path ?? absolutePath} (${info?.bytes ?? "?"} bytes${info?.suggestedFilename ? `, ${info.suggestedFilename}` : ""})`,
      );
    }
    return;
  }

  if (!outputPath) throw new Error("缺少输出路径");

  const absolutePath = path.resolve(process.cwd(), outputPath);
  await ensure();

  const request: Request = {
    method: "download",
    tabId: options.tabId,
    path: absolutePath,
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(isRef(source)
      ? { ref: source.startsWith("@") ? source.slice(1) : source }
      : { url: source }),
  };

  const response: Response = transportOptions
    ? await send(request, transportOptions)
    : await send(request);
  const result = unwrapCommandResponse(response, "download failed");

  if (options.json) {
    emitJsonResponse(response, { pretty: true });
  } else if (result.downloadedFile) {
    const info = result.downloadedFile;
    console.log(
      `已下载文件至: ${info.path} (${info.bytes} bytes${info.suggestedFilename ? `, ${info.suggestedFilename}` : ""})`,
    );
  } else {
    const info = result.downloadedImage;
    console.log(`已下载图片至: ${info?.path ?? absolutePath} (${info?.bytes ?? "?"} bytes)`);
  }
}
