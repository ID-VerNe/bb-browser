/**
 * screenshot 命令 - 截取当前页面
 */

import fs from "fs";
import path from "path";
import os from "os";
import type { Request, ResponseData } from "@bb-browser/shared";
import { CliCommandError, CliUsageError } from "../cli-errors.js";
import {
  executeDaemonCommand,
  resolveDaemonSender,
  type DaemonCommandOptions,
} from "../daemon-command.js";
import { pickLocale, type Locale } from "../i18n.js";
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

interface ScreenshotMessages {
  invalidThreshold: (raw: string) => string;
  thresholdUsage: string;
  ifChangedRequiresPng: (format: string) => string;
  ifChangedPngUsage: string;
  unchangedText: (revision: string | undefined, pct: string) => string;
  savedText: (filePath: string) => string;
  savedWithDiffText: (filePath: string, revision: string | undefined, pct: string) => string;
}

const SCREENSHOT_MESSAGES: Record<Locale, ScreenshotMessages> = {
  "zh-CN": {
    invalidThreshold: (raw) => `--threshold 必须是 0 到 1 之间的数字，收到 "${raw}"。`,
    thresholdUsage: "用法：bb-browser screenshot --if-changed [--threshold <0-1>] --tab <tabId>",
    ifChangedRequiresPng: (format) =>
      `--if-changed 仅支持 PNG 格式截图（当前 --format 为 "${format}"）。`,
    ifChangedPngUsage: "用法：bb-browser screenshot --if-changed [--threshold <0-1>] --tab <tabId>",
    unchangedText: (revision, pct) =>
      revision
        ? `页面无变化（revision: ${revision}，差异率: ${pct}%），已跳过保存`
        : `页面无变化（差异率: ${pct}%），已跳过保存`,
    savedText: (filePath) => `截图已保存: ${filePath}`,
    savedWithDiffText: (filePath, revision, pct) =>
      revision
        ? `截图已保存: ${filePath}（revision: ${revision}，差异率: ${pct}%）`
        : `截图已保存: ${filePath}（差异率: ${pct}%）`,
  },
  en: {
    invalidThreshold: (raw) => `--threshold must be a number between 0 and 1, got "${raw}".`,
    thresholdUsage: "Usage: bb-browser screenshot --if-changed [--threshold <0-1>] --tab <tabId>",
    ifChangedRequiresPng: (format) =>
      `--if-changed requires PNG format (received --format "${format}").`,
    ifChangedPngUsage: "Usage: bb-browser screenshot --if-changed [--threshold <0-1>] --tab <tabId>",
    unchangedText: (revision, pct) =>
      revision
        ? `No visual changes (revision: ${revision}, change ratio: ${pct}%), skipped saving`
        : `No visual changes (change ratio: ${pct}%), skipped saving`,
    savedText: (filePath) => `Screenshot saved: ${filePath}`,
    savedWithDiffText: (filePath, revision, pct) =>
      revision
        ? `Screenshot saved: ${filePath} (revision: ${revision}, change ratio: ${pct}%)`
        : `Screenshot saved: ${filePath} (change ratio: ${pct}%)`,
  },
};

/** Strictly parse `--threshold <0-1>` before contacting the daemon. */
export function parseDiffThreshold(
  raw: unknown,
  usageHint?: string,
  locale?: Locale,
): number | undefined {
  if (raw === undefined || raw === null) return undefined;
  const msg = pickLocale(SCREENSHOT_MESSAGES, locale);
  const rawStr = typeof raw === "string" ? raw : String(raw);
  if (typeof raw === "boolean" || rawStr.trim() === "") {
    throw new CliUsageError(msg.invalidThreshold(rawStr), usageHint ?? msg.thresholdUsage);
  }
  const value = Number(rawStr.trim());
  if (!Number.isFinite(value) || value < 0 || value > 1) {
    throw new CliUsageError(msg.invalidThreshold(rawStr), usageHint ?? msg.thresholdUsage);
  }
  return value;
}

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
  ifChanged?: boolean;
  threshold?: unknown;
}): { format: ScreenshotFormat; quality?: number; threshold?: number } {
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
  const threshold = parseDiffThreshold(input.threshold);
  if (input.ifChanged && format !== "png") {
    const msg = pickLocale(SCREENSHOT_MESSAGES);
    throw new CliUsageError(msg.ifChangedRequiresPng(format), msg.ifChangedPngUsage);
  }
  return { format, quality, threshold };
}

