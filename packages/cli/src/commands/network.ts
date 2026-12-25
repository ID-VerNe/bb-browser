/**
 * network 命令 - 网络监控和拦截
 */

import type { Request, Response } from "@bb-browser/shared";
import { sendCommand } from "../client.js";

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

export async function networkCommand(
  subCommand: string,
  urlOrFilter?: string,
  options: NetworkOptions = {}
): Promise<void> {
  let since: Request["since"];
  if (subCommand === "requests" && options.since) {
    const num = parseInt(options.since, 10);
    since = (!isNaN(num) && String(num) === options.since)
      ? num
      : (options.since as Request["since"]);
  }

  // For `route`, --status sets the mock status code instead of filtering.
  const routeStatus = subCommand === "route" && options.status
    ? parseInt(options.status, 10)
    : NaN;

  const request: Request = {
    method: "network",
    action: subCommand as "requests" | "route" | "unroute" | "clear",
    url: subCommand === "route" || subCommand === "unroute" ? urlOrFilter : undefined,
    filter: subCommand === "requests" ? (options.filter ?? urlOrFilter) : undefined,
    limit: subCommand === "requests" ? options.limit : undefined,
    routeOptions: subCommand === "route" ? {
      abort: options.abort,
      body: options.body,
      ...(Number.isFinite(routeStatus) ? { status: routeStatus } : {}),
    } : undefined,
    withBody: subCommand === "requests" ? options.withBody : undefined,
    excludeStatic: subCommand === "requests" ? options.excludeStatic : undefined,
    since,
    httpMethod: subCommand === "requests" ? options.method : undefined,
    status: subCommand === "requests" ? options.status : undefined,
    tabId: options.tabId,
  };

  const send = options.send ?? sendCommand;
  const response = await send(request);

  // Failures first — `--json` must not turn a failed command into exit code 0.
  if (response.error) {
    if (options.json) {
      console.log(JSON.stringify(response));
      process.exitCode = 1;
      return;
    }
    throw new Error(response.error.message || "Network command failed");
  }

  const data = response.result;

  if (subCommand === "route" && Number(data?.routeCount ?? 0) < 1) {
    const message =
      `规则未生效：daemon 返回规则数 0（pattern: ${urlOrFilter}）。`;
    if (options.json) {
      console.error(message);
      console.log(JSON.stringify(response));
      process.exitCode = 1;
      return;
    }
    throw new Error(`${message}请确认 tab 仍然存活，或查看 daemon 日志。`);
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
      break;
    }

    case "route": {
      const routeCount = Number(data?.routeCount ?? 0);
      console.log(`已添加拦截规则: ${urlOrFilter}`);
      if (options.abort) {
        console.log("  行为: 阻止请求");
      } else if (options.body) {
        console.log("  行为: 返回 mock 数据");
      } else {
        console.log("  行为: 继续请求（不拦截，仅登记）");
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

    case "clear": {
      console.log("已清空网络请求记录");
      break;
    }

    default:
      throw new Error(`未知的 network 子命令: ${subCommand}`);
  }
}
