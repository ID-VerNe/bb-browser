/**
 * press 命令 - 发送键盘按键
 * 用法：bb-browser press <key>
 */

import type { Request, Response } from "@bb-browser/shared";
import { sendCommand } from "../client.js";
import { ensureDaemonRunning } from "../daemon-manager.js";
import { MAX_TIMEOUT_MS } from "../timeout.js";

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

const POLL_INTERVAL_MS = 100;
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
 * Poll a page predicate through the existing `eval` command.
 *
 * React-Select's Enter handler bails out when `focusedOption` is still unset,
 * which is the normal state immediately after filling a query into an async
 * combobox. No protocol change is needed: `eval` already runs with
 * awaitPromise enabled on the daemon side, so the expression may be async.
 */
async function waitForPredicate(
  expression: string,
  timeoutMs: number,
  tabId: PressOptions["tabId"],
  send: (request: Request) => Promise<Response>,
): Promise<void> {
  // Wrap in an async IIFE so a promise expression is awaited rather than
  // coerced to a truthy Promise object.
  const script = `(async () => !!(await (${expression})))()`;
  const deadline = Date.now() + timeoutMs;
  const timeoutError = () => new Error(`Timed out after ${timeoutMs}ms waiting for: ${expression}`);

  for (;;) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw timeoutError();

    // The eval request has the daemon's own 30s budget, so awaiting it
    // directly would let a hung page overrun --timeout. Race it against what
    // is left of the wall-clock budget instead.
    const request = send({ method: "eval", script, tabId });
    // The losing promise must not surface as an unhandled rejection when the
    // timeout wins; its result is irrelevant by then.
    request.catch(() => {});
    let timer: ReturnType<typeof setTimeout> | undefined;
    const response = await Promise.race([
      request,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(timeoutError()), remaining);
      }),
    ]).finally(() => clearTimeout(timer));

    if (response.error) throw new Error(`--wait-for failed: ${response.error.message}`);
    if (response.result?.result === true) {
      // The predicate may have resolved at the very edge of the budget; do not
      // send the key after the caller's wall-clock allowance has expired.
      if (Date.now() >= deadline) throw timeoutError();
      return;
    }
    if (Date.now() >= deadline) throw timeoutError();
    await new Promise(resolve => setTimeout(resolve, Math.min(POLL_INTERVAL_MS, Math.max(0, deadline - Date.now()))));
  }
}

function parseKey(keyString: string): { key: string; modifiers: string[] } {
  const parts = keyString.split("+");
  const modifierNames = ["Control", "Alt", "Shift", "Meta"];
  const modifiers: string[] = [];
  let key = "";
  for (const part of parts) {
    if (modifierNames.includes(part)) {
      modifiers.push(part);
    } else {
      key = part;
    }
  }
  return { key, modifiers };
}

export async function pressCommand(
  keyString: string,
  options: PressOptions = {}
): Promise<void> {
  if (!keyString) throw new Error("缺少 key 参数");

  const { key, modifiers } = parseKey(keyString);
  if (!key) throw new Error("无效的按键格式");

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
  const ensure = options.ensure ?? ensureDaemonRunning;
  await ensure();

  if (options.waitFor) {
    await waitForPredicate(options.waitFor, timeoutMs, options.tabId, send);
  }

  const request: Request = {
    method: "press",
    key,
    modifiers,
    tabId: options.tabId,
  };

  const response: Response = await send(request);

  if (options.json) {
    console.log(JSON.stringify(response, null, 2));
  } else {
    if (response.result) {
      const displayKey = modifiers.length > 0 ? `${modifiers.join("+")}+${key}` : key;
      console.log(`已按下: ${displayKey}`);
    } else {
      console.error(`错误: ${response.error?.message}`);
      process.exit(1);
    }
  }
}
