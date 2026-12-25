/**
 * download 命令 - 下载页面图片到本地
 * 用法：bb-browser download <url|ref> <path> --tab <id>
 */

import path from "node:path";
import type { Request, Response } from "@bb-browser/shared";
import { sendCommand } from "../client.js";
import { unwrapCommandResponse } from "../cli-errors.js";
import { ensureDaemonRunning } from "../daemon-manager.js";
import { emitJsonResponse } from "../json-output.js";

export interface DownloadOptions {
  json?: boolean;
  tabId?: string | number;
  /** Test seams — production uses the real daemon client and discovery. */
  send?: (request: Request) => Promise<Response>;
  ensure?: () => Promise<void>;
}

function isRef(target: string): boolean {
  return target.startsWith("@") || /^\d+$/.test(target);
}

export async function downloadCommand(
  source: string,
  outputPath: string,
  options: DownloadOptions = {}
): Promise<void> {
  if (!source) throw new Error("缺少图片 URL 或元素 ref");
  if (!outputPath) throw new Error("缺少输出路径");

  const absolutePath = path.resolve(process.cwd(), outputPath);

  const ensure = options.ensure ?? ensureDaemonRunning;
  await ensure();

  const request: Request = {
    method: "download",
    tabId: options.tabId,
    path: absolutePath,
    ...(isRef(source)
      ? { ref: source.startsWith("@") ? source.slice(1) : source }
      : { url: source }),
  };

const send = options.send ?? sendCommand;
  const response: Response = await send(request);
  const result = unwrapCommandResponse(response, "download failed");

  if (options.json) {
    emitJsonResponse(response, { pretty: true });
  } else {
    const info = result.downloadedImage;
    console.log(`已下载图片至: ${info?.path ?? absolutePath} (${info?.bytes ?? "?"} bytes)`);
  }
}
