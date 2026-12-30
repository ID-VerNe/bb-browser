/**
 * session command - manage isolated browser context sessions
 * Usage:
 *   bb-browser session [list]
 *   bb-browser session close <name>
 *   bb-browser session close-all
 */

import {
  validateSessionName,
  type Request,
  type Response,
  type SessionInfo,
} from "@bb-browser/shared";
import { sendCommand, type SendCommandOptions } from "../client.js";
import { CliUsageError, unwrapCommandResponse } from "../cli-errors.js";
import { emitJsonResponse } from "../json-output.js";
import type { ParsedArgs } from "../parse-args.js";
import {
  createParsedArgs,
  type RequestBuildDefaults,
} from "../request-builder-utils.js";

export interface SessionCommandOptions {
  json?: boolean;
  /** Test seams — production uses the real daemon client and discovery. */
  send?: (request: Request) => Promise<Response>;
  ensure?: () => Promise<void>;
}

/** Pure request builder for `session <list|close <name>|close-all>`. */
export function buildSessionRequest(
  parsed: ParsedArgs,
  _defaults: RequestBuildDefaults = {},
): Request {
  const subcommand = parsed.args[0] ?? "list";

  if (subcommand === "list") {
    return { method: "session_list" };
  }
  if (subcommand === "close") {
    const name = parsed.args[1];
    if (!name) {
      throw new CliUsageError(
        "缺少会话名称",
        "用法：bb-browser session close <name>",
      );
    }
    let validatedName: string;
    try {
      validatedName = validateSessionName(name);
    } catch (error) {
      throw new CliUsageError(
        error instanceof Error ? error.message : String(error),
      );
    }
    return { method: "session_close", session: validatedName };
  }
  if (subcommand === "close-all") {
    return { method: "session_close_all" };
  }
  throw new CliUsageError(
    `未知的 session 子命令: ${subcommand}`,
    "用法：bb-browser session <list|close <name>|close-all>",
  );
}

function formatSessionList(sessions: SessionInfo[]): string {
  if (sessions.length === 0) {
    return "当前没有活跃的隔离会话。";
  }
  const lines = [`隔离会话列表（共 ${sessions.length} 个）：`];
  for (const session of sessions) {
    const activeTab = session.currentTargetId
      ? ` active=${session.currentTargetId.slice(0, 8)}`
      : "";
    lines.push(`  ${session.name}  tabs=${session.tabCount}${activeTab}`);
  }
  return lines.join("\n");
}

export async function sessionCommand(
  args: string[],
  options: SessionCommandOptions = {},
): Promise<void> {
  const subcommand = args[0] ?? "list";
  const request = buildSessionRequest(createParsedArgs("session", args));

  const send =
    options.send ??
    ((request: Request, sendOptions?: SendCommandOptions) =>
      sendCommand(request, { ...sendOptions, ensure: options.ensure }));
  const response = await send(request);
  const result = unwrapCommandResponse(response, "session command failed", { json: options.json });

  if (options.json) {
    emitJsonResponse(response, { pretty: true });
    return;
  }

  if (subcommand === "list") {
    console.log(formatSessionList(result.sessions ?? []));
  } else if (subcommand === "close") {
    console.log(`已关闭隔离会话: ${request.session}`);
  } else {
    const closed = result.closedSessions ?? [];
    if (closed.length === 0) {
      console.log("没有需要关闭的隔离会话。");
    } else {
      console.log(`已关闭 ${closed.length} 个隔离会话: ${closed.join(", ")}`);
    }
  }
}
