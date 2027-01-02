/**
 * Internal shared helper for `click` and `dblclick` CLI commands.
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
  rejectBatchOnlyFlags,
  resolveTabId,
  type RequestBuildDefaults,
} from "../request-builder-utils.js";
import { printInputReplayWarning } from "./input-replay.js";
import { parseMouseButton } from "./mouse-args.js";

export interface ClickSharedOptions extends DaemonCommandOptions, ReadinessWaitOptions {
  /** Bypass pre-dispatch actionability checks (visibility, disabled, obstruction). */
  force?: boolean;
  button?: string;
}

export interface ClickCommandConfig {
  method: "click" | "dblclick";
  fallbackError: string;
  outputPrefix: string;
  supportsButton?: boolean;
}

export function buildClickSharedRequest(
  config: Pick<ClickCommandConfig, "method" | "supportsButton">,
  parsed: ParsedArgs,
  defaults: RequestBuildDefaults = {},
): Request {
  rejectBatchOnlyFlags(config.method, parsed, defaults);
  const ref = parsed.args[0];
  if (!ref) {
    throw new CliUsageError(
      "缺少 ref 参数",
      `用法：bb-browser ${config.method} <ref> --tab <tabId>`,
    );
  }
  const button = config.supportsButton ? parseMouseButton(parsed.flags.button) : undefined;
  const tabId = resolveTabId(parsed, defaults);
  return {
    method: config.method,
    ref: parseRef(ref),
    ...(parsed.flags.force ? { force: true } : {}),
    ...(button ? { button } : {}),
    ...(tabId !== undefined ? { tabId } : {}),
  };
}

export async function runClickSharedCommand(
  config: ClickCommandConfig,
  ref: string,
  options: ClickSharedOptions = {},
): Promise<void> {
  const request = buildClickSharedRequest(
    config,
    createParsedArgs(config.method, ref ? [ref] : [], {
      waitFor: options.waitFor,
      waitNetworkIdle: options.waitNetworkIdle,
      force: options.force,
      ...(config.supportsButton ? { button: options.button } : {}),
    }),
    { defaultTabId: options.tabId },
  );

  const { result, handledJson } = await executeDaemonCommand(request, options, {
    fallbackError: config.fallbackError,
    jsonMode: "pretty",
    readiness: { phase: "after" },
  });

  if (!handledJson) {
    const role = result.role ?? "element";
    const name = result.name;
    if (name) {
      console.log(`${config.outputPrefix}: ${role} "${name}"`);
    } else {
      console.log(`${config.outputPrefix}: ${role}`);
    }
    printInputReplayWarning(result.replay);
  }
}
