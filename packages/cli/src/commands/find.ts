/**
 * find 命令 - 按 CSS / 文本 / 角色 / label / testid 查找元素（#298）
 *
 * 用法：
 *   bb-browser find <role|text|label|testid|css> <query> [action] [action-args...]
 *       [--name <name>] [--exact] [--nth <i>] [--limit <n>] --tab <tabId>
 *
 * 不带 action 时返回匹配列表；带 action 时解析命中元素并复用对应交互命令。
 */

import type { FindLocatorKind, Request, Response } from "@bb-browser/shared";
import { sendCommand, type SendCommandOptions } from "../client.js";
import { CliUsageError, unwrapCommandResponse } from "../cli-errors.js";
import { printResultWarning } from "../result-warning.js";
import type { ParsedArgs } from "../parse-args.js";
import {
  createParsedArgs,
  resolveTabId,
  type RequestBuildDefaults,
} from "../request-builder-utils.js";

const FIND_KINDS: readonly FindLocatorKind[] = ["role", "text", "label", "testid", "css"];

const FIND_ACTIONS = [
  "click",
  "dblclick",
  "hover",
  "fill",
  "type",
  "check",
  "uncheck",
  "select",
  "get",
] as const;

export interface FindOptions {
  json?: boolean;
  tabId?: string | number;
  name?: string;
  exact?: boolean;
  nth?: number;
  limit?: number;
  /** Test seams. */
  send?: (request: Request) => Promise<Response>;
  ensure?: () => Promise<void>;
}

/** Pure request builder for `find <kind> <query> [action ...]`. */
export function buildFindRequest(
  parsed: ParsedArgs,
  defaults: RequestBuildDefaults = {},
): Request {
  const kind = parsed.args[0];
  const query = parsed.args[1];
  if (!kind || !query) {
    throw new CliUsageError(
      "用法：bb-browser find <role|text|label|testid|css> <query> [action] [action-args...] --tab <tabId>",
    );
  }
  if (!FIND_KINDS.includes(kind as FindLocatorKind)) {
    throw new CliUsageError(
      `未知 locator 种类 "${kind}"，支持：${FIND_KINDS.join(" | ")}`,
    );
  }

  const action = parsed.args[2];
  const actionArgs = action ? parsed.args.slice(3) : undefined;
  if (action && !FIND_ACTIONS.includes(action as (typeof FIND_ACTIONS)[number])) {
    throw new CliUsageError(
      `find 不支持动作 "${action}"，支持：${FIND_ACTIONS.join(", ")}`,
    );
  }

  const tabId = resolveTabId(parsed, defaults);
  const nth = parsed.flags.nth;
  const limit = parsed.flags.limit;

  return {
    method: "find",
    findKind: kind as FindLocatorKind,
    findQuery: query,
    ...(parsed.flags.name ? { findName: parsed.flags.name } : {}),
    ...(parsed.flags.exact ? { findExact: true } : {}),
    ...(typeof nth === "number" ? { nth } : {}),
    ...(typeof limit === "number" ? { findLimit: limit } : {}),
    ...(action ? { findAction: action } : {}),
    ...(actionArgs && actionArgs.length > 0 ? { findActionArgs: actionArgs } : {}),
    ...(tabId !== undefined ? { tabId } : {}),
  };
}

function describeMatch(m: {
  index: number;
  tag?: string;
  role?: string;
  name?: string;
  visible?: boolean;
  box?: { x: number; y: number; width: number; height: number };
}): string {
  const head = m.role ? `role=${m.role}` : m.tag ? `<${m.tag}>` : "element";
  const name = m.name ? ` "${m.name}"` : "";
  const vis = m.visible === false ? " [hidden]" : "";
  const box = m.box
    ? ` @(${Math.round(m.box.x)},${Math.round(m.box.y)}) ${Math.round(m.box.width)}x${Math.round(m.box.height)}`
    : "";
  return `[${m.index}] ${head}${name}${vis}${box}`;
}

export async function findCommand(
  kind: string,
  query: string,
  action: string | undefined,
  actionArgs: string[],
  options: FindOptions = {},
): Promise<void> {
  const request = buildFindRequest(
    createParsedArgs(
      "find",
      [kind, query, ...(action ? [action, ...actionArgs] : [])],
      {
        name: options.name,
        exact: options.exact,
        nth: options.nth,
        limit: options.limit,
      },
    ),
    { defaultTabId: options.tabId },
  );

  const send =
    options.send ??
    ((request: Request, sendOptions?: SendCommandOptions) =>
      sendCommand(request, { ...sendOptions, ensure: options.ensure }));
  const response: Response = await send(request);
  const result = unwrapCommandResponse(response, "find failed");

  if (options.json) {
    console.log(JSON.stringify(response, null, 2));
    return;
  }

  if (action) {
    const role = result.role ?? "element";
    const name = result.name ? ` "${result.name}"` : "";
    console.log(`已执行 ${action}: ${role}${name}`);
    printResultWarning(response);
    return;
  }

  const matches = result.matches ?? [];
  if (matches.length === 0) {
    console.log(`无匹配元素（${kind}=${query}）`);
  } else {
    console.log(`匹配 ${result.matchCount ?? matches.length} 个元素：`);
    for (const m of matches) {
      console.log(describeMatch(m));
    }
  }
  printResultWarning(response);
}
