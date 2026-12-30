/**
 * batch 命令 - 在单次 CLI 调用与单次 POST /batch HTTP 请求中顺序执行多条命令
 *
 * 用法：
 *   bb-browser batch "open" "network route *analytics* --abort" "goto https://example.com" "snap -i"
 *   bb-browser batch --stdin --json
 *   bb-browser batch --continue-on-error "click @1" "snap -i" --tab <tabId>
 */

import path from "node:path";
import {
  COMMAND_TIMEOUT,
  MAX_TIMEOUT_MS,
  type BatchRequest,
  type BatchResponse,
  type BatchStepResult,
  type Request,
} from "@bb-browser/shared";
import { sendBatch, type SendCommandOptions } from "../client.js";
import { CliUsageError } from "../cli-errors.js";
import { parseArgs } from "../parse-args.js";
import { buildCommandRequest } from "../request-builders.js";
import { printStepWarning } from "../result-warning.js";
import {
  getDefaultScreenshotPath,
  saveBase64Image,
  type ScreenshotFormat,
} from "./screenshot.js";

/** Default upper bound (ms) matching daemon DEFAULT_BATCH_MAX_TIMEOUT_MS. */
const DEFAULT_BATCH_MAX_TIMEOUT_MS = 300_000;
/** Transport buffer (ms) so the daemon's own batch timeout arrives first. */
const BATCH_TRANSPORT_BUFFER_MS = 5_000;

/** Commands that cannot run inside a batch step (lifecycle or local-only CLI commands). */
export const DISALLOWED_BATCH_COMMANDS = new Set([
  "batch",
  "daemon",
  "shutdown",
  "config",
  "guide",
  "star",
  "status",
  "site",
  "site_list",
  "site_search",
  "site_info",
  "site_run",
]);

export interface BatchCommandOptions {
  json?: boolean;
  stdin?: boolean;
  continueOnError?: boolean;
  tabId?: string;
  timeoutMs?: number;
  /** Test seams — production uses real stdin and daemon HTTP client. */
  send?: (request: BatchRequest, options?: SendCommandOptions) => Promise<BatchResponse>;
  readStdin?: () => Promise<string>;
}

/**
 * Shell-like tokenizer for a single command line string.
 * Supports single quotes, double quotes, and backslash escapes outside single quotes.
 */
export function splitCommandLine(input: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let inToken = false;
  let quote: "'" | '"' | null = null;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i];

    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }

    if (quote === '"') {
      if (ch === "\\") {
        const next = input[i + 1];
        if (next === '"' || next === "\\" || next === "$" || next === "`") {
          current += next;
          i++;
        } else if (next !== undefined) {
          current += ch;
        }
      } else if (ch === '"') {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }

    if (ch === "\\") {
      const next = input[i + 1];
      if (next !== undefined) {
        current += next;
        inToken = true;
        i++;
      }
      continue;
    }

    if (ch === "'" || ch === '"') {
      quote = ch;
      inToken = true;
      continue;
    }

    if (/\s/.test(ch)) {
      if (inToken) {
        tokens.push(current);
        current = "";
        inToken = false;
      }
      continue;
    }

    current += ch;
    inToken = true;
  }

  if (quote !== null) {
    throw new CliUsageError(`未闭合的引号（${quote}）：${input}`);
  }

  if (inToken) {
    tokens.push(current);
  }

  return tokens;
}

interface ParsedBatchStep {
  request: Request;
  screenshotOutputPath?: string;
}

function tokensToParsedBatchStep(tokens: string[], defaultTabId?: string): ParsedBatchStep {
  if (tokens.length === 0) {
    throw new CliUsageError("批处理步骤不能为空");
  }

  const parsed = parseArgs(["node", "bb-browser", ...tokens]);
  const cmd = parsed.command;
  if (!cmd) {
    throw new CliUsageError(`无法解析批处理步骤：${tokens.join(" ")}`);
  }

  if (DISALLOWED_BATCH_COMMANDS.has(cmd)) {
    throw new CliUsageError(`批处理不支持 "${cmd}" 命令`);
  }

  const request = buildCommandRequest(parsed, { defaultTabId, mode: "batch" });
  const screenshotOutputPath =
    request.method === "screenshot"
      ? parsed.args[0]
        ? path.resolve(parsed.args[0])
        : getDefaultScreenshotPath((request.format as ScreenshotFormat) ?? "png")
      : undefined;

  return {
    request,
    ...(screenshotOutputPath !== undefined ? { screenshotOutputPath } : {}),
  };
}

