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
  DEFAULT_BATCH_MAX_TIMEOUT_MS,
  MAX_TIMEOUT_MS,
  type BatchRequest,
  type BatchResponse,
  type BatchStepResult,
  type Request,
  type ResponseError,
} from "@bb-browser/shared";
import { sendBatch, sendCommand, type SendCommandOptions } from "../client.js";
import { CliUsageError } from "../cli-errors.js";
import { parseArgs, type ParsedArgs } from "../parse-args.js";
import { parseTimeoutMs } from "../timeout.js";
import { buildCommandRequest } from "../request-builders.js";
import { printStepWarning } from "../result-warning.js";
import {
  resolveWaitTimeout,
  waitForNetworkIdle,
  waitForPredicate,
  type CommandSender,
} from "../wait-for.js";
import {
  getDefaultPdfPath,
  saveBase64Pdf,
  validatePdfOptions,
} from "./pdf.js";
import {
  getDefaultScreenshotPath,
  saveBase64Image,
  type ScreenshotFormat,
} from "./screenshot.js";
import {
  buildLoadPredicate,
  buildSelectorPredicate,
  buildTextPredicate,
  buildUrlPredicate,
  resolveWaitMode,
  type WaitMode,
} from "./wait.js";

/** Transport buffer (ms) so the daemon's own batch timeout arrives first. */
const BATCH_TRANSPORT_BUFFER_MS = 5_000;

/** Commands that must not inherit a propagated `tabId` from an earlier tab-creating step (mirrors daemon http-server.ts). */
const NO_TAB_PROPAGATION_METHODS = new Set([
  "open",
  "tab_new",
  "tab_list",
  "tab_select",
  "session_list",
  "session_close",
  "session_close_all",
]);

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
  sendCommand?: CommandSender;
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

interface ParsedDaemonBatchStep {
  kind: "daemon";
  request: Request;
  screenshotOutputPath?: string;
  pdfOutputPath?: string;
}

interface ParsedWaitBatchStep {
  kind: "wait";
  mode: WaitMode;
  timeoutMs: number;
  tabId?: string | number;
  session?: string;
}

type ParsedBatchStep = ParsedDaemonBatchStep | ParsedWaitBatchStep;

/**
 * Resolve the effective daemon timeout for a single batch step, matching
 * `resolveRequestTimeoutMs` in `packages/daemon/src/command-dispatch.ts`.
 * Malformed JSONL `timeoutMs` values fall back to `COMMAND_TIMEOUT`.
 */
export function resolveBatchStepTimeoutMs(
  step: Pick<Request, "method" | "timeoutMs">,
): number {
  if (
    (step.method === "eval" || step.method === "download") &&
    typeof step.timeoutMs === "number" &&
    Number.isSafeInteger(step.timeoutMs) &&
    step.timeoutMs >= 0 &&
    step.timeoutMs <= MAX_TIMEOUT_MS
  ) {
    return step.timeoutMs;
  }
  return COMMAND_TIMEOUT;
}

/**
 * Compute the CLI HTTP transport timeout for a daemon batch request by summing
 * effective per-step timeouts (capped at `DEFAULT_BATCH_MAX_TIMEOUT_MS`),
 * adding `BATCH_TRANSPORT_BUFFER_MS`, and clamping to `MAX_TIMEOUT_MS`.
 */
export function computeBatchTransportTimeoutMs(
  commands: readonly Pick<Request, "method" | "timeoutMs">[],
  explicitTimeoutMs?: number,
): number {
  const estimatedDaemonBudget =
    explicitTimeoutMs !== undefined
      ? explicitTimeoutMs
      : Math.min(
          commands.reduce((sum, step) => sum + resolveBatchStepTimeoutMs(step), 0),
          DEFAULT_BATCH_MAX_TIMEOUT_MS,
        );
  return Math.min(estimatedDaemonBudget + BATCH_TRANSPORT_BUFFER_MS, MAX_TIMEOUT_MS);
}

function resolveValidatedWaitTimeout(timeoutMs?: number): number {
  try {
    return resolveWaitTimeout(timeoutMs);
  } catch (error) {
    throw new CliUsageError(error instanceof Error ? error.message : String(error));
  }
}

