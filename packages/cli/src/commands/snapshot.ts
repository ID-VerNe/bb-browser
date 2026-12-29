/**
 * snap 命令 - 获取当前页面快照
 * 用法：bb-browser snap [-i|--interactive] [-c|--compact] [-d|--depth N] [-s|--selector SEL]
 */

import type { Request, Response } from "@bb-browser/shared";
import { sendCommand, type SendCommandOptions } from "../client.js";
import { unwrapCommandResponse } from "../cli-errors.js";
import { printResultWarning } from "../result-warning.js";
import { emitJsonResponse } from "../json-output.js";
import type { ParsedArgs } from "../parse-args.js";
import {
  createParsedArgs,
  rejectBatchOnlyFlags,
  resolveTabId,
  type RequestBuildDefaults,
} from "../request-builder-utils.js";
import { resolveWaitTimeout, waitForCommandReadiness } from "../wait-for.js";

export interface SnapshotOptions {
  json?: boolean;
  /** 只输出可交互元素 */
  interactive?: boolean;
  /** 移除空结构节点 */
  compact?: boolean;
  /** 限制树深度 */
  maxDepth?: number;
  /** CSS 选择器范围 */
  selector?: string;
  /** 与最近一次兼容快照比较并输出增量 */
  diff?: boolean;
  tabId?: string | number;
  /** Boolean JS expression polled before the snapshot is taken. */
  waitFor?: string;
  /** Wait until the tab has no in-flight network requests for a short window. */
  waitNetworkIdle?: boolean;
  timeoutMs?: number;
  /** Test seams — production uses the real daemon client and discovery. */
  send?: (request: Request) => Promise<Response>;
  ensure?: () => Promise<void>;
}

/** Pure request builder for `snap [-i] [-c] [-d <n>] [-s <sel>]`. */
export function buildSnapshotRequest(
  parsed: ParsedArgs,
  defaults: RequestBuildDefaults = {},
): Request {
  rejectBatchOnlyFlags("snap", parsed, defaults);
  const tabId = resolveTabId(parsed, defaults);
  return {
    method: "snap",
    ...(parsed.flags.interactive ? { interactive: true } : {}),
    ...(parsed.flags.compact ? { compact: true } : {}),
    ...(parsed.flags.depth !== undefined ? { maxDepth: parsed.flags.depth } : {}),
    ...(parsed.flags.selector !== undefined ? { selector: parsed.flags.selector } : {}),
    ...(parsed.flags.diff ? { diff: true } : {}),
    ...(tabId !== undefined ? { tabId } : {}),
  };
}

export async function snapshotCommand(
  options: SnapshotOptions = {}
): Promise<void> {
  const request = buildSnapshotRequest(
    createParsedArgs("snap", [], {
      interactive: options.interactive,
      compact: options.compact,
      depth: options.maxDepth,
      selector: options.selector,
      diff: options.diff,
      waitFor: options.waitFor,
      waitNetworkIdle: options.waitNetworkIdle,
    }),
    { defaultTabId: options.tabId },
  );

  const timeoutMs = resolveWaitTimeout(options.timeoutMs);

  // 确保 Daemon 运行

  const send =
    options.send ??
    ((request: Request, sendOptions?: SendCommandOptions) =>
      sendCommand(request, { ...sendOptions, ensure: options.ensure }));
  if (options.waitFor || options.waitNetworkIdle) {
    await waitForCommandReadiness({
      tabId: options.tabId,
      timeoutMs,
      send,
      waitFor: options.waitFor,
      waitNetworkIdle: options.waitNetworkIdle,
      // snap may follow a click/open navigation; tolerate the old execution
      // context being destroyed while the new document hydrates.
      retryTransientErrors: true,
    });
  }

  // 发送请求
  const response: Response = await send(request);
  const result = unwrapCommandResponse(response, "snap failed");

  // 输出结果
  if (options.json) {
    emitJsonResponse(response, { pretty: true });
  } else {
    console.log(`标题: ${result.title ?? "(无标题)"}`);
    console.log(`URL: ${result.url ?? "(未知)"}`);

    const snapshotData = result.snapshotData;
    if (options.diff) {
      if (snapshotData?.fallbackReason) {
        console.log("");
        console.log(
          `Note: ${snapshotData.fallbackReason} (returning full snapshot as ${snapshotData.revision ?? "r1"})`,
        );
        if (snapshotData.snapshot) {
          console.log("");
          console.log(snapshotData.snapshot);
        }
      } else if (snapshotData?.changed === false) {
        console.log("");
        console.log(
          `No changes since ${snapshotData.baseRevision ?? snapshotData.revision ?? "previous snapshot"}`,
        );
      } else if (snapshotData?.diff !== undefined) {
        console.log("");
        console.log(snapshotData.diff);
      } else if (snapshotData?.snapshot) {
        console.log("");
        console.log(snapshotData.snapshot);
      }
    } else if (snapshotData?.snapshot) {
      // 输出 snapshot 文本
      console.log("");
      console.log(snapshotData.snapshot);
    }
    printResultWarning(response);
  }
}
