/**
 * eval 命令 - 在页面上下文中执行 JavaScript
 *
 * 支持 --domain 自动路由到匹配的 Tab（或新建），以及 --args 传递 JSON 参数。
 * --timeout 覆盖该条 eval 的执行超时（#183）：daemon 会在该预算内返回可读的
 * 超时错误，CLI 传输层多等一小段宽限，让 daemon 的错误先到达。
 */

import { readFile, stat } from "node:fs/promises";
import {
  COMMAND_TIMEOUT,
  DaemonTimeoutError,
  formatEvalTimeoutMessage,
  type Request,
  type Response,
} from "@bb-browser/shared";
import { sendCommand, type SendCommandOptions } from "../client.js";
import { CliUsageError, unwrapCommandResponse } from "../cli-errors.js";
import { getCliLocale, type Locale } from "../i18n.js";
import { printResultWarning } from "../result-warning.js";
import type { ParsedArgs } from "../parse-args.js";
import {
  createParsedArgs,
  resolveTabId,
  type RequestBuildDefaults,
} from "../request-builder-utils.js";
import { MAX_TIMEOUT_MS, parseTimeoutMs } from "../timeout.js";

/** Extra HTTP wait beyond the eval budget so the daemon's timeout error wins. */
const EVAL_TRANSPORT_GRACE_MS = 2000;

/**
 * Maximum raw script bytes accepted from `--file`/stdin. The daemon bounds the
 * whole `POST /command` body to 1 MiB (`MAX_COMMAND_BODY_BYTES` in
 * packages/daemon/src/http-server.ts); JSON escaping can inflate the script,
 * so {@link assertEvalRequestBodyWithinLimit} performs the exact serialized
 * check as a backstop.
 */
export const MAX_EVAL_SCRIPT_BYTES = 1024 * 1024;

/** Leading UTF-8 BOM (U+FEFF), stripped once from file/stdin input. */
const UTF8_BOM = "\uFEFF";

type EvalScriptSource = "inline" | "file" | "stdin";

export interface ResolvedEvalScript {
  script: string;
  source: EvalScriptSource;
}

/** Injectable IO seams for tests; production uses node:fs and process.stdin. */
export interface EvalScriptReaderDeps {
  locale?: Locale;
  /** Override the 1 MiB source cap for fast unit tests. */
  maxBytes?: number;
  isStdinTTY?: boolean;
  stat?: (path: string) => Promise<{ isDirectory(): boolean; size: number }>;
  readFile?: (path: string) => Promise<Buffer>;
  readStdin?: (maxBytes: number) => Promise<Buffer>;
}

