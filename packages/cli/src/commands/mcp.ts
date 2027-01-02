/**
 * mcp 命令 - 原生 MCP server（stdio JSON-RPC 2.0 & Streamable HTTP /mcp）
 *
 * 动态从 @bb-browser/shared 的 COMMANDS + commandToJsonSchema 生成 MCP 工具定义，
 * 并暴露基于 CLI 侧轮询编排的 `wait` 工具（归属 `observe` 组）。
 * 所有工具调用经由 sendCommand -> ensureDaemon -> daemon HTTP API，完整保留
 * daemon 的 Bearer 认证、--allowed-domains 与 --content-boundaries 安全边界。
 */

import { randomUUID } from "node:crypto";
import {
  createServer,
  type IncomingMessage,
  type Server as HttpServer,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import type { Readable, Writable } from "node:stream";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  isInitializeRequest,
  type CallToolResult,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import {
  BUILD_VERSION,
  COMMANDS,
  DaemonHttpError,
  DaemonTimeoutError,
  MAX_TIMEOUT_MS,
  commandToJsonSchema,
  type CommandDef,
  type Request,
  type Response,
} from "@bb-browser/shared";
import { sendCommand, setDefaultSession, type SendCommandOptions } from "../client.js";
import {
  setDefaultCdpOptions,
  setProtocolWarningSuppressed,
} from "../daemon-manager.js";
import {
  buildLoadPredicate,
  buildSelectorPredicate,
  buildTextGonePredicate,
  buildTextPredicate,
  buildUrlPredicate,
  type LoadWaitState,
  type SelectorWaitState,
} from "./wait.js";
import {
  resolveWaitTimeout,
  waitForNetworkIdle,
  waitForPredicate,
  type CommandSender,
} from "../wait-for.js";

export type CommandGroup = CommandDef["group"];
export type ImageResponseMode = "allow" | "omit" | "only";

export const VALID_MCP_GROUPS: readonly CommandGroup[] = Array.from(
  new Set(COMMANDS.map((cmd) => cmd.group)),
);

const VALID_MCP_GROUP_SET = new Set<string>(VALID_MCP_GROUPS);

export const VALID_IMAGE_RESPONSE_MODES: readonly ImageResponseMode[] = [
  "allow",
  "omit",
  "only",
];
const VALID_IMAGE_RESPONSE_MODE_SET = new Set<string>(VALID_IMAGE_RESPONSE_MODES);

export const DEFAULT_MCP_HTTP_HOST = "127.0.0.1";
export const DEFAULT_LOOPBACK_ALLOWED_HOSTS: readonly string[] = [
  "127.0.0.1",
  "localhost",
  "::1",
];
export const WAIT_MCP_GROUP: CommandGroup = "observe";

const IMAGE_DATA_URL_RE = /^data:(image\/(?:png|jpeg|webp));base64,/;
const MAX_HTTP_INIT_BODY_BYTES = 4 * 1024 * 1024;
const VALID_SELECTOR_STATES = new Set<string>(["visible", "hidden", "attached", "detached"]);
const VALID_LOAD_STATES = new Set<string>(["load", "domcontentloaded", "networkidle"]);

export const MCP_WAIT_TOOL: Tool = {
  name: "wait",
  description:
    "Wait for an element selector state, visible text appearance, text disappearance, URL glob/substring, document load state, boolean JS expression, or a fixed millisecond delay. Exactly one wait condition must be specified.",
  inputSchema: {
    type: "object",
    properties: {
      tab: {
        type: "string",
        description: "Tab short ID (required for all modes except ms)",
      },
      selector: {
        type: "string",
        description: "CSS selector to wait for",
      },
      state: {
        type: "string",
        enum: ["visible", "hidden", "attached", "detached"],
        description: "Target selector state (default: visible; only valid with selector)",
      },
      text: {
        type: "string",
        description: "Wait until visible page text (document.body.innerText) contains this substring",
      },
      textGone: {
        type: "string",
        description: "Wait until visible page text (document.body.innerText) no longer contains this substring",
      },
      url: {
        type: "string",
        description: "Wait until window.location.href matches this glob (*, ?) or substring",
      },
      load: {
        type: "string",
        enum: ["load", "domcontentloaded", "networkidle"],
        description: "Wait for document load state: load, domcontentloaded, or networkidle",
      },
      fn: {
        type: "string",
        description: "Boolean JavaScript expression (await Promise supported) polled until truthy",
      },
      ms: {
        type: "number",
        description: "Fixed delay in milliseconds (non-negative integer; does not require tab)",
      },
      timeoutMs: {
        type: "number",
        description: "Maximum wait timeout in milliseconds (default: 5000, max: 2147483647)",
      },
    },
  },
};

export interface McpServerOptions {
  /** Optional comma-separated group list or array of groups (e.g. "navigate,observe,interact,site"). */
  groups?: string | readonly string[];
  /** Optional session name forwarded via setDefaultSession. */
  session?: string;
  /** Optional Chrome CDP port forwarded to daemon discovery. */
  port?: number;
  /** Optional Chrome CDP host forwarded to daemon discovery. */
  cdpHost?: string;
  /** Optional Streamable HTTP listen port; when set, serves `/mcp` over HTTP instead of stdio. */
  httpPort?: number;
  /** Optional HTTP bind host (defaults to 127.0.0.1). */
  host?: string;
  /** Optional comma-separated or array Host-header allowlist for HTTP DNS-rebinding protection. */
  allowedHosts?: string | readonly string[];
  /** Screenshot image payload handling mode: allow (default), omit, or only. */
  imageResponses?: ImageResponseMode | string;
  /** Injectable command sender for unit tests (defaults to sendCommand). */
  send?: (request: Request, options?: SendCommandOptions) => Promise<Response>;
  /** Readiness/recovery hook threaded into sendCommand for the default sender; ignored when a custom `send` is supplied. */
  ensure?: () => Promise<void>;
  /** Injectable stdin stream for tests (defaults to process.stdin). */
  stdin?: Readable;
  /** Injectable stdout stream for tests (defaults to process.stdout). */
  stdout?: Writable;
  /** Whether to install SIGINT/SIGTERM process handlers (defaults to true). */
  registerSignalHandlers?: boolean;
}

/**
 * Parse and validate `--image-responses <allow|omit|only>`.
 * Defaults to `"allow"` when omitted.
 */
export function parseImageResponseMode(mode?: string): ImageResponseMode {
  if (mode === undefined) return "allow";
  const normalized = mode.trim().toLowerCase();
  if (!VALID_IMAGE_RESPONSE_MODE_SET.has(normalized)) {
    throw new Error(
      `Invalid --image-responses value: ${JSON.stringify(mode)} (expected ${VALID_IMAGE_RESPONSE_MODES.join(", ")})`,
    );
  }
  return normalized as ImageResponseMode;
}

/**
 * Parse and validate `--group <groups>` (comma-separated or string array).
 * Returns undefined when no group filter was requested.
 */
export function parseGroupFilter(
  groups?: string | readonly string[],
): Set<CommandGroup> | undefined {
  if (groups === undefined) return undefined;

  const rawItems: string[] =
    typeof groups === "string"
      ? groups.split(",")
      : groups.flatMap((entry) => entry.split(","));

  const normalized = rawItems
    .map((item) => item.trim().toLowerCase())
    .filter((item) => item.length > 0);

  if (normalized.length === 0) {
    throw new Error(
      `--group requires at least one group (${VALID_MCP_GROUPS.join(", ")})`,
    );
  }

  const invalid = normalized.filter((item) => !VALID_MCP_GROUP_SET.has(item));
  if (invalid.length > 0) {
    throw new Error(
      `Unknown MCP tool group(s): ${invalid.join(", ")}. Valid groups: ${VALID_MCP_GROUPS.join(", ")}`,
    );
  }

  return new Set(normalized as CommandGroup[]);
}

/**
 * Return the COMMANDS exposed over MCP, optionally scoped by `--group`.
 * CLI-only commands (if any are ever added to COMMANDS) are excluded.
 */
export function getMcpCommands(groups?: string | readonly string[]): CommandDef[] {
  const filter = parseGroupFilter(groups);
  return COMMANDS.filter((cmd) => {
    if ((cmd as CommandDef & { cliOnly?: boolean }).cliOnly === true) {
      return false;
    }
    if (filter && !filter.has(cmd.group)) {
      return false;
    }
    return true;
  });
}

/**
 * Dynamically build MCP Tool definitions from COMMANDS + commandToJsonSchema.
 * Zero manual schema duplication.
 */
export function buildMcpTools(commands: readonly CommandDef[]): Tool[] {
  return commands.map((cmd) => {
    const schema = JSON.parse(commandToJsonSchema(cmd)) as Tool["inputSchema"];
    return {
      name: cmd.method,
      description: cmd.description,
      inputSchema: schema,
    };
  });
}

/**
 * Return all MCP tools exposed by the server, including the CLI-orchestrated
 * `wait` tool when the `observe` group is enabled.
 */
export function getMcpTools(groups?: string | readonly string[]): Tool[] {
  const filter = parseGroupFilter(groups);
  const tools = buildMcpTools(getMcpCommands(groups));
  if (!filter || filter.has(WAIT_MCP_GROUP)) {
    tools.push(MCP_WAIT_TOOL);
  }
  return tools;
}

/**
 * Map MCP tool arguments to a daemon Protocol 1 `Request`.
 *
 * Reuses the mapping pattern from `packages/daemon/src/hub-bridge.ts`:
 * - `tab` -> `tabId`
 * - `network.method` -> `httpMethod` (when `httpMethod` is omitted)
 * - `trace.type` -> `traceType` (when `traceType` is omitted)
 * - `screenshot` sets `includeBase64: false` when `imageResponses === "omit"`,
 *   otherwise defaults `includeBase64: true` so the daemon returns a data URL
 */
export function buildRequestFromMcpArgs(
  cmd: CommandDef,
  input: Record<string, unknown> = {},
  options: { imageResponses?: ImageResponseMode } = {},
): Request {
  const { tab, ...rest } = input;
  const mapped: Record<string, unknown> = { ...rest };

  if (cmd.method === "network") {
    if (mapped.httpMethod === undefined && mapped.method !== undefined) {
      mapped.httpMethod = mapped.method;
    }
    delete mapped.method;
  }

  if (cmd.method === "trace") {
    if (mapped.traceType === undefined && mapped.type !== undefined) {
      mapped.traceType = mapped.type;
    }
    delete mapped.type;
  }

  if (cmd.method === "screenshot") {
    if (options.imageResponses === "omit") {
      mapped.includeBase64 = false;
    } else if (mapped.includeBase64 === undefined) {
      mapped.includeBase64 = true;
    }
  }

  return {
    ...mapped,
    ...(tab !== undefined ? { tabId: tab } : {}),
    method: cmd.method as Request["method"],
  } as Request;
}

/**
 * Format an error thrown by the daemon client or tool execution as an MCP error result.
 */
export function formatMcpErrorResult(error: unknown): CallToolResult {
  if (error instanceof DaemonHttpError) {
    const payload: Record<string, unknown> = {
      error: error.message,
      statusCode: error.statusCode,
      ...(error.hint ? { hint: error.hint } : {}),
      ...(error.connectionState ? { connectionState: error.connectionState } : {}),
      ...(error.chromeState ? { chromeState: error.chromeState } : {}),
      ...(error.launchCommand ? { launchCommand: error.launchCommand } : {}),
      ...(error.action ? { action: error.action } : {}),
      ...(error.reportHint ? { reportHint: error.reportHint } : {}),
    };
    return {
      isError: true,
      content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
    };
  }

  if (error instanceof DaemonTimeoutError) {
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: JSON.stringify(
            {
              error: error.message,
              timeoutMs: error.timeoutMs,
            },
            null,
            2,
          ),
        },
      ],
    };
  }

  const message = error instanceof Error ? error.message : String(error);
  return {
    isError: true,
    content: [{ type: "text", text: message }],
  };
}

