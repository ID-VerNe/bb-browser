/**
 * click 命令 - 点击元素
 * 用法：bb-browser click <ref>
 */

import type { Request } from "@bb-browser/shared";
import type { DaemonCommandOptions, ReadinessWaitOptions } from "../daemon-command.js";
import type { ParsedArgs } from "../parse-args.js";
import type { RequestBuildDefaults } from "../request-builder-utils.js";
import { buildClickSharedRequest, runClickSharedCommand } from "./click-shared.js";

export interface ClickOptions extends DaemonCommandOptions, ReadinessWaitOptions {
  /** Bypass pre-dispatch actionability checks (visibility, disabled, obstruction). */
  force?: boolean;
}

const CLICK_CONFIG = {
  method: "click",
  fallbackError: "click failed",
  outputPrefix: "已点击",
} as const;

/** Pure request builder for `click <ref>`. */
export function buildClickRequest(
  parsed: ParsedArgs,
  defaults: RequestBuildDefaults = {},
): Request {
  return buildClickSharedRequest(CLICK_CONFIG, parsed, defaults);
}

export async function clickCommand(
  ref: string,
  options: ClickOptions = {},
): Promise<void> {
  await runClickSharedCommand(CLICK_CONFIG, ref, options);
}