const EVAL_SOURCE_MESSAGES = {
  "zh-CN": {
    conflictFileStdin:
      "不能同时使用 --file 与 --stdin；脚本来源只能指定一种。",
    conflictFilePositional:
      "不能同时使用 --file 与位置参数脚本；脚本来源只能指定一种。",
    conflictStdinPositional:
      "不能同时使用 --stdin（或位置参数 -）与位置参数脚本；脚本来源只能指定一种。",
    stdinTty:
      "标准输入是终端（TTY），未通过管道传入脚本。请用管道传入，例如 `cat inspect.js | bb-browser eval --stdin`，或改用 `--file <path>`。",
    fileNotFound: (path: string) => `脚本文件不存在：${path}`,
    fileIsDir: (path: string) => `脚本路径是目录，不是文件：${path}`,
    fileUnreadable: (path: string) =>
      `无法读取脚本文件（权限不足、被占用或不是可读文件）：${path}`,
    fileReadError: (path: string, reason: string) =>
      `读取脚本文件失败：${path}（${reason}）`,
    fileEmpty: (path: string) => `脚本文件为空或仅含空白：${path}`,
    stdinEmpty:
      "标准输入为空或仅含空白；请通过管道传入脚本，例如 `cat inspect.js | bb-browser eval --stdin`。",
    fileTooLarge: (size: number) =>
      `脚本文件过大（${size} 字节）；eval 请求体上限约 1 MiB，请拆分脚本或减少内容。`,
    stdinTooLarge:
      "从标准输入读取的脚本过大（超过 1 MiB）；eval 请求体上限约 1 MiB，请拆分脚本或减少内容。",
    requestTooLarge: (bytes: number) =>
      `脚本序列化后的 eval 请求体约 ${bytes} 字节，超过 daemon 1 MiB 上限；请拆分脚本或减少内容。`,
    missingScript: "缺少 script 参数",
  },
  en: {
    conflictFileStdin:
      "Cannot combine --file with --stdin; specify exactly one script source.",
    conflictFilePositional:
      "Cannot combine --file with a positional script; specify exactly one script source.",
    conflictStdinPositional:
      "Cannot combine --stdin (or positional `-`) with a positional script; specify exactly one script source.",
    stdinTty:
      "Standard input is a TTY and no script was piped. Pipe the script in, e.g. `cat inspect.js | bb-browser eval --stdin`, or use --file <path>.",
    fileNotFound: (path: string) => `Script file not found: ${path}`,
    fileIsDir: (path: string) => `Script path is a directory, not a file: ${path}`,
    fileUnreadable: (path: string) =>
      `Cannot read script file (permission denied, locked, or not a readable file): ${path}`,
    fileReadError: (path: string, reason: string) =>
      `Failed to read script file: ${path} (${reason})`,
    fileEmpty: (path: string) => `Script file is empty or whitespace-only: ${path}`,
    stdinEmpty:
      "Standard input is empty or whitespace-only; pipe a script in, e.g. `cat inspect.js | bb-browser eval --stdin`.",
    fileTooLarge: (size: number) =>
      `Script file is too large (${size} bytes); the eval request body limit is about 1 MiB. Split the script or reduce its size.`,
    stdinTooLarge:
      "Script read from stdin is too large (over 1 MiB); the eval request body limit is about 1 MiB. Split the script or reduce its size.",
    requestTooLarge: (bytes: number) =>
      `Serialized eval request body is about ${bytes} bytes, over the daemon 1 MiB limit. Split the script or reduce its size.`,
    missingScript: "Missing script argument",
  },
} as const;

type EvalSourceMessageKey = keyof (typeof EVAL_SOURCE_MESSAGES)["zh-CN"];

function evalSourceMessage(
  locale: Locale,
  key: EvalSourceMessageKey,
  ...args: unknown[]
): string {
  const table = EVAL_SOURCE_MESSAGES[locale] ?? EVAL_SOURCE_MESSAGES["zh-CN"];
  const value = table[key] as unknown;
  if (typeof value === "function") {
    return (value as (...args: unknown[]) => string)(...args);
  }
  return value as string;
}

/** Strip a single leading UTF-8 BOM, then decode the Buffer as UTF-8. */
function decodeScript(buffer: Buffer): string {
  const text = buffer.toString("utf8");
  return text.startsWith(UTF8_BOM) ? text.slice(UTF8_BOM.length) : text;
}