/**
 * Format a daemon `Response` as an MCP `CallToolResult`.
 *
 * - Daemon `{ error }` -> `{ isError: true, content: [text] }`
 * - `screenshot` with PNG/JPEG/WebP `dataUrl`:
 *   - `allow` (default) -> `[image, ...optional metadata text]`
 *   - `omit` -> `[metadata text]` (base64 omitted)
 *   - `only` -> `[image]`
 * - All other commands -> `{ content: [structured JSON text] }`
 */
export function formatMcpToolResult(
  method: string,
  response: Response,
  options: { imageResponses?: ImageResponseMode } = {},
): CallToolResult {
  if (response.error) {
    return {
      isError: true,
      content: [{ type: "text", text: JSON.stringify(response.error, null, 2) }],
    };
  }

  const result = (response.result ?? {}) as Record<string, unknown>;
  const imageResponses = options.imageResponses ?? "allow";

  if (method === "screenshot") {
    const { dataUrl, ...metadata } = result;
    if (imageResponses === "omit") {
      return {
        content: [{ type: "text", text: JSON.stringify(metadata, null, 2) }],
      };
    }

    if (typeof dataUrl === "string") {
      const match = IMAGE_DATA_URL_RE.exec(dataUrl);
      if (match) {
        const mimeType = match[1];
        const base64Data = dataUrl.slice(match[0].length);
        const imageBlock = {
          type: "image" as const,
          data: base64Data,
          mimeType,
        };
        if (imageResponses === "only") {
          return { content: [imageBlock] };
        }
        const content: CallToolResult["content"] = [imageBlock];
        if (Object.keys(metadata).length > 0) {
          content.push({
            type: "text",
            text: JSON.stringify(metadata, null, 2),
          });
        }
        return { content };
      }
    }
  }

  return {
    content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
  };
}

