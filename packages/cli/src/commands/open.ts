/**
 * open 命令 - 打开指定 URL
 * 
 * 用法：
 *   bb-browser open <url>                # 在新 tab 中打开
 *   bb-browser open <url> --tab current  # 在当前 tab 中打开
 *   bb-browser open <url> --tab 123      # 在指定 tabId 的 tab 中打开
 */

import type { Request, Response } from "@bb-browser/shared";
import { normalizeNavigationUrl } from "@bb-browser/shared";
import { sendCommand } from "../client.js";
import { CliCommandError, unwrapCommandResponse, type CliErrorContext } from "../cli-errors.js";
import { printResultWarning } from "../result-warning.js";
import { ensureDaemonRunning } from "../daemon-manager.js";
import { resolveWaitTimeout, waitForCommandReadiness } from "../wait-for.js";
import { getSiteHintForDomain } from "./site.js";

export interface OpenOptions {
  json?: boolean;
  tab?: string;  // "current" | tabId | undefined（新建 tab）
  /** Boolean JS expression polled after navigation starts. */
  waitFor?: string;
  /** Wait until the tab has no in-flight network requests for a short window. */
  waitNetworkIdle?: boolean;
  timeoutMs?: number;
  /** Test seams — production uses the real daemon client and discovery. */
  send?: (request: Request) => Promise<Response>;
  ensure?: () => Promise<void>;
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

export async function openCommand(
  url?: string,
  options: OpenOptions = {}
): Promise<void> {
  const hasUrl = typeof url === "string" && url.trim().length > 0;
  // 指定 --tab 时必须提供 URL；省略 --tab 且省略 URL 时创建 about:blank 标签页
  if (!hasUrl && options.tab !== undefined) {
    throw new Error("缺少 URL 参数");
  }

  const timeoutMs = resolveWaitTimeout(options.timeoutMs);
  const ensure = options.ensure ?? ensureDaemonRunning;

  // 确保 Daemon 运行
  await ensure();

  // 补全 URL 协议（未提供 URL 时省略 request.url，由 daemon 创建 about:blank）
  const normalizedUrl = hasUrl ? normalizeOpenUrl(url!) : undefined;

  // 构造请求
  const request: Request = {
    method: "open",
    ...(normalizedUrl !== undefined ? { url: normalizedUrl } : {}),
  };

  // 处理 --tab 参数
  if (options.tab !== undefined) {
    if (options.tab === "current") {
      // 使用当前活动 tab
      request.tabId = "current";
    } else {
      // 使用指定 tabId
      request.tabId = resolveOpenTabOption(options.tab);
    }
  }
  // 不指定 --tab 时，tabId 为 undefined，扩展会创建新 tab

  // 发送请求
  const send = options.send ?? sendCommand;
  const response: Response = await send(request);

  const result = unwrapCommandResponse(response, "open failed");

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
    console.log(JSON.stringify(response, null, 2));
  } else {
    const tab = result.tab ?? result.tabId;
    if (tab) {
      console.log(`tab: ${tab}`);
    }
    console.log(`url: ${result.url ?? normalizedUrl ?? "about:blank"}`);
    if (result.title) {
      console.log(`title: ${result.title}`);
    }
    printResultWarning(response);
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
