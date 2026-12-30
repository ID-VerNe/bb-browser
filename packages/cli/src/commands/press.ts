/**
 * press 命令 - 发送键盘按键
 * 用法：bb-browser press <key>
 */

import {
  formatModifierTypoError,
  parseKeyCombo,
  type ModifierTypo,
  type Request,
} from "@bb-browser/shared";
import { CliUsageError } from "../cli-errors.js";
import {
  executeDaemonCommand,
  resolveDaemonSender,
  type DaemonCommandOptions,
} from "../daemon-command.js";
import type { ParsedArgs } from "../parse-args.js";
import {
  createParsedArgs,
  rejectBatchOnlyFlags,
  resolveTabId,
  type RequestBuildDefaults,
} from "../request-builder-utils.js";
import { resolveWaitTimeout, waitForCommandReadiness } from "../wait-for.js";

export interface PressOptions extends DaemonCommandOptions {
  /** Boolean JS expression awaited before the key is sent. */
  waitFor?: string;
  /** Wait for network idle before sending the key (shared budget with --wait-for). */
  waitNetworkIdle?: boolean;
  timeoutMs?: number;
}

/**
 * Split a chord into its main key and canonical modifier names. The shared
 * parser accepts aliases (`Ctrl`, `Cmd`/`Command`, `Option`) and is
 * case-insensitive (#201); the daemon maps the canonical names to CDP bits.
 */
function parseKey(keyString: string): {
  key: string;
  modifiers: string[];
  modifierTypos: ModifierTypo[];
} {
  const combo = parseKeyCombo(keyString);
  return {
    key: combo.key,
    modifiers: combo.modifiers,
    modifierTypos: combo.modifierTypos,
  };
}

/** Pure request builder for `press <key>`. */
export function buildPressRequest(
  parsed: ParsedArgs,
  defaults: RequestBuildDefaults = {},
): Request {
  rejectBatchOnlyFlags("press", parsed, defaults);
  const keyString = parsed.args[0];
  if (!keyString) throw new CliUsageError("缺少 key 参数");

  const { key, modifiers, modifierTypos } = parseKey(keyString);

  // The daemon also guards raw chords, but the CLI splits the chord into
  // key/modifiers before sending. Reject typos locally so a misspelled modifier
  // cannot be lost and become a literal main-key press (#207).
  if (modifierTypos.length > 0) {
    throw new CliUsageError(formatModifierTypoError(modifierTypos));
  }

  // A modifier-only chord (e.g. "Control+Shift") has no main key but is valid;
  // only a completely empty parse is rejected.
  if (!key && modifiers.length === 0) throw new CliUsageError("无效的按键格式");

  const tabId = resolveTabId(parsed, defaults);
  return {
    method: "press",
    key,
    ...(modifiers.length > 0 ? { modifiers } : {}),
    ...(tabId !== undefined ? { tabId } : {}),
  };
}

export async function pressCommand(
  keyString: string,
  options: PressOptions = {}
): Promise<void> {
  const request = buildPressRequest(
    createParsedArgs("press", keyString ? [keyString] : [], {
      waitFor: options.waitFor,
      waitNetworkIdle: options.waitNetworkIdle,
    }),
    { defaultTabId: options.tabId },
  );
  const key = request.key ?? "";
  const modifiers = request.modifiers ?? [];

  const timeoutMs = resolveWaitTimeout(options.timeoutMs);

  // Every argument is validated before this point: a request that can never
  // run must not spawn a daemon (and, on first use, a managed Chrome).
  const send = resolveDaemonSender(options);
  if (options.waitFor || options.waitNetworkIdle) {
    await waitForCommandReadiness({
      tabId: options.tabId,
      timeoutMs,
      send,
      waitFor: options.waitFor,
      waitNetworkIdle: options.waitNetworkIdle,
      retryTransientErrors: true,
      json: options.json,
    });
  }

  const { handledJson } = await executeDaemonCommand(request, options, {
    fallbackError: "press failed",
    jsonMode: "pretty",
    send,
  });

  if (!handledJson) {
    const displayKey = key
      ? modifiers.length > 0
        ? `${modifiers.join("+")}+${key}`
        : key
      : modifiers.join("+");
    console.log(`已按下: ${displayKey}`);
  }
}