type McpWaitMode =
  | { kind: "selector"; selector: string; state: SelectorWaitState }
  | { kind: "text"; text: string }
  | { kind: "textGone"; textGone: string }
  | { kind: "url"; pattern: string }
  | { kind: "load"; load: LoadWaitState }
  | { kind: "fn"; fn: string }
  | { kind: "ms"; ms: number };

interface ResolvedMcpWaitArgs {
  mode: McpWaitMode;
  tab?: string | number;
  timeoutMs: number;
}

/**
 * Validate and resolve MCP `wait` tool arguments.
 * Throws an `Error` on zero modes, mutually exclusive modes, or invalid parameter values.
 */
export function resolveMcpWaitArgs(input: Record<string, unknown>): ResolvedMcpWaitArgs {
  const specified: string[] = [];
  if (input.selector !== undefined) specified.push("selector");
  if (input.text !== undefined) specified.push("text");
  if (input.textGone !== undefined) specified.push("textGone");
  if (input.url !== undefined) specified.push("url");
  if (input.load !== undefined) specified.push("load");
  if (input.fn !== undefined) specified.push("fn");
  if (input.ms !== undefined) specified.push("ms");

  if (specified.length === 0) {
    throw new Error(
      "wait requires exactly one condition: selector, text, textGone, url, load, fn, or ms",
    );
  }
  if (specified.length > 1) {
    throw new Error(
      `wait conditions are mutually exclusive; received multiple: ${specified.join(", ")}`,
    );
  }

  if (input.state !== undefined) {
    if (input.selector === undefined) {
      throw new Error("state can only be used together with selector");
    }
    if (typeof input.state !== "string" || !VALID_SELECTOR_STATES.has(input.state)) {
      throw new Error(
        `Invalid state value: ${JSON.stringify(input.state)} (expected visible, hidden, attached, or detached)`,
      );
    }
  }

  let timeoutMs: number;
  if (input.timeoutMs !== undefined) {
    if (typeof input.timeoutMs !== "number") {
      throw new Error(`timeoutMs must be a positive number, got ${JSON.stringify(input.timeoutMs)}`);
    }
    timeoutMs = resolveWaitTimeout(input.timeoutMs);
  } else {
    timeoutMs = resolveWaitTimeout(undefined);
  }

  let mode: McpWaitMode;
  if (input.ms !== undefined) {
    if (typeof input.ms !== "number" || !Number.isSafeInteger(input.ms) || input.ms < 0) {
      throw new Error(`ms must be a non-negative integer, got ${JSON.stringify(input.ms)}`);
    }
    if (input.ms > MAX_TIMEOUT_MS) {
      throw new Error(`ms must be at most ${MAX_TIMEOUT_MS}, got ${input.ms}`);
    }
    mode = { kind: "ms", ms: input.ms };
  } else if (input.selector !== undefined) {
    if (typeof input.selector !== "string" || input.selector.trim() === "") {
      throw new Error("selector must be a non-empty string");
    }
    mode = {
      kind: "selector",
      selector: input.selector,
      state: (input.state as SelectorWaitState | undefined) ?? "visible",
    };
  } else if (input.text !== undefined) {
    if (typeof input.text !== "string" || input.text.length === 0) {
      throw new Error("text must be a non-empty string");
    }
    mode = { kind: "text", text: input.text };
  } else if (input.textGone !== undefined) {
    if (typeof input.textGone !== "string" || input.textGone.length === 0) {
      throw new Error("textGone must be a non-empty string");
    }
    mode = { kind: "textGone", textGone: input.textGone };
  } else if (input.url !== undefined) {
    if (typeof input.url !== "string" || input.url.length === 0) {
      throw new Error("url must be a non-empty string");
    }
    mode = { kind: "url", pattern: input.url };
  } else if (input.load !== undefined) {
    if (typeof input.load !== "string" || !VALID_LOAD_STATES.has(input.load)) {
      throw new Error(
        `Invalid load value: ${JSON.stringify(input.load)} (expected load, domcontentloaded, or networkidle)`,
      );
    }
    mode = { kind: "load", load: input.load as LoadWaitState };
  } else {
    if (typeof input.fn !== "string" || input.fn.trim() === "") {
      throw new Error("fn must be a non-empty string");
    }
    mode = { kind: "fn", fn: input.fn };
  }

  let tab: string | number | undefined;
  if (input.tab !== undefined) {
    if (
      (typeof input.tab !== "string" && typeof input.tab !== "number") ||
      String(input.tab).trim() === ""
    ) {
      throw new Error("tab must be a non-empty string or number");
    }
    tab = input.tab;
  }

  if (mode.kind !== "ms" && tab === undefined) {
    throw new Error("Missing required parameter: tab");
  }

  return { mode, tab, timeoutMs };
}

