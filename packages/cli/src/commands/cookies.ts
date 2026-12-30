/**
 * cookies 命令 - 查询、写入、删除或清理 cookie
 *
 * 用法：
 *   bb-browser cookies [list] [--filter <str>] --tab <tabId>
 *   bb-browser cookies get <name> [--url <url>|--domain <domain>] [--path <path>] --tab <tabId>
 *   bb-browser cookies set <name> <value> [--url <url>|--domain <domain>] [--path <path>]
 *       [--expires <unix-seconds>] [--same-site strict|lax|none] [--secure] [--http-only] --tab <tabId>
 *   bb-browser cookies delete <name> [--url <url>|--domain <domain>] [--path <path>] --tab <tabId>
 *   bb-browser cookies clear [--all] [--url <url>|--domain <domain>] [--path <path>] --tab <tabId>
 */

import type { Request, Response } from "@bb-browser/shared";
import { sendCommand } from "../client.js";
import { emitJsonResponse } from "../json-output.js";
import { CliUsageError, unwrapCommandResponse } from "../cli-errors.js";
import type { ParsedArgs } from "../parse-args.js";
import {
  createParsedArgs,
  resolveTabId,
  type RequestBuildDefaults,
} from "../request-builder-utils.js";

export interface CookiesOptions {
  json?: boolean;
  tabId?: string | number;
  filter?: string;
  parsed?: ParsedArgs;
  /** Test seam — production uses the real daemon client. */
  send?: (request: Request) => Promise<Response>;
}

const MUTATING_ACTIONS = new Set(["set", "delete", "clear"]);

/** Pure request builder for cookie list/get/set/delete/clear. */
export function buildCookiesRequest(
  parsed: ParsedArgs,
  defaults: RequestBuildDefaults = {},
): Request {
  const tabId = resolveTabId(parsed, defaults);
  const args = parsed.args;
  const flags = parsed.flags;
  const action = (args[0] ?? "list") as Request["action"];

  if (!["list", "get", "set", "delete", "clear"].includes(action ?? "")) {
    throw new CliUsageError(
      `未知 cookies 子命令 "${String(action)}"。支持 list、get、set、delete、clear。`,
    );
  }

  const request: Request = {
    method: "cookies",
    action,
    ...(tabId !== undefined ? { tabId } : {}),
    ...(flags.filter !== undefined ? { filter: String(flags.filter) } : {}),
    ...(flags.url !== undefined ? { url: String(flags.url) } : {}),
    ...(flags.domain !== undefined ? { domain: String(flags.domain) } : {}),
    ...(flags.cookiePath !== undefined ? { cookiePath: String(flags.cookiePath) } : {}),
    ...(flags.expires !== undefined ? { expires: Number(flags.expires) } : {}),
    ...(flags.sameSite !== undefined ? { sameSite: String(flags.sameSite) as Request["sameSite"] } : {}),
    ...(flags.secure === true ? { secure: true } : {}),
    ...(flags.httpOnly === true ? { httpOnly: true } : {}),
    ...(flags.all === true ? { all: true } : {}),
  };

  if (action === "get" || action === "delete") {
    const name = args[1];
    if (!name) {
      throw new CliUsageError(`用法：bb-browser cookies ${action} <name> [options] --tab <tabId>`);
    }
    request.name = name;
  }

  if (action === "set") {
    const name = args[1];
    const value = args[2];
    if (!name || value === undefined) {
      throw new CliUsageError(
        "用法：bb-browser cookies set <name> <value> [options] --tab <tabId>",
      );
    }
    request.name = name;
    request.value = value;
  }

  return request;
}

function formatCookieExpires(expires: number): string {
  if (!expires || expires <= 0) return "session";
  return new Date(expires * 1000).toISOString().split("T")[0] ?? String(expires);
}

function printCookieList(data: any): void {
  const cookies = (data?.cookies ?? []) as Array<Record<string, unknown>>;
  if (cookies.length === 0) {
    console.log("No cookies found");
    return;
  }

  console.log(`Cookies (${cookies.length}):\n`);
  for (const c of cookies) {
    const flags: string[] = [];
    if (c.httpOnly) flags.push("httpOnly");
    if (c.secure) flags.push("secure");
    if (c.sameSite) flags.push(`sameSite=${c.sameSite}`);
    const flagStr = flags.length > 0 ? `  ${flags.join("  ")}` : "";
    console.log(
      `name=${c.name}  domain=${c.domain}  path=${c.path}${flagStr}  expires=${formatCookieExpires(Number(c.expires ?? 0))}`,
    );
  }
}

function printMutationResult(data: any, action: string): void {
  if (action === "set") {
    console.log(`Cookie set: ${data?.name ?? ""} (${data?.domain ?? ""}${data?.path ?? "/"})`);
  } else if (action === "delete") {
    console.log(`Cookie deleted: ${data?.name ?? ""}`);
  } else if (action === "clear") {
    console.log(`Cookies cleared: ${Number(data?.count ?? 0)}${data?.all ? " (all origins)" : " (current origin)"}`);
  }
}

export async function cookiesCommand(
  options: CookiesOptions = {},
): Promise<void> {
  const parsed = options.parsed ?? createParsedArgs(
    "cookies",
    [],
    { filter: options.filter },
  );
  const request = buildCookiesRequest(parsed, { defaultTabId: options.tabId });
  const action = request.action ?? "list";

  const send = options.send ?? sendCommand;
  const response: Response = await send(request);
  const data = unwrapCommandResponse(response, "Cookies command failed", { json: options.json });

  if (options.json) {
    emitJsonResponse(response);
    return;
  }

  if (MUTATING_ACTIONS.has(action)) {
    printMutationResult(data, action);
    return;
  }
  printCookieList(data);
}
