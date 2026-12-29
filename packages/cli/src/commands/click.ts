/**
 * click 命令 - 点击元素
 * 用法：bb-browser click <ref>
 */

import type { Request, Response, ResponseData } from "@bb-browser/shared";
import { sendCommand } from "../client.js";
import { CliUsageError, unwrapCommandResponse } from "../cli-errors.js";
import { ensureDaemon } from "../daemon-manager.js";
import type { ParsedArgs } from "../parse-args.js";
import { parseRef } from "../ref-utils.js";
import {
  createParsedArgs,
  rejectBatchOnlyFlags,
  resolveTabId,
  type RequestBuildDefaults,
} from "../request-builder-utils.js";
import { resolveWaitTimeout, waitForCommandReadiness } from "../wait-for.js";

export interface ClickOptions {
  json?: boolean;
  tabId?: string | number;
  /** Boolean JS expression polled after the click triggers navigation. */
  waitFor?: string;
  /** Wait until the tab has no in-flight network requests for a short window. */
  waitNetworkIdle?: boolean;
  /** Bypass pre-dispatch actionability checks (visibility, disabled, obstruction). */
  force?: boolean;
  timeoutMs?: number;
  /** Test seams — production uses the real daemon client and discovery. */
  send?: (request: Request) => Promise<Response>;
  ensure?: () => Promise<void>;
}

/** Pure request builder for `click <ref>`. */
export function buildClickRequest(
  parsed: ParsedArgs,
  defaults: RequestBuildDefaults = {},
): Request {
  rejectBatchOnlyFlags("click", parsed, defaults);
  const ref = parsed.args[0];
  if (!ref) {
    throw new CliUsageError(
      "缺少 ref 参数",
      "用法：bb-browser click <ref> --tab <tabId>",
    );
  }
  const tabId = resolveTabId(parsed, defaults);
  return {
    method: "click",
    ref: parseRef(ref),
    ...(parsed.flags.force ? { force: true } : {}),
    ...(tabId !== undefined ? { tabId } : {}),
  };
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
  const request = buildClickRequest(
    createParsedArgs("click", ref ? [ref] : [], {
      waitFor: options.waitFor,
      waitNetworkIdle: options.waitNetworkIdle,
      force: options.force,
    }),
    { defaultTabId: options.tabId },
  );

  const timeoutMs = resolveWaitTimeout(options.timeoutMs);
  const ensure = options.ensure ?? ensureDaemon;
  await ensure();

  const send = options.send ?? sendCommand;
  const response: Response = await send(request);

  const result = unwrapCommandResponse(response, "click failed");

  if (options.waitFor || options.waitNetworkIdle) {
    await waitForCommandReadiness({
      tabId: result.tab ?? options.tabId,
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
      const role = result.role ?? "element";
      const name = result.name;
      if (name) {
        console.log(`已点击: ${role} "${name}"`);
      } else {
        console.log(`已点击: ${role}`);
      }
      // Only present when the daemon had to replay a press that a hidden tab
      // dropped. A replay that did not land is not a command failure — the
      // press was dispatched — but staying silent would report a click that
      // never reached the page as successful (#36).
      const replay = result.replay;
      const warning = replay ? REPLAY_WARNINGS[replay] : undefined;
      if (warning) console.error(warning);
    }
  }
}