/**
 * Execute the MCP `wait` tool using CLI-side polling over `eval` and `network`.
 */
export async function executeMcpWaitTool(
  input: Record<string, unknown>,
  send: CommandSender,
): Promise<CallToolResult> {
  const { mode, tab, timeoutMs } = resolveMcpWaitArgs(input);
  const startedAt = Date.now();

  if (mode.kind === "ms") {
    if (mode.ms > 0) {
      await new Promise<void>((resolve) => setTimeout(resolve, mode.ms));
    }
    const elapsedMs = Date.now() - startedAt;
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(
            {
              matched: true,
              mode: "ms",
              ms: mode.ms,
              elapsedMs,
            },
            null,
            2,
          ),
        },
      ],
    };
  }

  const deadline = startedAt + timeoutMs;
  const tabId = String(tab);

  switch (mode.kind) {
    case "selector":
      await waitForPredicate(
        buildSelectorPredicate(mode.selector, mode.state),
        timeoutMs,
        tab,
        send,
        deadline,
        {
          retryTransientErrors: true,
          json: true,
          label: `selector ${JSON.stringify(mode.selector)} to be ${mode.state}`,
          errorPrefix: "wait failed",
        },
      );
      break;

    case "text":
      await waitForPredicate(
        buildTextPredicate(mode.text),
        timeoutMs,
        tab,
        send,
        deadline,
        {
          retryTransientErrors: true,
          json: true,
          label: `text ${JSON.stringify(mode.text)}`,
          errorPrefix: "wait text failed",
        },
      );
      break;

    case "textGone":
      await waitForPredicate(
        buildTextGonePredicate(mode.textGone),
        timeoutMs,
        tab,
        send,
        deadline,
        {
          retryTransientErrors: true,
          json: true,
          label: `text ${JSON.stringify(mode.textGone)} to disappear`,
          errorPrefix: "wait textGone failed",
        },
      );
      break;

    case "url":
      await waitForPredicate(
        buildUrlPredicate(mode.pattern),
        timeoutMs,
        tab,
        send,
        deadline,
        {
          retryTransientErrors: true,
          json: true,
          label: `URL matching ${JSON.stringify(mode.pattern)}`,
          errorPrefix: "wait url failed",
        },
      );
      break;

    case "load":
      if (mode.load === "networkidle") {
        await waitForNetworkIdle({
          tabId: tab,
          timeoutMs,
          send,
          deadline,
          retryTransientErrors: true,
          json: true,
        });
      } else {
        await waitForPredicate(
          buildLoadPredicate(mode.load),
          timeoutMs,
          tab,
          send,
          deadline,
          {
            retryTransientErrors: true,
            json: true,
            label: `load state ${JSON.stringify(mode.load)}`,
            errorPrefix: "wait load failed",
          },
        );
      }
      break;

    case "fn":
      await waitForPredicate(
        mode.fn,
        timeoutMs,
        tab,
        send,
        deadline,
        {
          retryTransientErrors: true,
          json: true,
          label: mode.fn,
          errorPrefix: "wait fn failed",
        },
      );
      break;
  }

  const elapsedMs = Date.now() - startedAt;
  const payload: Record<string, unknown> = {
    matched: true,
    mode: mode.kind,
    tab: tabId,
    elapsedMs,
  };
  if (mode.kind === "selector") {
    payload.selector = mode.selector;
    payload.state = mode.state;
  } else if (mode.kind === "text") {
    payload.text = mode.text;
  } else if (mode.kind === "textGone") {
    payload.textGone = mode.textGone;
  } else if (mode.kind === "url") {
    payload.url = mode.pattern;
  } else if (mode.kind === "load") {
    payload.load = mode.load;
  } else if (mode.kind === "fn") {
    payload.fn = mode.fn;
  }

  return {
    content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
  };
}

