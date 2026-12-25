/**
 * dblclick 命令 - 双击元素
 * 用法：bb-browser dblclick <ref> [button] [--button <left|middle|right>]
 */

import type { MouseButton, Request, Response, ResponseData } from "@bb-browser/shared";
import { sendCommand } from "../client.js";
import { ensureDaemonRunning } from "../daemon-manager.js";
import { CliUsageError } from "../cli-errors.js";

export interface DblclickOptions {
  json?: boolean;
  tabId?: string | number;
  button?: string;
}

const VALID_BUTTONS = new Set<MouseButton>(["left", "middle", "right"]);

const REPLAY_WARNINGS: Partial<Record<NonNullable<ResponseData["replay"]>, string>> = {
  unverified:
    "警告：重放已派发，页面已可见但探针没看到——多半被页面自身的监听吞掉（不代表没落地）；不要据此再次执行，如业务需要请核对页面状态",
  dropped: "警告：页面仍处于隐藏状态，重放很可能没有送达（切换焦点模拟后页面未变为可见）；确认页面状态后再决定是否重试",
  unknown: "警告：双击已派发，但无法确认是否落地（页面已导航或探针不可用）",
  skipped: "警告：后台标签页吞掉了这次双击，且无法开启焦点模拟，重放未执行",
};

function parseRef(ref: string): string {
  return ref.startsWith("@") ? ref.slice(1) : ref;
}

function parseButton(button?: string): MouseButton | undefined {
  if (button === undefined) return undefined;
  if (!VALID_BUTTONS.has(button as MouseButton)) {
    throw new CliUsageError(
      `错误：无效的鼠标按键 "${button}"`,
      "支持的按键：left, middle, right",
    );
  }
  return button as MouseButton;
}

export async function dblclickCommand(
  ref: string,
  options: DblclickOptions = {},
): Promise<void> {
  if (!ref) {
    throw new CliUsageError(
      "错误：缺少 ref 参数",
      "用法：bb-browser dblclick <ref> [button] --tab <tabId>",
    );
  }

  const button = parseButton(options.button);

  await ensureDaemonRunning();

  const request: Request = {
    method: "dblclick",
    ref: parseRef(ref),
    ...(button ? { button } : {}),
    tabId: options.tabId,
  };

  const response: Response = await sendCommand(request);

  if (options.json) {
    console.log(JSON.stringify(response, null, 2));
  } else {
    if (response.result) {
      const role = (response.result as Record<string, unknown>)?.role ?? "element";
      const name = (response.result as Record<string, unknown>)?.name;
      if (name) {
        console.log(`已双击: ${role} "${name}"`);
      } else {
        console.log(`已双击: ${role}`);
      }
      const replay = response.result.replay;
      const warning = replay ? REPLAY_WARNINGS[replay] : undefined;
      if (warning) console.error(warning);
    } else {
      console.error(`错误: ${response.error?.message}`);
      process.exit(1);
    }
  }
}