function parseWaitStepFromParsedArgs(
  parsed: ParsedArgs,
  defaultTabId?: string,
): ParsedWaitBatchStep {
  const mode = resolveWaitMode(parsed.args, {
    state: parsed.flags.state,
    text: parsed.flags.text,
    url: parsed.flags.url,
    load: parsed.flags.load,
    fn: parsed.flags.fn,
  });
  const rawTimeoutMs =
    parsed.flags.timeoutRaw !== undefined
      ? parseTimeoutMs(parsed.flags.timeoutRaw)
      : undefined;
  const timeoutMs = resolveValidatedWaitTimeout(rawTimeoutMs);
  const tabId = parsed.flags.tab ?? defaultTabId;
  const session = parsed.flags.session;
  return {
    kind: "wait",
    mode,
    timeoutMs,
    ...(tabId !== undefined ? { tabId } : {}),
    ...(session !== undefined ? { session } : {}),
  };
}

function parseWaitStepFromJsonObject(
  rawObj: Record<string, unknown>,
  lineNumber: number,
  defaultTabId?: string,
): ParsedWaitBatchStep {
  const args: string[] = [];
  if (rawObj.ms !== undefined) {
    args.push(String(rawObj.ms));
  }
  if (rawObj.selector !== undefined) {
    if (typeof rawObj.selector !== "string") {
      throw new CliUsageError(`stdin 第 ${lineNumber} 行：wait selector 必须是字符串`);
    }
    args.push(rawObj.selector);
  }

  const readOptionalString = (key: string): string | undefined => {
    const val = rawObj[key];
    if (val === undefined) return undefined;
    if (typeof val !== "string") {
      throw new CliUsageError(`stdin 第 ${lineNumber} 行：wait ${key} 必须是字符串`);
    }
    return val;
  };

  const mode = resolveWaitMode(args, {
    state: readOptionalString("state"),
    text: readOptionalString("text"),
    url: readOptionalString("url"),
    load: readOptionalString("load"),
    fn: readOptionalString("fn"),
  });

  let rawTimeout: number | undefined;
  if (rawObj.timeoutMs !== undefined) {
    if (typeof rawObj.timeoutMs !== "number") {
      throw new CliUsageError(`stdin 第 ${lineNumber} 行：wait timeoutMs 必须是数字`);
    }
    rawTimeout = rawObj.timeoutMs;
  }
  const timeoutMs = resolveValidatedWaitTimeout(rawTimeout);

  const tabId =
    typeof rawObj.tabId === "string" || typeof rawObj.tabId === "number"
      ? rawObj.tabId
      : defaultTabId;
  const session = readOptionalString("session");

  return {
    kind: "wait",
    mode,
    timeoutMs,
    ...(tabId !== undefined ? { tabId } : {}),
    ...(session !== undefined ? { session } : {}),
  };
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

  if (cmd === "wait") {
    return parseWaitStepFromParsedArgs(parsed, defaultTabId);
  }

  const request = buildCommandRequest(parsed, { defaultTabId, mode: "batch" });
  const screenshotOutputPath =
    request.method === "screenshot"
      ? parsed.args[0]
        ? path.resolve(parsed.args[0])
        : getDefaultScreenshotPath((request.format as ScreenshotFormat) ?? "png")
      : undefined;
  const pdfOutputPath =
    request.method === "pdf"
      ? parsed.args[0]
        ? path.resolve(parsed.args[0])
        : getDefaultPdfPath()
      : undefined;

  return {
    kind: "daemon",
    request,
    ...(screenshotOutputPath !== undefined ? { screenshotOutputPath } : {}),
    ...(pdfOutputPath !== undefined ? { pdfOutputPath } : {}),
  };
}

/**
 * Convert a tokenized CLI command (e.g. `["network", "route", "*test*", "--abort"]`)
 * into a daemon `Request` object using the shared CLI request builders.
 */
