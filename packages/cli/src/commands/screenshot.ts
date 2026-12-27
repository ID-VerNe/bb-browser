/**
 * screenshot 命令 - 截取当前页面
 */

import fs from "fs";
import path from "path";
import os from "os";
import type { Request, Response, ResponseData } from "@bb-browser/shared";
import { sendCommand } from "../client.js";
import { CliCommandError, unwrapCommandResponse } from "../cli-errors.js";
import { ensureDaemon } from "../daemon-manager.js";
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

export interface ScreenshotOptions {
  json?: boolean;
  tabId?: string | number;
  /** Capture the whole scrollable page instead of just the viewport. */
  full?: boolean;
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

/** Pure request builder for `screenshot [path] [--full] [--annotate]`. */
export function buildScreenshotRequest(
  parsed: ParsedArgs,
  defaults: RequestBuildDefaults = {},
): Request {
  rejectBatchOnlyFlags("screenshot", parsed, defaults);
  const tabId = resolveTabId(parsed, defaults);
  return {
    method: "screenshot",
    includeBase64: true,
    ...(parsed.flags.full ? { fullPage: true } : {}),
    ...(parsed.flags.annotate ? { annotate: true } : {}),
    ...(tabId !== undefined ? { tabId } : {}),
  };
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
  const ensure = options.ensure ?? ensureDaemon;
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

  const request = buildScreenshotRequest(
    createParsedArgs("screenshot", outputPath ? [outputPath] : [], {
      full: options.full,
      annotate: options.annotate,
    }),
    { defaultTabId: options.tabId },
  );

  const response: Response = await send(request);
  const result = unwrapCommandResponse(response, "screenshot failed");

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