/**
 * Parse a `Host` header or allowlist host entry into normalized `{ hostname, port? }`.
 * Returns `null` if syntactically invalid.
 */
function parseHostSpec(raw: string): { hostname: string; port?: string } | null {
  const trimmed = raw.trim().toLowerCase();
  if (trimmed.length === 0 || /[\s/@\\]/.test(trimmed)) {
    return null;
  }

  if (trimmed === "*") {
    return { hostname: "*" };
  }

  if (trimmed.startsWith("[")) {
    const closeIdx = trimmed.indexOf("]");
    if (closeIdx === -1) return null;
    const hostname = trimmed.slice(1, closeIdx);
    if (hostname.length === 0) return null;
    const rest = trimmed.slice(closeIdx + 1);
    if (rest.length === 0) {
      return { hostname };
    }
    if (!rest.startsWith(":")) return null;
    const port = rest.slice(1);
    if (!/^\d+$/.test(port)) return null;
    return { hostname, port };
  }

  // Raw IPv6 literal without brackets (e.g. "::1" in --host or --allowed-hosts).
  const firstColon = trimmed.indexOf(":");
  const lastColon = trimmed.lastIndexOf(":");
  if (firstColon !== -1 && firstColon !== lastColon) {
    return { hostname: trimmed };
  }

  if (firstColon !== -1) {
    const hostname = trimmed.slice(0, firstColon);
    const port = trimmed.slice(firstColon + 1);
    if (hostname.length === 0 || !/^\d+$/.test(port)) return null;
    return { hostname, port };
  }

  return { hostname: trimmed };
}

/** Return true when `host` is a loopback address (`127.0.0.1`, `localhost`, `::1`). */
export function isLoopbackHost(host: string): boolean {
  const parsed = parseHostSpec(host);
  if (!parsed) return false;
  return (
    parsed.hostname === "127.0.0.1" ||
    parsed.hostname === "localhost" ||
    parsed.hostname === "::1"
  );
}

/**
 * Resolve and validate the HTTP `Host`-header allowlist.
 *
 * - Defaults to loopback hosts (`127.0.0.1`, `localhost`, `::1`) when bound to a
 *   loopback address and `--allowed-hosts` is omitted.
 * - Requires explicit `--host` AND explicit `--allowed-hosts` before accepting
 *   any non-loopback `Host` header (including wildcard `*`).
 */
export function resolveAllowedHosts(
  host: string = DEFAULT_MCP_HTTP_HOST,
  allowedHosts?: string | readonly string[],
  hostWasExplicit = false,
): string[] {
  const normalizedHost = host.trim();
  if (normalizedHost.length === 0) {
    throw new Error("--host must be a non-empty hostname or IP address");
  }

  const hostIsLoopback = isLoopbackHost(normalizedHost);

  if (allowedHosts === undefined) {
    if (!hostIsLoopback) {
      throw new Error(
        `Non-loopback --host ${JSON.stringify(normalizedHost)} requires explicit --allowed-hosts configuration`,
      );
    }
    return [...DEFAULT_LOOPBACK_ALLOWED_HOSTS];
  }

  const rawItems: string[] =
    typeof allowedHosts === "string"
      ? allowedHosts.split(",")
      : allowedHosts.flatMap((entry) => entry.split(","));

  const normalized = rawItems
    .map((item) => item.trim().toLowerCase())
    .filter((item) => item.length > 0);

  if (normalized.length === 0) {
    throw new Error("--allowed-hosts requires at least one host");
  }

  for (const entry of normalized) {
    const parsed = parseHostSpec(entry);
    if (!parsed) {
      throw new Error(`Invalid --allowed-hosts entry: ${JSON.stringify(entry)}`);
    }
    const entryIsLoopback = parsed.hostname !== "*" && isLoopbackHost(parsed.hostname);
    if (!entryIsLoopback && !hostWasExplicit) {
      throw new Error(
        `Non-loopback --allowed-hosts entry ${JSON.stringify(entry)} requires explicit --host configuration`,
      );
    }
  }

  return Array.from(new Set(normalized));
}

