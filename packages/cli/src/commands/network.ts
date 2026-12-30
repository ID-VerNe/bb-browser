/**
 * network 命令 - 网络监控和拦截
 */

import type { Request, Response } from "@bb-browser/shared";
import { sendCommand } from "../client.js";
import { CliCommandError, CliUsageError, unwrapCommandResponse } from "../cli-errors.js";
import { getCliLocale, type Locale } from "../i18n.js";
import type { ParsedArgs } from "../parse-args.js";
import {
  createParsedArgs,
  parseHttpStatusCode,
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

/**
 * Text-mode copy for a per-request `bodyError` (#358).
 *
 * `Network.getResponseBody` is evaluated at query time and only works while
 * CDP still holds the response resource. After a reload/navigation the
 * resource is released and Chrome returns "No resource with given
 * identifier found". The warning explains the likely cause and the
 * immediate-query / save-before-navigation workaround. `--json` keeps the
 * raw `bodyError` field untouched; this copy is text-mode only.
 */
const BODY_ERROR_COPY: Record<
  Locale,
  {
    title: string;
    releasedCause: string;
    releasedAdvice: string;
    genericCause: string;
    genericAdvice: string;
  }
> = {
  "zh-CN": {
    title: "响应体获取失败（bodyError）",
    releasedCause:
      "可能原因：响应体依赖 CDP 资源存活；请求完成后若发生 reload 或导航，该响应资源可能已被浏览器回收，无法再通过 Network.getResponseBody 补取。",
    releasedAdvice:
      "建议：在请求完成后、reload/导航前立即执行 bb-browser network requests <filter> --with-body --json --tab <id>；若提交后必然跳转，请在跳转前把响应体保存到文件，或改用 eval/fetch 重新请求。",
    genericCause:
      "可能原因：CDP 未能返回该请求的响应体（资源可能已被回收、响应体过大，或请求尚未完成）。",
    genericAdvice:
      "建议：在请求完成后立即用 --with-body 查询；若页面已经 reload/导航，旧响应体通常无法补取，可在导航前保存或重新发起请求。",
  },
  en: {
    title: "Response body unavailable (bodyError)",
    releasedCause:
      "Likely cause: the response body depends on the CDP resource still being alive. If the page reloaded or navigated after the request finished, the browser may have released that resource, so Network.getResponseBody can no longer fetch it.",
    releasedAdvice:
      "Fix: run `bb-browser network requests <filter> --with-body --json --tab <id>` immediately after the request completes and before reload/navigation. If submitting always navigates away, save the body to a file before navigating, or re-request it via eval/fetch.",
    genericCause:
      "Likely cause: CDP could not return this response body (the resource may have been released, the body may be too large, or the request has not finished).",
    genericAdvice:
      "Fix: query with --with-body immediately after the request completes. If the page already reloaded/navigated, the old body usually cannot be recovered; save it before navigating or re-issue the request.",
  },
};

/** Chrome's canonical "resource already released" error for getResponseBody. */
const RELEASED_RESOURCE_PATTERN =
  /no resource with given identifier|resource.{0,40}identifier|no resource found/i;

export function isReleasedResponseBodyError(rawError: string): boolean {
  return RELEASED_RESOURCE_PATTERN.test(rawError);
}

/**
 * Render the multi-line prominent warning for a request whose body fetch
 * failed. The raw CDP error is preserved on the title line.
 */
export function formatBodyErrorWarning(rawError: string, locale: Locale): string {
  const copy = BODY_ERROR_COPY[locale];
  const released = isReleasedResponseBodyError(rawError);
  const cause = released ? copy.releasedCause : copy.genericCause;
  const advice = released ? copy.releasedAdvice : copy.genericAdvice;
  return [
    `  ⚠ ${copy.title}: ${rawError}`,
    `    ${cause}`,
    `    ${advice}`,
  ].join("\n");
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
  /** requests：URL/文字过滤（与位置参数等价，二者不一致时报 usage 错）。 */
  filter?: string;
  /** requests：返回条数上限（正整数）。 */
  limit?: number;
  /**
   * 原始 `--limit` token（真实 argv 下保留，用于严格校验）。
   * 缺省时回退到已转换的 `limit`（batch JSON / 编程式调用）。
   */
  limitRaw?: string;
  /** Test seam — production uses the daemon client. */
  send?: (request: Request) => Promise<Response>;
  /** Test seam / explicit locale override; defaults to getCliLocale(). */
  locale?: Locale;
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

/**
 * Strict positive-integer validation for `network requests --limit`.
 *
 * Real argv tokens are checked as raw strings so decimals (`1.5`), exponent
 * notation (`1e3`), trailing garbage (`5foo`), signs, leading zeros, and empty
 * values are rejected and the error echoes the original token. Numeric inputs
 * (batch JSON / programmatic callers) are validated as integers. The global
 * `--limit` parser intentionally keeps loose `parseInt` semantics for other
 * commands (e.g. `find`); this strict check is scoped to network requests.
 */
const STRICT_POSITIVE_INTEGER = /^[1-9]\d*$/;

function describeLimitInput(value: unknown): string {
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "NaN";
  return String(value);
}

export function parseNetworkLimit(value: unknown): number {
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (STRICT_POSITIVE_INTEGER.test(trimmed)) return Number(trimmed);
    throw new CliUsageError(
      `Invalid --limit ${describeLimitInput(value)}: expected a positive integer ` +
        "(1-9 followed by digits; no decimals, exponent, sign, leading zeros, or trailing characters)",
    );
  }
  if (typeof value === "number" && Number.isInteger(value) && value > 0) {
    return value;
  }
  throw new CliUsageError(
    `Invalid --limit ${describeLimitInput(value)}: expected a positive integer`,
  );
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

  // `--filter`/`--limit` are declared for `requests` in network help and the
  // daemon already supports them; forward them instead of silently dropping
  // them (#355). A positional filter and a differing `--filter` value are
  // ambiguous, so reject the invocation with a usage error rather than
  // silently preferring one side.
  let requestsFilter: string | undefined;
  let requestsLimit: number | undefined;
  if (subCommand === "requests") {
    if (
      urlOrFilter !== undefined &&
      parsed.flags.filter !== undefined &&
      urlOrFilter !== parsed.flags.filter
    ) {
      throw new CliUsageError(
        `Conflicting network filters: positional ${JSON.stringify(urlOrFilter)} and ` +
          `--filter ${JSON.stringify(parsed.flags.filter)} have different values; ` +
          "pass the filter only once (positional argument or --filter)",
      );
    }
    requestsFilter = parsed.flags.filter ?? urlOrFilter;

    // Prefer the raw argv token when available: the global int parser truncates
    // "1.5"/"5foo" and turns "abc" into NaN, which would lose the original input.
    const hasLimit =
      parsed.flags.limit !== undefined || parsed.rawValues?.limit !== undefined;
    if (hasLimit) {
      const limitInput =
        parsed.rawValues?.limit !== undefined
          ? parsed.rawValues.limit
          : parsed.flags.limit;
      requestsLimit = parseNetworkLimit(limitInput);
    }
  }

  // For `route`, --status sets the mock status code instead of filtering.
  const routeStatus =
    subCommand === "route" && parsed.flags.status !== undefined
      ? parseHttpStatusCode(parsed.flags.status)
      : undefined;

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
          ...(routeStatus !== undefined ? { status: routeStatus } : {}),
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
    createParsedArgs(
      "network",
      args,
      {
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
      },
      options.limitRaw !== undefined ? { limit: options.limitRaw } : undefined,
    ),
    { defaultTabId: options.tabId },
  );
  const parsedHeaders = request.routeOptions?.headers;

  const send = options.send ?? sendCommand;
  const response = await send(request);

  // Failures first — `--json` must not turn a failed command into exit code 0.
  const data = unwrapCommandResponse(response, "Network command failed", { json: options.json });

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
      const locale = options.locale ?? getCliLocale();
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
              console.log(formatBodyErrorWarning(req.bodyError, locale));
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
