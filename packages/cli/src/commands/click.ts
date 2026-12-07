/**
 * click 命令 - 点击元素
 * 用法：bb-browser click <ref>
 */

import type { Request, Response } from "@bb-browser/shared";
import { sendCommand } from "../client.js";
import { ensureDaemonRunning } from "../daemon-manager.js";

export interface ClickOptions {
  json?: boolean;
  tabId?: string | number;
}

function parseRef(ref: string): string {
  return ref.startsWith("@") ? ref.slice(1) : ref;
}

/** Printed to stderr when a hidden-tab replay could not be confirmed (#36). */
const REPLAY_WARNINGS: Record<string, string> = {
  dropped:
    "警告：重放已派发，但探针没有观察到落地（可能被隐藏页面丢弃，也可能被页面自身吞掉）；如需重试请再执行一次",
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

  await ensureDaemonRunning();

  const request: Request = {
    method: "click",
    ref: parseRef(ref),
    tabId: options.tabId,
  };

  const response: Response = await sendCommand(request);

  if (options.json) {
    console.log(JSON.stringify(response, null, 2));
  } else {
    if (response.result) {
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
      const replay = (response.result as { replay?: string }).replay;
      const warning = replay ? REPLAY_WARNINGS[replay] : undefined;
      if (warning) console.error(warning);
    } else {
      console.error(`错误: ${response.error?.message}`);
      process.exit(1);
    }
  }
}
