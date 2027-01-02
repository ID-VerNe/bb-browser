/**
 * diff command — visual pixel diffing against a baseline PNG or between two URLs.
 *
 * Subcommands:
 *   bb-browser diff screenshot --baseline <file> [--output <diff.png>] [--threshold <0-1>] [--full|--ref <ref>|--selector <sel>] --tab <tabId>
 *   bb-browser diff url <url1> <url2> --screenshot [--output <diff.png>] [--threshold <0-1>] [--full]
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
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
import { parseDiffThreshold, saveBase64Image } from "./screenshot.js";

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MAX_BASELINE_BYTES = 16 * 1024 * 1024;

interface DiffMessages {
  usage: string;
  screenshotUsage: string;
  urlUsage: string;
  missingSubcommand: string;
  unknownSubcommand: (sub: string) => string;
  missingTab: string;
  missingBaseline: string;
  baselineNotFound: (filePath: string) => string;
  baselineNotFile: (filePath: string) => string;
  baselineTooLarge: (filePath: string) => string;
  baselineNotPng: (filePath: string) => string;
  mutuallyExclusiveScopes: string;
  missingUrls: string;
  missingScreenshotFlag: string;
  noDiffImageData: string;
  changedSummary: (diffPixels: number, totalPixels: number, pct: string, diffPath: string) => string;
  unchangedSummary: (diffPixels: number, totalPixels: number, pct: string, diffPath: string) => string;
}

const DIFF_MESSAGES: Record<Locale, DiffMessages> = {
  "zh-CN": {
    usage:
      "用法：bb-browser diff screenshot --baseline <file> [--output <diff.png>] [--threshold <0-1>] --tab <tabId>\n" +
      "      bb-browser diff url <url1> <url2> --screenshot [--output <diff.png>] [--threshold <0-1>] [--full]",
    screenshotUsage:
      "用法：bb-browser diff screenshot --baseline <file> [--output <diff.png>] [--threshold <0-1>] [--full|--ref <ref>|--selector <sel>] --tab <tabId>",
    urlUsage:
      "用法：bb-browser diff url <url1> <url2> --screenshot [--output <diff.png>] [--threshold <0-1>] [--full]",
    missingSubcommand: "缺少 diff 子命令（支持 screenshot 或 url）。",
    unknownSubcommand: (sub) => `未知的 diff 子命令 "${sub}"：仅支持 screenshot 或 url。`,
    missingTab: "diff screenshot 必须指定 --tab <tabId>。运行 'bb-browser tab list' 查看已打开的标签页。",
    missingBaseline: "diff screenshot 必须指定 --baseline <file>。",
    baselineNotFound: (filePath) => `基线文件不存在或无法读取：${filePath}`,
    baselineNotFile: (filePath) => `基线路径不是普通文件：${filePath}`,
    baselineTooLarge: (filePath) => `基线 PNG 文件超过 16 MiB 上限：${filePath}`,
    baselineNotPng: (filePath) => `基线文件不是有效的 PNG 图片：${filePath}`,
    mutuallyExclusiveScopes: "--full、--ref 与 --selector 互斥，最多只能指定其中一个。",
    missingUrls: "diff url 需要提供两个目标 URL：<url1> <url2>。",
    missingScreenshotFlag: "diff url 目前需要指定 --screenshot 以进行视觉像素比对。",
    noDiffImageData: "diff 命令未返回差异图片数据。",
    changedSummary: (diffPixels, totalPixels, pct, diffPath) =>
      `检测到视觉变化：${diffPixels}/${totalPixels} 像素不同（${pct}%），差异图已保存: ${diffPath}`,
    unchangedSummary: (diffPixels, totalPixels, pct, diffPath) =>
      `未超出变化阈值：${diffPixels}/${totalPixels} 像素不同（${pct}%），差异图已保存: ${diffPath}`,
  },
  en: {
    usage:
      "Usage: bb-browser diff screenshot --baseline <file> [--output <diff.png>] [--threshold <0-1>] --tab <tabId>\n" +
      "       bb-browser diff url <url1> <url2> --screenshot [--output <diff.png>] [--threshold <0-1>] [--full]",
    screenshotUsage:
      "Usage: bb-browser diff screenshot --baseline <file> [--output <diff.png>] [--threshold <0-1>] [--full|--ref <ref>|--selector <sel>] --tab <tabId>",
    urlUsage:
      "Usage: bb-browser diff url <url1> <url2> --screenshot [--output <diff.png>] [--threshold <0-1>] [--full]",
    missingSubcommand: "Missing diff subcommand (expected screenshot or url).",
    unknownSubcommand: (sub) => `Unknown diff subcommand "${sub}": expected screenshot or url.`,
    missingTab: "diff screenshot requires --tab <tabId>. Run 'bb-browser tab list' to see open tabs.",
    missingBaseline: "diff screenshot requires --baseline <file>.",
    baselineNotFound: (filePath) => `Baseline file not found or unreadable: ${filePath}`,
    baselineNotFile: (filePath) => `Baseline path is not a regular file: ${filePath}`,
    baselineTooLarge: (filePath) => `Baseline PNG file exceeds the 16 MiB limit: ${filePath}`,
    baselineNotPng: (filePath) => `Baseline file is not a valid PNG image: ${filePath}`,
    mutuallyExclusiveScopes: "--full, --ref, and --selector are mutually exclusive; choose at most one.",
    missingUrls: "diff url requires two URLs: <url1> <url2>.",
    missingScreenshotFlag: "diff url requires --screenshot for visual pixel diffing.",
    noDiffImageData: "Diff command returned no image data.",
    changedSummary: (diffPixels, totalPixels, pct, diffPath) =>
      `Visual changes detected: ${diffPixels}/${totalPixels} pixels differ (${pct}%), diff saved: ${diffPath}`,
    unchangedSummary: (diffPixels, totalPixels, pct, diffPath) =>
      `Within threshold (unchanged): ${diffPixels}/${totalPixels} pixels differ (${pct}%), diff saved: ${diffPath}`,
  },
};

export interface DiffOptions extends DaemonCommandOptions {
  baseline?: string;
  output?: string;
  threshold?: string | number;
  full?: boolean;
  ref?: string;
  selector?: string;
  screenshot?: boolean;
  locale?: Locale;
}

/** Validate a local baseline file exists, is <= 16 MiB, and has a valid PNG header. */
export function validateLocalBaselinePng(filePath: string, locale?: Locale): string {
  const msg = pickLocale(DIFF_MESSAGES, locale);
  const resolved = path.resolve(filePath);
  let stats: fs.Stats;
  try {
    stats = fs.statSync(resolved);
  } catch {
    throw new CliUsageError(msg.baselineNotFound(resolved), msg.screenshotUsage);
  }
  if (!stats.isFile()) {
    throw new CliUsageError(msg.baselineNotFile(resolved), msg.screenshotUsage);
  }
  if (stats.size > MAX_BASELINE_BYTES) {
    throw new CliUsageError(msg.baselineTooLarge(resolved), msg.screenshotUsage);
  }
  const header = Buffer.alloc(PNG_SIGNATURE.length);
  let fd: number | undefined;
  let bytesRead = 0;
  try {
    fd = fs.openSync(resolved, "r");
    bytesRead = fs.readSync(fd, header, 0, PNG_SIGNATURE.length, 0);
  } catch {
    throw new CliUsageError(msg.baselineNotFound(resolved), msg.screenshotUsage);
  } finally {
    if (fd !== undefined) {
      fs.closeSync(fd);
    }
  }
  if (bytesRead < PNG_SIGNATURE.length || !header.equals(PNG_SIGNATURE)) {
    throw new CliUsageError(msg.baselineNotPng(resolved), msg.screenshotUsage);
  }
  return resolved;
}

