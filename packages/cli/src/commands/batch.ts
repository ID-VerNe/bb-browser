/**
 * batch 命令 - 在单次 CLI 调用与单次 POST /batch HTTP 请求中顺序执行多条命令
 *
 * 用法：
 *   bb-browser batch "open" "network route *analytics* --abort" "goto https://example.com" "snap -i"
 *   bb-browser batch --stdin --json
 *   bb-browser batch --continue-on-error "click @1" "snap -i" --tab <tabId>
 */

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

/**
 * Convert a tokenized CLI command (e.g. `["network", "route", "*test*", "--abort"]`)
 * into a daemon `Request` object using the shared CLI request builders.
 */
export function tokensToBatchRequest(tokens: string[], defaultTabId?: string): Request {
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

  return buildCommandRequest(parsed, { defaultTabId, mode: "batch" });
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
  if (stdinText !== undefined) {
    if (positionalArgs.length > 0) {
      throw new CliUsageError(
        "不能同时传入位置命令参数和 --stdin",
        '用法：bb-browser batch "<cmd1>" "<cmd2>" ... 或 bb-browser batch --stdin',
      );
    }

    const lines = stdinText.split(/\r?\n/);
    const commands: Request[] = [];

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
          commands.push(tokensToBatchRequest(splitCommandLine(parsedJson), defaultTabId));
          continue;
        }
        if (Array.isArray(parsedJson)) {
          if (parsedJson.length === 0 || !parsedJson.every((item) => typeof item === "string")) {
            throw new CliUsageError(
              `stdin 第 ${lineNumber} 行 JSON 数组必须是非空字符串数组`,
            );
          }
          commands.push(tokensToBatchRequest(parsedJson as string[], defaultTabId));
          continue;
        }
        if (parsedJson && typeof parsedJson === "object") {
          const req = parseJsonRequestObject(parsedJson as Record<string, unknown>, lineNumber);
          if (
            defaultTabId !== undefined &&
            req.tabId === undefined &&
            req.method !== "open" &&
            req.method !== "tab_new" &&
            req.method !== "tab_list" &&
            !(req.method === "eval" && req.domain !== undefined)
          ) {
            req.tabId = defaultTabId;
          }
          commands.push(req);
          continue;
        }
        throw new CliUsageError(`stdin 第 ${lineNumber} 行 JSON 类型无效`);
      }

      commands.push(tokensToBatchRequest(splitCommandLine(trimmed), defaultTabId));
    }

    if (commands.length === 0) {
      throw new CliUsageError(
        "stdin 未包含任何批处理命令",
        "用法：bb-browser batch --stdin [--continue-on-error] [--json]",
      );
    }
    return commands;
  }

  if (positionalArgs.length === 0) {
    throw new CliUsageError(
      "缺少批处理命令",
      '用法：bb-browser batch "<cmd1>" "<cmd2>" ... 或 bb-browser batch --stdin',
    );
  }

  return positionalArgs.map((arg) => tokensToBatchRequest(splitCommandLine(arg), defaultTabId));
}

async function readAllStdin(): Promise<string> {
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
  if (r.routeCount !== undefined) parts.push(`routes=${r.routeCount}`);
  if (r.snapshotData) {
    const refCount = Object.keys(r.snapshotData.refs ?? {}).length;
    parts.push(`refs=${refCount}`);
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

export async function batchCommand(
  positionalArgs: string[],
  options: BatchCommandOptions = {},
): Promise<void> {
  const stdinText = options.stdin
    ? await (options.readStdin ?? readAllStdin)()
    : undefined;

  const commands = parseBatchInput(positionalArgs, stdinText, options.tabId);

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

  if (options.json) {
    console.log(JSON.stringify(response, null, 2));
  } else {
    for (const line of formatBatchSummary(response)) {
      console.log(line);
    }
  }

  if (!response.ok) {
    process.exitCode = 1;
  }
}
