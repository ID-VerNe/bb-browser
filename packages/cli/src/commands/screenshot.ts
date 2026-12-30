/**
 * screenshot 命令 - 截取当前页面
 */

import fs from "fs";
import path from "path";
import os from "os";
import type { Request, Response, ResponseData } from "@bb-browser/shared";
import { sendCommand, type SendCommandOptions } from "../client.js";
import { CliCommandError, CliUsageError, unwrapCommandResponse } from "../cli-errors.js";
import { emitJsonResponse } from "../json-output.js";
import type { ParsedArgs } from "../parse-args.js";
import {
  createParsedArgs,
  rejectBatchOnlyFlags,
  resolveTabId,
  type RequestBuildDefaults,
} from "../request-builder-utils.js";
import { MAX_TIMEOUT_MS } from "../timeout.js";
import { waitForPredicate, waitForNetworkIdle } from "../wait-for.js";

const DEFAULT_WAIT_TIMEOUT_MS = 5000;

export type ScreenshotFormat = "png" | "jpeg" | "webp";

/** Normalize `--format` (accepts the common `jpg` alias) and validate quality. */
export function normalizeScreenshotFormat(raw: unknown): ScreenshotFormat {
  if (raw === undefined || raw === null || raw === "") return "png";
  const format = String(raw).toLowerCase();
  if (format === "jpg") return "jpeg";
  if (format === "png" || format === "jpeg" || format === "webp") return format;
  throw new CliUsageError(
    `不支持的截图格式 "${String(raw)}"：仅支持 png、jpeg、webp。`,
    "用法：bb-browser screenshot [path] [--format png|jpeg|webp] [--quality 0-100] [--ref <ref>] [--full]",
  );
}

export function validateScreenshotOptions(input: {
  full?: boolean;
  ref?: string;
  format?: unknown;
  quality?: unknown;
}): { format: ScreenshotFormat; quality?: number } {
  const format = normalizeScreenshotFormat(input.format);
  let quality: number | undefined;
  if (input.quality !== undefined && input.quality !== null) {
    if (format === "png") {
      throw new CliUsageError(
        "--quality 仅适用于 jpeg/webp 截图（PNG 为无损格式）。",
        "用法：bb-browser screenshot [--format jpeg|webp] [--quality 0-100]",
      );
    }
    const q = Number(input.quality);
    if (!Number.isFinite(q) || q < 0 || q > 100) {
      throw new CliUsageError(
        `--quality 必须是 0-100 之间的数字，收到 "${String(input.quality)}"。`,
      );
    }
    quality = q;
  }
  if (input.full && input.ref) {
    throw new CliUsageError(
      "--full 与 --ref 互斥：--ref 只裁剪单个元素，--full 截取整页，不能同时使用。",
      "用法：bb-browser screenshot [--full | --ref <ref>] [path]",
    );
  }
  return { format, quality };
}

export interface ScreenshotOptions {
  json?: boolean;
  tabId?: string | number;
  /** Capture the whole scrollable page instead of just the viewport. */
  full?: boolean;
  /** Clip to the given element ref (mutually exclusive with full). */
  ref?: string;
  /** Output image format (default png). */
  format?: string;
  /** JPEG/WebP quality 0-100. */
  quality?: number;
  /** Overlay numbered labels on interactive elements and print ref legend. */
  annotate?: boolean;
  /** Boolean JS expression polled before the screenshot is taken. */
  waitFor?: string;
  /** Wait until the tab has no in-flight network requests for a short window. */
  waitNetworkIdle?: boolean;
  timeoutMs?: number;
  /** Test seams — production uses the real daemon client and discovery. */
  send?: (request: Request) => Promise<Response>;
  ensure?: () => Promise<void>;
}

/** Pure request builder for `screenshot [path] [--full] [--ref] [--format] [--quality] [--annotate]`. */
export function buildScreenshotRequest(
  parsed: ParsedArgs,
  defaults: RequestBuildDefaults = {},
): Request {
  rejectBatchOnlyFlags("screenshot", parsed, defaults);
  const tabId = resolveTabId(parsed, defaults);
  const { format, quality } = validateScreenshotOptions({
    full: parsed.flags.full,
    ref: parsed.flags.ref,
    format: parsed.flags.format,
    quality: parsed.flags.quality,
  });
  const ref = parsed.flags.ref ? String(parsed.flags.ref).replace(/^@/, "") : undefined;
  return {
    method: "screenshot",
    includeBase64: true,
    format,
    ...(quality !== undefined ? { quality } : {}),
    ...(parsed.flags.full ? { fullPage: true } : {}),
    ...(ref ? { ref } : {}),
    ...(parsed.flags.annotate ? { annotate: true } : {}),
    ...(tabId !== undefined ? { tabId } : {}),
  };
}

