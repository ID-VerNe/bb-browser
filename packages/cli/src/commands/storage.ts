/**
 * storage 命令 - 查看和修改当前标签页的 localStorage / sessionStorage
 *
 * 用法：
 *   bb-browser storage local [list] --tab <tabId>
 *   bb-browser storage local get <key> --tab <tabId>
 *   bb-browser storage local set <key> <value> --tab <tabId>
 *   bb-browser storage local delete <key> --tab <tabId>
 *   bb-browser storage local clear --tab <tabId>
 *   bb-browser storage session [list|get|set|delete|clear] ... --tab <tabId>
 */

import type { Request, Response, StorageScope } from "@bb-browser/shared";
import { sendCommand } from "../client.js";
import { CliUsageError } from "../cli-errors.js";

export interface StorageOptions {
  json?: boolean;
  tabId?: string | number;
}

const VALID_ACTIONS = new Set(["list", "get", "set", "delete", "clear"]);

export async function storageCommand(
  args: string[] = [],
  options: StorageOptions = {},
): Promise<void> {
  const scopeRaw = args[0]?.toLowerCase();
  if (scopeRaw !== "local" && scopeRaw !== "session") {
    throw new CliUsageError(
      "用法：bb-browser storage <local|session> [list|get <key>|set <key> <value>|delete <key>|clear] --tab <tabId>",
    );
  }
  const scope: StorageScope = scopeRaw;
  const action = (args[1] ?? "list").toLowerCase();
  if (!VALID_ACTIONS.has(action)) {
    throw new CliUsageError(
      `未知的 storage 子命令: ${args[1]}`,
      "支持：list（默认）、get <key>、set <key> <value>、delete <key>、clear",
    );
  }

  const key = args[2];
  const value = args[3];
  if ((action === "get" || action === "set" || action === "delete") && !key) {
    throw new CliUsageError(`用法：bb-browser storage ${scope} ${action} <key>${action === "set" ? " <value>" : ""} --tab <tabId>`);
  }
  if (action === "set" && value === undefined) {
    throw new CliUsageError(`用法：bb-browser storage ${scope} set <key> <value> --tab <tabId>`);
  }

  const request: Request = {
    method: "storage",
    scope,
    action,
    tabId: options.tabId,
    ...(key !== undefined ? { key } : {}),
    ...(value !== undefined ? { value } : {}),
  };

  const response: Response = await sendCommand(request);

  if (options.json) {
    console.log(JSON.stringify(response));
    if (response.error) {
      process.exitCode = 1;
    }
    return;
  }

  if (response.error) {
    throw new Error(response.error.message || "Storage command failed");
  }

  const storage = response.result?.storage;
  const label = `${scope}Storage`;
  if (!storage) {
    console.log("OK");
    return;
  }

  if (action === "list") {
    const entries = storage.entries ?? {};
    const keys = Object.keys(entries);
    if (keys.length === 0) {
      console.log(`${label} (${storage.origin}) is empty`);
      return;
    }
    console.log(`${label} (${storage.origin}, ${keys.length} entries):\n`);
    for (const k of keys) {
      console.log(`${k}=${entries[k]}`);
    }
    return;
  }

  if (action === "get") {
    if (!storage.exists) {
      console.log(`Key not found in ${label}: ${storage.key}`);
      return;
    }
    console.log(storage.value ?? "");
    return;
  }

  if (action === "set") {
    console.log(`Set ${label}[${storage.key}] on ${storage.origin}`);
    return;
  }

  if (action === "delete") {
    if (storage.deleted) {
      console.log(`Deleted ${label}[${storage.key}] on ${storage.origin}`);
    } else {
      console.log(`Key not found in ${label}: ${storage.key}`);
    }
    return;
  }

  console.log(`Cleared ${storage.clearedCount ?? 0} entry(ies) from ${label} on ${storage.origin}`);
}