/**
 * Validate an incoming HTTP `Host` header against the resolved allowlist.
 */
export function isHostHeaderAllowed(
  hostHeader: string | undefined,
  allowedHosts: readonly string[],
): boolean {
  if (typeof hostHeader !== "string") return false;
  const incoming = parseHostSpec(hostHeader);
  if (!incoming || incoming.hostname === "*") return false;

  for (const entry of allowedHosts) {
    const allowed = parseHostSpec(entry);
    if (!allowed) continue;
    if (allowed.hostname === "*") return true;
    if (allowed.hostname !== incoming.hostname) continue;
    if (allowed.port !== undefined) {
      if (incoming.port === allowed.port) return true;
    } else {
      return true;
    }
  }
  return false;
}

export interface CreatedMcpServer {
  server: Server;
  tools: Tool[];
  /** Resolves once all currently executing tool calls have settled. */
  waitForPending: () => Promise<void>;
}

/**
 * Create a configured MCP `Server` instance with `tools/list` and `tools/call` handlers.
 */
export function createMcpServer(options: McpServerOptions = {}): CreatedMcpServer {
  const filter = parseGroupFilter(options.groups);
  const imageResponses = parseImageResponseMode(options.imageResponses);
  const commands = getMcpCommands(options.groups);
  const commandByName = new Map<string, CommandDef>(
    commands.map((cmd) => [cmd.method, cmd]),
  );
  const waitEnabled = !filter || filter.has(WAIT_MCP_GROUP);
  const tools = getMcpTools(options.groups);

  const send =
    options.send ??
    ((request: Request, sendOptions?: SendCommandOptions) =>
      sendCommand(request, { ...sendOptions, ensure: options.ensure }));
  const pendingCalls = new Set<Promise<unknown>>();

  const server = new Server(
    {
      name: "bb-browser",
      version: BUILD_VERSION,
    },
    {
      capabilities: {
        tools: {},
      },
    },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    return { tools };
  });

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: rawArgs } = request.params;
    const args =
      rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)
        ? (rawArgs as Record<string, unknown>)
        : {};

    if (name === "wait" && waitEnabled) {
      const execution = (async (): Promise<CallToolResult> => {
        try {
          return await executeMcpWaitTool(args, send);
        } catch (error) {
          return formatMcpErrorResult(error);
        }
      })();

      pendingCalls.add(execution);
      try {
        return await execution;
      } finally {
        pendingCalls.delete(execution);
      }
    }

    const cmd = commandByName.get(name);
    if (!cmd) {
      return {
        isError: true,
        content: [{ type: "text", text: `Unknown tool: ${name}` }],
      };
    }

    const execution = (async (): Promise<CallToolResult> => {
      try {
        const daemonReq = buildRequestFromMcpArgs(cmd, args, { imageResponses });
        const timeoutMs =
          typeof daemonReq.timeoutMs === "number" && Number.isFinite(daemonReq.timeoutMs)
            ? daemonReq.timeoutMs + 5000
            : undefined;
        const response = await send(
          daemonReq,
          timeoutMs !== undefined ? { timeoutMs } : undefined,
        );
        return formatMcpToolResult(cmd.method, response, { imageResponses });
      } catch (error) {
        return formatMcpErrorResult(error);
      }
    })();

    pendingCalls.add(execution);
    try {
      return await execution;
    } finally {
      pendingCalls.delete(execution);
    }
  });

  const waitForPending = async (): Promise<void> => {
    while (pendingCalls.size > 0) {
      await Promise.allSettled([...pendingCalls]);
    }
  };

  return { server, tools, waitForPending };
}

/**
 * Redirect `console.log`/`info`/`debug`/`warn` to `stderr` while MCP mode is active
 * so no stray log can ever corrupt the JSON-RPC stream on `stdout`.
 * `StdioServerTransport` writes directly to `process.stdout.write`, bypassing `console`.
 */
export function redirectConsoleToStderr(): () => void {
  const originalLog = console.log;
  const originalInfo = console.info;
  const originalDebug = console.debug;
  const originalWarn = console.warn;

  const toStderr = (...args: unknown[]): void => {
    console.error(...args);
  };

  console.log = toStderr;
  console.info = toStderr;
  console.debug = toStderr;
  console.warn = toStderr;

  return () => {
    console.log = originalLog;
    console.info = originalInfo;
    console.debug = originalDebug;
    console.warn = originalWarn;
  };
}

interface HttpMcpSession {
  transport: StreamableHTTPServerTransport;
  server: Server;
  waitForPending: () => Promise<void>;
  closing: boolean;
}

export interface RunningMcpHttpServer {
  httpServer: HttpServer;
  host: string;
  port: number;
  url: string;
  allowedHosts: readonly string[];
  getActiveSessionCount: () => number;
  close: () => Promise<void>;
}

function sendJsonResponse(
  res: ServerResponse,
  statusCode: number,
  body: Record<string, unknown>,
  extraHeaders: Record<string, string> = {},
): void {
  if (res.headersSent) return;
  res.writeHead(statusCode, {
    "Content-Type": "application/json",
    ...extraHeaders,
  });
  res.end(JSON.stringify(body));
}