export async function readStdinBuffer(
  maxBytes: number,
  stream: NodeJS.ReadableStream = process.stdin,
): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of stream) {
    const buffer = Buffer.isBuffer(chunk)
      ? chunk
      : Buffer.from(String(chunk), "utf8");
    total += buffer.length;
    if (total > maxBytes) {
      throw new CliUsageError(
        evalSourceMessage(getCliLocale(), "stdinTooLarge"),
      );
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

/**
 * Resolve the eval script from exactly one source: inline positional,
 * `--file`, `--stdin`, or positional `-` (stdin). Throws a localized
 * CliUsageError on conflicting sources, missing/unreadable files, TTY stdin,
 * empty input, or oversized input. Returns `undefined` when no source was
 * provided (the caller keeps the historical missing-script usage error).
 *
 * This runs before `ensureDaemon()` so bad input never starts the daemon.
 */
export async function resolveEvalScript(
  parsed: ParsedArgs,
  deps: EvalScriptReaderDeps = {},
): Promise<ResolvedEvalScript | undefined> {
  const locale = deps.locale ?? getCliLocale();
  const maxBytes = deps.maxBytes ?? MAX_EVAL_SCRIPT_BYTES;

  const fileSpecified = parsed.flags.file !== undefined;
  const stdinFlag = parsed.flags.stdin === true;
  const hasPositional = parsed.args.length > 0;
  const dashPositional = parsed.args[0] === "-";

  // Exactly one source. `--stdin` and positional `-` are the same stdin
  // source, but combining either with another explicit/positional source is
  // still an ambiguous invocation and must error instead of silently picking.
  if (fileSpecified && stdinFlag) {
    throw new CliUsageError(evalSourceMessage(locale, "conflictFileStdin"));
  }
  if (fileSpecified && hasPositional) {
    throw new CliUsageError(evalSourceMessage(locale, "conflictFilePositional"));
  }
  if (stdinFlag && hasPositional) {
    throw new CliUsageError(evalSourceMessage(locale, "conflictStdinPositional"));
  }

  if (fileSpecified) {
    const path = parsed.flags.file as string;
    const statFn = deps.stat ?? stat;
    const readFileFn = deps.readFile ?? readFile;

    let info: { isDirectory(): boolean; size: number };
    try {
      info = await statFn(path);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code === "ENOENT") {
        throw new CliUsageError(evalSourceMessage(locale, "fileNotFound", path));
      }
      if (code === "EACCES" || code === "EPERM") {
        throw new CliUsageError(evalSourceMessage(locale, "fileUnreadable", path));
      }
      throw new CliUsageError(
        evalSourceMessage(
          locale,
          "fileReadError",
          path,
          error instanceof Error ? error.message : String(error),
        ),
      );
    }

    if (info.isDirectory()) {
      throw new CliUsageError(evalSourceMessage(locale, "fileIsDir", path));
    }
    if (info.size > maxBytes) {
      throw new CliUsageError(
        evalSourceMessage(locale, "fileTooLarge", info.size),
      );
    }

    let buffer: Buffer;
    try {
      buffer = await readFileFn(path);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code === "ENOENT") {
        throw new CliUsageError(evalSourceMessage(locale, "fileNotFound", path));
      }
      if (code === "EACCES" || code === "EPERM") {
        throw new CliUsageError(evalSourceMessage(locale, "fileUnreadable", path));
      }
      throw new CliUsageError(
        evalSourceMessage(
          locale,
          "fileReadError",
          path,
          error instanceof Error ? error.message : String(error),
        ),
      );
    }

    if (buffer.length > maxBytes) {
      throw new CliUsageError(
        evalSourceMessage(locale, "fileTooLarge", buffer.length),
      );
    }

    const script = decodeScript(buffer);
    if (script.trim() === "") {
      throw new CliUsageError(evalSourceMessage(locale, "fileEmpty", path));
    }
    return { script, source: "file" };
  }

  if (stdinFlag || dashPositional) {
    const isTTY = deps.isStdinTTY ?? process.stdin.isTTY;
    if (isTTY) {
      throw new CliUsageError(evalSourceMessage(locale, "stdinTty"));
    }

    const readStdinFn = deps.readStdin ?? ((limit: number) => readStdinBuffer(limit));
    const buffer = await readStdinFn(maxBytes);
    const script = decodeScript(buffer);
    if (script.trim() === "") {
      throw new CliUsageError(evalSourceMessage(locale, "stdinEmpty"));
    }
    return { script, source: "stdin" };
  }

  if (hasPositional) {
    return { script: parsed.args[0] as string, source: "inline" };
  }

  return undefined;
}

/**
 * Exact serialized-request guard against the daemon's 1 MiB body limit. The
 * raw source cap already rejects oversized files/stdin; this catches JSON
 * escaping expansion and runs before `ensureDaemon()` (issue #356).
 */
export function assertEvalRequestBodyWithinLimit(
  request: Request,
  locale: Locale = getCliLocale(),
): void {
  const bytes = Buffer.byteLength(JSON.stringify(request), "utf8");
  if (bytes > MAX_EVAL_SCRIPT_BYTES) {
    throw new CliUsageError(
      evalSourceMessage(locale, "requestTooLarge", bytes),
    );
  }
}

export interface EvalOptions {
  json?: boolean;
  tabId?: string | number;
  domain?: string;
  args?: string;
  timeoutMs?: number;
  /** Run the script in an isolated function scope (#181). */
  scoped?: boolean;
  /** Locale for size-limit errors (defaults to the resolved CLI locale). */
  locale?: Locale;
  /** Test seams — production uses the real daemon client and discovery. */
  send?: (request: Request, options?: { timeoutMs?: number }) => Promise<Response>;
  ensure?: () => Promise<void>;
}

