/**
 * wait 命令 - 等待页面状态、元素、文本、URL、加载状态、JS 条件或固定时长
 *
 * 纯 CLI 编排：除固定毫秒模式外，所有条件都通过既有 `eval` / `network`
 * 命令轮询，不新增 daemon 协议方法，也不注册到 Hub / MCP schema（CLI-only）。
 *
 * 用法：
 *   bb-browser wait <selector> [--state visible|hidden|attached|detached] [--timeout <ms>] --tab <tabId>
 *   bb-browser wait <ms>
 *   bb-browser wait --text <substring> [--timeout <ms>] --tab <tabId>
 *   bb-browser wait --url <pattern> [--timeout <ms>] --tab <tabId>
 *   bb-browser wait --load <load|domcontentloaded|networkidle> [--timeout <ms>] --tab <tabId>
 *   bb-browser wait --fn <js> [--timeout <ms>] --tab <tabId>
 */

import { MAX_TIMEOUT_MS, type Request } from "@bb-browser/shared";
import { sendCommand, type SendCommandOptions } from "../client.js";
import { CliUsageError } from "../cli-errors.js";
import {
  resolveWaitTimeout,
  waitForNetworkIdle,
  waitForPredicate,
  type CommandSender,
} from "../wait-for.js";

export type SelectorWaitState = "visible" | "hidden" | "attached" | "detached";
export type LoadWaitState = "load" | "domcontentloaded" | "networkidle";

const VALID_SELECTOR_STATES = new Set<string>(["visible", "hidden", "attached", "detached"]);
const VALID_LOAD_STATES = new Set<string>(["load", "domcontentloaded", "networkidle"]);

const WAIT_USAGE =
  "用法：bb-browser wait <selector|ms> [--state visible|hidden|attached|detached] [--timeout <ms>] [--tab <tabId>]\n" +
  "      bb-browser wait --text <str> | --url <pattern> | --load <load|domcontentloaded|networkidle> | --fn <js> [--timeout <ms>] --tab <tabId>";

export type WaitMode =
  | { kind: "selector"; selector: string; state: SelectorWaitState }
  | { kind: "ms"; ms: number }
  | { kind: "text"; text: string }
  | { kind: "url"; pattern: string }
  | { kind: "load"; load: LoadWaitState }
  | { kind: "fn"; fn: string };

export interface WaitOptions {
  json?: boolean;
  tabId?: string | number;
  state?: string;
  text?: string;
  url?: string;
  load?: string;
  fn?: string;
  timeoutMs?: number;
  /** Test seams — production uses the real daemon client and discovery. */
  send?: CommandSender;
  ensure?: () => Promise<void>;
}

/**
 * Convert a glob URL pattern (containing `*` or `?`) into a RegExp, or return
 * `null` when the pattern has no wildcards and should use substring matching.
 */
export function urlPatternToRegExp(pattern: string): RegExp | null {
  if (!pattern.includes("*") && !pattern.includes("?")) {
    return null;
  }
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  const regexSource = `^${escaped.replace(/\*/g, ".*").replace(/\?/g, ".")}$`;
  return new RegExp(regexSource);
}

/** Check whether `href` matches a glob (`*`, `?`) or plain substring URL pattern. */
export function matchesUrlPattern(href: string, pattern: string): boolean {
  const regex = urlPatternToRegExp(pattern);
  return regex ? regex.test(href) : href.includes(pattern);
}

/** Build a browser JS predicate expression checking a CSS selector's state. */
export function buildSelectorPredicate(selector: string, state: SelectorWaitState): string {
  const serializedSelector = JSON.stringify(selector);
  if (state === "attached") {
    return `document.querySelector(${serializedSelector}) !== null`;
  }
  if (state === "detached") {
    return `document.querySelector(${serializedSelector}) === null`;
  }

  const isVisibleFn =
    `(el) => { ` +
    `if (!el || !el.isConnected) return false; ` +
    `const style = window.getComputedStyle(el); ` +
    `if (!style) return false; ` +
    `if (style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse") return false; ` +
    `if (parseFloat(style.opacity) === 0) return false; ` +
    `const rect = el.getBoundingClientRect(); ` +
    `return rect.width > 0 && rect.height > 0; ` +
    `}`;

  if (state === "visible") {
    return `(() => { const isVisible = ${isVisibleFn}; return Array.from(document.querySelectorAll(${serializedSelector})).some(isVisible); })()`;
  }

  // state === "hidden": either detached or no matched element is visible.
  return `(() => { const isVisible = ${isVisibleFn}; const els = Array.from(document.querySelectorAll(${serializedSelector})); return els.length === 0 || !els.some(isVisible); })()`;
}

/** Build a browser JS predicate expression checking visible page text. */
export function buildTextPredicate(text: string): string {
  return `Boolean(document.body && typeof document.body.innerText === "string" && document.body.innerText.includes(${JSON.stringify(text)}))`;
}

