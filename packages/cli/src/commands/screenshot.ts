/**
 * screenshot 命令 - 截取当前页面
 */

import fs from "fs";
import path from "path";
import os from "os";
import type { Request, Response, ScreenshotFormat } from "@bb-browser/shared";
import { sendCommand } from "../client.js";
import { ensureDaemonRunning } from "../daemon-manager.js";
import { MAX_TIMEOUT_MS } from "../timeout.js";
import { waitForPredicate, waitForNetworkIdle } from "../wait-for.js";

const DEFAULT_WAIT_TIMEOUT_MS = 5000;
const VALID_FORMATS = new Set<ScreenshotFormat>(["png", "jpeg", "webp"]);

export interface ScreenshotOptions {
  json?: boolean;
  tabId?: string | number;
  /** Capture the whole scrollable page instead of just the viewport. */
  full?: boolean;
  /** Element ref from snapshot to capture a clipped element screenshot. */
  ref?: string;
  /** Image format: png (default), jpeg, or webp. */
  format?: string;
  /** Compression quality (0-100) for jpeg or webp screenshots. */
  quality?: number;
  /** Boolean JS expression polled before the screenshot is taken. */
  waitFor?: string;
  /** Wait until the tab has no in-flight network requests for a short window. */
  waitNetworkIdle?: boolean;
  timeoutMs?: number;
  /** Test seams — production uses the real daemon client and discovery. */
  send?: (request: Request) => Promise<Response>;
  ensure?: () => Promise<void>;
}

function getDefaultPath(format: ScreenshotFormat): string {
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  const filename = `bb-screenshot-${timestamp}.${format}`;
  return path.join(os.tmpdir(), filename);
}

function saveBase64Image(dataUrl: string, filePath: string): void {
  const base64Data = dataUrl.replace(/^data:image\/[^;]+;base64,/, "");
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

  let normalizedRef: string | undefined;
  if (options.ref !== undefined) {
    normalizedRef = options.ref.trim().replace(/^@/, "");
    if (!normalizedRef) {
      throw new Error("--ref must be a non-empty element ref");
    }
  }

  if (options.full && normalizedRef !== undefined) {
    throw new Error("Cannot combine --full with --ref; choose either a full-page screenshot or an element screenshot.");
  }

  const rawFormat = options.format ?? "png";
  if (!VALID_FORMATS.has(rawFormat as ScreenshotFormat)) {
    throw new Error(`--format must be one of png, jpeg, webp, got ${JSON.stringify(options.format)}`);
  }
  const format = rawFormat as ScreenshotFormat;

  if (options.quality !== undefined) {
    if (format === "png") {
      throw new Error("--quality is only supported for jpeg and webp formats, not png");
    }
    if (!Number.isFinite(options.quality) || options.quality < 0 || options.quality > 100) {
      throw new Error(`--quality must be between 0 and 100, got ${options.quality}`);
    }
  }

  // Validation happens before ensure(): a request that can never run must not
  // spawn a daemon (and, on first use, a managed Chrome).
  const send = options.send ?? sendCommand;
  const ensure = options.ensure ?? ensureDaemonRunning;
  await ensure();

  if (options.waitFor || options.waitNetworkIdle) {
    const deadline = Date.now() + timeoutMs;
    if (options.waitFor) {
      await waitForPredicate(options.waitFor, timeoutMs, options.tabId, send, deadline);
    }
    if (options.waitNetworkIdle) {
      await waitForNetworkIdle({ tabId: options.tabId, timeoutMs, send, deadline });
    }
  }

  const filePath = outputPath ? path.resolve(outputPath) : getDefaultPath(format);

  const request: Request = {
    method: "screenshot",
    tabId: options.tabId,
    includeBase64: true,
    ...(options.full ? { fullPage: true } : {}),
    ...(normalizedRef !== undefined ? { ref: normalizedRef } : {}),
    ...(options.format !== undefined ? { format } : {}),
    ...(options.quality !== undefined ? { quality: options.quality } : {}),
  };

  const response: Response = await send(request);

  if (options.full && response.result && response.result.fullPage !== true) {
    // Old daemons ignore unknown request fields and would silently return a
    // viewport-only capture for --full. Fail loudly and point at the restart.
    throw new Error(
      "Daemon does not support full-page screenshots (--full). " +
      "Restart it after updating: bb-browser daemon stop",
    );
  }

  if (response.result && (response.result?.dataUrl || response.result?.path)) {
    const dataUrl = response.result.dataUrl as string | undefined;

    if (dataUrl) {
      saveBase64Image(dataUrl, filePath);
    }

    if (options.json) {
      console.log(JSON.stringify({
        path: filePath,
        pinixPath: response.result.path,
      }, null, 2));
    } else {
      console.log(`截图已保存: ${filePath}`);
    }
  } else {
    if (options.json) {
      console.log(JSON.stringify(response, null, 2));
    } else {
      console.error(`错误: ${response.error?.message}`);
    }
    process.exit(1);
  }
}
