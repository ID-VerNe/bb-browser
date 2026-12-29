/**
 * mcp 命令 - 原生 stdio MCP server（JSON-RPC 2.0）
 *
 * 动态从 @bb-browser/shared 的 COMMANDS + commandToJsonSchema 生成 MCP 工具定义，
 * 所有工具调用经由 sendCommand -> ensureDaemon -> daemon HTTP API，完整保留
 * daemon 的 Bearer 认证、--allowed-domains 与 --content-boundaries 安全边界。
 */

import type { Readable, Writable } from "node:stream";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type CallToolResult,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import {
  BUILD_VERSION,
  COMMANDS,
  DaemonHttpError,
  DaemonTimeoutError,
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

export type CommandGroup = CommandDef["group"];

export const VALID_MCP_GROUPS: readonly CommandGroup[] = Array.from(
  new Set(COMMANDS.map((cmd) => cmd.group)),
);

const VALID_MCP_GROUP_SET = new Set<string>(VALID_MCP_GROUPS);

const PNG_DATA_URL_PREFIX = "data:image/png;base64,";

export interface McpServerOptions {
  /** Optional comma-separated group list or array of groups (e.g. "navigate,observe,interact,site"). */
  groups?: string | readonly string[];
  /** Optional session name forwarded via setDefaultSession. */
  session?: string;
  /** Optional Chrome CDP port forwarded to daemon discovery. */
  port?: number;
  /** Optional Chrome CDP host forwarded to daemon discovery. */
  cdpHost?: string;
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
 * Map MCP tool arguments to a daemon Protocol 1 `Request`.
 *
 * Reuses the mapping pattern from `packages/daemon/src/hub-bridge.ts`:
 * - `tab` -> `tabId`
 * - `network.method` -> `httpMethod` (when `httpMethod` is omitted)
 * - `trace.type` -> `traceType` (when `traceType` is omitted)
 * - `screenshot` enables `includeBase64: true` so the daemon returns a PNG data URL
 */
export function buildRequestFromMcpArgs(
  cmd: CommandDef,
  input: Record<string, unknown> = {},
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

  if (cmd.method === "screenshot" && mapped.includeBase64 === undefined) {
    mapped.includeBase64 = true;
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
 * - `screenshot` with PNG `dataUrl` -> `{ content: [image, ...optional metadata text] }`
 * - All other commands -> `{ content: [structured JSON text] }`
 */
export function formatMcpToolResult(
  method: string,
  response: Response,
): CallToolResult {
  if (response.error) {
    return {
      isError: true,
      content: [{ type: "text", text: JSON.stringify(response.error, null, 2) }],
    };
  }

  const result = (response.result ?? {}) as Record<string, unknown>;

  if (
    method === "screenshot" &&
    typeof result.dataUrl === "string" &&
    result.dataUrl.startsWith(PNG_DATA_URL_PREFIX)
  ) {
    const base64Data = result.dataUrl.slice(PNG_DATA_URL_PREFIX.length);
    const { dataUrl: _dataUrl, ...metadata } = result;
    const content: CallToolResult["content"] = [
      {
        type: "image",
        data: base64Data,
        mimeType: "image/png",
      },
    ];
    if (Object.keys(metadata).length > 0) {
      content.push({
        type: "text",
        text: JSON.stringify(metadata, null, 2),
      });
    }
    return { content };
  }

  return {
    content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
  };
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
  const commands = getMcpCommands(options.groups);
  const commandByName = new Map<string, CommandDef>(
    commands.map((cmd) => [cmd.method, cmd]),
  );
  const tools = buildMcpTools(commands);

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
    const cmd = commandByName.get(name);
    if (!cmd) {
      return {
        isError: true,
        content: [{ type: "text", text: `Unknown tool: ${name}` }],
      };
    }

    const args =
      rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)
        ? (rawArgs as Record<string, unknown>)
        : {};

    const execution = (async (): Promise<CallToolResult> => {
      try {
        const daemonReq = buildRequestFromMcpArgs(cmd, args);
        const timeoutMs =
          typeof daemonReq.timeoutMs === "number" && Number.isFinite(daemonReq.timeoutMs)
            ? daemonReq.timeoutMs + 5000
            : undefined;
        const response = await send(
          daemonReq,
          timeoutMs !== undefined ? { timeoutMs } : undefined,
        );
        return formatMcpToolResult(cmd.method, response);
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

/**
 * Run the native stdio MCP server until stdin closes (EOF) or SIGINT/SIGTERM arrives.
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

  // Validate --group early before touching stdout/stdio.
  parseGroupFilter(options.groups);

  setProtocolWarningSuppressed(true);
  if (options.session !== undefined) {
    setDefaultSession(options.session);
  }
  setDefaultCdpOptions({
    host: options.cdpHost,
    port: options.port,
    quiet: true,
  });

  const stdin = options.stdin ?? process.stdin;
  const stdout = options.stdout ?? process.stdout;
  const registerSignals = options.registerSignalHandlers ?? true;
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