export interface ScreenshotOptions extends DaemonCommandOptions {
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
  /** Skip saving when pixels have not changed above --threshold since the tab's last baseline. */
  ifChanged?: boolean;
  /** Pixel change ratio threshold in [0, 1] (default 0). */
  threshold?: string | number;
  /** Boolean JS expression polled before the screenshot is taken. */
  waitFor?: string;
  /** Wait until the tab has no in-flight network requests for a short window. */
  waitNetworkIdle?: boolean;
  timeoutMs?: number;
}

/** Pure request builder for `screenshot [path] [--full] [--ref] [--format] [--quality] [--annotate] [--if-changed] [--threshold]`. */
export function buildScreenshotRequest(
  parsed: ParsedArgs,
  defaults: RequestBuildDefaults = {},
): Request {
  rejectBatchOnlyFlags("screenshot", parsed, defaults);
  const tabId = resolveTabId(parsed, defaults);
  const { format, quality, threshold } = validateScreenshotOptions({
    full: parsed.flags.full,
    ref: parsed.flags.ref,
    format: parsed.flags.format,
    quality: parsed.flags.quality,
    ifChanged: parsed.flags.ifChanged,
    threshold: parsed.flags.threshold,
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
    ...(parsed.flags.ifChanged ? { ifChanged: true } : {}),
    ...(threshold !== undefined ? { threshold } : {}),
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

  // Validate format/quality, --full/--ref mutex, --threshold, and --if-changed
  // before ensure(): a request that can never run must not spawn a daemon or Chrome.
  const { format } = validateScreenshotOptions({
    full: options.full,
    ref: options.ref,
    format: options.format,
    quality: options.quality,
    ifChanged: options.ifChanged,
    threshold: options.threshold,
  });

  // Validation happens before ensure(): a request that can never run must not
  // spawn a daemon (and, on first use, a managed Chrome).
  const send = resolveDaemonSender(options);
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
      ifChanged: options.ifChanged,
      threshold: options.threshold !== undefined ? String(options.threshold) : undefined,
    }),
    { defaultTabId: options.tabId },
  );

  const { result } = await executeDaemonCommand(request, options, {
    fallbackError: "screenshot failed",
    send,
  });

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

  if (options.ifChanged && typeof result.changed !== "boolean") {
    throw new Error(
      "Daemon does not support change-gated screenshots (--if-changed). " +
      "Restart it after updating: bb-browser daemon stop",
    );
  }

  const msg = pickLocale(SCREENSHOT_MESSAGES);

  if (options.ifChanged && result.changed === false) {
    const ratio = result.pixelChangeRatio ?? 0;
    const pct = (ratio * 100).toFixed(2);
    if (options.json) {
      const sanitizedResult: ResponseData = {
        changed: false,
        ...(result.revision !== undefined ? { revision: result.revision } : {}),
        pixelChangeRatio: ratio,
        ...(result.diffPixels !== undefined ? { diffPixels: result.diffPixels } : {}),
        ...(result.totalPixels !== undefined ? { totalPixels: result.totalPixels } : {}),
        ...(result.tab !== undefined ? { tab: result.tab } : {}),
        ...(result.fullPage !== undefined ? { fullPage: result.fullPage } : {}),
      };
      emitJsonResponse({ result: sanitizedResult }, { pretty: true });
    } else {
      console.log(msg.unchangedText(result.revision, pct));
    }
    return;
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
      ...(options.ifChanged
        ? {
            changed: result.changed,
            ...(result.revision !== undefined ? { revision: result.revision } : {}),
            ...(result.pixelChangeRatio !== undefined
              ? { pixelChangeRatio: result.pixelChangeRatio }
              : {}),
            ...(result.diffPixels !== undefined ? { diffPixels: result.diffPixels } : {}),
            ...(result.totalPixels !== undefined ? { totalPixels: result.totalPixels } : {}),
          }
        : {}),
      ...(options.annotate
        ? {
            annotated: result.annotated,
            snapshotData: result.snapshotData,
          }
        : {}),
    };
    emitJsonResponse({ result: sanitizedResult }, { pretty: true });
  } else {
    if (options.ifChanged && result.pixelChangeRatio !== undefined) {
      const pct = (result.pixelChangeRatio * 100).toFixed(2);
      console.log(msg.savedWithDiffText(filePath, result.revision, pct));
    } else {
      console.log(msg.savedText(filePath));
    }
    if (options.annotate && result.snapshotData?.snapshot) {
      console.log(result.snapshotData.snapshot);
    }
  }
}
