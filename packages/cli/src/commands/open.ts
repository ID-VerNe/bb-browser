/**
 * open 命令 - 打开指定 URL
 * 
 * 用法：
 *   bb-browser open <url>                # 在新 tab 中打开
 *   bb-browser open <url> --tab current  # 在当前 tab 中打开
 *   bb-browser open <url> --tab 123      # 在指定 tabId 的 tab 中打开
 */

import type { Request, Response } from "@bb-browser/shared";
import { sendCommand } from "../client.js";
import { ensureDaemonRunning } from "../daemon-manager.js";
import { getSiteHintForDomain } from "./site.js";

export interface OpenOptions {
  json?: boolean;
  tab?: string;  // "current" | tabId | undefined（新建 tab）
}

export function resolveOpenTabOption(tab: string): string {
  return tab;
}

/** scheme 分隔符：`xxx:` */
const SCHEME_PATTERN = /^([A-Za-z][A-Za-z0-9+.-]*):/;
/** `host:port` —— 冒号后是纯数字端口，不是 scheme */
const HOST_PORT_PATTERN = /^[A-Za-z0-9._-]+:\d+(?:[/?#]|$)/;
/** 已知 scheme：这些原样交给 daemon，不再补协议 */
const KNOWN_SCHEMES = new Set(["http:", "https:", "file:", "about:"]);

/**
 * 归一化 `open` 的 URL：只给「看起来像主机」的输入补 `https://`。
 *
 * - 无 scheme（`example.com`、`localhost`）→ 补 `https://`；
 * - 已知 scheme（`http:` / `https:` / `file:` / `about:`，大小写不敏感）→ 原样；
 * - `host:port`（`localhost:3000`、`127.0.0.1:8799`）→ 是主机加端口而非 scheme，补 `https://`；
 * - 其他未知 scheme（`javascript:`、`mailto:`）→ 原样，交给 daemon 的
 *   `assertNavigableUrl` 明确拒绝，避免留下一个只会超时的错误页标签。
 */
export function normalizeOpenUrl(url: string): string {
  const trimmed = url.trim();
  if (!trimmed) return trimmed;

  const match = SCHEME_PATTERN.exec(trimmed);
  // 没有 scheme：当作主机补 https
  if (!match) return `https://${trimmed}`;

  const scheme = `${match[1].toLowerCase()}:`;
  if (KNOWN_SCHEMES.has(scheme)) return trimmed;
  // `host:port` 只有在冒号前不是已知 scheme 时才当主机，顺序不能反
  if (HOST_PORT_PATTERN.test(trimmed)) return `https://${trimmed}`;
  return trimmed;
}

export async function openCommand(
  url: string,
  options: OpenOptions = {}
): Promise<void> {
  // 验证 URL
  if (!url) {
    throw new Error("缺少 URL 参数");
  }

  // 确保 Daemon 运行
  await ensureDaemonRunning();

  // 补全 URL 协议
  const normalizedUrl = normalizeOpenUrl(url);

  // 构造请求
  const request: Request = {
    method: "open",
    url: normalizedUrl,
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
  const response: Response = await sendCommand(request);

  // 输出结果
  if (options.json) {
    console.log(JSON.stringify(response, null, 2));
  } else {
    if (response.result) {
      const tab = response.result?.tab ?? response.result?.tabId;
      if (tab) {
        console.log(`tab: ${tab}`);
      }
      console.log(`url: ${response.result?.url ?? normalizedUrl}`);
      if (response.result?.title) {
        console.log(`title: ${response.result.title}`);
      }
      if (response.result?.tab && response.result?.tabId && response.result.tab !== response.result.tabId) {
        console.log(`targetId: ${response.result.tabId}`);
      }
      // 提示：如果该域名有 site adapter，引导使用
      const siteHint = getSiteHintForDomain(normalizedUrl);
      if (siteHint) {
        console.log(`\nhint: ${siteHint}`);
      }
    } else {
      console.error(`错误: ${response.error?.message}`);
      process.exit(1);
    }
  }
}
