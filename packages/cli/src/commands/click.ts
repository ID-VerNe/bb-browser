/**
 * click 命令 - 点击元素
 * 用法：bb-browser click <ref>
 */

import type { Request, Response, ResponseData } from "@bb-browser/shared";
import { sendCommand } from "../client.js";
import { ensureDaemonRunning } from "../daemon-manager.js";
import { resolveWaitTimeout, waitForCommandReadiness } from "../wait-for.js";

export interface ClickOptions {
  json?: boolean;
  tabId?: string | number;
  /** Boolean JS expression polled after the click triggers navigation. */
  waitFor?: string;
  /** Wait until the tab has no in-flight network requests for a short window. */
  waitNetworkIdle?: boolean;
  timeoutMs?: number;
  /** Test seams — production uses the real daemon client and discovery. */
  send?: (request: Request) => Promise<Response>;
  ensure?: () => Promise<void>;
}

function parseRef(ref: string): string {
  return ref.startsWith("@") ? ref.slice(1) : ref;
}

/** Printed to stderr when a hidden-tab replay could not be confirmed (#36). */
const REPLAY_WARNINGS: Partial<Record<NonNullable<ResponseData["replay"]>, string>> = {
  unverified:
    "警告：重放已派发，页面已可见但探针没看到——多半被页面自身的监听吞掉（不代表没落地）；不要据此再次执行，如业务需要请核对页面状态",
  dropped: "警告：页面仍处于隐藏状态，重放很可能没有送达（切换焦点模拟后页面未变为可见）；确认页面状态后再决定是否重试",
  unknown: "警告：点击已派发，但无法确认是否落地（页面已导航或探针不可用）",
  skipped: "警告：后台标签页吞掉了这次点击，且无法开启焦点模拟，重放未执行",
};

export async function clickCommand(
  ref: string,
  options: ClickOptions = {}
): Promise<void> {
  if (!ref) {
    throw new Error("缺少 ref 参数");
  }

  const timeoutMs = resolveWaitTimeout(options.timeoutMs);
  const ensure = options.ensure ?? ensureDaemonRunning;
  await ensure();

  const request: Request = {
    method: "click",
    ref: parseRef(ref),
    tabId: options.tabId,
  };

  const send = options.send ?? sendCommand;
  const response: Response = await send(request);

  if (!response.result) {
    console.error(`错误: ${response.error?.message}`);
    process.exit(1);
  }

  if (options.waitFor || options.waitNetworkIdle) {
    await waitForCommandReadiness({
      tabId: response.result.tab ?? options.tabId,
      timeoutMs,
      send,
      waitFor: options.waitFor,
      waitNetworkIdle: options.waitNetworkIdle,
      retryTransientErrors: true,
    });
  }

  if (options.json) {
    console.log(JSON.stringify(response, null, 2));
  } else {
    {
      const role = (response.result as any)?.role ?? "element";
      const name = (response.result as any)?.name;
      if (name) {
        console.log(`已点击: ${role} "${name}"`);
      } else {
        console.log(`已点击: ${role}`);
      }
      // Only present when the daemon had to replay a press that a hidden tab
      // dropped. A replay that did not land is not a command failure — the
      // press was dispatched — but staying silent would report a click that
      // never reached the page as successful (#36).
      const replay = response.result.replay;
      const warning = replay ? REPLAY_WARNINGS[replay] : undefined;
      if (warning) console.error(warning);
    }
  }
}
