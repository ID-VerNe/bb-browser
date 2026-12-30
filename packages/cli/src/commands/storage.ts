/**
 * storage 命令 - 读写/删除/清理 localStorage 或 sessionStorage
 *
 * 用法：
 *   bb-browser storage list [--type local|session] [--origin <origin>] --tab <tabId>
 *   bb-browser storage get <key> [--type local|session] [--origin <origin>] --tab <tabId>
 *   bb-browser storage set <key> <value> [--type local|session] [--origin <origin>] --tab <tabId>
 *   bb-browser storage delete <key> [--type local|session] [--origin <origin>] --tab <tabId>
 *   bb-browser storage clear [--type local|session] [--origin <origin>] --tab <tabId>
 */

import type { Request, Response } from "@bb-browser/shared";
import { sendCommand } from "../client.js";
import { emitJsonResponse } from "../json-output.js";
import { CliUsageError, unwrapCommandResponse } from "../cli-errors.js";
import type { ParsedArgs } from "../parse-args.js";
import { resolveTabId, type RequestBuildDefaults } from "../request-builder-utils.js";

export interface StorageCommandOptions {
  json?: boolean;
  tabId?: string | number;
  parsed: ParsedArgs;
  send?: (request: Request) => Promise<Response>;
}

const ACTIONS = new Set(["list", "get", "set", "delete", "clear"]);

export function buildStorageRequest(
  parsed: ParsedArgs,
  defaults: RequestBuildDefaults = {},
): Request {
  const tabId = resolveTabId(parsed, defaults);
  const action = parsed.args[0];
  if (!action || !ACTIONS.has(action)) {
    throw new CliUsageError(
      "用法：bb-browser storage <list|get|set|delete|clear> [key] [value] [--type local|session] [--origin <origin>] --tab <tabId>",
    );
  }

  const type = parsed.flags.type === undefined ? undefined : String(parsed.flags.type);
  if (type !== undefined && type !== "local" && type !== "session") {
    throw new CliUsageError("--type 只支持 local 或 session");
  }

  const request: Request = {
    method: "storage",
    action,
    ...(tabId !== undefined ? { tabId } : {}),
    ...(type !== undefined ? { storageType: type as "local" | "session" } : {}),
    ...(parsed.flags.origin !== undefined ? { origin: String(parsed.flags.origin) } : {}),
  };

  if (action === "get" || action === "delete") {
    const key = parsed.args[1];
    if (!key) throw new CliUsageError(`用法：bb-browser storage ${action} <key> --tab <tabId>`);
    request.name = key;
  }

  if (action === "set") {
    const key = parsed.args[1];
    const value = parsed.args[2];
    if (!key || value === undefined) {
      throw new CliUsageError("用法：bb-browser storage set <key> <value> --tab <tabId>");
    }
    request.name = key;
    request.value = value;
  }

  return request;
}

function printStorageList(data: any): void {
  const entries = (data?.storageEntries ?? []) as Array<{ name: string; value: string }>;
  const result = data?.storageResult ?? {};
  const type = result.type ?? "local";
  if (entries.length === 0) {
    console.log(`No ${type}Storage entries`);
    return;
  }
  console.log(`${type === "session" ? "session" : "local"}Storage (${entries.length}):`);
  for (const entry of entries) {
    console.log(`${entry.name}  (value-length=${entry.value.length})`);
  }
}

export async function storageCommand(options: StorageCommandOptions): Promise<void> {
  const request = buildStorageRequest(options.parsed, { defaultTabId: options.tabId });
  const response: Response = await (options.send ?? sendCommand)(request);
  const data = unwrapCommandResponse(response, "Storage command failed", { json: options.json }) as any;

  if (options.json) {
    emitJsonResponse(response);
    return;
  }

  const action = request.action;
  if (action === "get") {
    const entry = (data?.storageEntries ?? [])[0];
    console.log(entry?.value ?? "");
    return;
  }
  if (action === "list") {
    printStorageList(data);
    return;
  }

  const result = data?.storageResult ?? {};
  if (action === "set") {
    console.log(`Storage set: ${request.name}`);
  } else if (action === "delete") {
    console.log(`Storage deleted: ${request.name}`);
  } else if (action === "clear") {
    console.log(`Storage cleared: ${Number(result.count ?? 0)} entries`);
  }
}
