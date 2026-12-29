/**
 * Shared stderr warnings for hidden-tab input replay statuses.
 *
 * The daemon attaches `replay` to a successful result when the initial press
 * was dropped and a focus-emulation replay ran. A replay that did not land is
 * not a command failure (the press was dispatched), but staying silent would
 * report an action that never reached the page as successful (#36).
 */

import type { ResponseData } from "@bb-browser/shared";

const REPLAY_WARNINGS: Partial<
  Record<NonNullable<ResponseData["replay"]>, string>
> = {
  unverified:
    "警告：重放已派发，页面已可见但探针没看到——多半被页面自身的监听吞掉（不代表没落地）；不要据此再次执行，如业务需要请核对页面状态",
  dropped:
    "警告：页面仍处于隐藏状态，重放很可能没有送达（切换焦点模拟后页面未变为可见）；确认页面状态后再决定是否重试",
  unknown: "警告：操作已派发，但无法确认是否落地（页面已导航或探针不可用）",
  skipped: "警告：后台标签页吞掉了这次输入，且无法开启焦点模拟，重放未执行",
};

/** Print the user-facing warning for a replay status, if any. */
export function printInputReplayWarning(
  replay: ResponseData["replay"] | undefined,
): void {
  const warning = replay ? REPLAY_WARNINGS[replay] : undefined;
  if (warning) console.error(warning);
}
