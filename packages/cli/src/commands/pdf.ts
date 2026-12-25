/**
 * pdf 命令 - 将当前页面导出为 PDF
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

export interface PdfOptions {
  json?: boolean;
  tabId?: string | number;
  /** Boolean JS expression polled before exporting the PDF. */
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
  const filename = `bb-page-${timestamp}.pdf`;
  return path.join(os.tmpdir(), filename);
}

function saveBase64Pdf(base64OrDataUrl: string, filePath: string): void {
  const base64Data = base64OrDataUrl.replace(/^data:application\/pdf;base64,/, "");
  const buffer = Buffer.from(base64Data, "base64");
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  fs.writeFileSync(filePath, buffer);
}

export async function pdfCommand(
  outputPath?: string,
  options: PdfOptions = {}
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
    method: "pdf",
    tabId: options.tabId,
    includeBase64: true,
  };

  const response: Response = await send(request);

  if (response.result && (response.result.dataUrl || response.result.data || response.result.path)) {
    const payload = response.result.dataUrl ?? response.result.data;

    if (payload) {
      saveBase64Pdf(payload, filePath);
    }

    if (options.json) {
      console.log(JSON.stringify({
        path: filePath,
        pinixPath: response.result.path,
      }, null, 2));
    } else {
      console.log(`PDF 已保存: ${filePath}`);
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
