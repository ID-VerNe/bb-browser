/**
 * state 命令 - 保存/恢复 cookies 与 localStorage 快照
 *
 * 快照只写入 daemon 托管目录：
 *   <PINIX_HOME>/data/browser/state-snapshots/
 *
 * 用法：
 *   bb-browser state save [name] --tab <tabId>
 *   bb-browser state load <name> --tab <tabId>
 */

import type { Request, Response } from "@bb-browser/shared";
import { sendCommand } from "../client.js";
import { emitJsonResponse } from "../json-output.js";
import { CliUsageError, unwrapCommandResponse } from "../cli-errors.js";
import type { ParsedArgs } from "../parse-args.js";
import { resolveTabId, type RequestBuildDefaults } from "../request-builder-utils.js";

export interface StateCommandOptions {
  json?: boolean;
  tabId?: string | number;
  parsed: ParsedArgs;
  send?: (request: Request) => Promise<Response>;
}

export function buildStateRequest(
  parsed: ParsedArgs,
  defaults: RequestBuildDefaults = {},
): Request {
  const tabId = resolveTabId(parsed, defaults);
  const action = parsed.args[0];
  if (action !== "save" && action !== "load") {
    throw new CliUsageError("用法：bb-browser state <save|load> [name] --tab <tabId>");
  }

  const name = parsed.args[1];
  if (action === "load" && !name) {
    throw new CliUsageError("用法：bb-browser state load <name> --tab <tabId>");
  }

  return {
    method: "state",
    action,
    ...(tabId !== undefined ? { tabId } : {}),
    ...(name ? { path: name } : {}),
  };
}

export async function stateCommand(options: StateCommandOptions): Promise<void> {
  const request = buildStateRequest(options.parsed, { defaultTabId: options.tabId });
  const response: Response = await (options.send ?? sendCommand)(request);
  const data = unwrapCommandResponse(response, "State command failed", { json: options.json }) as any;

  if (options.json) {
    emitJsonResponse(response);
    return;
  }

  console.error(
    "安全提示：状态快照包含 cookie 与 localStorage 明文；请妥善保管快照文件，不要提交到仓库或分享给不可信方。",
  );

  const result = data?.stateResult ?? {};
  if (request.action === "save") {
    console.log(`State snapshot saved: ${result.uri ?? result.path ?? ""}`);
    console.log(
      `Cookies: ${Number(result.cookieCount ?? 0)}, localStorage: ${Number(result.storageCount ?? 0)}`,
    );
  } else {
    console.log(`State snapshot loaded: ${result.uri ?? result.path ?? ""}`);
    console.log(
      `Restored cookies: ${Number(result.restoredCookieCount ?? 0)}, ` +
      `localStorage items: ${Number(result.restoredStorageCount ?? 0)}`,
    );
  }
}