/** Build a browser JS predicate expression checking that visible page text no longer contains a substring. */
export function buildTextGonePredicate(text: string): string {
  return `!Boolean(document.body && typeof document.body.innerText === "string" && document.body.innerText.includes(${JSON.stringify(text)}))`;
}

/** Build a browser JS predicate expression checking `window.location.href`. */
export function buildUrlPredicate(pattern: string): string {
  const regex = urlPatternToRegExp(pattern);
  if (regex) {
    return `new RegExp(${JSON.stringify(regex.source)}).test(window.location.href)`;
  }
  return `window.location.href.includes(${JSON.stringify(pattern)})`;
}

/** Build a browser JS predicate expression checking `document.readyState`. */
export function buildLoadPredicate(load: "load" | "domcontentloaded"): string {
  if (load === "domcontentloaded") {
    return `document.readyState === "interactive" || document.readyState === "complete"`;
  }
  return `document.readyState === "complete"`;
}

/** Determine whether a positional target token is intended as a numeric millisecond delay. */
function isNumericTarget(token: string): boolean {
  return /^[+-]?\d+(\.\d+)?$/.test(token.trim());
}

/**
 * Parse and validate the six mutually exclusive wait modes.
 * Throws `CliUsageError` on zero modes, conflicting modes, or invalid flag values.
 */
export function resolveWaitMode(
  args: string[],
  options: Pick<WaitOptions, "state" | "text" | "url" | "load" | "fn">,
): WaitMode {
  if (args.length > 1) {
    throw new CliUsageError(
      `wait 命令最多接受一个位置参数，收到 ${args.length} 个：${args.join(" ")}`,
      WAIT_USAGE,
    );
  }

  const positional = args[0];
  const specifiedModes: string[] = [];
  if (positional !== undefined) {
    specifiedModes.push(isNumericTarget(positional) ? "<ms>" : "<selector>");
  }
  if (options.text !== undefined) specifiedModes.push("--text");
  if (options.url !== undefined) specifiedModes.push("--url");
  if (options.load !== undefined) specifiedModes.push("--load");
  if (options.fn !== undefined) specifiedModes.push("--fn");

  if (specifiedModes.length === 0) {
    throw new CliUsageError(
      "缺少等待条件：请指定 <selector>、<ms>、--text、--url、--load 或 --fn 之一",
      WAIT_USAGE,
    );
  }

  if (specifiedModes.length > 1) {
    throw new CliUsageError(
      `等待条件互斥，不能同时指定：${specifiedModes.join(", ")}`,
      WAIT_USAGE,
    );
  }

  if (options.state !== undefined) {
    if (positional === undefined || isNumericTarget(positional)) {
      throw new CliUsageError(
        "--state 仅能与 CSS 选择器位置参数配合使用",
        WAIT_USAGE,
      );
    }
    if (!VALID_SELECTOR_STATES.has(options.state)) {
      throw new CliUsageError(
        `无效的 --state 值：${JSON.stringify(options.state)}（支持 visible、hidden、attached、detached）`,
        WAIT_USAGE,
      );
    }
  }

  if (positional !== undefined) {
    if (isNumericTarget(positional)) {
      const ms = Number(positional.trim());
      if (!Number.isSafeInteger(ms) || ms < 0) {
        throw new CliUsageError(
          `等待毫秒数必须是非负整数，收到 ${JSON.stringify(positional)}`,
          WAIT_USAGE,
        );
      }
      if (ms > MAX_TIMEOUT_MS) {
        throw new CliUsageError(
          `等待毫秒数不能超过 ${MAX_TIMEOUT_MS}ms（~24.8 天），收到 ${ms}`,
          WAIT_USAGE,
        );
      }
      return { kind: "ms", ms };
    }

    if (positional.trim() === "") {
      throw new CliUsageError("CSS 选择器不能为空", WAIT_USAGE);
    }

    return {
      kind: "selector",
      selector: positional,
      state: (options.state as SelectorWaitState | undefined) ?? "visible",
    };
  }

  if (options.text !== undefined) {
    if (options.text.length === 0) {
      throw new CliUsageError("--text 不能为空", WAIT_USAGE);
    }
    return { kind: "text", text: options.text };
  }

  if (options.url !== undefined) {
    if (options.url.length === 0) {
      throw new CliUsageError("--url 不能为空", WAIT_USAGE);
    }
    return { kind: "url", pattern: options.url };
  }

  if (options.load !== undefined) {
    if (!VALID_LOAD_STATES.has(options.load)) {
      throw new CliUsageError(
        `无效的 --load 值：${JSON.stringify(options.load)}（支持 load、domcontentloaded、networkidle）`,
        WAIT_USAGE,
      );
    }
    return { kind: "load", load: options.load as LoadWaitState };
  }

  const fn = options.fn ?? "";
  if (fn.trim() === "") {
    throw new CliUsageError("--fn 不能为空", WAIT_USAGE);
  }
  return { kind: "fn", fn };
}

