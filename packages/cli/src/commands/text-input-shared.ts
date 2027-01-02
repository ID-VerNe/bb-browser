/**
 * Internal shared helper for `fill` and `type` CLI commands.
 */

import type { Request } from "@bb-browser/shared";
import { CliUsageError } from "../cli-errors.js";
import {
  executeDaemonCommand,
  type DaemonCommandOptions,
  type ReadinessWaitOptions,
} from "../daemon-command.js";
import type { ParsedArgs } from "../parse-args.js";
import { parseRef } from "../ref-utils.js";
import {
  createParsedArgs,
  resolveTabId,
  type RequestBuildDefaults,
} from "../request-builder-utils.js";

export interface TextInputCommandOptions extends DaemonCommandOptions, ReadinessWaitOptions {
  /** Bypass pre-dispatch actionability checks (visibility, disabled, read-only). */
  force?: boolean;
}

export interface TextInputCommandConfig {
  method: "fill" | "type";
  fallbackError: string;
  outputPrefix: string;
}

export function buildTextInputRequest(
  method: "fill" | "type",
  parsed: ParsedArgs,
  defaults: RequestBuildDefaults = {},
): Request {
  const ref = parsed.args[0];
  const text = parsed.args[1];
  if (!ref) throw new CliUsageError("缺少 ref 参数");
  if (text === undefined || text === null) throw new CliUsageError("缺少 text 参数");
  const tabId = resolveTabId(parsed, defaults);
  return {
    method,
    ref: parseRef(ref),
    text,
    ...(parsed.flags.force ? { force: true } : {}),
    ...(tabId !== undefined ? { tabId } : {}),
  };
}

export async function runTextInputCommand(
  config: TextInputCommandConfig,
  ref: string,
  text: string,
  options: TextInputCommandOptions = {},
): Promise<void> {
  const args = text !== undefined && text !== null ? [ref, text] : ref ? [ref] : [];
  const request = buildTextInputRequest(
    config.method,
    createParsedArgs(config.method, args, { force: options.force }),
    { defaultTabId: options.tabId },
  );

  const { handledJson } = await executeDaemonCommand(request, options, {
    fallbackError: config.fallbackError,
    jsonMode: "pretty",
    readiness: { phase: "after" },
  });

  if (!handledJson) {
    console.log(`${config.outputPrefix}: "${text}"`);
  }
}
