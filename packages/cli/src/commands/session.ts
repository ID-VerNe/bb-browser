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
  type SessionInfo,
} from "@bb-browser/shared";
import { CliUsageError } from "../cli-errors.js";
import {
  executeDaemonCommand,
  type DaemonCommandOptions,
} from "../daemon-command.js";
import { getCliLocale, pickLocale, type Locale } from "../i18n.js";
import type { ParsedArgs } from "../parse-args.js";
import {
  createParsedArgs,
  type RequestBuildDefaults,
} from "../request-builder-utils.js";

export interface SessionCommandOptions extends Omit<DaemonCommandOptions, "tabId"> {
  locale?: Locale;
}

interface SessionMessages {
  missingName: string;
  closeUsage: string;
  unknownSubcommand: (subcommand: string) => string;
  usage: string;
  emptyList: string;
  listHeader: (count: number) => string;
  closedSession: (name: string) => string;
  noSessionsToClose: string;
  closedAllSessions: (count: number, names: string) => string;
}

const SESSION_MESSAGES: Record<Locale, SessionMessages> = {
  en: {
    missingName: "Missing session name",
    closeUsage: "Usage: bb-browser session close <name>",
    unknownSubcommand: (subcommand) => `Unknown session subcommand: ${subcommand}`,
    usage: "Usage: bb-browser session <list|close <name>|close-all>",
    emptyList: "No active isolated sessions.",
    listHeader: (count) => `Isolated sessions (${count}):`,
    closedSession: (name) => `Closed isolated session: ${name}`,
    noSessionsToClose: "No isolated sessions to close.",
    closedAllSessions: (count, names) => `Closed ${count} isolated session(s): ${names}`,
  },
  "zh-CN": {
    missingName: "缺少会话名称",
    closeUsage: "用法：bb-browser session close <name>",
    unknownSubcommand: (subcommand) => `未知的 session 子命令: ${subcommand}`,
    usage: "用法：bb-browser session <list|close <name>|close-all>",
    emptyList: "当前没有活跃的隔离会话。",
    listHeader: (count) => `隔离会话列表（共 ${count} 个）：`,
    closedSession: (name) => `已关闭隔离会话: ${name}`,
    noSessionsToClose: "没有需要关闭的隔离会话。",
    closedAllSessions: (count, names) => `已关闭 ${count} 个隔离会话: ${names}`,
  },
};

/** Pure request builder for `session <list|close <name>|close-all>`. */
export function buildSessionRequest(
  parsed: ParsedArgs,
  _defaults: RequestBuildDefaults = {},
  locale: Locale = getCliLocale(),
): Request {
  const m = pickLocale(SESSION_MESSAGES, locale);
  const subcommand = parsed.args[0] ?? "list";

  if (subcommand === "list") {
    return { method: "session_list" };
  }
  if (subcommand === "close") {
    const name = parsed.args[1];
    if (!name) {
      throw new CliUsageError(m.missingName, m.closeUsage);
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
  throw new CliUsageError(m.unknownSubcommand(subcommand), m.usage);
}

export function formatSessionList(
  sessions: SessionInfo[],
  locale: Locale = getCliLocale(),
): string {
  const m = pickLocale(SESSION_MESSAGES, locale);
  if (sessions.length === 0) {
    return m.emptyList;
  }
  const lines = [m.listHeader(sessions.length)];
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
  const locale = options.locale ?? getCliLocale();
  const m = pickLocale(SESSION_MESSAGES, locale);
  const subcommand = args[0] ?? "list";
  const request = buildSessionRequest(createParsedArgs("session", args), {}, locale);

  const { result, handledJson } = await executeDaemonCommand(request, options, {
    fallbackError: "session command failed",
    jsonMode: "pretty",
  });
  if (handledJson) return;

  if (subcommand === "list") {
    console.log(formatSessionList(result.sessions ?? [], locale));
  } else if (subcommand === "close") {
    console.log(m.closedSession(String(request.session ?? "")));
  } else {
    const closed = result.closedSessions ?? [];
    if (closed.length === 0) {
      console.log(m.noSessionsToClose);
    } else {
      console.log(m.closedAllSessions(closed.length, closed.join(", ")));
    }
  }
}
