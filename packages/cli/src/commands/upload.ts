/**
 * upload 命令 - 上传本地文件到文件输入框
 * 用法：bb-browser upload <ref|selector> <file_paths...>
 */

import path from "node:path";
import { existsSync, statSync } from "node:fs";
import type { Request, Response } from "@bb-browser/shared";
import { sendCommand, type SendCommandOptions } from "../client.js";
import { CliUsageError, unwrapCommandResponse } from "../cli-errors.js";
import type { ParsedArgs } from "../parse-args.js";
import { isRef, parseRef } from "../ref-utils.js";
import {
  createParsedArgs,
  resolveTabId,
  type RequestBuildDefaults,
} from "../request-builder-utils.js";

export interface UploadOptions {
  json?: boolean;
  tabId?: string | number;
  selector?: string;
  /** 0-based index among selector matches (#182). */
  nth?: number;
  /** Test seams — production uses the real daemon client and discovery. */
  send?: (request: Request) => Promise<Response>;
  ensure?: () => Promise<void>;
}

/** Pure request builder for `upload <ref|selector> <file_paths...> [--nth <index>]`. */
export function buildUploadRequest(
  parsed: ParsedArgs,
  defaults: RequestBuildDefaults = {},
): Request {
  let target = parsed.args[0] ?? "";
  let filePaths = parsed.args.slice(1);
  if (parsed.flags.selector && parsed.args.length > 0) {
    if (parsed.args[0] === parsed.flags.selector) {
      filePaths = parsed.args.slice(1);
    } else {
      filePaths = parsed.args;
      target = "";
    }
  }
  if (!target && !parsed.flags.selector) {
    throw new CliUsageError("缺少 ref 或 selector 参数");
  }
  if (filePaths.length === 0) {
    throw new CliUsageError("缺少待上传的文件路径");
  }
  const nth = parsed.flags.nth;
  if (nth !== undefined && (!Number.isSafeInteger(nth) || nth < 0)) {
    throw new CliUsageError(
      `--nth must be a non-negative integer, got ${JSON.stringify(nth)}`,
    );
  }
  if (nth !== undefined && target && isRef(target)) {
    throw new CliUsageError("--nth 只能与 CSS 选择器一起使用，不能用于 ref");
  }

  const absoluteFiles = filePaths.map((f) => path.resolve(process.cwd(), f));
  const tabId = resolveTabId(parsed, defaults);

  const request: Request = {
    method: "upload",
    ...(tabId !== undefined ? { tabId } : {}),
    files: absoluteFiles,
    ...(nth !== undefined ? { nth } : {}),
  };

  if (parsed.flags.selector) {
    request.selector = parsed.flags.selector;
    if (target && isRef(target)) {
      request.ref = parseRef(target);
    }
  } else if (isRef(target)) {
    request.ref = parseRef(target);
  } else {
    request.selector = target;
  }

  return request;
}

export async function uploadCommand(
  target: string,
  files: string[],
  options: UploadOptions = {}
): Promise<void> {
  const args = options.selector
    ? target
      ? [target, ...files]
      : [...files]
    : target
      ? [target, ...files]
      : [];

  const request = buildUploadRequest(
    createParsedArgs("upload", args, {
      selector: options.selector,
      nth: options.nth,
    }),
    { defaultTabId: options.tabId },
  );
  const absoluteFiles = request.files as string[];

  for (let i = 0; i < absoluteFiles.length; i++) {
    if (!existsSync(absoluteFiles[i])) {
      throw new Error(`文件不存在: ${files[i]} (解析路径: ${absoluteFiles[i]})`);
    }
    const stat = statSync(absoluteFiles[i]);
    if (stat.isDirectory()) {
      throw new Error(`路径是目录而不是文件: ${files[i]} (解析路径: ${absoluteFiles[i]})`);
    }
  }

  const send =
    options.send ??
    ((request: Request, sendOptions?: SendCommandOptions) =>
      sendCommand(request, { ...sendOptions, ensure: options.ensure }));
  const response: Response = await send(request);
  const result = unwrapCommandResponse(response, "upload failed", { json: options.json });

  if (options.json) {
    console.log(JSON.stringify(response, null, 2));
  } else {
    const fileList = absoluteFiles.map((f) => path.basename(f)).join(", ");
    const matches = result.selectorMatches;
    const selectedIndex = result.selectorIndex ?? 0;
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
  }
}
