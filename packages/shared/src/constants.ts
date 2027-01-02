/**
 * bb-browser 共享常量
 */

/** Daemon HTTP 服务端口 */
export const DAEMON_PORT = 19824;

declare const __BB_BROWSER_VERSION__: string;
declare const __BB_BROWSER_MIN_NODE_VERSION__: string;

/**
 * 构建版本（#194）。CLI 与 daemon 都从这份常量取值，release bundle 由根
 * `tsup.config.ts` 注入；未注入的开发/测试环境回落为 `0.0.0-dev`。
 */
export const BUILD_VERSION: string =
  typeof __BB_BROWSER_VERSION__ === "string" ? __BB_BROWSER_VERSION__ : "0.0.0-dev";

/**
 * 最低支持的 Node.js 版本。release bundle 由根 `tsup.config.ts` 从 `package.json`
 * 的 `engines.node` 注入；未注入的开发/测试环境回落为 `22.13.0`。
 */
export const MIN_NODE_VERSION: string =
  typeof __BB_BROWSER_MIN_NODE_VERSION__ === "string"
    ? __BB_BROWSER_MIN_NODE_VERSION__
    : "22.13.0";

/** Daemon 主机地址 */
export const DAEMON_HOST = "127.0.0.1";

/**
 * CLI ↔ daemon 协议版本（#38）。
 *
 * 与 npm 包的时间戳版本无关：只有请求/响应形状变化时才递增。daemon 在
 * GET /status 里回传它，CLI 复用旧 daemon 时发现不一致只提示、不重启。
 */
export const PROTOCOL_VERSION = 2;

/** 命令执行超时时间（毫秒） */
export const COMMAND_TIMEOUT = Number(process.env.BB_BROWSER_TIMEOUT) || 30000; // 默认 30 秒，可通过环境变量覆盖

/** `setTimeout` / Node 定时器接受的 32-bit 有符号毫秒上限（#183） */
export const MAX_TIMEOUT_MS = 2_147_483_647;

/** Default upper bound (ms) for a batch when `timeoutMs` is omitted. */
export const DEFAULT_BATCH_MAX_TIMEOUT_MS = 300_000;

/**
 * `eval` 超时错误文案（#183）。
 *
 * CLI 传输层和 daemon 派发层共用这段文案：既给出实际生效的阈值，也说清
 * 怎么调大（单条 `--timeout <ms>` 或默认值 `BB_BROWSER_TIMEOUT`），并提醒
 * 超时只放弃了等待，页面里的脚本可能已经产生部分副作用。
 */
export function formatEvalTimeoutMessage(timeoutMs: number): string {
  return (
    `eval timed out after ${timeoutMs}ms. ` +
    `The script may still be running in the page and may have already made changes — ` +
    `inspect the page state before retrying. ` +
    `Raise the limit per command with '--timeout <ms>' or change the default with BB_BROWSER_TIMEOUT.`
  );
}
