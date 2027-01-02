/**
 * init-script command - manage pre-navigation init scripts evaluated before page scripts
 * Usage:
 *   bb-browser init-script add <path>
 *   bb-browser init-script [list]
 *   bb-browser init-script remove <id>
 *   bb-browser init-script clear
 */

import path from "node:path";
import type { InitScriptInfo, Request } from "@bb-browser/shared";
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

export interface InitScriptCommandOptions extends Omit<DaemonCommandOptions, "tabId"> {
  locale?: Locale;
}

interface InitScriptMessages {
  missingPath: string;
  addUsage: string;
  missingId: string;
  removeUsage: string;
  unknownSubcommand: (subcommand: string) => string;
  usage: string;
  added: (id: string, label: string) => string;
  emptyList: string;
  listHeader: (count: number) => string;
  removed: (id: string) => string;
  cleared: (count: number) => string;
  noneToClear: string;
}

const INIT_SCRIPT_MESSAGES: Record<Locale, InitScriptMessages> = {
  en: {
    missingPath: "Missing init script file path",
    addUsage: "Usage: bb-browser init-script add <path>",
    missingId: "Missing init script ID",
    removeUsage: "Usage: bb-browser init-script remove <id>",
    unknownSubcommand: (subcommand) => `Unknown init-script subcommand: ${subcommand}`,
    usage: "Usage: bb-browser init-script <add <path>|list|remove <id>|clear>",
    added: (id, label) => `Registered init script ${id}: ${label}`,
    emptyList: "No active init scripts.",
    listHeader: (count) => `Active init scripts (${count}):`,
    removed: (id) => `Removed init script: ${id}`,
    cleared: (count) => `Cleared ${count} init script(s).`,
    noneToClear: "No init scripts to clear.",
  },
  "zh-CN": {
    missingPath: "缺少初始化脚本文件路径",
    addUsage: "用法：bb-browser init-script add <path>",
    missingId: "缺少初始化脚本 ID",
    removeUsage: "用法：bb-browser init-script remove <id>",
    unknownSubcommand: (subcommand) => `未知的 init-script 子命令: ${subcommand}`,
    usage: "用法：bb-browser init-script <add <path>|list|remove <id>|clear>",
    added: (id, label) => `已注册初始化脚本 ${id}: ${label}`,
    emptyList: "当前没有活跃的初始化脚本。",
    listHeader: (count) => `活跃初始化脚本（共 ${count} 个）：`,
    removed: (id) => `已移除初始化脚本: ${id}`,
    cleared: (count) => `已清空 ${count} 个初始化脚本。`,
    noneToClear: "没有需要清空的初始化脚本。",
  },
};

/** Pure request builder for `init-script <add <path>|list|remove <id>|clear>`. */
export function buildInitScriptRequest(
  parsed: ParsedArgs,
  _defaults: RequestBuildDefaults = {},
  locale: Locale = getCliLocale(),
): Request {
  const m = pickLocale(INIT_SCRIPT_MESSAGES, locale);
  const subcommand = parsed.args[0] ?? "list";

  if (subcommand === "list") {
    return { method: "init_script", action: "list" };
  }
  if (subcommand === "add") {
    const rawPath = parsed.args[1]?.trim();
    if (!rawPath) {
      throw new CliUsageError(m.missingPath, m.addUsage);
    }
    return {
      method: "init_script",
      action: "add",
      path: path.resolve(rawPath),
    };
  }
  if (subcommand === "remove") {
    const scriptId = parsed.args[1]?.trim();
    if (!scriptId) {
      throw new CliUsageError(m.missingId, m.removeUsage);
    }
    return {
      method: "init_script",
      action: "remove",
      scriptId,
    };
  }
  if (subcommand === "clear") {
    return { method: "init_script", action: "clear" };
  }
  throw new CliUsageError(m.unknownSubcommand(subcommand), m.usage);
}

export function formatInitScriptList(
  scripts: InitScriptInfo[],
  locale: Locale = getCliLocale(),
): string {
  const m = pickLocale(INIT_SCRIPT_MESSAGES, locale);
  if (scripts.length === 0) {
    return m.emptyList;
  }
  const lines = [m.listHeader(scripts.length)];
  for (const script of scripts) {
    lines.push(`  ${script.id}  [${script.origin}]  ${script.label}`);
  }
  return lines.join("\n");
}

export async function initScriptCommand(
  args: string[],
  options: InitScriptCommandOptions = {},
): Promise<void> {
  const locale = options.locale ?? getCliLocale();
  const m = pickLocale(INIT_SCRIPT_MESSAGES, locale);
  const subcommand = args[0] ?? "list";
  const request = buildInitScriptRequest(createParsedArgs("init-script", args), {}, locale);

  const { result, handledJson } = await executeDaemonCommand(request, options, {
    fallbackError: "init-script command failed",
    jsonMode: "pretty",
  });
  if (handledJson) return;

  if (subcommand === "list") {
    console.log(formatInitScriptList(result.initScripts ?? [], locale));
  } else if (subcommand === "add") {
    const script = result.initScript;
    if (script) {
      console.log(m.added(script.id, script.label));
    }
  } else if (subcommand === "remove") {
    const id = result.removedInitScriptIds?.[0] ?? String(request.scriptId ?? "");
    console.log(m.removed(id));
  } else {
    const removed = result.removedInitScriptIds ?? [];
    if (removed.length === 0) {
      console.log(m.noneToClear);
    } else {
      console.log(m.cleared(removed.length));
    }
  }
}
