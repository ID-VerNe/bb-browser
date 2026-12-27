/**
 * cookies 命令 - 查看当前页面的 cookies
 *
 * 用法：
 *   bb-browser cookies --tab <tabId>
 *   bb-browser cookies --tab <tabId> --filter <name-or-domain>
 */

import type { Request, Response } from "@bb-browser/shared";
import { sendCommand } from "../client.js";
import { emitJsonResponse } from "../json-output.js";
import { unwrapCommandResponse } from "../cli-errors.js";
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
  /** Test seam — production uses the real daemon client. */
  send?: (request: Request) => Promise<Response>;
}

/** Pure request builder for `cookies [--filter <str>]`. */
export function buildCookiesRequest(
  parsed: ParsedArgs,
  defaults: RequestBuildDefaults = {},
): Request {
  const tabId = resolveTabId(parsed, defaults);
  return {
    method: "cookies",
    ...(parsed.flags.filter !== undefined ? { filter: parsed.flags.filter } : {}),
    ...(tabId !== undefined ? { tabId } : {}),
  };
}

export async function cookiesCommand(
  options: CookiesOptions = {}
): Promise<void> {
  const request = buildCookiesRequest(
    createParsedArgs("cookies", [], { filter: options.filter }),
    { defaultTabId: options.tabId },
  );

  const send = options.send ?? sendCommand;
  const response: Response = await send(request);
  const data = unwrapCommandResponse(response, "Cookies command failed");

  if (options.json) {
    emitJsonResponse(response);
    return;
  }

  const cookies = (data as any)?.cookies || [];

  if (cookies.length === 0) {
    console.log("No cookies found");
    return;
  }

  console.log(`Cookies (${cookies.length}):\n`);
  for (const c of cookies) {
    const flags: string[] = [];
    if (c.httpOnly) flags.push("httpOnly");
    if (c.secure) flags.push("secure");
    const expiresStr = c.expires > 0
      ? `expires=${new Date(c.expires * 1000).toISOString().split("T")[0]}`
      : "session";
    const flagStr = flags.length > 0 ? `  ${flags.join("  ")}` : "";
    console.log(`name=${c.name}  domain=${c.domain}  path=${c.path}${flagStr}  ${expiresStr}`);
  }
}
