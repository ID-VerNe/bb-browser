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
  formatModifierTypoError,
  normalizeNavigationUrl,
  parseKeyCombo,
  type BatchRequest,
  type BatchResponse,
  type BatchStepResult,
  type Request,
} from "@bb-browser/shared";
import { sendBatch, type SendCommandOptions } from "../client.js";
import { CliUsageError } from "../cli-errors.js";
import { parseArgs } from "../parse-args.js";
import { parseTimeoutMs } from "../timeout.js";

/** Default upper bound (ms) matching daemon DEFAULT_BATCH_MAX_TIMEOUT_MS. */
const DEFAULT_BATCH_MAX_TIMEOUT_MS = 300_000;
/** Transport buffer (ms) so the daemon's own batch timeout arrives first. */
const BATCH_TRANSPORT_BUFFER_MS = 5_000;

/** Commands that cannot run inside a batch step. */
const DISALLOWED_BATCH_COMMANDS = new Set([
  "batch",
  "daemon",
  "shutdown",
  "config",
  "guide",
  "star",
  "status",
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

function stripAt(ref: string): string {
  return ref.startsWith("@") ? ref.slice(1) : ref;
}

function isLikelyRef(target: string): boolean {
  return target.startsWith("@") || /^\d+$/.test(target);
}

function parseSinceValue(raw: string | undefined): Request["since"] {
  if (!raw) return undefined;
  const num = parseInt(raw, 10);
  return !Number.isNaN(num) && String(num) === raw ? num : (raw as Request["since"]);
}

function parsePositivePixels(raw: string): number {
  const value = Number(raw);
  if (raw.trim() === "" || !Number.isSafeInteger(value) || value <= 0) {
    throw new CliUsageError(`无效的滚动像素值: ${JSON.stringify(raw)}（需要正整数）`);
  }
  return value;
}

/**
 * Convert a tokenized CLI command (e.g. `["network", "route", "*test*", "--abort"]`)
 * into a daemon `Request` object.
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

  const tabId = parsed.flags.tab ?? defaultTabId;

  switch (cmd) {
    case "open": {
      const rawUrl = parsed.args[0];
      const hasUrl = typeof rawUrl === "string" && rawUrl.trim().length > 0;
      const openTab = parsed.flags.tab;
      if (!hasUrl && openTab !== undefined) {
        throw new CliUsageError("open 指定 --tab 时必须提供 URL");
      }
      return {
        method: "open",
        ...(hasUrl ? { url: normalizeNavigationUrl(rawUrl) } : {}),
        ...(openTab !== undefined ? { tabId: openTab } : {}),
      };
    }

    case "goto": {
      const url = parsed.args[0];
      if (!url) throw new CliUsageError("goto 缺少 URL 参数");
      return {
        method: "goto",
        url: normalizeNavigationUrl(url),
        ...(tabId !== undefined ? { tabId } : {}),
      };
    }

    case "snap":
      return {
        method: "snap",
        ...(parsed.flags.interactive ? { interactive: true } : {}),
        ...(parsed.flags.compact ? { compact: true } : {}),
        ...(parsed.flags.depth !== undefined ? { maxDepth: parsed.flags.depth } : {}),
        ...(parsed.flags.selector !== undefined ? { selector: parsed.flags.selector } : {}),
        ...(tabId !== undefined ? { tabId } : {}),
      };

    case "click":
    case "hover":
    case "check":
    case "uncheck": {
      const ref = parsed.args[0];
      if (!ref) throw new CliUsageError(`${cmd} 缺少 ref 参数`);
      return {
        method: cmd,
        ref: stripAt(ref),
        ...(tabId !== undefined ? { tabId } : {}),
      };
    }

    case "fill":
    case "type": {
      const ref = parsed.args[0];
      const text = parsed.args[1];
      if (!ref || text === undefined) throw new CliUsageError(`${cmd} 需要 <ref> <text> 参数`);
      return {
        method: cmd,
        ref: stripAt(ref),
        text,
        ...(tabId !== undefined ? { tabId } : {}),
      };
    }

    case "select": {
      const ref = parsed.args[0];
      const value = parsed.args[1];
      if (!ref || value === undefined) throw new CliUsageError("select 需要 <ref> <value> 参数");
      return {
        method: "select",
        ref: stripAt(ref),
        value,
        ...(tabId !== undefined ? { tabId } : {}),
      };
    }

    case "press": {
      const keyString = parsed.args[0];
      if (!keyString) throw new CliUsageError("press 缺少 key 参数");
      const combo = parseKeyCombo(keyString);
      if (combo.modifierTypos.length > 0) {
        throw new CliUsageError(formatModifierTypoError(combo.modifierTypos));
      }
      if (!combo.key && combo.modifiers.length === 0) {
        throw new CliUsageError(`无效的按键格式: ${keyString}`);
      }
      return {
        method: "press",
        key: combo.key,
        ...(combo.modifiers.length > 0 ? { modifiers: combo.modifiers } : {}),
        ...(tabId !== undefined ? { tabId } : {}),
      };
    }

    case "scroll": {
      const direction = parsed.args[0];
      const second = parsed.args[1];
      if (!direction) throw new CliUsageError("scroll 缺少 direction 参数");
      if (direction === "into-view") {
        const target = second ?? parsed.flags.selector;
        if (!target) throw new CliUsageError("scroll into-view 需要 <ref|selector> 参数");
        const useSelector =
          parsed.flags.selector !== undefined && second === undefined ? true : !isLikelyRef(target);
        return {
          method: "scroll",
          direction: "into-view",
          ...(useSelector ? { selector: target } : { ref: stripAt(target) }),
          ...(tabId !== undefined ? { tabId } : {}),
        };
      }
      return {
        method: "scroll",
        direction,
        pixels: second !== undefined ? parsePositivePixels(second) : 300,
        ...(parsed.flags.selector !== undefined ? { selector: parsed.flags.selector } : {}),
        ...(tabId !== undefined ? { tabId } : {}),
      };
    }

    case "back":
    case "forward":
    case "reload":
    case "close":
      return {
        method: cmd,
        ...(tabId !== undefined ? { tabId } : {}),
      };

    case "get": {
      const subCommand = parsed.args[0];
      if (!subCommand) throw new CliUsageError("get 缺少属性参数");
      if (subCommand === "attr") {
        const attrName = parsed.args[1];
        const ref = parsed.args[2];
        if (!attrName || !ref) throw new CliUsageError("get attr 需要 <name> <ref> 参数");
        return {
          method: "get",
          attribute: attrName,
          ref: stripAt(ref),
          ...(tabId !== undefined ? { tabId } : {}),
        };
      }
      if (subCommand === "count") {
        const selector = parsed.args[1] ?? parsed.flags.selector;
        if (!selector) throw new CliUsageError("get count 需要 <selector> 参数");
        return {
          method: "get",
          attribute: "count",
          selector,
          ...(tabId !== undefined ? { tabId } : {}),
        };
      }
      if (subCommand === "box") {
        const target = parsed.args[1] ?? parsed.flags.selector;
        if (!target) throw new CliUsageError("get box 需要 <ref|selector> 参数");
        const useSelector =
          parsed.flags.selector !== undefined && parsed.args[1] === undefined
            ? true
            : !isLikelyRef(target);
        return {
          method: "get",
          attribute: "box",
          ...(useSelector ? { selector: target } : { ref: stripAt(target) }),
          ...(tabId !== undefined ? { tabId } : {}),
        };
      }
      const ref = parsed.args[1];
      return {
        method: "get",
        attribute: subCommand,
        ...(ref !== undefined ? { ref: stripAt(ref) } : {}),
        ...(tabId !== undefined ? { tabId } : {}),
      };
    }

    case "screenshot":
      return {
        method: "screenshot",
        ...(parsed.args[0] !== undefined ? { path: parsed.args[0] } : {}),
        ...(parsed.flags.full ? { fullPage: true } : {}),
        ...(parsed.flags.annotate ? { annotate: true } : {}),
        ...(tabId !== undefined ? { tabId } : {}),
      };

    case "eval": {
      const script = parsed.args[0];
      if (!script) throw new CliUsageError("eval 缺少 script 参数");
      let evalArgs: Record<string, unknown> | undefined;
      if (parsed.flags.args !== undefined) {
        try {
          evalArgs = JSON.parse(parsed.flags.args) as Record<string, unknown>;
        } catch {
          throw new CliUsageError(`eval --args 不是合法 JSON: ${parsed.flags.args}`);
        }
      }
      const evalTimeoutMs =
        parsed.flags.timeoutRaw !== undefined ? parseTimeoutMs(parsed.flags.timeoutRaw) : undefined;
      const evalTab = parsed.flags.domain && !parsed.flags.tab ? undefined : tabId;
      return {
        method: "eval",
        script,
        ...(evalTab !== undefined ? { tabId: evalTab } : {}),
        ...(parsed.flags.domain !== undefined ? { domain: parsed.flags.domain } : {}),
        ...(evalArgs !== undefined ? { args: evalArgs } : {}),
        ...(evalTimeoutMs !== undefined ? { timeoutMs: evalTimeoutMs } : {}),
        ...(parsed.flags.scoped ? { scoped: true } : {}),
      };
    }

    case "network": {
      const subCommand = parsed.args[0] || "requests";
      const urlOrFilter = parsed.args[1];
      const routeStatus =
        subCommand === "route" && parsed.flags.status ? parseInt(parsed.flags.status, 10) : NaN;
      return {
        method: "network",
        action: subCommand,
        ...(subCommand === "route" || subCommand === "unroute" ? { url: urlOrFilter } : {}),
        ...(subCommand === "requests" && urlOrFilter !== undefined ? { filter: urlOrFilter } : {}),
        ...(subCommand === "route"
          ? {
              routeOptions: {
                ...(parsed.flags.abort ? { abort: true } : {}),
                ...(parsed.flags.body !== undefined ? { body: parsed.flags.body } : {}),
                ...(Number.isFinite(routeStatus) ? { status: routeStatus } : {}),
              },
            }
          : {}),
        ...(subCommand === "requests" && parsed.flags.withBody ? { withBody: true } : {}),
        ...(subCommand === "requests" && parsed.flags.excludeStatic ? { excludeStatic: true } : {}),
        ...(subCommand === "requests" && parsed.flags.since
          ? { since: parseSinceValue(parsed.flags.since) }
          : {}),
        ...(subCommand === "requests" && parsed.flags.method
          ? { httpMethod: parsed.flags.method }
          : {}),
        ...(subCommand === "requests" && parsed.flags.status
          ? { status: parsed.flags.status }
          : {}),
        ...(tabId !== undefined ? { tabId } : {}),
      };
    }

    case "console":
    case "errors":
      return {
        method: cmd,
        action: parsed.flags.clear ? "clear" : "get",
        ...(parsed.flags.since ? { since: parseSinceValue(parsed.flags.since) } : {}),
        ...(tabId !== undefined ? { tabId } : {}),
      };

    case "cookies":
      return {
        method: "cookies",
        ...(parsed.flags.filter !== undefined ? { filter: parsed.flags.filter } : {}),
        ...(tabId !== undefined ? { tabId } : {}),
      };

    case "source": {
      const action = parsed.args[0];
      const pattern = parsed.args[1];
      if (!action || !pattern) throw new CliUsageError("source 需要 grep <pattern> 参数");
      return {
        method: "source",
        action,
        pattern,
        ...(tabId !== undefined ? { tabId } : {}),
      };
    }

    case "frame": {
      const selectorOrMain = parsed.args[0];
      if (!selectorOrMain) throw new CliUsageError("frame 缺少 selector 或 main 参数");
      if (selectorOrMain === "main") {
        return {
          method: "frame_main",
          ...(tabId !== undefined ? { tabId } : {}),
        };
      }
      return {
        method: "frame",
        selector: selectorOrMain,
        ...(tabId !== undefined ? { tabId } : {}),
      };
    }

    case "dialog": {
      const subCommand = parsed.args[0];
      if (!subCommand || !["accept", "dismiss", "status", "disarm"].includes(subCommand)) {
        throw new CliUsageError("dialog 需要 accept|dismiss|status|disarm 参数");
      }
      return {
        method: "dialog",
        dialogResponse: subCommand as Request["dialogResponse"],
        ...(subCommand === "accept" && parsed.args[1] !== undefined
          ? { promptText: parsed.args[1] }
          : {}),
        ...(tabId !== undefined ? { tabId } : {}),
      };
    }

    case "tab": {
      const subCommand = parsed.args[0] || "list";
      if (subCommand === "list") return { method: "tab_list" };
      if (subCommand === "new") {
        const url = parsed.args[1];
        return {
          method: "tab_new",
          ...(url ? { url: normalizeNavigationUrl(url) } : {}),
        };
      }
      if (subCommand === "select") {
        const ref = parsed.args[1];
        if (!ref) throw new CliUsageError("tab select 缺少 tab 引用参数");
        return { method: "tab_select", tabId: ref };
      }
      throw new CliUsageError(`未知的 tab 子命令: ${subCommand}`);
    }

    case "trace": {
      const subCmd = parsed.args[0];
      if (!subCmd || !["start", "stop", "status", "events", "body"].includes(subCmd)) {
        throw new CliUsageError("trace 需要 start|stop|status|events|body 参数");
      }
      const sinceNum = parsed.flags.since !== undefined ? Number(parsed.flags.since) : undefined;
      return {
        method: "trace",
        action: subCmd,
        ...(sinceNum !== undefined ? { since: sinceNum } : {}),
        ...(parsed.flags.type !== undefined ? { traceType: parsed.flags.type } : {}),
        ...(parsed.flags.filter !== undefined ? { filter: parsed.flags.filter } : {}),
        ...(parsed.flags.limit !== undefined ? { limit: parsed.flags.limit } : {}),
        ...(parsed.flags["request-id"] || parsed.args[1]
          ? { requestId: parsed.flags["request-id"] || parsed.args[1] }
          : {}),
        ...(parsed.flags.excludeStatic ? { excludeStatic: true } : {}),
        ...(tabId !== undefined ? { tabId } : {}),
      };
    }

    case "clipboard": {
      const action = parsed.args[0];
      if (!action) throw new CliUsageError("clipboard 需要 read|write 参数");
      const text = parsed.args.length > 1 ? parsed.args.slice(1).join(" ") : undefined;
      return {
        method: "clipboard",
        action,
        ...(text !== undefined ? { text } : {}),
        ...(tabId !== undefined ? { tabId } : {}),
      };
    }

    case "upload": {
      let target = parsed.args[0];
      let filePaths = parsed.args.slice(1);
      if (parsed.flags.selector && parsed.args.length > 0) {
        if (parsed.args[0] === parsed.flags.selector) {
          filePaths = parsed.args.slice(1);
        } else {
          filePaths = parsed.args;
          target = "";
        }
      }
      if (!target && !parsed.flags.selector) {
        throw new CliUsageError("upload 缺少 ref 或 selector 参数");
      }
      if (filePaths.length === 0) {
        throw new CliUsageError("upload 缺少待上传的文件路径");
      }
      return {
        method: "upload",
        ...(parsed.flags.selector
          ? { selector: parsed.flags.selector }
          : isLikelyRef(target)
            ? { ref: stripAt(target) }
            : { selector: target }),
        files: filePaths,
        ...(parsed.flags.nth !== undefined ? { nth: parsed.flags.nth } : {}),
        ...(tabId !== undefined ? { tabId } : {}),
      };
    }

    case "download": {
      const source = parsed.args[0];
      const outputPath = parsed.args[1];
      if (!source || !outputPath) {
        throw new CliUsageError("download 需要 <url|ref> <path> 参数");
      }
      return {
        method: "download",
        ...(isLikelyRef(source) ? { ref: stripAt(source) } : { url: source }),
        path: outputPath,
        ...(tabId !== undefined ? { tabId } : {}),
      };
    }

    default:
      throw new CliUsageError(`批处理不支持未知命令 "${cmd}"`);
  }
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
