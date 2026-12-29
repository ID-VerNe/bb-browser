/**
 * scroll 命令 - 滚动页面
 * 用法：bb-browser scroll <direction> [pixels]
 */

import type { Request, Response } from "@bb-browser/shared";
import { sendCommand, type SendCommandOptions } from "../client.js";
import { CliUsageError, unwrapCommandResponse } from "../cli-errors.js";
import { printResultWarning } from "../result-warning.js";
import { emitJsonResponse } from "../json-output.js";
import { getCliLocale, type Locale } from "../i18n.js";
import type { ParsedArgs } from "../parse-args.js";
import { isRef, parseRef } from "../ref-utils.js";
import {
  createParsedArgs,
  resolveTabId,
  type RequestBuildDefaults,
} from "../request-builder-utils.js";

export interface ScrollOptions {
  json?: boolean;
  tabId?: string | number;
  selector?: string;
  /** Test seam: force a locale instead of reading the CLI resolver. */
  locale?: Locale;
  /** Test seams — production uses the real daemon client and discovery. */
  send?: (request: Request) => Promise<Response>;
  ensure?: () => Promise<void>;
}

export type ScrollDirection = "up" | "down" | "left" | "right" | "into-view";

const VALID_DIRECTIONS: ScrollDirection[] = ["up", "down", "left", "right", "into-view"];
const DEFAULT_PIXELS = 300;

/**
 * Text-mode copy for directional scrolls. The daemon reports
 * `scrollOffset.scrolled === false` when no container moved (no scrollable
 * box, or already at the boundary); printing an unconditional "已滚动"
 * would mislead agents into thinking the page moved (#357).
 */
const SCROLL_COPY: Record<
  Locale,
  {
    scrolled: (direction: string, pixels: number, suffix: string) => string;
    noScroll: (direction: string, pixels: number, suffix: string) => string;
    intoView: (target: string) => string;
  }
> = {
  en: {
    scrolled: (direction, pixels, suffix) =>
      `Scrolled ${direction} ${pixels}px${suffix}`,
    noScroll: (direction, pixels, suffix) =>
      `Warning: no scroll occurred for ${direction} ${pixels}px${suffix} ` +
      `(no scrollable container found, or already at the boundary).`,
    intoView: (target) => `Scrolled to target element: ${target}`,
  },
  "zh-CN": {
    scrolled: (direction, pixels, suffix) =>
      `已滚动: ${direction} ${pixels}px${suffix}`,
    noScroll: (direction, pixels, suffix) =>
      `警告：未发生滚动（可能没有可滚动容器或已到边界）：${direction} ${pixels}px${suffix}`,
    intoView: (target) => `已滚动到目标元素: ${target}`,
  },
};

/** Pure request builder for `scroll <direction> [pixels] [-s sel]` and `scroll into-view <ref|sel>`. */
export function buildScrollRequest(
  parsed: ParsedArgs,
  defaults: RequestBuildDefaults = {},
): Request {
  const direction = parsed.args[0];
  const pixelsOrTarget = parsed.args[1];
  if (!direction) throw new CliUsageError("缺少 direction 参数");

  if (!VALID_DIRECTIONS.includes(direction as ScrollDirection)) {
    throw new CliUsageError(`无效的滚动方向: ${direction}，支持: ${VALID_DIRECTIONS.join(", ")}`);
  }

  const tabId = resolveTabId(parsed, defaults);

  if (direction === "into-view") {
    const target = pixelsOrTarget ?? parsed.flags.selector;
    if (!target) {
      throw new CliUsageError("scroll into-view 需要 <ref|selector> 参数，如: scroll into-view @5");
    }

    const useSelector =
      parsed.flags.selector !== undefined && pixelsOrTarget === undefined
        ? true
        : !isRef(target);
    return {
      method: "scroll",
      direction: "into-view",
      ...(useSelector ? { selector: target } : { ref: parseRef(target) }),
      ...(tabId !== undefined ? { tabId } : {}),
    };
  }

  let pixelValue = DEFAULT_PIXELS;
  if (pixelsOrTarget !== undefined) {
    // Strict positive integer: reject "-100", "100abc", "3.5", "0", "" and
    // unsafe integers before any daemon work (#158). parseInt used to accept
    // the leading digits ("100abc" -> 100, "-100" -> default 300 when dropped).
    if (!/^\d+$/.test(pixelsOrTarget)) {
      throw new CliUsageError(`无效的像素值: ${pixelsOrTarget}`);
    }
    pixelValue = Number(pixelsOrTarget);
    if (!Number.isSafeInteger(pixelValue) || pixelValue <= 0) {
      throw new CliUsageError(`无效的像素值: ${pixelsOrTarget}`);
    }
  }

  return {
    method: "scroll",
    direction: direction as ScrollDirection,
    pixels: pixelValue,
    ...(parsed.flags.selector !== undefined ? { selector: parsed.flags.selector } : {}),
    ...(tabId !== undefined ? { tabId } : {}),
  };
}

export async function scrollCommand(
  direction: string,
  pixelsOrTarget?: string,
  options: ScrollOptions = {}
): Promise<void> {
  const args = pixelsOrTarget !== undefined ? [direction, pixelsOrTarget] : direction ? [direction] : [];
  const request = buildScrollRequest(
    createParsedArgs("scroll", args, {
      selector: options.selector,
    }),
    { defaultTabId: options.tabId },
  );

  const send =
    options.send ??
    ((request: Request, sendOptions?: SendCommandOptions) =>
      sendCommand(request, { ...sendOptions, ensure: options.ensure }));
  const response: Response = await send(request);
  unwrapCommandResponse(response, "scroll failed");

  if (options.json) {
    emitJsonResponse(response, { pretty: true });
  } else {
    const locale = options.locale ?? getCliLocale();
    const copy = SCROLL_COPY[locale];
    if (request.direction === "into-view") {
      const target = pixelsOrTarget ?? options.selector ?? "";
      console.log(copy.intoView(target));
      printResultWarning(response, { locale });
    } else {
      const suffix = options.selector ? ` (${options.selector})` : "";
      // Older daemons omit scrollOffset; treat the missing field as success
      // to preserve the historical text output. Only an explicit `false`
      // means the request did not move anything.
      const scrolled = response.result?.scrollOffset?.scrolled;
      if (scrolled === false) {
        console.error(
          copy.noScroll(direction, request.pixels ?? DEFAULT_PIXELS, suffix),
        );
      } else {
        console.log(copy.scrolled(direction, request.pixels ?? DEFAULT_PIXELS, suffix));
      }
      printResultWarning(response, { locale });
    }
  }
}
