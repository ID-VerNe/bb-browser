/**
 * snap 命令 - 获取当前页面快照
 * 用法：bb-browser snap [-i|--interactive] [-c|--compact] [-d|--depth N] [-s|--selector SEL]
 */

import type { Request, Response } from "@bb-browser/shared";
import { sendCommand } from "../client.js";
import { printResultWarning } from "../result-warning.js";
import { ensureDaemonRunning } from "../daemon-manager.js";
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
  /** 仅返回相对上次快照的增量 diff */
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

export async function snapshotCommand(
  options: SnapshotOptions = {}
): Promise<void> {
  const timeoutMs = resolveWaitTimeout(options.timeoutMs);
  const ensure = options.ensure ?? ensureDaemonRunning;

  // 确保 Daemon 运行
  await ensure();

  const send = options.send ?? sendCommand;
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

  // 构造请求
  const request: Request = {
    method: "snap",
    interactive: options.interactive,
    compact: options.compact,
    maxDepth: options.maxDepth,
    selector: options.selector,
    ...(options.diff ? { diff: true } : {}),
    tabId: options.tabId,
  };

  // 发送请求
  const response: Response = await send(request);

  // 输出结果
  if (options.json) {
    console.log(JSON.stringify(response, null, 2));
  } else {
    if (response.result) {
      console.log(`标题: ${response.result?.title ?? "(无标题)"}`);
      console.log(`URL: ${response.result?.url ?? "(未知)"}`);
      const snapshotData = response.result?.snapshotData;
      if (snapshotData) {
        if (snapshotData.fallbackReason) {
          console.log("");
          console.log(
            `Note: ${snapshotData.fallbackReason} (returning full snapshot as ${snapshotData.revision ?? "r1"})`,
          );
          if (snapshotData.snapshot) {
            console.log("");
            console.log(snapshotData.snapshot);
          }
        } else if (snapshotData.changed === false) {
          console.log("");
          console.log(
            `No changes since ${snapshotData.baseRevision ?? snapshotData.revision ?? "previous snapshot"}`,
          );
        } else if (snapshotData.diff !== undefined) {
          console.log("");
          console.log(snapshotData.diff);
        } else if (snapshotData.snapshot) {
          console.log("");
          console.log(snapshotData.snapshot);
        }
      }
      printResultWarning(response);
    } else {
      console.error(`错误: ${response.error?.message}`);
      process.exit(1);
    }
  }
}
