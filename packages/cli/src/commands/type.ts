/**
 * type 命令 - 在元素中逐字符输入文本（不清空原有内容）
 * 用法：bb-browser type <ref> <text>
 */

import type { Request } from "@bb-browser/shared";
import type { DaemonCommandOptions, ReadinessWaitOptions } from "../daemon-command.js";
import type { ParsedArgs } from "../parse-args.js";
import type { RequestBuildDefaults } from "../request-builder-utils.js";
import { buildTextInputRequest, runTextInputCommand } from "./text-input-shared.js";

export interface TypeOptions extends DaemonCommandOptions, ReadinessWaitOptions {
  /** Bypass pre-dispatch actionability checks (visibility, disabled, read-only). */
  force?: boolean;
}

const TYPE_CONFIG = {
  method: "type",
  fallbackError: "type failed",
  outputPrefix: "已输入内容",
} as const;

/** Pure request builder for `type <ref> <text>`. */
export function buildTypeRequest(
  parsed: ParsedArgs,
  defaults: RequestBuildDefaults = {},
): Request {
  return buildTextInputRequest("type", parsed, defaults);
}

export async function typeCommand(
  ref: string,
  text: string,
  options: TypeOptions = {},
): Promise<void> {
  await runTextInputCommand(TYPE_CONFIG, ref, text, options);
}
