/**
 * tab 命令 - 标签页管理
 * 用法：
 *   bb-browser tab                    列出所有标签页
 *   bb-browser tab list               列出所有标签页
 *   bb-browser tab new [url]          新建标签页
 *   bb-browser tab select <ref>       切换到指定标签页（短 ID / targetId / 索引）
 */

import { validateSessionName, type Request, type Response, type TabInfo } from "@bb-browser/shared";
import { sendCommand } from "../client.js";
import { unwrapCommandResponse } from "../cli-errors.js";
import { ensureDaemon } from "../daemon-manager.js";
import { emitJsonResponse } from "../json-output.js";

export interface TabOptions {
  json?: boolean;
  globalTabId?: string;
  /** Isolated browser context / session name for `tab new --isolated-context <name>`. */
  isolatedContext?: string;
  /** Test seams — production uses the real daemon client and discovery. */
  send?: (request: Request) => Promise<Response>;
  ensure?: () => Promise<void>;
}

export function parseTabSubcommand(
  args: string[],
  fallbackTab?: string,
): {
  action: "tab_list" | "tab_new" | "tab_select";
  url?: string;
  tab?: string;
} {
  if (args.length === 0 || args[0] === "list") {
    return { action: "tab_list" };
  }

  if (args[0] === "new") {
    return { action: "tab_new", url: args[1] };
  }

  if (args[0] === "select") {
    // Positional wins; `--tab` is accepted as a fallback so both
    // `tab select 3ef9` and `tab select --tab 3ef9` work.
    const tab = args[1] ?? fallbackTab;
    if (!tab) {
      throw new Error(
        "tab select 需要标签页参数，用法：bb-browser tab select <ref>（先运行 'bb-browser tab list' 查看）"
      );
    }
    return { action: "tab_select", tab };
  }

  throw new Error(
    `未知的 tab 子命令: ${args[0]}。支持: list, new, select（想切换标签页？用 bb-browser tab select <ref>）`
  );
}

function formatTabList(tabs: TabInfo[], activeIndex: number): string {
  const lines: string[] = [];
  lines.push(`标签页列表（共 ${tabs.length} 个，当前 #${activeIndex}）：`);

  for (const tab of tabs) {
    const prefix = tab.active ? "*" : " ";
    const title = tab.title || "(无标题)";
    const shortId = tab.tab || "";
    lines.push(`${prefix} [${shortId}] ${tab.url} - ${title}`);
  }

  return lines.join("\n");
}

export async function tabCommand(
  args: string[],
  options: TabOptions = {}
): Promise<void> {
  const parsed = parseTabSubcommand(args, options.globalTabId);

  let isolatedContext: string | undefined;
  if (options.isolatedContext !== undefined) {
    if (parsed.action !== "tab_new") {
      throw new Error("--isolated-context 仅支持 `tab new` 子命令");
    }
    isolatedContext = validateSessionName(options.isolatedContext);
  }

  const ensure = options.ensure ?? ensureDaemon;
  await ensure();

  const request: Request = {
    method: parsed.action,
    url: parsed.url,
    tabId: parsed.tab,
    ...(isolatedContext ? { isolatedContext, session: isolatedContext } : {}),
  };

  const send = options.send ?? sendCommand;
  const response: Response = await send(request);
  const result = unwrapCommandResponse(response, "tab failed");

  if (options.json) {
    emitJsonResponse(response, { pretty: true });
  } else {
    switch (parsed.action) {
      case "tab_list": {
        const tabs = result.tabs ?? [];
        const activeIndex = result.activeIndex ?? 0;
        console.log(formatTabList(tabs, activeIndex));
        break;
      }
      case "tab_new": {
        const tab = result.tab ?? result.tabId;
        const url = result.url ?? "about:blank";
        if (isolatedContext) {
          console.log(
            tab
              ? `已在隔离上下文 "${isolatedContext}" 中创建新标签页 [${tab}]: ${url}`
              : `已在隔离上下文 "${isolatedContext}" 中创建新标签页: ${url}`
          );
        } else {
          console.log(tab ? `已创建新标签页 [${tab}]: ${url}` : `已创建新标签页: ${url}`);
        }
        break;
      }
      case "tab_select": {
        const shortId = result.tab ?? "";
        const url = result.url ?? "";
        const title = result.title || "(无标题)";
        console.log(`已切换到 [${shortId}] ${url} - ${title}`);
        // The daemon logs this, but it runs with stdio "ignore" — the text
        // path is where a human actually sees the caveat (#45 review).
        if (result.warning) {
          console.error(`提示：${result.warning}`);
        }
        if (result.windowRestored === false) {
          console.error(
            "提示：窗口位置未能还原（读不到窗口信息或 Browser.setWindowBounds 被拒），窗口可能停在主屏。"
          );
        }
        break;
      }
    }
  }
}