export function tokensToBatchRequest(tokens: string[], defaultTabId?: string): Request {
  const step = tokensToParsedBatchStep(tokens, defaultTabId);
  if (step.kind === "wait") {
    throw new CliUsageError('批处理中的 "wait" 步骤由 CLI 本地编排，不能转换为单个 daemon Request');
  }
  return step.request;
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
          if (rawObj.method === "wait") {
            steps.push(parseWaitStepFromJsonObject(rawObj, lineNumber, defaultTabId));
            continue;
          }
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
            !(req.method === "eval" && req.domain !== undefined) &&
            !(req.method === "read" && req.url !== undefined)
          ) {
            req.tabId = defaultTabId;
          }
          const screenshotOutputPath =
            req.method === "screenshot"
              ? typeof rawObj.path === "string" && rawObj.path.trim().length > 0
                ? path.resolve(rawObj.path)
                : getDefaultScreenshotPath((req.format as ScreenshotFormat) ?? "png")
              : undefined;
          let pdfOutputPath: string | undefined;
          if (req.method === "pdf") {
            validatePdfOptions(rawObj);
            if (req.includeBase64 === undefined) {
              req.includeBase64 = true;
            }
            pdfOutputPath =
              typeof rawObj.path === "string" && rawObj.path.trim().length > 0
                ? path.resolve(rawObj.path)
                : getDefaultPdfPath();
          }
          steps.push({
            kind: "daemon",
            request: req,
            ...(screenshotOutputPath !== undefined ? { screenshotOutputPath } : {}),
            ...(pdfOutputPath !== undefined ? { pdfOutputPath } : {}),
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
  return parseBatchSteps(positionalArgs, stdinText, defaultTabId).map((s) => {
    if (s.kind === "wait") {
      throw new CliUsageError('批处理中的 "wait" 步骤由 CLI 本地编排，不能转换为单个 daemon Request');
    }
    return s.request;
  });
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

function formatBatchCookieExpires(expires: number): string {
  if (!expires || expires <= 0) return "session";
  return new Date(expires * 1000).toISOString().split("T")[0] ?? String(expires);
}

function describeBatchFindMatch(m: {
  index: number;
  tag?: string;
  role?: string;
  name?: string;
  visible?: boolean;
  box?: { x: number; y: number; width: number; height: number };
}): string {
  const head = m.role ? `role=${m.role}` : m.tag ? `<${m.tag}>` : "element";
  const name = m.name ? ` "${m.name}"` : "";
  const vis = m.visible === false ? " [hidden]" : "";
  const box = m.box
    ? ` @(${Math.round(m.box.x)},${Math.round(m.box.y)}) ${Math.round(m.box.width)}x${Math.round(m.box.height)}`
    : "";
  return `[${m.index}] ${head}${name}${vis}${box}`;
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
  if (r.pdfPath) parts.push(`saved=${r.pdfPath}`);
  if (r.routeCount !== undefined) parts.push(`routes=${r.routeCount}`);
  if (r.offline !== undefined) parts.push(`offline=${r.offline}`);
  if (r.snapshotData) {
    const refCount = Object.keys(r.snapshotData.refs ?? {}).length;
    parts.push(`refs=${refCount}`);
    if (r.snapshotData.fallbackReason) {
      parts.push(`fallback=${r.snapshotData.fallbackReason}`);
    } else if (r.snapshotData.changed === false) {
      parts.push("changed=false");
    } else if (r.snapshotData.diff !== undefined) {
      parts.push("diff");
    }
  }
  if (r.source) {
    parts.push(`source=${r.source}`);
  }
  if (r.content !== undefined) {
    parts.push(`chars=${r.content.length}`);
  }
  if (r.matches !== undefined || r.matchCount !== undefined) {
    parts.push(`matches=${r.matchCount ?? r.matches?.length ?? 0}`);
  }
  if (r.cookies !== undefined) {
    parts.push(`cookies=${r.cookies.length}`);
  }
  if (r.storageEntries !== undefined) {
    parts.push(`storage=${r.storageEntries.length}`);
  } else if (r.storageResult) {
    const sr = r.storageResult;
    const bits = [sr.action];
    if (sr.type) bits.push(`type=${sr.type}`);
    if (sr.count !== undefined) bits.push(`count=${sr.count}`);
    parts.push(`storage(${bits.join(", ")})`);
  }
  if (r.stateResult) {
    const st = r.stateResult;
    const target = st.uri ?? st.path ?? "";
    if (st.restoredCookieCount !== undefined || st.restoredStorageCount !== undefined) {
      parts.push(
        `state(loaded=${target}, cookies=${Number(st.restoredCookieCount ?? 0)}, storage=${Number(st.restoredStorageCount ?? 0)})`,
      );
    } else {
      parts.push(
        `state(saved=${target}, cookies=${Number(st.cookieCount ?? 0)}, storage=${Number(st.storageCount ?? 0)})`,
      );
    }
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
  if (r.box) {
    parts.push(`box=x=${r.box.x} y=${r.box.y} width=${r.box.width} height=${r.box.height}`);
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

    if (!step.ok || !step.result) continue;
    const r = step.result;

    if (r.snapshotData) {
      const sd = r.snapshotData;
      if (sd.fallbackReason) {
        lines.push(
          `  Note: ${sd.fallbackReason} (returning full snapshot as ${sd.revision ?? "r1"})`,
        );
        if (sd.snapshot) {
          for (const snapLine of sd.snapshot.split(/\r?\n/)) {
            lines.push(`  ${snapLine}`);
          }
        }
      } else if (sd.changed === false) {
        lines.push(
          `  No changes since ${sd.baseRevision ?? sd.revision ?? "previous snapshot"}`,
        );
      } else if (sd.diff !== undefined) {
        for (const diffLine of sd.diff.split(/\r?\n/)) {
          lines.push(`  ${diffLine}`);
        }
      } else if (sd.snapshot) {
        for (const snapLine of sd.snapshot.split(/\r?\n/)) {
          lines.push(`  ${snapLine}`);
        }
      }
    }

    if (r.content !== undefined && r.content.length > 0) {
      for (const contentLine of r.content.split(/\r?\n/)) {
        lines.push(`  ${contentLine}`);
      }
    }

    if (r.matches !== undefined) {
      if (r.matches.length === 0) {
        lines.push("  无匹配元素");
      } else {
        for (const m of r.matches) {
          lines.push(`  ${describeBatchFindMatch(m)}`);
        }
      }
    }

    if (r.cookies !== undefined) {
      if (r.cookies.length === 0) {
        lines.push("  No cookies found");
      } else {
        for (const c of r.cookies) {
          const flags: string[] = [];
          if (c.httpOnly) flags.push("httpOnly");
          if (c.secure) flags.push("secure");
          if (c.sameSite) flags.push(`sameSite=${c.sameSite}`);
          const flagStr = flags.length > 0 ? `  ${flags.join("  ")}` : "";
          const valueStr = c.value !== undefined ? `  value=${String(c.value)}` : "";
          lines.push(
            `  name=${c.name}${valueStr}  domain=${c.domain}  path=${c.path}${flagStr}  expires=${formatBatchCookieExpires(Number(c.expires ?? 0))}`,
          );
        }
      }
    }

    if (r.storageEntries !== undefined) {
      const storageType = r.storageResult?.type ?? "local";
      if (r.storageEntries.length === 0) {
        lines.push(`  No ${storageType}Storage entries`);
      } else {
        for (const entry of r.storageEntries) {
          lines.push(`  ${entry.name}  (value-length=${entry.value.length})`);
        }
      }
    } else if (r.storageResult && r.storageResult.action === "clear") {
      lines.push(`  Storage cleared: ${Number(r.storageResult.count ?? 0)} entries`);
    }

    if (r.stateResult) {
      const sr = r.stateResult;
      const target = sr.uri ?? sr.path ?? "";
      if (sr.restoredCookieCount !== undefined || sr.restoredStorageCount !== undefined) {
        lines.push(`  State snapshot loaded: ${target}`);
        lines.push(
          `  Restored cookies: ${Number(sr.restoredCookieCount ?? 0)}, ` +
            `localStorage items: ${Number(sr.restoredStorageCount ?? 0)}`,
        );
      } else {
        lines.push(`  State snapshot saved: ${target}`);
        lines.push(
          `  Cookies: ${Number(sr.cookieCount ?? 0)}, localStorage: ${Number(sr.storageCount ?? 0)}`,
        );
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
    if (!step.ok || !step.result?.dataUrl) {
      continue;
    }
    const parsedStep = steps[step.index];
    if (step.method === "screenshot") {
      const filePath =
        (parsedStep?.kind === "daemon" ? parsedStep.screenshotOutputPath : undefined) ??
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
      continue;
    }
    if (step.method === "pdf") {
      const filePath =
        (parsedStep?.kind === "daemon" ? parsedStep.pdfOutputPath : undefined) ??
        getDefaultPdfPath();
      try {
        saveBase64Pdf(step.result.dataUrl, filePath);
        delete step.result.dataUrl;
        step.result.pdfPath = filePath;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        step.ok = false;
        delete step.result;
        step.error = { message: `Failed to save PDF to ${filePath}: ${msg}` };
        failedPostProcess = true;
      }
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

async function runLocalWaitStep(
  step: ParsedWaitBatchStep,
  effectiveTabId: string | number | undefined,
  remainingMs: number,
  batchTimeoutMs: number,
  sendSingle: CommandSender,
  json: boolean,
): Promise<{ ok: boolean; error?: ResponseError; hitBatchTimeout?: boolean }> {
  const mode = step.mode;
  if (mode.kind === "ms") {
    const hitCeiling = remainingMs < mode.ms;
    const sleepMs = Math.max(0, Math.min(mode.ms, remainingMs));
    if (sleepMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, sleepMs));
    }
    if (hitCeiling) {
      return {
        ok: false,
        error: { message: `Batch timed out after ${batchTimeoutMs}ms` },
        hitBatchTimeout: true,
      };
    }
    return { ok: true };
  }

  if (effectiveTabId === undefined) {
    return {
      ok: false,
      error: { message: "Missing --tab. Run 'bb-browser tab list' to see open tabs." },
    };
  }

  const hitCeiling = remainingMs < step.timeoutMs;
  const effectiveTimeoutMs = Math.max(1, Math.min(step.timeoutMs, remainingMs));
  const deadline = Date.now() + effectiveTimeoutMs;

  try {
    switch (mode.kind) {
      case "selector":
        await waitForPredicate(
          buildSelectorPredicate(mode.selector, mode.state),
          effectiveTimeoutMs,
          effectiveTabId,
          sendSingle,
          deadline,
          {
            retryTransientErrors: true,
            label: `selector ${JSON.stringify(mode.selector)} to be ${mode.state}`,
            errorPrefix: "wait failed",
            json,
          },
        );
        break;
      case "text":
        await waitForPredicate(
          buildTextPredicate(mode.text),
          effectiveTimeoutMs,
          effectiveTabId,
          sendSingle,
          deadline,
          {
            retryTransientErrors: true,
            label: `text ${JSON.stringify(mode.text)}`,
            errorPrefix: "wait --text failed",
            json,
          },
        );
        break;
      case "url":
        await waitForPredicate(
          buildUrlPredicate(mode.pattern),
          effectiveTimeoutMs,
          effectiveTabId,
          sendSingle,
          deadline,
          {
            retryTransientErrors: true,
            label: `URL matching ${JSON.stringify(mode.pattern)}`,
            errorPrefix: "wait --url failed",
            json,
          },
        );
        break;
      case "load":
        if (mode.load === "networkidle") {
          await waitForNetworkIdle({
            tabId: effectiveTabId,
            timeoutMs: effectiveTimeoutMs,
            send: sendSingle,
            deadline,
            retryTransientErrors: true,
            json,
          });
        } else {
          await waitForPredicate(
            buildLoadPredicate(mode.load),
            effectiveTimeoutMs,
            effectiveTabId,
            sendSingle,
            deadline,
            {
              retryTransientErrors: true,
              label: `load state ${JSON.stringify(mode.load)}`,
              errorPrefix: "wait --load failed",
              json,
            },
          );
        }
        break;
      case "fn":
        await waitForPredicate(
          mode.fn,
          effectiveTimeoutMs,
          effectiveTabId,
          sendSingle,
          deadline,
          {
            retryTransientErrors: true,
            label: mode.fn,
            errorPrefix: "wait --fn failed",
            json,
          },
        );
        break;
    }
    return { ok: true };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (hitCeiling && msg.startsWith("Timed out after")) {
      return {
        ok: false,
        error: { message: `Batch timed out after ${batchTimeoutMs}ms` },
        hitBatchTimeout: true,
      };
    }
    return { ok: false, error: { message: msg } };
  }
}

async function executeSegmentedBatch(
  steps: ParsedBatchStep[],
  options: BatchCommandOptions,
  sendBatchFn: (request: BatchRequest, options?: SendCommandOptions) => Promise<BatchResponse>,
  sendSingleFn: CommandSender,
): Promise<BatchResponse> {
  const totalStepBudget = steps.reduce((sum, step) => {
    if (step.kind === "daemon") {
      return sum + resolveBatchStepTimeoutMs(step.request);
    }
    return sum + (step.mode.kind === "ms" ? step.mode.ms : step.timeoutMs);
  }, 0);
  const batchTimeoutMs =
    options.timeoutMs !== undefined
      ? options.timeoutMs
      : Math.min(totalStepBudget, DEFAULT_BATCH_MAX_TIMEOUT_MS);
  const batchDeadline = Date.now() + batchTimeoutMs;
  const continueOnError = options.continueOnError === true;

  const propagatedTabBySession = new Map<string, string>();
  const mergedResults: BatchStepResult[] = [];
  let succeeded = 0;
  let failed = 0;
  let stoppedEarly = false;
  let batchError: ResponseError | undefined;

  let idx = 0;
  while (idx < steps.length) {
    const remainingMs = batchDeadline - Date.now();
    if (remainingMs <= 0) {
      stoppedEarly = true;
      batchError = { message: `Batch timed out after ${batchTimeoutMs}ms` };
      break;
    }

    const step = steps[idx];
    if (step.kind === "wait") {
      const stepStart = Date.now();
      const sessionKey = step.session ?? "";
      const effectiveTabId = step.tabId ?? propagatedTabBySession.get(sessionKey);
      const waitOutcome = await runLocalWaitStep(
        step,
        effectiveTabId,
        remainingMs,
        batchTimeoutMs,
        sendSingleFn,
        options.json === true,
      );
      const durationMs = Date.now() - stepStart;

      mergedResults.push({
        index: idx,
        method: "wait" as BatchStepResult["method"],
        ok: waitOutcome.ok,
        ...(waitOutcome.ok
          ? { result: effectiveTabId !== undefined ? { tab: String(effectiveTabId) } : {} }
          : { error: waitOutcome.error }),
        durationMs,
      });

      if (waitOutcome.ok) {
        succeeded += 1;
      } else {
        failed += 1;
        if (waitOutcome.hitBatchTimeout) {
          stoppedEarly = true;
          batchError = { message: `Batch timed out after ${batchTimeoutMs}ms` };
          break;
        }
        if (!continueOnError) {
          stoppedEarly = idx < steps.length - 1;
          break;
        }
      }
      idx += 1;
      continue;
    }

    // Collect contiguous daemon steps into one POST /batch segment.
    const segmentStart = idx;
    const segmentSteps: ParsedDaemonBatchStep[] = [];
    while (idx < steps.length && steps[idx].kind === "daemon") {
      segmentSteps.push(steps[idx] as ParsedDaemonBatchStep);
      idx += 1;
    }

    // Propagate per-session tabId from earlier segments into steps that omit tabId,
    // stopping per-session injection once the segment itself mutates that session's tab.
    const sessionMutatedInSegment = new Set<string>();
    const segmentCommands: Request[] = segmentSteps.map((s) => {
      const req: Request = { ...s.request };
      const sessionKey = req.session ?? "";
      if (
        !sessionMutatedInSegment.has(sessionKey) &&
        req.tabId === undefined &&
        !NO_TAB_PROPAGATION_METHODS.has(req.method) &&
        !(req.method === "eval" && req.domain !== undefined) &&
        !(req.method === "auth" && req.action !== "login") &&
        !(req.method === "read" && req.url !== undefined)
      ) {
        const propagated = propagatedTabBySession.get(sessionKey);
        if (propagated !== undefined) {
          req.tabId = propagated;
        }
      }
      if (
        req.method === "open" ||
        req.method === "tab_new" ||
        req.method === "tab_select" ||
        req.method === "close" ||
        req.method === "session_close"
      ) {
        sessionMutatedInSegment.add(sessionKey);
      } else if (req.method === "session_close_all") {
        // Clear all sessions from injection for remaining steps in this segment.
        for (const key of propagatedTabBySession.keys()) {
          sessionMutatedInSegment.add(key);
        }
      }
      return req;
    });

    const segmentStepBudget = Math.min(
      segmentCommands.reduce((sum, cmd) => sum + resolveBatchStepTimeoutMs(cmd), 0),
      DEFAULT_BATCH_MAX_TIMEOUT_MS,
    );
    const segmentTimeoutMs = Math.max(1, Math.min(segmentStepBudget, remainingMs));
    const segmentRequest: BatchRequest = {
      commands: segmentCommands,
      ...(continueOnError ? { continueOnError: true } : {}),
      timeoutMs: segmentTimeoutMs,
    };
    const transportTimeoutMs = computeBatchTransportTimeoutMs(
      segmentCommands,
      segmentTimeoutMs,
    );

    const segmentResponse = await sendBatchFn(segmentRequest, {
      timeoutMs: transportTimeoutMs,
    });

    for (const segResult of segmentResponse.results) {
      const globalIndex = segmentStart + segResult.index;
      const origReq = segmentCommands[segResult.index];
      const sessionKey = origReq?.session ?? "";

      mergedResults.push({
        ...segResult,
        index: globalIndex,
      });

      if (segResult.ok) {
        succeeded += 1;
        if (
          origReq &&
          (origReq.method === "open" ||
            origReq.method === "tab_new" ||
            origReq.method === "tab_select")
        ) {
          const nextTab =
            segResult.result?.tab ??
            (segResult.result?.tabId !== undefined
              ? String(segResult.result.tabId)
              : undefined);
          if (nextTab) {
            propagatedTabBySession.set(sessionKey, nextTab);
          }
        } else if (
          origReq &&
          (origReq.method === "close" || origReq.method === "session_close")
        ) {
          propagatedTabBySession.delete(sessionKey);
        } else if (origReq && origReq.method === "session_close_all") {
          propagatedTabBySession.clear();
        }
      } else {
        failed += 1;
      }
    }

    if (segmentResponse.error) {
      stoppedEarly = true;
      batchError = segmentResponse.error;
      break;
    }
    if (segmentResponse.stoppedEarly || (!continueOnError && segmentResponse.failed > 0)) {
      stoppedEarly = mergedResults.length < steps.length;
      break;
    }
  }

  return {
    ok: failed === 0 && !batchError,
    results: mergedResults,
    total: steps.length,
    succeeded,
    failed,
    ...(stoppedEarly ? { stoppedEarly: true } : {}),
    ...(batchError ? { error: batchError } : {}),
  };
}

export async function batchCommand(
  positionalArgs: string[],
  options: BatchCommandOptions = {},
): Promise<void> {
  const stdinText = options.stdin
    ? await (options.readStdin ?? readAllStdin)()
    : undefined;

  const steps = parseBatchSteps(positionalArgs, stdinText, options.tabId);
  const send = options.send ?? sendBatch;
  const hasWaitStep = steps.some((s) => s.kind === "wait");

  let response: BatchResponse;
  if (hasWaitStep) {
    const sendSingle: CommandSender =
      options.sendCommand ?? ((req) => sendCommand(req));
    response = await executeSegmentedBatch(steps, options, send, sendSingle);
  } else {
    const commands = steps.map((s) => (s as ParsedDaemonBatchStep).request);
    const request: BatchRequest = {
      commands,
      ...(options.continueOnError ? { continueOnError: true } : {}),
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    };
    const transportTimeoutMs = computeBatchTransportTimeoutMs(commands, options.timeoutMs);
    response = await send(request, { timeoutMs: transportTimeoutMs });
  }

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
