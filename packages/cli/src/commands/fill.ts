/**
 * fill 命令 - 填充输入框
 * 用法：bb-browser fill <ref> <text>
 */

import type { Request } from "@bb-browser/shared";
import type { DaemonCommandOptions, ReadinessWaitOptions } from "../daemon-command.js";
import type { ParsedArgs } from "../parse-args.js";
import type { RequestBuildDefaults } from "../request-builder-utils.js";
import { buildTextInputRequest, runTextInputCommand } from "./text-input-shared.js";

export interface FillOptions extends DaemonCommandOptions, ReadinessWaitOptions {
  /** Bypass pre-dispatch actionability checks (visibility, disabled, read-only). */
  force?: boolean;
}

const FILL_CONFIG = {
  method: "fill",
  fallbackError: "fill failed",
  outputPrefix: "已填充内容",
} as const;

/** Pure request builder for `fill <ref> <text>`. */
export function buildFillRequest(
  parsed: ParsedArgs,
  defaults: RequestBuildDefaults = {},
): Request {
  return buildTextInputRequest("fill", parsed, defaults);
}

export async function fillCommand(
  ref: string,
  text: string,
  options: FillOptions = {},
): Promise<void> {
  await runTextInputCommand(FILL_CONFIG, ref, text, options);
}
