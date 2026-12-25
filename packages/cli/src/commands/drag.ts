/**
 * drag 命令 - 拖拽元素到目标元素
 * 用法：bb-browser drag <sourceRef> <targetRef>
 */

import type { Request, Response, ResponseData } from "@bb-browser/shared";
import { sendCommand } from "../client.js";
import { ensureDaemonRunning } from "../daemon-manager.js";
import { CliUsageError } from "../cli-errors.js";

export interface DragOptions {
  json?: boolean;
  tabId?: string | number;
}

const REPLAY_WARNINGS: Partial<Record<NonNullable<ResponseData["replay"]>, string>> = {
  unverified:
    "警告：重放已派发，页面已可见但探针没看到——多半被页面自身的监听吞掉（不代表没落地）；不要据此再次执行，如业务需要请核对页面状态",
  dropped: "警告：页面仍处于隐藏状态，重放很可能没有送达（切换焦点模拟后页面未变为可见）；确认页面状态后再决定是否重试",
  unknown: "警告：拖拽已派发，但无法确认是否落地（页面已导航或探针不可用）",
  skipped: "警告：后台标签页吞掉了这次拖拽，且无法开启焦点模拟，重放未执行",
};

function parseRef(ref: string): string {
  return ref.startsWith("@") ? ref.slice(1) : ref;
}

export async function dragCommand(
  ref: string,
  targetRef: string,
  options: DragOptions = {},
): Promise<void> {
  if (!ref || !targetRef) {
    throw new CliUsageError(
      "错误：缺少 ref 或 targetRef 参数",
      "用法：bb-browser drag <sourceRef> <targetRef> --tab <tabId>",
    );
  }

  await ensureDaemonRunning();

  const source = parseRef(ref);
  const target = parseRef(targetRef);

  const request: Request = {
    method: "drag",
    ref: source,
    targetRef: target,
    tabId: options.tabId,
  };

  const response: Response = await sendCommand(request);

  if (options.json) {
    console.log(JSON.stringify(response, null, 2));
  } else {
    if (response.result) {
      console.log(`已拖拽: @${source} -> @${target}`);
      const replay = response.result.replay;
      const warning = replay ? REPLAY_WARNINGS[replay] : undefined;
      if (warning) console.error(warning);
    } else {
      console.error(`错误: ${response.error?.message}`);
      process.exit(1);
    }
  }
}