function emitWaitSuccess(mode: WaitMode, elapsedMs: number, tabId: string | undefined, json: boolean): void {
  if (json) {
    const payload: Record<string, unknown> = {
      matched: true,
      mode: mode.kind,
      elapsedMs,
    };
    if (tabId !== undefined) payload.tab = tabId;
    if (mode.kind === "selector") {
      payload.selector = mode.selector;
      payload.state = mode.state;
    } else if (mode.kind === "ms") {
      payload.ms = mode.ms;
    } else if (mode.kind === "text") {
      payload.text = mode.text;
    } else if (mode.kind === "url") {
      payload.url = mode.pattern;
    } else if (mode.kind === "load") {
      payload.load = mode.load;
    } else if (mode.kind === "fn") {
      payload.fn = mode.fn;
    }
    console.log(JSON.stringify({ result: payload }, null, 2));
    return;
  }

  if (mode.kind === "selector") {
    console.log(`已就绪: selector ${JSON.stringify(mode.selector)} (${mode.state}) (${elapsedMs}ms)`);
  } else if (mode.kind === "ms") {
    console.log(`已等待 ${mode.ms}ms`);
  } else if (mode.kind === "text") {
    console.log(`已就绪: text ${JSON.stringify(mode.text)} (${elapsedMs}ms)`);
  } else if (mode.kind === "url") {
    console.log(`已就绪: url ${JSON.stringify(mode.pattern)} (${elapsedMs}ms)`);
  } else if (mode.kind === "load") {
    console.log(`已就绪: load ${JSON.stringify(mode.load)} (${elapsedMs}ms)`);
  } else {
    console.log(`已就绪: fn (${elapsedMs}ms)`);
  }
}

export async function waitCommand(
  args: string[],
  options: WaitOptions = {},
): Promise<void> {
  // Validate wait mode and timeout before ensuring the daemon so invalid
  // invocations never spawn a daemon or browser.
  const mode = resolveWaitMode(args, options);
  const timeoutMs = resolveWaitTimeout(options.timeoutMs);

  if (mode.kind === "ms") {
    const startedAt = Date.now();
    if (mode.ms > 0) {
      await new Promise(resolve => setTimeout(resolve, mode.ms));
    }
    const elapsedMs = Date.now() - startedAt;
    emitWaitSuccess(mode, elapsedMs, undefined, options.json === true);
    return;
  }

  if (!options.tabId) {
    throw new CliUsageError(
      "Missing --tab. Run 'bb-browser tab list' to see open tabs.",
    );
  }

  const send =
    options.send ??
    ((request: Request, sendOptions?: SendCommandOptions) =>
      sendCommand(request, { ...sendOptions, ensure: options.ensure }));
  const startedAt = Date.now();
  const deadline = startedAt + timeoutMs;
  const tabId = String(options.tabId);

  switch (mode.kind) {
    case "selector": {
      await waitForPredicate(
        buildSelectorPredicate(mode.selector, mode.state),
        timeoutMs,
        options.tabId,
        send,
        deadline,
        {
          retryTransientErrors: true,
          label: `selector ${JSON.stringify(mode.selector)} to be ${mode.state}`,
          errorPrefix: "wait failed",
        },
      );
      break;
    }

    case "text": {
      await waitForPredicate(
        buildTextPredicate(mode.text),
        timeoutMs,
        options.tabId,
        send,
        deadline,
        {
          retryTransientErrors: true,
          label: `text ${JSON.stringify(mode.text)}`,
          errorPrefix: "wait --text failed",
        },
      );
      break;
    }

    case "url": {
      await waitForPredicate(
        buildUrlPredicate(mode.pattern),
        timeoutMs,
        options.tabId,
        send,
        deadline,
        {
          retryTransientErrors: true,
          label: `URL matching ${JSON.stringify(mode.pattern)}`,
          errorPrefix: "wait --url failed",
        },
      );
      break;
    }

    case "load": {
      if (mode.load === "networkidle") {
        await waitForNetworkIdle({
          tabId: options.tabId,
          timeoutMs,
          send,
          deadline,
          retryTransientErrors: true,
        });
      } else {
        await waitForPredicate(
          buildLoadPredicate(mode.load),
          timeoutMs,
          options.tabId,
          send,
          deadline,
          {
            retryTransientErrors: true,
            label: `load state ${JSON.stringify(mode.load)}`,
            errorPrefix: "wait --load failed",
          },
        );
      }
      break;
    }

    case "fn": {
      await waitForPredicate(
        mode.fn,
        timeoutMs,
        options.tabId,
        send,
        deadline,
        {
          retryTransientErrors: true,
          label: mode.fn,
          errorPrefix: "wait --fn failed",
        },
      );
      break;
    }
  }

  const elapsedMs = Date.now() - startedAt;
  emitWaitSuccess(mode, elapsedMs, tabId, options.json === true);
}
