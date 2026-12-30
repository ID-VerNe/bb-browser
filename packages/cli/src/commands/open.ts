/**
 * open 命令 - 打开指定 URL
 * 
 * 用法：
 *   bb-browser open <url>                # 在新 tab 中打开
 *   bb-browser open <url> --tab current  # 在当前 tab 中打开
 *   bb-browser open <url> --tab 123      # 在指定 tabId 的 tab 中打开
 */

import type { Request } from "@bb-browser/shared";
import { normalizeNavigationUrl } from "@bb-browser/shared";
import {
  CliCommandError,
  CliUsageError,
  type CliErrorContext,
} from "../cli-errors.js";
import {
  executeDaemonCommand,
  resolveDaemonSender,
  type DaemonCommandOptions,
} from "../daemon-command.js";
import { emitJsonResponse } from "../json-output.js";
import type { ParsedArgs } from "../parse-args.js";
import {
  createParsedArgs,
  rejectBatchOnlyFlags,
  type RequestBuildDefaults,
} from "../request-builder-utils.js";
import { resolveWaitTimeout, waitForCommandReadiness } from "../wait-for.js";
import { getSiteHintForDomain } from "./site.js";

export interface OpenOptions extends Omit<DaemonCommandOptions, "tabId"> {
  tab?: string;  // "current" | tabId | undefined（新建 tab）
  /** Boolean JS expression polled after navigation starts. */
  waitFor?: string;
  /** Wait until the tab has no in-flight network requests for a short window. */
  waitNetworkIdle?: boolean;
  timeoutMs?: number;
}

export function resolveOpenTabOption(tab: string): string {
  return tab;
}

/**
 * Normalize an `open` URL. The actual rules live in the shared
 * `normalizeNavigationUrl` so the CLI and the daemon (`goto`/`open`) cannot
 * drift apart: only bare hosts and `host:port` tokens get a `https://`
 * prefix; known/denied schemes are passed through for the daemon's guard to
 * refuse, instead of being rewritten past the scheme check.
 */
export function normalizeOpenUrl(url: string): string {
  return normalizeNavigationUrl(url);
}

/** Pure request builder for `open [url] [--tab current|<tabId>]`. */
export function buildOpenRequest(
  parsed: ParsedArgs,
  defaults: RequestBuildDefaults = {},
): Request {
  rejectBatchOnlyFlags("open", parsed, defaults);
  const rawUrl = parsed.args[0];
  const hasUrl = typeof rawUrl === "string" && rawUrl.trim().length > 0;
  // `open` intentionally does NOT inherit batch `defaultTabId`; only explicit `--tab` targets an existing tab.
  const openTab = parsed.flags.tab;
  if (!hasUrl && openTab !== undefined) {
    throw new CliUsageError(
      "缺少 URL 参数",
      "用法：bb-browser open [url] [--tab current|<tabId>]",
    );
  }

  const normalizedUrl = hasUrl ? normalizeOpenUrl(rawUrl) : undefined;
  const request: Request = {
    method: "open",
    ...(normalizedUrl !== undefined ? { url: normalizedUrl } : {}),
  };

  if (openTab !== undefined) {
    request.tabId = openTab === "current" ? "current" : resolveOpenTabOption(openTab);
  }

  return request;
}

export async function openCommand(
  url?: string,
  options: OpenOptions = {}
): Promise<void> {
  const args = url !== undefined ? [url] : [];
  const request = buildOpenRequest(
    createParsedArgs("open", args, {
      tab: options.tab,
      waitFor: options.waitFor,
      waitNetworkIdle: options.waitNetworkIdle,
    }),
  );
  const normalizedUrl = request.url;

  const timeoutMs = resolveWaitTimeout(options.timeoutMs);

  // 发送请求
  const send = resolveDaemonSender(options);
  const { response, result } = await executeDaemonCommand(request, options, {
    fallbackError: "open failed",
    send,
  });

  const waitTabId = result.tab ?? result.tabId ?? options.tab;
  if (options.waitFor || options.waitNetworkIdle) {
    try {
      await waitForCommandReadiness({
        tabId: waitTabId,
        timeoutMs,
        send,
        waitFor: options.waitFor,
        waitNetworkIdle: options.waitNetworkIdle,
        retryTransientErrors: true,
        json: options.json,
      });
    } catch (waitError) {
      // The open request already created and navigated the tab. Attach its id
      // to the wait failure so the top-level error renderer can emit it;
      // otherwise the new tab survives as an orphan the caller cannot close or
      // keep polling (#208). The wait judgment and message stay unchanged.
      const shortTab = result.tab != null ? String(result.tab) : undefined;
      const resolvedTab = waitTabId != null ? String(waitTabId) : undefined;
      const fullTargetId =
        result.tabId != null ? String(result.tabId) : undefined;
      const tab = shortTab ?? resolvedTab;

      if (!tab && !fullTargetId) throw waitError;

      const context: CliErrorContext = { tab };
      if (fullTargetId && fullTargetId !== tab) {
        context.tabId = fullTargetId;
      }
      throw new CliCommandError(
        waitError instanceof Error ? waitError.message : String(waitError),
        context,
        { cause: waitError },
      );
    }
  }

  // 输出结果
  if (options.json) {
    emitJsonResponse(response, { pretty: true });
  } else {
    const tab = result.tab ?? result.tabId;
    if (tab) {
      console.log(`tab: ${tab}`);
    }
    console.log(`url: ${result.url ?? normalizedUrl ?? "about:blank"}`);
    if (result.title) {
      console.log(`title: ${result.title}`);
    }
    if (result.tab && result.tabId && result.tab !== result.tabId) {
      console.log(`targetId: ${result.tabId}`);
    }
    // 提示：如果该域名有 site adapter，引导使用
    if (normalizedUrl) {
      const siteHint = await getSiteHintForDomain(normalizedUrl);
      if (siteHint) {
        console.log(`\nhint: ${siteHint}`);
      }
    }
  }
}