function readJsonRequestBody(
  req: IncomingMessage,
  maxBytes: number = MAX_HTTP_INIT_BODY_BYTES,
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    const fail = (err: Error & { statusCode?: number }): void => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    req.on("data", (chunk: Buffer | string) => {
      if (settled) return;
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      total += buf.length;
      if (total > maxBytes) {
        const err = new Error("Request body too large") as Error & { statusCode?: number };
        err.statusCode = 413;
        fail(err);
        req.resume();
        return;
      }
      chunks.push(buf);
    });

    req.on("end", () => {
      if (settled) return;
      settled = true;
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (raw.length === 0) {
        const err = new Error("Empty request body") as Error & { statusCode?: number };
        err.statusCode = 400;
        reject(err);
        return;
      }
      try {
        resolve(JSON.parse(raw) as unknown);
      } catch {
        const err = new Error("Invalid JSON request body") as Error & { statusCode?: number };
        err.statusCode = 400;
        reject(err);
      }
    });

    req.on("error", (err) => {
      fail(err as Error & { statusCode?: number });
    });
  });
}

function isInitializePayload(body: unknown): boolean {
  if (isInitializeRequest(body)) return true;
  if (Array.isArray(body) && body.length > 0 && body.some((item) => isInitializeRequest(item))) {
    return true;
  }
  return false;
}

/**
 * Start a standalone Streamable HTTP MCP server serving `/mcp`.
 * Each client session gets its own MCP `Server` and `StreamableHTTPServerTransport`
 * backed by the shared daemon client. Closing the server never terminates the daemon.
 */
export async function startMcpHttpServer(
  options: McpServerOptions = {},
): Promise<RunningMcpHttpServer> {
  if (
    options.httpPort === undefined ||
    !Number.isInteger(options.httpPort) ||
    options.httpPort < 0 ||
    options.httpPort > 65535
  ) {
    throw new Error(
      `Invalid --http-port value: ${String(options.httpPort)} (expected 0-65535)`,
    );
  }

  // Validate all options before opening a listening socket.
  parseGroupFilter(options.groups);
  parseImageResponseMode(options.imageResponses);

  const hostWasExplicit = options.host !== undefined;
  const host = (options.host ?? DEFAULT_MCP_HTTP_HOST).trim();
  const allowedHosts = resolveAllowedHosts(host, options.allowedHosts, hostWasExplicit);

  const sessions = new Map<string, HttpMcpSession>();

  const teardownSession = (session: HttpMcpSession, sessionId?: string): void => {
    const sid = sessionId ?? session.transport.sessionId;
    if (sid) {
      sessions.delete(sid);
    }
    if (session.closing) return;
    session.closing = true;
    void session.server.close().catch(() => {});
  };

  const httpServer = createServer((req, res) => {
    void (async () => {
      try {
        if (!isHostHeaderAllowed(req.headers.host, allowedHosts)) {
          sendJsonResponse(res, 403, {
            error: "Forbidden: Host header is not allowed",
          });
          return;
        }

        const pathname = new URL(req.url ?? "/", "http://localhost").pathname;
        if (pathname !== "/mcp") {
          sendJsonResponse(res, 404, { error: "Not Found" });
          return;
        }

        const method = (req.method ?? "").toUpperCase();
        if (method !== "POST" && method !== "GET" && method !== "DELETE") {
          sendJsonResponse(
            res,
            405,
            { error: "Method Not Allowed" },
            { Allow: "GET, POST, DELETE" },
          );
          return;
        }

        const rawSessionId = req.headers["mcp-session-id"];
        const sessionId =
          typeof rawSessionId === "string" && rawSessionId.trim().length > 0
            ? rawSessionId.trim()
            : undefined;

        if (sessionId) {
          const existing = sessions.get(sessionId);
          if (!existing) {
            sendJsonResponse(res, 404, {
              jsonrpc: "2.0",
              error: { code: -32001, message: "Session not found" },
              id: null,
            });
            return;
          }
          await existing.transport.handleRequest(req, res);
          return;
        }

        if (method !== "POST") {
          sendJsonResponse(res, 400, {
            jsonrpc: "2.0",
            error: { code: -32000, message: "Bad Request: Missing mcp-session-id header" },
            id: null,
          });
          return;
        }

        let parsedBody: unknown;
        try {
          parsedBody = await readJsonRequestBody(req);
        } catch (err) {
          const status = (err as Error & { statusCode?: number }).statusCode ?? 400;
          const message = err instanceof Error ? err.message : String(err);
          sendJsonResponse(res, status, {
            jsonrpc: "2.0",
            error: { code: -32700, message },
            id: null,
          });
          return;
        }

        if (!isInitializePayload(parsedBody)) {
          sendJsonResponse(res, 400, {
            jsonrpc: "2.0",
            error: {
              code: -32000,
              message: "Bad Request: Missing mcp-session-id header for non-initialize request",
            },
            id: null,
          });
          return;
        }

        const { server, waitForPending } = createMcpServer(options);
        const session: HttpMcpSession = {
          transport: undefined as unknown as StreamableHTTPServerTransport,
          server,
          waitForPending,
          closing: false,
        };

        const transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => randomUUID(),
          onsessioninitialized: (sid) => {
            sessions.set(sid, session);
          },
          onsessionclosed: (sid) => {
            teardownSession(session, sid);
          },
        });
        session.transport = transport;
        transport.onclose = () => {
          teardownSession(session);
        };

        await server.connect(transport);
        await transport.handleRequest(req, res, parsedBody);

        if (!transport.sessionId) {
          teardownSession(session);
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        sendJsonResponse(res, 500, {
          jsonrpc: "2.0",
          error: { code: -32603, message },
          id: null,
        });
      }
    })();
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error): void => {
      httpServer.off("listening", onListening);
      reject(err);
    };
    const onListening = (): void => {
      httpServer.off("error", onError);
      resolve();
    };
    httpServer.once("error", onError);
    httpServer.once("listening", onListening);
    httpServer.listen(options.httpPort, host);
  });

  const addr = httpServer.address() as AddressInfo;
  const boundPort = addr.port;
  const formattedHost = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  const url = `http://${formattedHost}:${boundPort}/mcp`;

  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;

    const activeSessions = Array.from(sessions.values());
    sessions.clear();

    await Promise.allSettled(activeSessions.map((s) => s.waitForPending()));
    await Promise.allSettled(
      activeSessions.map(async (s) => {
        s.closing = true;
        await s.transport.close().catch(() => {});
        await s.server.close().catch(() => {});
      }),
    );

    await new Promise<void>((resolve) => {
      httpServer.close(() => resolve());
      httpServer.closeIdleConnections?.();
      httpServer.closeAllConnections?.();
    });
  };

  return {
    httpServer,
    host,
    port: boundPort,
    url,
    allowedHosts,
    getActiveSessionCount: () => sessions.size,
    close,
  };
}