/**
 * Convert a tokenized CLI command (e.g. `["network", "route", "*test*", "--abort"]`)
 * into a daemon `Request` object using the shared CLI request builders.
 */
export function tokensToBatchRequest(tokens: string[], defaultTabId?: string): Request {
  return tokensToParsedBatchStep(tokens, defaultTabId).request;
}

function parseJsonRequestObject(obj: Record<string, unknown>, lineNumber: number): Request {
  const method = obj.method;
  if (typeof method !== "string" || method.trim().length === 0) {
    throw new CliUsageError(`stdin 第 ${lineNumber} 行 JSON 对象缺少有效的 "method" 字段`);
  }
  if (DISALLOWED_BATCH_COMMANDS.has(method)) {
    throw new CliUsageError(`stdin 第 ${lineNumber} 行：批处理不支持 "${method}" 命令`);
  }
  return obj as unknown as Request;
}

function parseBatchSteps(
  positionalArgs: string[],
  stdinText?: string,
  defaultTabId?: string,
): ParsedBatchStep[] {
  if (stdinText !== undefined) {
    if (positionalArgs.length > 0) {
      throw new CliUsageError(
        "不能同时传入位置命令参数和 --stdin",
        '用法：bb-browser batch "<cmd1>" "<cmd2>" ... 或 bb-browser batch --stdin',
      );
    }

    const lines = stdinText.split(/\r?\n/);
    const steps: ParsedBatchStep[] = [];

    for (let i = 0; i < lines.length; i++) {
      const trimmed = lines[i].trim();
      if (!trimmed) continue;
      const lineNumber = i + 1;

      if (trimmed.startsWith("{") || trimmed.startsWith("[") || trimmed.startsWith('"')) {
        let parsedJson: unknown;
        try {
          parsedJson = JSON.parse(trimmed);
        } catch {
          throw new CliUsageError(`stdin 第 ${lineNumber} 行不是合法 JSON：${trimmed}`);
        }

        if (typeof parsedJson === "string") {
          steps.push(tokensToParsedBatchStep(splitCommandLine(parsedJson), defaultTabId));
          continue;
        }
        if (Array.isArray(parsedJson)) {
          if (parsedJson.length === 0 || !parsedJson.every((item) => typeof item === "string")) {
            throw new CliUsageError(
              `stdin 第 ${lineNumber} 行 JSON 数组必须是非空字符串数组`,
            );
          }
          steps.push(tokensToParsedBatchStep(parsedJson as string[], defaultTabId));
          continue;
        }
        if (parsedJson && typeof parsedJson === "object") {
          const rawObj = parsedJson as Record<string, unknown>;
          const req = parseJsonRequestObject(rawObj, lineNumber);
          if (
            defaultTabId !== undefined &&
            req.tabId === undefined &&
            req.method !== "open" &&
            req.method !== "tab_new" &&
            req.method !== "tab_list" &&
            req.method !== "tab_select" &&
            req.method !== "session_list" &&
            req.method !== "session_close" &&
            req.method !== "session_close_all" &&
            !(req.method === "eval" && req.domain !== undefined)
          ) {
            req.tabId = defaultTabId;
          }
          const screenshotOutputPath =
            req.method === "screenshot"
              ? typeof rawObj.path === "string" && rawObj.path.trim().length > 0
                ? path.resolve(rawObj.path)
                : getDefaultScreenshotPath((req.format as ScreenshotFormat) ?? "png")
              : undefined;
          steps.push({
            request: req,
            ...(screenshotOutputPath !== undefined ? { screenshotOutputPath } : {}),
          });
          continue;
        }
        throw new CliUsageError(`stdin 第 ${lineNumber} 行 JSON 类型无效`);
      }

      steps.push(tokensToParsedBatchStep(splitCommandLine(trimmed), defaultTabId));
    }

    if (steps.length === 0) {
      throw new CliUsageError(
        "stdin 未包含任何批处理命令",
        "用法：bb-browser batch --stdin [--continue-on-error] [--json]",
      );
    }
    return steps;
  }

  if (positionalArgs.length === 0) {
    throw new CliUsageError(
      "缺少批处理命令",
      '用法：bb-browser batch "<cmd1>" "<cmd2>" ... 或 bb-browser batch --stdin',
    );
  }

  return positionalArgs.map((arg) => tokensToParsedBatchStep(splitCommandLine(arg), defaultTabId));
}