export function getDefaultDiffOutputPath(): string {
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  return path.join(os.tmpdir(), `bb-diff-${timestamp}.png`);
}

/** Pure request builder for `diff screenshot` and `diff url`. */
export function buildDiffRequest(
  parsed: ParsedArgs,
  defaults: RequestBuildDefaults = {},
  locale?: Locale,
): Request {
  rejectBatchOnlyFlags("diff", parsed, defaults);
  const msg = pickLocale(DIFF_MESSAGES, locale);
  const subcommand = parsed.args[0]?.toLowerCase();
  if (!subcommand) {
    throw new CliUsageError(msg.missingSubcommand, msg.usage);
  }

  if (subcommand === "screenshot") {
    const threshold = parseDiffThreshold(parsed.flags.threshold, msg.screenshotUsage, locale);
    const tabId = resolveTabId(parsed, defaults);
    if (tabId === undefined) {
      throw new CliUsageError(msg.missingTab, msg.screenshotUsage);
    }
    const modeCount =
      (parsed.flags.full ? 1 : 0) +
      (parsed.flags.ref ? 1 : 0) +
      (parsed.flags.selector ? 1 : 0);
    if (modeCount > 1) {
      throw new CliUsageError(msg.mutuallyExclusiveScopes, msg.screenshotUsage);
    }
    if (!parsed.flags.baseline) {
      throw new CliUsageError(msg.missingBaseline, msg.screenshotUsage);
    }
    const baseline = validateLocalBaselinePng(parsed.flags.baseline, locale);
    const ref = parsed.flags.ref ? String(parsed.flags.ref).replace(/^@/, "") : undefined;
    return {
      method: "diff",
      action: "screenshot",
      includeBase64: true,
      baseline,
      tabId,
      ...(threshold !== undefined ? { threshold } : {}),
      ...(parsed.flags.full ? { fullPage: true } : {}),
      ...(ref ? { ref } : {}),
      ...(parsed.flags.selector ? { selector: parsed.flags.selector } : {}),
    };
  }

  if (subcommand === "url") {
    const threshold = parseDiffThreshold(parsed.flags.threshold, msg.urlUsage, locale);
    const url1 = parsed.args[1];
    const url2 = parsed.args[2];
    if (!url1 || !url2) {
      throw new CliUsageError(msg.missingUrls, msg.urlUsage);
    }
    if (!parsed.flags.screenshot) {
      throw new CliUsageError(msg.missingScreenshotFlag, msg.urlUsage);
    }
    return {
      method: "diff",
      action: "url",
      includeBase64: true,
      url1,
      url2,
      screenshot: true,
      ...(threshold !== undefined ? { threshold } : {}),
      ...(parsed.flags.full ? { fullPage: true } : {}),
    };
  }

  throw new CliUsageError(msg.unknownSubcommand(parsed.args[0] ?? ""), msg.usage);
}

