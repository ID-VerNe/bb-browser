/**
 * read 命令 - 提取页面可读 Markdown（支持活动标签页和直接 URL 获取，以及 llms.txt 发现）
 *
 * 用法：
 *   bb-browser read --tab <tabId> [--selector <sel>] [--outline] [--filter <pattern>] [--raw] [--json]
 *   bb-browser read <url> [--llms index|full] [--require-md] [--outline] [--filter <pattern>] [--raw] [--json]
 */

import { randomBytes } from "node:crypto";
import {
  fetchReadableUrl,
  isProcessAlive,
  readDaemonJson,
  type Request,
  type Response,
} from "@bb-browser/shared";
import { sendCommand } from "../client.js";
import { CliUsageError, unwrapCommandResponse } from "../cli-errors.js";
import { ensureDaemonReady, type DaemonEnsureFn } from "../daemon-command.js";
import { daemonCommand } from "../daemon-manager.js";
import { emitJsonResponse } from "../json-output.js";
import type { ParsedArgs } from "../parse-args.js";
import {
  createParsedArgs,
  resolveTabId,
  type RequestBuildDefaults,
} from "../request-builder-utils.js";

export interface ReadOptions {
  json?: boolean;
  tabId?: string | number;
  outline?: boolean;
  filter?: string;
  selector?: string;
  raw?: boolean;
  llms?: string;
  requireMd?: boolean;
  timeoutMs?: number;
  allowedDomains?: string;
  contentBoundaries?: boolean;
  /** Test seams — production uses real daemon client and fetch. */
  send?: (request: Request, timeoutMs?: number) => Promise<Response>;
  ensure?: DaemonEnsureFn;
  fetchImpl?: typeof fetch;
  /** Override running-daemon detection for direct URL mode in tests. */
  isDaemonRunning?: () => boolean | Promise<boolean>;
}

const VALID_LLMS_MODES = new Set(["index", "full"]);

/** Pure request builder for `read [url] [flags]`. */
export function buildReadRequest(
  parsed: ParsedArgs,
  defaults: RequestBuildDefaults = {},
): Request {
  const url = parsed.args[0];
  const tabId = resolveTabId(parsed, defaults);

  const rawLlms = parsed.flags.llms;
  if (rawLlms !== undefined && !VALID_LLMS_MODES.has(rawLlms)) {
    throw new CliUsageError(
      `Invalid --llms value ${JSON.stringify(rawLlms)} (expected "index" or "full")`,
      "用法：bb-browser read <url> --llms index|full",
    );
  }
  const llms = rawLlms as "index" | "full" | undefined;

  if (!url && tabId === undefined && defaults.mode !== "batch") {
    throw new CliUsageError(
      "Missing --tab or <url>. Run 'bb-browser tab list' to see open tabs, or pass a URL directly.",
      "用法：bb-browser read [url] [--tab <tabId>] [--outline] [--filter <pattern>] [--selector <sel>] [--raw] [--llms index|full] [--require-md]",
    );
  }

  if (!url && llms !== undefined) {
    throw new CliUsageError(
      "--llms requires a direct URL argument",
      "用法：bb-browser read <url> --llms index|full",
    );
  }

  if (!url && parsed.flags.requireMd) {
    throw new CliUsageError(
      "--require-md requires a direct URL argument",
      "用法：bb-browser read <url> --require-md",
    );
  }

  return {
    method: "read",
    ...(url ? { url } : {}),
    ...(tabId !== undefined ? { tabId } : {}),
    ...(parsed.flags.outline ? { outline: true } : {}),
    ...(parsed.flags.filter !== undefined ? { filter: parsed.flags.filter } : {}),
    ...(parsed.flags.selector !== undefined ? { selector: parsed.flags.selector } : {}),
    ...(parsed.flags.raw ? { raw: true } : {}),
    ...(llms !== undefined ? { llms } : {}),
    ...(parsed.flags.requireMd ? { requireMd: true } : {}),
  };
}

// ---------------------------------------------------------------------------
// Standalone direct-URL security helpers (mirror packages/daemon/src/security.ts)
// ---------------------------------------------------------------------------

const ALLOWED_DOMAIN_HOST_PATTERN =
  /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/;

function parseDirectAllowedDomains(raw?: string): string[] {
  if (!raw) return [];
  const result: string[] = [];
  const seen = new Set<string>();
  for (const token of raw.split(",")) {
    const normalized = token.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
    if (!normalized) continue;
    if (normalized.startsWith("*.")) {
      const base = normalized.slice(2);
      if (!base || base.includes("*") || !ALLOWED_DOMAIN_HOST_PATTERN.test(base)) {
        throw new Error(
          `Invalid --allowed-domains pattern "${token.trim()}": wildcard patterns must be dot-separated subdomains like "*.example.com"`,
        );
      }
    } else if (normalized.includes("*")) {
      throw new Error(
        `Invalid --allowed-domains pattern "${token.trim()}": wildcard must be a dot-separated subdomain prefix like "*.example.com"`,
      );
    }
    if (!seen.has(normalized)) {
      seen.add(normalized);
      result.push(normalized);
    }
  }
  return result;
}

function isDirectHostAllowed(hostname: string, allowedDomains: readonly string[]): boolean {
  if (allowedDomains.length === 0) return true;
  const host = hostname.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  if (!host) return false;
  for (const pattern of allowedDomains) {
    if (pattern.startsWith("*.")) {
      const suffix = pattern.slice(1);
      if (host.length > suffix.length && host.endsWith(suffix)) return true;
    } else if (host === pattern) {
      return true;
    }
  }
  return false;
}