export function getDefaultScreenshotPath(format: ScreenshotFormat = "png"): string {
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  const ext = format === "jpeg" ? "jpg" : format;
  const filename = `bb-screenshot-${timestamp}.${ext}`;
  return path.join(os.tmpdir(), filename);
}

export function saveBase64Image(dataUrl: string, filePath: string): void {
  const base64Data = dataUrl.replace(/^data:image\/(?:png|jpe?g|webp);base64,/, "");
  const buffer = Buffer.from(base64Data, "base64");
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  fs.writeFileSync(filePath, buffer);
}

export async function screenshotCommand(
  outputPath?: string,
  options: ScreenshotOptions = {}
): Promise<void> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error(`--timeout must be a positive number of milliseconds, got ${options.timeoutMs}`);
  }
  if (timeoutMs > MAX_TIMEOUT_MS) {
    throw new Error(
      `--timeout must be at most ${MAX_TIMEOUT_MS}ms (~24.8 days), got ${timeoutMs}; ` +
      "larger delays overflow setTimeout and fire immediately",
    );
  }

  // Validate format/quality and the --full/--ref mutex before ensure(): a
  // request that can never run must not spawn a daemon (or managed Chrome).
  const { format } = validateScreenshotOptions({
    full: options.full,
    ref: options.ref,
    format: options.format,
    quality: options.quality,
  });

  // Validation happens before ensure(): a request that can never run must not
  // spawn a daemon (and, on first use, a managed Chrome).
  const send =
    options.send ??
    ((request: Request, sendOptions?: SendCommandOptions) =>
      sendCommand(request, { ...sendOptions, ensure: options.ensure }));
  if (options.waitFor || options.waitNetworkIdle) {
    const deadline = Date.now() + timeoutMs;
    const seenWarnings = new Set<string>();
    if (options.waitFor) {
      await waitForPredicate(options.waitFor, timeoutMs, options.tabId, send, deadline, {
        json: options.json,
        seenWarnings,
      });
    }
    if (options.waitNetworkIdle) {
      await waitForNetworkIdle({
        tabId: options.tabId,
        timeoutMs,
        send,
        deadline,
        json: options.json,
        seenWarnings,
      });
    }
  }

  const filePath = outputPath ? path.resolve(outputPath) : getDefaultScreenshotPath(format);

  const request = buildScreenshotRequest(
    createParsedArgs("screenshot", outputPath ? [outputPath] : [], {
      full: options.full,
      ref: options.ref,
      format: options.format,
      quality: options.quality,
      annotate: options.annotate,
    }),
    { defaultTabId: options.tabId },
  );

  const response: Response = await send(request);
  const result = unwrapCommandResponse(response, "screenshot failed", { json: options.json });

  if (options.full && result.fullPage !== true) {
    // Old daemons ignore unknown request fields and would silently return a
    // viewport-only capture for --full. Fail loudly and point at the restart.
    throw new Error(
      "Daemon does not support full-page screenshots (--full). " +
      "Restart it after updating: bb-browser daemon stop",
    );
  }

  if (options.annotate && result.annotated !== true) {
    // Old daemons ignore unknown request fields and would silently return an
    // unannotated capture without overlays or refs. Fail loudly.
    throw new Error(
      "Daemon does not support annotated screenshots (--annotate). " +
      "Restart it after updating: bb-browser daemon stop",
    );
  }

  if (!result.dataUrl) {
    throw new CliCommandError("Screenshot returned no image data");
  }

  saveBase64Image(result.dataUrl, filePath);

  if (options.json) {
    const sanitizedResult: ResponseData = {
      screenshotPath: filePath,
      ...(result.tab !== undefined ? { tab: result.tab } : {}),
      ...(result.fullPage !== undefined ? { fullPage: result.fullPage } : {}),
      ...(result.format && result.format !== "png" ? { format: result.format } : {}),
      ...(options.annotate
        ? {
            annotated: result.annotated,
            snapshotData: result.snapshotData,
          }
        : {}),
    };
    emitJsonResponse({ result: sanitizedResult }, { pretty: true });
  } else {
    console.log(`截图已保存: ${filePath}`);
    if (options.annotate && result.snapshotData?.snapshot) {
      console.log(result.snapshotData.snapshot);
    }
  }
}
