/**
 * press 命令 - 发送键盘按键
 * 用法：bb-browser press <key>
 */

import {
  formatModifierTypoError,
  parseKeyCombo,
  type ModifierTypo,
  type Request,
  type Response,
} from "@bb-browser/shared";
import { sendCommand } from "../client.js";
import { CliUsageError, unwrapCommandResponse } from "../cli-errors.js";
import { ensureDaemon } from "../daemon-manager.js";
import { emitJsonResponse } from "../json-output.js";
import type { ParsedArgs } from "../parse-args.js";
import {
  createParsedArgs,
  rejectBatchOnlyFlags,
  resolveTabId,
  type RequestBuildDefaults,
} from "../request-builder-utils.js";
import { MAX_TIMEOUT_MS } from "../timeout.js";
import { waitForPredicate } from "../wait-for.js";
import { printResultWarning } from "../result-warning.js";

export interface PressOptions {
  json?: boolean;
  tabId?: string | number;
  /** Boolean JS expression awaited before the key is sent. */
  waitFor?: string;
  timeoutMs?: number;
  /** Test seams — production uses the real daemon client and discovery. */
  send?: (request: Request) => Promise<Response>;
  ensure?: () => Promise<void>;
}

const DEFAULT_WAIT_TIMEOUT_MS = 5000;

/**
 * `setTimeout` takes a signed 32-bit delay; anything larger overflows and fires
 * almost immediately (~1ms). A `--timeout` beyond this ceiling cannot be
 * honoured, so it is rejected instead of silently degrading (#31).
 *
 * The ceiling is shared with `parseTimeoutMs()` so the CLI and this command
 * cannot drift apart (#42 review).
 */
const MAX_TIMER_MS = MAX_TIMEOUT_MS;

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
    }),
    { defaultTabId: options.tabId },
  );
  const key = request.key ?? "";
  const modifiers = request.modifiers ?? [];

  const timeoutMs = options.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error(`--timeout must be a positive number of milliseconds, got ${options.timeoutMs}`);
  }
  if (timeoutMs > MAX_TIMER_MS) {
    throw new Error(
      `--timeout must be at most ${MAX_TIMER_MS}ms (~24.8 days), got ${timeoutMs}; ` +
      "larger delays overflow setTimeout and fire immediately",
    );
  }

  // Every argument is validated before this point: a request that can never
  // run must not spawn a daemon (and, on first use, a managed Chrome).
  const send = options.send ?? sendCommand;
  const ensure = options.ensure ?? ensureDaemon;
  await ensure();

  if (options.waitFor) {
    await waitForPredicate(options.waitFor, timeoutMs, options.tabId, send);
  }

  const response: Response = await send(request);
  unwrapCommandResponse(response, "press failed");

  if (options.json) {
    emitJsonResponse(response, { pretty: true });
  } else {
    const displayKey = key
      ? modifiers.length > 0
        ? `${modifiers.join("+")}+${key}`
        : key
      : modifiers.join("+");
    console.log(`已按下: ${displayKey}`);
    // Paste-limit / other non-fatal daemon notes go to stderr so stdout
    // stays parseable; --json already includes `result.warning`.
    printResultWarning(response, { json: options.json });
  }
}
