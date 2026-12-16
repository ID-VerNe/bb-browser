/**
 * download 命令 - 下载页面图片到本地
 * 用法：bb-browser download <url|ref> <path> --tab <id>
 */

import path from "node:path";
import type { Request, Response } from "@bb-browser/shared";
import { sendCommand } from "../client.js";
import { ensureDaemonRunning } from "../daemon-manager.js";

export interface DownloadOptions {
  json?: boolean;
  tabId?: string | number;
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

  await ensureDaemonRunning();

  const request: Request = {
    method: "download",
    tabId: options.tabId,
    path: absolutePath,
    ...(isRef(source)
      ? { ref: source.startsWith("@") ? source.slice(1) : source }
      : { url: source }),
  };

  const response: Response = await sendCommand(request);

  if (options.json) {
    console.log(JSON.stringify(response, null, 2));
  } else if (response.result) {
    const info = response.result.downloadedImage;
    console.log(`已下载图片至: ${info?.path ?? absolutePath} (${info?.bytes ?? "?"} bytes)`);
  } else {
    console.error(`错误: ${response.error?.message}`);
    process.exit(1);
  }
}
