/**
 * network 命令 - 网络监控和拦截
 */

import type { Request, Response } from "@bb-browser/shared";
import { sendCommand } from "../client.js";
import { CliCommandError, CliUsageError, unwrapCommandResponse } from "../cli-errors.js";
import type { ParsedArgs } from "../parse-args.js";
import {
  createParsedArgs,
  parseSinceValue,
  resolveTabId,
  type RequestBuildDefaults,
} from "../request-builder-utils.js";

/** Text mode previews only the head of a body; the rest needs `--json`. */
export const BODY_PREVIEW_CHARS = 200;

export function formatBodyPreview(body: string): string {
  if (body.length <= BODY_PREVIEW_CHARS) return body;
  return (
    `${body.slice(0, BODY_PREVIEW_CHARS)}…` +
    `（已截断，共 ${body.length} 字符，用 --json 查看完整内容）`
  );
}

export interface NetworkOptions {
  json?: boolean;
  abort?: boolean;
  body?: string;
  headers?: string[];
  resourceType?: string;
  withBody?: boolean;
  tabId?: string | number;
  since?: string;
  method?: string;
  status?: string;
  excludeStatic?: boolean;
  filter?: string;
  limit?: number;
  /** Test seam — production uses the daemon client. */
  send?: (request: Request) => Promise<Response>;
}

const VALID_NETWORK_SUBCOMMANDS = new Set([
  "requests",
  "route",
  "unroute",
  "routes",
  "offline",
  "clear",
]);

/**
 * Parse repeatable `--header "Name: Value"` CLI values into a header map.
 * Rejects malformed strings (missing colon, empty header name, or CR/LF)
 * before sending anything to the daemon.
 */
export function parseHeaderFlags(rawHeaders?: string[]): Record<string, string> | undefined {
  if (!rawHeaders || rawHeaders.length === 0) return undefined;
  const result: Record<string, string> = {};
  for (const raw of rawHeaders) {
    if (typeof raw !== "string") {
      throw new CliUsageError(`Invalid --header value: expected "Name: Value"`);
    }
    const colon = raw.indexOf(":");
    if (colon <= 0) {
      throw new CliUsageError(
        `Invalid --header ${JSON.stringify(raw)}: expected "Name: Value" with a non-empty header name`,
      );
    }
    const name = raw.slice(0, colon).trim();
    const value = raw.slice(colon + 1).trim();
    if (!name || /[\r\n]/.test(name) || /[\r\n]/.test(value)) {
      throw new CliUsageError(
        `Invalid --header ${JSON.stringify(raw)}: header name/value must not be empty or contain newlines`,
      );
    }
    result[name] = value;
  }
  return result;
}

