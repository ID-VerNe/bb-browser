/**
 * cookies 命令 - 查看、读取、写入、删除、清空页面 cookies
 *
 * 用法：
 *   bb-browser cookies [--filter <str>] --tab <tabId>
 *   bb-browser cookies list [--filter <str>] [--domain <d>] [--url <u>] --tab <tabId>
 *   bb-browser cookies get <name> [--domain <d>] [--url <u>] --tab <tabId>
 *   bb-browser cookies set <name> <value> [--url <u>] [--domain <d>] [--path <p>] [--expires <ts>] [--http-only] [--secure] [--same-site Strict|Lax|None] --tab <tabId>
 *   bb-browser cookies delete <name> [--domain <d>] [--url <u>] [--path <p>] --tab <tabId>
 *   bb-browser cookies clear [--all] --tab <tabId>
 */

import type { CookieInfo, CookieSameSite, Request, Response } from "@bb-browser/shared";
import { sendCommand } from "../client.js";
import { CliUsageError } from "../cli-errors.js";

export interface CookiesOptions {
  json?: boolean;
  tabId?: string | number;
  filter?: string;
  url?: string;
  domain?: string;
  path?: string;
  expires?: string;
  httpOnly?: boolean;
  secure?: boolean;
  sameSite?: string;
  all?: boolean;
}

const SAME_SITE_MAP: Record<string, CookieSameSite> = {
  strict: "Strict",
  lax: "Lax",
  none: "None",
};

function parseExpiresOption(raw: string): number {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new CliUsageError("无效的 --expires 值：不能为空（需为 Unix 秒时间戳或 ISO 日期字符串）");
  }
  const asNum = Number(trimmed);
  if (Number.isFinite(asNum)) {
    return asNum;
  }
  const parsedDate = Date.parse(trimmed);
  if (!Number.isNaN(parsedDate)) {
    return Math.floor(parsedDate / 1000);
  }
  throw new CliUsageError(
    `无效的 --expires 值: ${JSON.stringify(raw)}（需为 Unix 秒时间戳或 ISO 日期字符串）`,
  );
}

function parseSameSiteOption(raw: string): CookieSameSite {
  const normalized = SAME_SITE_MAP[raw.trim().toLowerCase()];
  if (!normalized) {
    throw new CliUsageError(
      `无效的 --same-site 值: ${JSON.stringify(raw)}（仅支持 Strict、Lax 或 None）`,
    );
  }
  return normalized;
}

function formatCookieLine(c: CookieInfo, includeValue = false): string {
  const flags: string[] = [];
  if (c.httpOnly) flags.push("httpOnly");
  if (c.secure) flags.push("secure");
  if (c.sameSite) flags.push(`sameSite=${c.sameSite}`);
  const expiresStr =
    c.expires > 0
      ? `expires=${new Date(c.expires * 1000).toISOString().split("T")[0]}`
      : "session";
  const flagStr = flags.length > 0 ? `  ${flags.join("  ")}` : "";
  const valueStr = includeValue ? `  value=${c.value}` : "";
  return `name=${c.name}${valueStr}  domain=${c.domain}  path=${c.path}${flagStr}  ${expiresStr}`;
}

export async function cookiesCommand(
  args: string[] = [],
  options: CookiesOptions = {},
): Promise<void> {
  const subCmd = args[0] ? args[0].toLowerCase() : "list";
  const request: Request = {
    method: "cookies",
    tabId: options.tabId,
  };

  if (subCmd === "list") {
    request.action = "list";
    if (options.filter !== undefined) request.filter = options.filter;
    if (options.domain !== undefined) request.domain = options.domain;
    if (options.url !== undefined) request.url = options.url;
  } else if (subCmd === "get") {
    const name = args[1];
    if (!name) {
      throw new CliUsageError("用法：bb-browser cookies get <name> [--domain <d>] [--url <u>] --tab <tabId>");
    }
    request.action = "get";
    request.name = name;
    if (options.domain !== undefined) request.domain = options.domain;
    if (options.url !== undefined) request.url = options.url;
  } else if (subCmd === "set") {
    const name = args[1];
    const value = args[2];
    if (!name || value === undefined) {
      throw new CliUsageError(
        "用法：bb-browser cookies set <name> <value> [--url <u>] [--domain <d>] [--path <p>] [--expires <ts>] [--http-only] [--secure] [--same-site Strict|Lax|None] --tab <tabId>",
      );
    }
    request.action = "set";
    request.name = name;
    request.value = value;
    if (options.url !== undefined) request.url = options.url;
    if (options.domain !== undefined) request.domain = options.domain;
    if (options.path !== undefined) request.path = options.path;
    if (options.expires !== undefined) request.expires = parseExpiresOption(options.expires);
    if (options.httpOnly !== undefined) request.httpOnly = options.httpOnly;
    if (options.secure !== undefined) request.secure = options.secure;
    if (options.sameSite !== undefined) request.sameSite = parseSameSiteOption(options.sameSite);
  } else if (subCmd === "delete") {
    const name = args[1];
    if (!name) {
      throw new CliUsageError(
        "用法：bb-browser cookies delete <name> [--domain <d>] [--url <u>] [--path <p>] --tab <tabId>",
      );
    }
    request.action = "delete";
    request.name = name;
    if (options.domain !== undefined) request.domain = options.domain;
    if (options.url !== undefined) request.url = options.url;
    if (options.path !== undefined) request.path = options.path;
  } else if (subCmd === "clear") {
    request.action = "clear";
    if (options.all !== undefined) request.all = options.all;
  } else {
    throw new CliUsageError(
      `未知的 cookies 子命令: ${args[0]}`,
      "支持：list（默认）、get <name>、set <name> <value>、delete <name>、clear [--all]",
    );
  }

  const response: Response = await sendCommand(request);

  if (options.json) {
    console.log(JSON.stringify(response));
    if (response.error) {
      process.exitCode = 1;
    }
    return;
  }

  if (response.error) {
    throw new Error(response.error.message || "Cookies command failed");
  }

  const data = response.result;

  if (subCmd === "list") {
    const cookies = data?.cookies || [];
    if (cookies.length === 0) {
      console.log("No cookies found");
      return;
    }
    console.log(`Cookies (${cookies.length}):\n`);
    for (const c of cookies) {
      console.log(formatCookieLine(c, false));
    }
    return;
  }

  if (subCmd === "get") {
    const matches = data?.cookies || (data?.cookie ? [data.cookie] : []);
    if (matches.length === 0) {
      console.log(`Cookie not found: ${request.name}`);
      return;
    }
    for (const c of matches) {
      console.log(formatCookieLine(c, true));
    }
    return;
  }

  if (subCmd === "set") {
    const c = data?.cookie;
    if (c) {
      console.log(`Set cookie: ${formatCookieLine(c, false)}`);
    } else {
      console.log(`Set cookie: ${request.name}`);
    }
    return;
  }

  if (subCmd === "delete") {
    const del = data?.cookieDeleted;
    const scope = del?.domain ? ` (domain=${del.domain})` : del?.url ? ` (url=${del.url})` : "";
    console.log(`Deleted cookie: ${del?.name ?? request.name}${scope}`);
    return;
  }

  if (subCmd === "clear") {
    const cleared = data?.cookieCleared;
    if (cleared?.all) {
      console.log("Cleared all browser cookies");
    } else {
      console.log(
        `Cleared ${cleared?.count ?? 0} cookie(s) for ${cleared?.origin ?? "current origin"}`,
      );
    }
  }
}