/** Pure request builder for `eval <script> [--tab] [--domain] [--args] [--timeout] [--scoped]`. */
export function buildEvalRequest(
  parsed: ParsedArgs,
  defaults: RequestBuildDefaults = {},
): Request {
  const script = parsed.args[0];
  if (!script) {
    throw new CliUsageError(
      evalSourceMessage(getCliLocale(), "missingScript"),
    );
  }

  let evalTimeoutMs: number | undefined;
  if (parsed.flags.timeoutRaw !== undefined) {
    evalTimeoutMs = parseTimeoutMs(parsed.flags.timeoutRaw);
  }

  let evalArgs: Record<string, unknown> | undefined;
  if (parsed.flags.args !== undefined) {
    try {
      evalArgs = JSON.parse(parsed.flags.args) as Record<string, unknown>;
    } catch {
      throw new CliUsageError(`--args must be valid JSON: ${parsed.flags.args}`);
    }
  }

  const resolvedTab = resolveTabId(parsed, defaults);
  const evalTab = parsed.flags.domain && !parsed.flags.tab ? undefined : resolvedTab;

  return {
    method: "eval",
    script,
    ...(evalTab !== undefined ? { tabId: evalTab } : {}),
    ...(parsed.flags.domain ? { domain: parsed.flags.domain } : {}),
    ...(evalArgs !== undefined ? { args: evalArgs } : {}),
    ...(evalTimeoutMs !== undefined ? { timeoutMs: evalTimeoutMs } : {}),
    ...(parsed.flags.scoped ? { scoped: true } : {}),
  };
}

export async function evalCommand(
  script: string,
  options: EvalOptions = {}
): Promise<void> {
  if (!script) {
    throw new CliUsageError(
      evalSourceMessage(getCliLocale(), "missingScript"),
    );
  }

  if (
    options.timeoutMs !== undefined &&
    (!Number.isSafeInteger(options.timeoutMs) ||
      options.timeoutMs < 0 ||
      options.timeoutMs > MAX_TIMEOUT_MS)
  ) {
    throw new CliUsageError(
      `--timeout must be a safe integer between 0 and ${MAX_TIMEOUT_MS}ms, got ${JSON.stringify(options.timeoutMs)}`,
    );
  }

  const request = buildEvalRequest(
    createParsedArgs("eval", [script], {
      domain: options.domain,
      args: options.args,
      timeoutRaw: options.timeoutMs !== undefined ? String(options.timeoutMs) : undefined,
      scoped: options.scoped,
    }),
    { defaultTabId: options.tabId },
  );
  if (options.tabId !== undefined && options.domain !== undefined) {
    request.tabId = options.tabId;
  }

  // Exact serialized-body guard before any daemon wake (#356). The daemon
  // is woken lazily by sendCommand through the ensure option (#345).
  assertEvalRequestBodyWithinLimit(request, options.locale);

  const send =
    options.send ??
    ((request: Request, sendOptions?: SendCommandOptions) =>
      sendCommand(request, { ...sendOptions, ensure: options.ensure }));
  const effectiveTimeoutMs = options.timeoutMs ?? COMMAND_TIMEOUT;
  const transportTimeout = Math.min(
    effectiveTimeoutMs + EVAL_TRANSPORT_GRACE_MS,
    MAX_TIMEOUT_MS,
  );

  let response: Response;
  try {
    response = await send(request, { timeoutMs: transportTimeout });
  } catch (error) {
    // The daemon did not answer within its own budget plus grace (hung daemon
    // or an older daemon that ignored timeoutMs). Report the same actionable
    // message the daemon would have sent.
    if (
      error instanceof DaemonTimeoutError ||
      (error instanceof Error && error.name === "DaemonTimeoutError")
    ) {
      throw new Error(formatEvalTimeoutMessage(effectiveTimeoutMs));
    }
    throw error;
  }

  const data = unwrapCommandResponse(response, "eval failed");

  if (options.json) {
    console.log(JSON.stringify(response, null, 2));
  } else {
    const result = data.result;
    if (result !== undefined) {
      if (typeof result === "object" && result !== null) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        console.log(result);
      }
    } else {
      console.log("undefined");
    }
    printResultWarning(response);
  }
}