/** Pure request builder for `network <requests|route|unroute|routes|offline|clear>`. */
export function buildNetworkRequest(
  parsed: ParsedArgs,
  defaults: RequestBuildDefaults = {},
): Request {
  const subCommand = parsed.args[0] || "requests";
  if (!VALID_NETWORK_SUBCOMMANDS.has(subCommand)) {
    throw new CliUsageError(`未知的 network 子命令: ${subCommand}`);
  }

  const urlOrFilter = parsed.args[1];
  const tabId = resolveTabId(parsed, defaults);

  const since = subCommand === "requests" ? parseSinceValue(parsed.flags.since) : undefined;

  // `--filter`/`--limit` are declared in network help; forward them instead
  // of silently dropping them (#355). A positional filter and `--filter`
  // naming different values is ambiguous, so reject it as a usage error.
  let requestsFilter: string | undefined;
  let requestsLimit: number | undefined;
  if (subCommand === "requests") {
    if (
      urlOrFilter !== undefined &&
      parsed.flags.filter !== undefined &&
      urlOrFilter !== parsed.flags.filter
    ) {
      throw new CliUsageError(
        `Conflicting network filters: positional ${JSON.stringify(urlOrFilter)} and --filter ${JSON.stringify(parsed.flags.filter)}; pass only one`,
      );
    }
    requestsFilter = parsed.flags.filter ?? urlOrFilter;
    if (parsed.flags.limit !== undefined) {
      const limit = Number(parsed.flags.limit);
      if (!Number.isInteger(limit) || limit <= 0) {
        throw new CliUsageError(
          `Invalid --limit ${JSON.stringify(parsed.flags.limit)}: expected a positive integer`,
        );
      }
      requestsLimit = limit;
    }
  }

  // For `route`, --status sets the mock status code instead of filtering.
  const routeStatus =
    subCommand === "route" && parsed.flags.status
      ? parseInt(parsed.flags.status, 10)
      : NaN;

  const parsedHeaders =
    subCommand === "route" ? parseHeaderFlags(parsed.flags.headers) : undefined;

  let offline: boolean | undefined;
  if (subCommand === "offline") {
    const normalized = urlOrFilter?.trim().toLowerCase();
    if (normalized === "on") {
      offline = true;
    } else if (normalized === "off") {
      offline = false;
    } else {
      throw new CliUsageError(
        `Invalid offline state ${JSON.stringify(urlOrFilter ?? "")}: expected "on" or "off"`,
      );
    }
  }

  const routeOptions =
    subCommand === "route"
      ? {
          ...(parsed.flags.abort ? { abort: true } : {}),
          ...(parsed.flags.body !== undefined ? { body: parsed.flags.body } : {}),
          ...(parsedHeaders ? { headers: parsedHeaders } : {}),
          ...(parsed.flags.resourceType ? { resourceType: parsed.flags.resourceType } : {}),
          ...(Number.isFinite(routeStatus) ? { status: routeStatus } : {}),
        }
      : subCommand === "unroute" && parsed.flags.resourceType
        ? { resourceType: parsed.flags.resourceType }
        : undefined;

  return {
    method: "network",
    action: subCommand as "requests" | "route" | "unroute" | "routes" | "offline" | "clear",
    ...((subCommand === "route" || subCommand === "unroute") && urlOrFilter !== undefined
      ? { url: urlOrFilter }
      : {}),
    ...(requestsFilter !== undefined ? { filter: requestsFilter } : {}),
    ...(requestsLimit !== undefined ? { limit: requestsLimit } : {}),
    ...(routeOptions !== undefined ? { routeOptions } : {}),
    ...(offline !== undefined ? { offline } : {}),
    ...(subCommand === "requests" && parsed.flags.withBody ? { withBody: true } : {}),
    ...(subCommand === "requests" && parsed.flags.excludeStatic ? { excludeStatic: true } : {}),
    ...(since !== undefined ? { since } : {}),
    ...(subCommand === "requests" && parsed.flags.method ? { httpMethod: parsed.flags.method } : {}),
    ...(subCommand === "requests" && parsed.flags.status ? { status: parsed.flags.status } : {}),
    ...(tabId !== undefined ? { tabId } : {}),
  };
}