/**
 * Parse batch steps from either positional command strings or `--stdin` input.
 * `--stdin` supports JSONL (Request objects, token arrays, or command strings)
 * as well as plain one-command-per-line text.
 */
export function parseBatchInput(
  positionalArgs: string[],
  stdinText?: string,
  defaultTabId?: string,
): Request[] {
  return parseBatchSteps(positionalArgs, stdinText, defaultTabId).map((s) => s.request);
}

async function readAllStdin(): Promise<string> {
  if (process.stdin.isTTY) {
    throw new CliUsageError(
      "--stdin 需要从管道或重定向读取输入，当前标准输入为交互式终端 (TTY)",
      '用法：printf "open\\nsnap -i\\n" | bb-browser batch --stdin',
    );
  }
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function summarizeStepDetail(step: BatchStepResult): string {
  if (!step.ok) {
    return step.error?.message ?? "Command failed";
  }
  const r = step.result;
  if (!r) return "";
  const parts: string[] = [];
  if (r.tab) parts.push(`tab=${r.tab}`);
  if (r.url) parts.push(`url=${r.url}`);
  if (r.screenshotPath) parts.push(`saved=${r.screenshotPath}`);
  if (r.routeCount !== undefined) parts.push(`routes=${r.routeCount}`);
  if (r.offline !== undefined) parts.push(`offline=${r.offline}`);
  if (r.snapshotData) {
    const refCount = Object.keys(r.snapshotData.refs ?? {}).length;
    parts.push(`refs=${refCount}`);
  }
  if (r.downloadedImage) {
    parts.push(`downloaded=${r.downloadedImage.path} (${r.downloadedImage.bytes}B)`);
  }
  if (r.downloadedFile) {
    parts.push(`downloaded=${r.downloadedFile.path} (${r.downloadedFile.bytes}B)`);
  }
  if (r.downloads !== undefined) {
    parts.push(`downloads=${r.downloads.length}`);
  }
  if (r.recordStatus) {
    const rs = r.recordStatus;
    const recState = rs.recording ? "recording" : "stopped";
    const extras: string[] = [recState];
    if (rs.frames !== undefined) extras.push(`frames=${rs.frames}`);
    if (rs.path) extras.push(`path=${rs.path}`);
    parts.push(`record(${extras.join(", ")})`);
  }
  if (r.traceStatus) {
    const ts = r.traceStatus;
    parts.push(`trace(${ts.recording ? "recording" : "stopped"}, events=${ts.eventCount})`);
  }
  if (r.traceExportPath) {
    parts.push(`export=${r.traceExportPath}`);
  }
  if (r.traceEvents !== undefined) {
    parts.push(`traceEvents=${r.traceEvents.length}`);
  }
  if (r.traceBody) {
    parts.push(`body=${r.traceBody.body.length}B`);
  }
  if (r.authProfiles !== undefined) {
    parts.push(`profiles=${r.authProfiles.length}`);
  }
  if (r.authResult) {
    const ar = r.authResult;
    const authBits = [`profile=${ar.profile}`];
    if (ar.origin) authBits.push(`origin=${ar.origin}`);
    if (ar.submitted !== undefined) authBits.push(`submitted=${ar.submitted}`);
    if (ar.deleted !== undefined) authBits.push(`deleted=${ar.deleted}`);
    parts.push(`auth(${authBits.join(", ")})`);
  }
  if (r.dialogInfo) {
    const d = r.dialogInfo;
    parts.push(`dialog=${d.type}${d.message ? `(${JSON.stringify(d.message)})` : ""}`);
  }
  if (r.frames !== undefined) {
    parts.push(`frames=${r.frames.length}`);
  }
  if (r.frameInfo) {
    const target = r.frameInfo.url || r.frameInfo.name || r.frameInfo.selector || String(r.frameInfo.frameId ?? "");
    if (target) parts.push(`frame=${target}`);
  }
  if (r.tabs !== undefined) {
    parts.push(`tabs=${r.tabs.length}`);
  }
  if (r.activated !== undefined) {
    parts.push(`activated=${r.activated}`);
  }
  if (r.sessions !== undefined) {
    parts.push(`sessions=${r.sessions.length}`);
  }
  if (r.closedSessions !== undefined) {
    parts.push(`closedSessions=${r.closedSessions.length}`);
  }
  if (r.value !== undefined) parts.push(`value=${JSON.stringify(r.value)}`);
  if (r.count !== undefined) parts.push(`count=${r.count}`);
  if (r.result !== undefined) parts.push(`result=${JSON.stringify(r.result)}`);
  return parts.join(" ");
}

export function formatBatchSummary(response: BatchResponse): string[] {
  const lines: string[] = [];
  for (const step of response.results) {
    const status = step.ok ? "ok" : "error";
    const detail = summarizeStepDetail(step);
    const suffix = detail ? ` — ${detail}` : "";
    lines.push(`[${step.index}] ${step.method}: ${status} (${step.durationMs}ms)${suffix}`);
    if (step.ok && step.result?.snapshotData?.snapshot) {
      for (const snapLine of step.result.snapshotData.snapshot.split(/\r?\n/)) {
        lines.push(`  ${snapLine}`);
      }
    }
  }
  if (response.error?.message) {
    lines.push(`batch error: ${response.error.message}`);
  }
  const stoppedNote = response.stoppedEarly ? " (stopped early)" : "";
  lines.push(
    `Batch ${response.ok ? "succeeded" : "failed"}: ${response.succeeded}/${response.total} succeeded, ${response.failed} failed${stoppedNote}`,
  );
  return lines;
}

function postProcessBatchResponse(
  response: BatchResponse,
  steps: ParsedBatchStep[],
): void {
  let failedPostProcess = false;

  for (const step of response.results) {
    if (!step.ok || step.method !== "screenshot" || !step.result?.dataUrl) {
      continue;
    }
    const parsedStep = steps[step.index];
    const filePath =
      parsedStep?.screenshotOutputPath ??
      getDefaultScreenshotPath((step.result.format as ScreenshotFormat) ?? "png");
    try {
      saveBase64Image(step.result.dataUrl, filePath);
      delete step.result.dataUrl;
      step.result.screenshotPath = filePath;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      step.ok = false;
      delete step.result;
      step.error = { message: `Failed to save screenshot to ${filePath}: ${msg}` };
      failedPostProcess = true;
    }
  }

  if (failedPostProcess) {
    let succeeded = 0;
    let failed = 0;
    for (const step of response.results) {
      if (step.ok) succeeded += 1;
      else failed += 1;
    }
    response.succeeded = succeeded;
    response.failed = failed;
    response.ok = false;
  }
}

export async function batchCommand(
  positionalArgs: string[],
  options: BatchCommandOptions = {},
): Promise<void> {
  const stdinText = options.stdin
    ? await (options.readStdin ?? readAllStdin)()
    : undefined;

  const steps = parseBatchSteps(positionalArgs, stdinText, options.tabId);
  const commands = steps.map((s) => s.request);

  const request: BatchRequest = {
    commands,
    ...(options.continueOnError ? { continueOnError: true } : {}),
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
  };

  const estimatedDaemonBudget =
    options.timeoutMs !== undefined
      ? options.timeoutMs
      : Math.min(commands.length * COMMAND_TIMEOUT, DEFAULT_BATCH_MAX_TIMEOUT_MS);
  const transportTimeoutMs = Math.min(
    estimatedDaemonBudget + BATCH_TRANSPORT_BUFFER_MS,
    MAX_TIMEOUT_MS,
  );

  const send = options.send ?? sendBatch;
  const response = await send(request, { timeoutMs: transportTimeoutMs });

  postProcessBatchResponse(response, steps);

  if (options.json) {
    console.log(JSON.stringify(response, null, 2));
  } else {
    for (const step of response.results) {
      if (step.ok && step.result?.warning) {
        printStepWarning(step.index, step.method, step.result.warning, { json: false });
      }
    }
    for (const line of formatBatchSummary(response)) {
      console.log(line);
    }
  }

  if (!response.ok) {
    process.exitCode = 1;
  }
}
