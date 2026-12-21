/**
 * upload 命令 - 上传本地文件到文件输入框
 * 用法：bb-browser upload <ref|selector> <file_paths...>
 */

import path from "node:path";
import { existsSync, statSync } from "node:fs";
import type { Request, Response } from "@bb-browser/shared";
import { sendCommand } from "../client.js";
import { ensureDaemonRunning } from "../daemon-manager.js";

export interface UploadOptions {
  json?: boolean;
  tabId?: string | number;
  selector?: string;
  /** 0-based index among selector matches (#182). */
  nth?: number;
}

function isRef(target: string): boolean {
  return target.startsWith("@") || /^\d+$/.test(target);
}

function cleanRef(ref: string): string {
  return ref.startsWith("@") ? ref.slice(1) : ref;
}

export async function uploadCommand(
  target: string,
  files: string[],
  options: UploadOptions = {}
): Promise<void> {
  if (!target && !options.selector) {
    throw new Error("缺少 ref 或 selector 参数");
  }
  if (!files || files.length === 0) {
    throw new Error("缺少待上传的文件路径");
  }
  if (
    options.nth !== undefined &&
    (!Number.isSafeInteger(options.nth) || options.nth < 0)
  ) {
    throw new Error(
      `--nth must be a non-negative integer, got ${JSON.stringify(options.nth)}`,
    );
  }
  if (options.nth !== undefined && target && isRef(target)) {
    throw new Error("--nth 只能与 CSS 选择器一起使用，不能用于 ref");
  }

  // Resolve absolute paths and verify files exist and are regular files
  const absoluteFiles = files.map((f) => path.resolve(process.cwd(), f));
  for (let i = 0; i < absoluteFiles.length; i++) {
    if (!existsSync(absoluteFiles[i])) {
      throw new Error(`文件不存在: ${files[i]} (解析路径: ${absoluteFiles[i]})`);
    }
    const stat = statSync(absoluteFiles[i]);
    if (stat.isDirectory()) {
      throw new Error(`路径是目录而不是文件: ${files[i]} (解析路径: ${absoluteFiles[i]})`);
    }
  }

  await ensureDaemonRunning();

  const request: Request = {
    method: "upload",
    tabId: options.tabId,
    files: absoluteFiles,
    ...(options.nth !== undefined ? { nth: options.nth } : {}),
  };

  if (options.selector) {
    request.selector = options.selector;
    if (target && isRef(target)) {
      request.ref = cleanRef(target);
    }
  } else if (isRef(target)) {
    request.ref = cleanRef(target);
  } else {
    request.selector = target;
  }

  const response: Response = await sendCommand(request);

  if (options.json) {
    console.log(JSON.stringify(response, null, 2));
    if (!response.result && response.error) process.exitCode = 1;
  } else {
    if (response.result) {
      const fileList = absoluteFiles.map((f) => path.basename(f)).join(", ");
      const matches = response.result.selectorMatches;
      const selectedIndex = response.result.selectorIndex ?? 0;
      if (matches !== undefined && matches > 1 && options.nth === undefined) {
        console.error(
          `警告: 选择器 "${request.selector}" 匹配到 ${matches} 个元素，默认使用第 0 个（索引从 0 开始）；` +
            "可用 --nth <index> 选择其他匹配。",
        );
      }
      let targetDesc = request.ref ? `@${request.ref}` : request.selector;
      if (matches !== undefined && (matches > 1 || options.nth !== undefined)) {
        targetDesc = `${targetDesc}#${selectedIndex}`;
      }
      console.log(`已上传文件至 [${targetDesc}]: ${fileList}`);
    } else {
      console.error(`错误: ${response.error?.message}`);
      process.exit(1);
    }
  }
}