function assertDirectDomainAllowed(rawUrl: string, allowedDomains: readonly string[]): void {
  if (allowedDomains.length === 0) return;
  let hostname = "";
  try {
    hostname = new URL(rawUrl).hostname;
  } catch {
    hostname = "";
  }
  if (!hostname || !isDirectHostAllowed(hostname, allowedDomains)) {
    throw new Error(
      `Domain "${hostname || rawUrl}" is blocked by --allowed-domains (${allowedDomains.join(", ")})`,
    );
  }
}

function wrapDirectContentBoundary(content: string, url: string): string {
  const nonce = randomBytes(16).toString("hex");
  let origin: string | undefined;
  try {
    const parsed = new URL(url);
    origin = parsed.origin && parsed.origin !== "null" ? parsed.origin : undefined;
  } catch {
    origin = undefined;
  }
  const attrs = [`nonce="${nonce}"`, `type="read"`];
  if (origin) attrs.push(`origin="${origin}"`);
  return (
    `<<<BB_BROWSER_UNTRUSTED_CONTENT ${attrs.join(" ")}>>>\n` +
    `${content}\n` +
    `<<<END_BB_BROWSER_UNTRUSTED_CONTENT nonce="${nonce}">>>`
  );
}

async function detectRunningDaemon(): Promise<boolean> {
  const info = await readDaemonJson();
  return Boolean(info && isProcessAlive(info.pid));
}

async function runDirectReadStandalone(
  request: Request,
  options: ReadOptions,
): Promise<Response> {
  try {
    const rawDomains =
      options.allowedDomains?.trim() || process.env.BB_ALLOWED_DOMAINS?.trim() || "";
    const allowedDomains = parseDirectAllowedDomains(rawDomains);
    const contentBoundaries =
      options.contentBoundaries === true ||
      process.env.BB_CONTENT_BOUNDARIES === "1" ||
      process.env.BB_CONTENT_BOUNDARIES === "true";

    const readResult = await fetchReadableUrl(request.url!, {
      llms: request.llms,
      requireMd: request.requireMd,
      raw: request.raw,
      filter: request.filter,
      outline: request.outline,
      selector: request.selector,
      timeoutMs: request.timeoutMs ?? options.timeoutMs,
      fetchImpl: options.fetchImpl,
      assertUrlAllowed: (hopUrl: string) => {
        assertDirectDomainAllowed(hopUrl, allowedDomains);
      },
    });

    const content = contentBoundaries
      ? wrapDirectContentBoundary(readResult.content, readResult.url)
      : readResult.content;

    return {
      result: {
        content,
        url: readResult.url,
        source: readResult.source,
        ...(readResult.title ? { title: readResult.title } : {}),
        ...(readResult.outline ? { outline: readResult.outline } : {}),
        ...(readResult.contentType ? { contentType: readResult.contentType } : {}),
      },
    };
  } catch (error) {
    return {
      error: {
        message: error instanceof Error ? error.message : String(error),
      },
    };
  }
}

export async function readCommand(
  url: string | undefined,
  options: ReadOptions = {},
): Promise<void> {
  const request = buildReadRequest(
    createParsedArgs("read", url ? [url] : [], {
      outline: options.outline,
      filter: options.filter,
      selector: options.selector,
      raw: options.raw,
      llms: options.llms,
      requireMd: options.requireMd,
    }),
    { defaultTabId: options.tabId },
  );

  if (options.timeoutMs !== undefined) {
    request.timeoutMs = options.timeoutMs;
  }

  let response: Response;

  if (url) {
    // Direct URL mode: NEVER call ensureDaemon() / never launch Chrome.
    if (options.send) {
      response = await options.send(request, options.timeoutMs);
    } else {
      const hasExplicitCliSecurity =
        options.allowedDomains !== undefined || options.contentBoundaries === true;
      const daemonRunning =
        !hasExplicitCliSecurity &&
        !options.fetchImpl &&
        (await (options.isDaemonRunning ?? detectRunningDaemon)());

      if (daemonRunning) {
        try {
          response = await daemonCommand(request, options.timeoutMs);
        } catch {
          // Stale daemon.json or unreachable daemon — fall back to standalone fetch without spawning Chrome
          response = await runDirectReadStandalone(request, options);
        }
      } else {
        response = await runDirectReadStandalone(request, options);
      }
    }
  } else {
    // Active-tab mode: requires running daemon + tab
    if (options.send) {
      await ensureDaemonReady(options);
      response = await options.send(request, options.timeoutMs);
    } else {
      response = await sendCommand(request, {
        ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
        ...(options.ensure ? { ensure: options.ensure } : {}),
      });
    }
  }

  const result = unwrapCommandResponse(response, "read failed", { json: options.json });

  if (options.json) {
    emitJsonResponse(response, { pretty: true });
    return;
  }

  const output = result.content ?? "";
  console.log(output);

  if (output.trim().length === 0) {
    if (options.filter) {
      console.error(
        `Hint: No sections matched --filter ${JSON.stringify(options.filter)}. ` +
          `Try a broader pattern, omit --filter, or run with --outline to list available headings.`,
      );
    } else if (options.outline) {
      console.error(
        "Hint: No headings were found for --outline. Try omitting --outline or passing --raw to inspect the full content.",
      );
    } else if (url) {
      console.error(
        "Hint: Extracted content is empty (the page may be rendered client-side with JavaScript). " +
          "Try --raw to inspect the raw response, or open the page in Chrome and run 'bb-browser read --tab <tabId>'.",
      );
    } else {
      console.error(
        "Hint: Extracted content is empty. Try passing --raw or a narrower --selector <css> to inspect the page.",
      );
    }
  }
}
