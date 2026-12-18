/**
 * screenshot 命令 - 截取当前页面
 */

import fs from "fs";
import path from "path";
import os from "os";
import type { Request, Response } from "@bb-browser/shared";
import { sendCommand } from "../client.js";
import { ensureDaemonRunning } from "../daemon-manager.js";
import { MAX_TIMEOUT_MS } from "../timeout.js";
import { waitForPredicate, waitForNetworkIdle } from "../wait-for.js";

const DEFAULT_WAIT_TIMEOUT_MS = 5000;

export interface ScreenshotOptions {
  json?: boolean;
  tabId?: string | number;
  /** Capture the whole scrollable page instead of just the viewport. */
  full?: boolean;
  /** Boolean JS expression polled before the screenshot is taken. */
  waitFor?: string;
  /** Wait until the tab has no in-flight network requests for a short window. */
  waitNetworkIdle?: boolean;
  timeoutMs?: number;
  /** Test seams — production uses the real daemon client and discovery. */
  send?: (request: Request) => Promise<Response>;
  ensure?: () => Promise<void>;
}

function getDefaultPath(): string {
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  const filename = `bb-screenshot-${timestamp}.png`;
  return path.join(os.tmpdir(), filename);
}

function saveBase64Image(dataUrl: string, filePath: string): void {
  const base64Data = dataUrl.replace(/^data:image\/png;base64,/, "");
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

  const filePath = outputPath ? path.resolve(outputPath) : getDefaultPath();

  const request: Request = {
    method: "screenshot",
    tabId: options.tabId,
    includeBase64: true,
    ...(options.full ? { fullPage: true } : {}),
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
