/**
 * dblclick 命令 - 双击元素
 * 用法：bb-browser dblclick <ref> [--button left|right|middle]
 */

import type { Request } from "@bb-browser/shared";
import type { DaemonCommandOptions, ReadinessWaitOptions } from "../daemon-command.js";
import type { ParsedArgs } from "../parse-args.js";
import type { RequestBuildDefaults } from "../request-builder-utils.js";
import { buildClickSharedRequest, runClickSharedCommand } from "./click-shared.js";

export interface DblclickOptions extends DaemonCommandOptions, ReadinessWaitOptions {
  force?: boolean;
  button?: string;
}

const DBLCLICK_CONFIG = {
  method: "dblclick",
  fallbackError: "dblclick failed",
  outputPrefix: "已双击",
  supportsButton: true,
} as const;

/** Pure request builder for `dblclick <ref>`. */
export function buildDblclickRequest(
  parsed: ParsedArgs,
  defaults: RequestBuildDefaults = {},
): Request {
  return buildClickSharedRequest(DBLCLICK_CONFIG, parsed, defaults);
}

export async function dblclickCommand(
  ref: string,
  options: DblclickOptions = {},
): Promise<void> {
  await runClickSharedCommand(DBLCLICK_CONFIG, ref, options);
}