export async function networkCommand(
  subCommand: string,
  urlOrFilter?: string,
  options: NetworkOptions = {}
): Promise<void> {
  const args = urlOrFilter !== undefined ? [subCommand, urlOrFilter] : [subCommand];
  const request = buildNetworkRequest(
    createParsedArgs("network", args, {
      abort: options.abort,
      body: options.body,
      headers: options.headers,
      resourceType: options.resourceType,
      withBody: options.withBody,
      since: options.since,
      method: options.method,
      status: options.status,
      excludeStatic: options.excludeStatic,
      filter: options.filter,
      limit: options.limit,
    }),
    { defaultTabId: options.tabId },
  );
  const parsedHeaders = request.routeOptions?.headers;

  const send = options.send ?? sendCommand;
  const response = await send(request);

  // Failures first — `--json` must not turn a failed command into exit code 0.
  const data = unwrapCommandResponse(response, "Network command failed");

  if (subCommand === "route" && Number(data.routeCount ?? 0) < 1) {
    throw new CliCommandError(
      `规则未生效：daemon 返回规则数 0（pattern: ${urlOrFilter}）。请确认 tab 仍然存活，或查看 daemon 日志。`,
    );
  }

  if (options.json) {
    console.log(JSON.stringify(response));
    return;
  }

  switch (subCommand) {
    case "requests": {
      const requests = data?.networkRequests || [];
      if (requests.length === 0) {
        console.log("没有网络请求记录");
        console.log("提示: 使用 network requests 会自动开始监控");
      } else {
        console.log(`网络请求 (${requests.length} 条):\n`);
        for (const req of requests) {
          const status = req.failed 
            ? `FAILED (${req.failureReason})` 
            : (req.status ? `${req.status} ${req.statusText || ''}` : 'pending');
          console.log(`${req.method} ${req.url}`);
          console.log(`  类型: ${req.type}, 状态: ${status}`);
          if (options.withBody) {
            const requestHeaderCount = req.requestHeaders ? Object.keys(req.requestHeaders).length : 0;
            const responseHeaderCount = req.responseHeaders ? Object.keys(req.responseHeaders).length : 0;
            console.log(`  请求头: ${requestHeaderCount}, 响应头: ${responseHeaderCount}`);
            if (req.requestBody !== undefined) {
              console.log(`  请求体: ${formatBodyPreview(req.requestBody)}`);
            }
            if (req.responseBody !== undefined) {
              console.log(`  响应体: ${formatBodyPreview(req.responseBody)}`);
            }
            if (req.bodyError) {
              console.log(`  Body错误: ${req.bodyError}`);
            }
          }
          console.log("");
        }
      }
      if (data?.cursor !== undefined) {
        console.log(`cursor: ${data.cursor}`);
      }
      break;
    }

    case "route": {
      const routeCount = Number(data?.routeCount ?? 0);
      console.log(`已添加拦截规则: ${urlOrFilter}`);
      if (options.resourceType) {
        console.log(`  资源类型: ${options.resourceType}`);
      }
      if (options.abort) {
        console.log("  行为: 阻止请求");
      } else if (options.body !== undefined) {
        console.log("  行为: 返回 mock 数据");
      } else {
        console.log("  行为: 继续请求（不拦截，仅登记）");
      }
      if (parsedHeaders && Object.keys(parsedHeaders).length > 0) {
        console.log(`  响应头: ${Object.keys(parsedHeaders).join(", ")}`);
      }
      console.log(`当前规则数: ${routeCount}`);
      break;
    }

    case "unroute": {
      const routeCount = Number(data?.routeCount ?? 0);
      if (urlOrFilter) {
        console.log(`已移除拦截规则: ${urlOrFilter}`);
      } else {
        console.log("已移除所有拦截规则");
      }
      console.log(`剩余规则数: ${routeCount}`);
      break;
    }

    case "routes": {
      const routes = data?.networkRoutes ?? [];
      if (routes.length === 0) {
        console.log("当前没有活跃的拦截规则");
      } else {
        console.log(`活跃拦截规则 (${routes.length} 条):`);
        for (const r of routes) {
          const typeTag = r.resourceType ? ` [${r.resourceType}]` : "";
          const statusTag = r.action === "fulfill" ? ` status=${r.status}` : "";
          const headerCount = Object.keys(r.headers ?? {}).length;
          const headerTag = headerCount > 0 ? ` headers=${headerCount}` : "";
          console.log(`  ${r.pattern}${typeTag} -> ${r.action}${statusTag}${headerTag}`);
        }
      }
      break;
    }

    case "offline": {
      console.log(data?.offline ? "已开启离线模式 (offline)" : "已关闭离线模式 (online)");
      break;
    }

    case "clear": {
      console.log("已清空网络请求记录");
      break;
    }

    default:
      throw new Error(`未知的 network 子命令: ${subCommand}`);
  }
}
