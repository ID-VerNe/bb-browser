/**
 * pdf 命令 - 把当前页面打印为 PDF 并保存到本地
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

export interface PdfOptions {
  json?: boolean;
  tabId?: string | number;
  landscape?: boolean;
  printBackground?: boolean;
  headerFooter?: boolean;
  preferCssPageSize?: boolean;
  scale?: number;
  paperWidth?: number;
  paperHeight?: number;
  marginTop?: number;
  marginBottom?: number;
  marginLeft?: number;
  marginRight?: number;
  pageRanges?: string;
  /** Test seams — production uses the real daemon client and discovery. */
  send?: (request: Request) => Promise<Response>;
  ensure?: () => Promise<void>;
}

export interface ValidatedPdfNumbers {
  scale?: number;
  paperWidth?: number;
  paperHeight?: number;
  marginTop?: number;
  marginBottom?: number;
  marginLeft?: number;
  marginRight?: number;
}

/** Numeric print fields as raw values (CLI parsing may still yield strings). */
export interface PdfNumericInput {
  scale?: unknown;
  paperWidth?: unknown;
  paperHeight?: unknown;
  marginTop?: unknown;
  marginBottom?: unknown;
  marginLeft?: unknown;
  marginRight?: unknown;
}

/** Validate numeric print options and return coerced numbers. */
export function validatePdfOptions(input: PdfNumericInput): ValidatedPdfNumbers {
  const positive = (flag: string, value: unknown): number | undefined => {
    if (value === undefined || value === null || value === "") return undefined;
    const n = Number(value);
    if (!Number.isFinite(n) || n <= 0) {
      throw new CliUsageError(
        `--${flag} 必须是正数，收到 "${String(value)}"。`,
        "用法：bb-browser pdf [path] [--scale <n>] [--paper-width <in>] [--paper-height <in>]",
      );
    }
    return n;
  };
  const nonNegative = (flag: string, value: unknown): number | undefined => {
    if (value === undefined || value === null || value === "") return undefined;
    const n = Number(value);
    if (!Number.isFinite(n) || n < 0) {
      throw new CliUsageError(
        `--${flag} 必须是非负数，收到 "${String(value)}"。`,
      );
    }
    return n;
  };

  return {
    scale: positive("scale", input.scale),
    paperWidth: positive("paper-width", input.paperWidth),
    paperHeight: positive("paper-height", input.paperHeight),
    marginTop: nonNegative("margin-top", input.marginTop),
    marginBottom: nonNegative("margin-bottom", input.marginBottom),
    marginLeft: nonNegative("margin-left", input.marginLeft),
    marginRight: nonNegative("margin-right", input.marginRight),
  };
}

/** Pure request builder for `pdf [path] [print options]`. */
export function buildPdfRequest(
  parsed: ParsedArgs,
  defaults: RequestBuildDefaults = {},
): Request {
  rejectBatchOnlyFlags("pdf", parsed, defaults);
  const tabId = resolveTabId(parsed, defaults);
  const f = parsed.flags;
  const nums = validatePdfOptions(f);

  return {
    method: "pdf",
    includeBase64: true,
    ...(f.landscape ? { landscape: true } : {}),
    ...(f.printBackground ? { printBackground: true } : {}),
    ...(f.headerFooter ? { displayHeaderFooter: true } : {}),
    ...(f.preferCssPageSize ? { preferCSSPageSize: true } : {}),
    ...(nums.scale !== undefined ? { scale: nums.scale } : {}),
    ...(nums.paperWidth !== undefined ? { paperWidth: nums.paperWidth } : {}),
    ...(nums.paperHeight !== undefined ? { paperHeight: nums.paperHeight } : {}),
    ...(nums.marginTop !== undefined ? { marginTop: nums.marginTop } : {}),
    ...(nums.marginBottom !== undefined ? { marginBottom: nums.marginBottom } : {}),
    ...(nums.marginLeft !== undefined ? { marginLeft: nums.marginLeft } : {}),
    ...(nums.marginRight !== undefined ? { marginRight: nums.marginRight } : {}),
    ...(f.pageRanges ? { pageRanges: String(f.pageRanges) } : {}),
    ...(tabId !== undefined ? { tabId } : {}),
  };
}

function getDefaultPdfPath(): string {
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  return path.join(os.tmpdir(), `bb-pdf-${timestamp}.pdf`);
}

function saveBase64Pdf(dataUrl: string, filePath: string): void {
  const base64Data = dataUrl.replace(/^data:application\/pdf;base64,/, "");
  const buffer = Buffer.from(base64Data, "base64");
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  fs.writeFileSync(filePath, buffer);
}

export async function pdfCommand(
  outputPath?: string,
  options: PdfOptions = {},
): Promise<void> {
  // Validate before ensure() so an invalid request never spawns a daemon.
  validatePdfOptions(options);

  const send =
    options.send ??
    ((request: Request, sendOptions?: SendCommandOptions) =>
      sendCommand(request, { ...sendOptions, ensure: options.ensure }));
  const filePath = outputPath ? path.resolve(outputPath) : getDefaultPdfPath();

  const request = buildPdfRequest(
    createParsedArgs("pdf", outputPath ? [outputPath] : [], {
      landscape: options.landscape,
      printBackground: options.printBackground,
      headerFooter: options.headerFooter,
      preferCssPageSize: options.preferCssPageSize,
      scale: options.scale,
      paperWidth: options.paperWidth,
      paperHeight: options.paperHeight,
      marginTop: options.marginTop,
      marginBottom: options.marginBottom,
      marginLeft: options.marginLeft,
      marginRight: options.marginRight,
      pageRanges: options.pageRanges,
    }),
    { defaultTabId: options.tabId },
  );

  const response: Response = await send(request);
  const result = unwrapCommandResponse(response, "pdf failed", { json: options.json });

  if (!result.dataUrl) {
    throw new CliCommandError("PDF generation returned no data");
  }

  saveBase64Pdf(result.dataUrl, filePath);

  if (options.json) {
    const sanitizedResult: ResponseData = {
      pdfPath: filePath,
      ...(result.tab !== undefined ? { tab: result.tab } : {}),
    };
    emitJsonResponse({ result: sanitizedResult }, { pretty: true });
  } else {
    console.log(`PDF 已保存: ${filePath}`);
  }
}
