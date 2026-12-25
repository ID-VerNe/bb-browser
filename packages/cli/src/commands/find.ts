/**
 * find 命令 - 通过语义定位器（role/text/label/testid）或 CSS 选择器查找元素并可选执行操作
 * 用法：
 *   bb-browser find <role|text|label|testid|css> <query> [--name <name>] [--exact] [--nth <index>] --tab <tabId>
 *   bb-browser find <role|text|label|testid|css> <query> <action> [action-args...] [--name <name>] [--exact] [--nth <index>] --tab <tabId>
 */

import type {
  ElementLocator,
  Request,
  Response,
  ResponseData,
  SemanticLocatorKind,
} from "@bb-browser/shared";
import { sendCommand } from "../client.js";
import { ensureDaemonRunning } from "../daemon-manager.js";
import { resolveWaitTimeout, waitForCommandReadiness } from "../wait-for.js";
import { printTargetWarning, validateNthOption } from "../target-args.js";

export const FIND_LOCATOR_KINDS = new Set<SemanticLocatorKind>([
  "role",
  "text",
  "label",
  "testid",
  "css",
]);

export const FIND_ACTIONS = new Set([
  "click",
  "hover",
  "fill",
  "type",
  "check",
  "uncheck",
  "select",
  "get",
]);

const GET_ELEMENT_ATTRIBUTES = new Set(["text", "value", "html"]);

const REPLAY_WARNINGS: Partial<Record<NonNullable<ResponseData["replay"]>, string>> = {
  unverified:
    "警告：重放已派发，页面已可见但探针没看到——多半被页面自身的监听吞掉（不代表没落地）；不要据此再次执行，如业务需要请核对页面状态",
  dropped: "警告：页面仍处于隐藏状态，重放很可能没有送达（切换焦点模拟后页面未变为可见）；确认页面状态后再决定是否重试",
  unknown: "警告：点击已派发，但无法确认是否落地（页面已导航或探针不可用）",
  skipped: "警告：后台标签页吞掉了这次点击，且无法开启焦点模拟，重放未执行",
};

export interface FindOptions {
  json?: boolean;
  tabId?: string | number;
  name?: string;
  exact?: boolean;
  nth?: number;
  waitFor?: string;
  waitNetworkIdle?: boolean;
  timeoutMs?: number;
  /** Test seams — production uses the real daemon client and discovery. */
  send?: (request: Request) => Promise<Response>;
  ensure?: () => Promise<void>;
}

export function buildFindRequest(
  kind: string,
  query: string,
  action: string | undefined,
  actionArgs: string[],
  options: FindOptions = {},
): Request {
  if (!FIND_LOCATOR_KINDS.has(kind as SemanticLocatorKind)) {
    throw new Error(
      `不支持的定位器类型 "${kind}"。支持: role, text, label, testid, css`,
    );
  }
  if (!query) {
    throw new Error(`缺少 ${kind} 定位查询参数`);
  }
  validateNthOption(options.nth, false);

  const locator: ElementLocator = {
    kind: kind as SemanticLocatorKind,
    value: query,
    ...(options.name !== undefined ? { name: options.name } : {}),
    ...(options.exact !== undefined ? { exact: options.exact } : {}),
  };

  const request: Request = {
    method: "find",
    locator,
    tabId: options.tabId,
    ...(options.nth !== undefined ? { nth: options.nth } : {}),
  };

  if (!action) {
    return request;
  }

  if (!FIND_ACTIONS.has(action)) {
    throw new Error(
      `不支持的 find 动作 "${action}"。支持: click, hover, fill, type, check, uncheck, select, get`,
    );
  }

  request.action = action;

  if (action === "fill" || action === "type") {
    const text = actionArgs[0];
    if (text === undefined) {
      throw new Error(`find ... ${action} 缺少 text 参数`);
    }
    request.text = text;
  } else if (action === "select") {
    const value = actionArgs[0];
    if (value === undefined) {
      throw new Error("find ... select 缺少 value 参数");
    }
    request.value = value;
  } else if (action === "get") {
    const attr = actionArgs[0] ?? "text";
    if (!GET_ELEMENT_ATTRIBUTES.has(attr)) {
      throw new Error(`find ... get 不支持的属性 "${attr}"。支持: text, value, html`);
    }
    request.attribute = attr;
  }

  return request;
}

export async function findCommand(
  kind: string,
  query: string,
  action: string | undefined,
  actionArgs: string[] = [],
  options: FindOptions = {},
): Promise<void> {
  const request = buildFindRequest(kind, query, action, actionArgs, options);
  const timeoutMs = resolveWaitTimeout(options.timeoutMs);

  const ensure = options.ensure ?? ensureDaemonRunning;
  await ensure();

  const send = options.send ?? sendCommand;
  const response: Response = await send(request);

  if (!response.result) {
    if (options.json) {
      console.log(JSON.stringify(response, null, 2));
      process.exitCode = 1;
      return;
    }
    console.error(`错误: ${response.error?.message}`);
    process.exit(1);
  }

  if (action === "click" && (options.waitFor || options.waitNetworkIdle)) {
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
    return;
  }

  if (!action) {
    const matches = response.result.matches ?? [];
    const total = response.result.matchCount ?? matches.length;
    console.log(`匹配到 ${total} 个元素:`);
    for (const m of matches) {
      const nameStr = m.name ? ` "${m.name}"` : "";
      console.log(`  [${m.index}] ${m.role}${nameStr} <${m.tag}>`);
    }
    return;
  }

  printTargetWarning(response);

  switch (action) {
    case "click": {
      console.log(`已点击: ${kind} "${query}"${options.name ? ` (name="${options.name}")` : ""}`);
      const replay = response.result.replay;
      const replayWarning = replay ? REPLAY_WARNINGS[replay] : undefined;
      if (replayWarning) console.error(replayWarning);
      break;
    }
    case "hover":
      console.log(`已悬停: ${kind} "${query}"`);
      break;
    case "fill":
      console.log(`已填充内容: "${request.text ?? ""}"`);
      break;
    case "type":
      console.log(`已输入内容: "${request.text ?? ""}"`);
      break;
    case "check":
      console.log("已勾选");
      break;
    case "uncheck":
      console.log("已取消勾选");
      break;
    case "select":
      console.log(`已选择: "${request.value ?? ""}"`);
      break;
    case "get":
      console.log(response.result.value ?? "");
      break;
  }
}