export async function diffCommand(
  args: string[],
  options: DiffOptions = {},
): Promise<void> {
  const msg = pickLocale(DIFF_MESSAGES, options.locale);

  // Build and strictly validate request BEFORE contacting daemon or starting Chrome.
  const request = buildDiffRequest(
    createParsedArgs("diff", args, {
      baseline: options.baseline,
      output: options.output,
      threshold: options.threshold !== undefined ? String(options.threshold) : undefined,
      full: options.full,
      ref: options.ref,
      selector: options.selector,
      screenshot: options.screenshot,
    }),
    { defaultTabId: options.tabId },
    options.locale,
  );

  const send = resolveDaemonSender(options);
  const { result } = await executeDaemonCommand(request, options, {
    fallbackError: "diff failed",
    send,
  });

  if (!result.dataUrl) {
    throw new CliCommandError(msg.noDiffImageData);
  }

  const diffPath = options.output ? path.resolve(options.output) : getDefaultDiffOutputPath();
  saveBase64Image(result.dataUrl, diffPath);

  const changed = Boolean(result.changed);
  const diffPixels = result.diffPixels ?? 0;
  const totalPixels = result.totalPixels ?? 0;
  const pixelChangeRatio = result.pixelChangeRatio ?? 0;

  if (options.json) {
    const sanitizedResult: ResponseData = {
      changed,
      diffPixels,
      totalPixels,
      pixelChangeRatio,
      diffPath,
      ...(result.width !== undefined ? { width: result.width } : {}),
      ...(result.height !== undefined ? { height: result.height } : {}),
      ...(result.tab !== undefined ? { tab: result.tab } : {}),
    };
    emitJsonResponse({ result: sanitizedResult }, { pretty: true });
  } else {
    const pct = (pixelChangeRatio * 100).toFixed(2);
    console.log(
      changed
        ? msg.changedSummary(diffPixels, totalPixels, pct, diffPath)
        : msg.unchangedSummary(diffPixels, totalPixels, pct, diffPath),
    );
  }
}