/**
 * Run the native MCP server in either Streamable HTTP mode (`--http-port <n>`)
 * or stdio mode (default) until stdin closes (EOF) or SIGINT/SIGTERM arrives.
 * Exits cleanly without stopping the shared background daemon.
 */
export async function mcpCommand(options: McpServerOptions = {}): Promise<void> {
  // Validate port before starting transport so invalid flags fail loudly on stderr.
  if (
    options.port !== undefined &&
    (!Number.isInteger(options.port) || options.port <= 0 || options.port > 65535)
  ) {
    throw new Error(`Invalid --port value: ${String(options.port)} (expected 1-65535)`);
  }

  // Validate --group and --image-responses early before touching stdout/stdio or sockets.
  parseGroupFilter(options.groups);
  parseImageResponseMode(options.imageResponses);

  setProtocolWarningSuppressed(true);
  if (options.session !== undefined) {
    setDefaultSession(options.session);
  }
  setDefaultCdpOptions({
    host: options.cdpHost,
    port: options.port,
    quiet: true,
  });

  const registerSignals = options.registerSignalHandlers ?? true;

  if (options.httpPort !== undefined) {
    const running = await startMcpHttpServer(options);
    console.error(`bb-browser MCP HTTP server listening on ${running.url}`);

    await new Promise<void>((resolve) => {
      let shuttingDown = false;

      const cleanupListeners = (): void => {
        if (registerSignals) {
          process.off("SIGINT", onShutdown);
          process.off("SIGTERM", onShutdown);
        }
      };

      const onShutdown = (): void => {
        if (shuttingDown) return;
        shuttingDown = true;
        cleanupListeners();

        void (async () => {
          try {
            await running.close();
          } catch {
            // Best-effort cleanup on shutdown; never terminate the shared daemon.
          } finally {
            resolve();
          }
        })();
      };

      if (registerSignals) {
        process.once("SIGINT", onShutdown);
        process.once("SIGTERM", onShutdown);
      }
    });
    return;
  }

  const stdin = options.stdin ?? process.stdin;
  const stdout = options.stdout ?? process.stdout;
  const restoreConsole =
    stdin === process.stdin && stdout === process.stdout
      ? redirectConsoleToStderr()
      : () => {};

  const { server, waitForPending } = createMcpServer(options);
  const transport = new StdioServerTransport(stdin, stdout);

  await server.connect(transport);

  await new Promise<void>((resolve) => {
    let shuttingDown = false;

    const cleanupListeners = (): void => {
      stdin.off("end", onShutdown);
      stdin.off("close", onShutdown);
      if (registerSignals) {
        process.off("SIGINT", onShutdown);
        process.off("SIGTERM", onShutdown);
      }
    };

    const onShutdown = (): void => {
      if (shuttingDown) return;
      shuttingDown = true;
      cleanupListeners();

      void (async () => {
        try {
          await waitForPending();
          // Give stdout a tick to flush any last serialized JSON-RPC frame.
          await new Promise<void>((r) => setImmediate(r));
          await server.close();
        } catch {
          // Best-effort cleanup on shutdown; never terminate the shared daemon.
        } finally {
          restoreConsole();
          resolve();
        }
      })();
    };

    stdin.once("end", onShutdown);
    stdin.once("close", onShutdown);
    if (registerSignals) {
      process.once("SIGINT", onShutdown);
      process.once("SIGTERM", onShutdown);
    }

    // If stdin was already ended before listeners were attached, shut down cleanly.
    if (stdin.readableEnded) {
      onShutdown();
    }
  });
}
