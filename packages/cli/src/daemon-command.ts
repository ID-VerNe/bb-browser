/**
 * Shared execution helper and base option interfaces for single-request
 * daemon-backed CLI commands.
 */

import type { Request, Response, ResponseData } from "@bb-browser/shared";
import { sendCommand, type SendCommandOptions } from "./client.js";
import { unwrapCommandResponse } from "./cli-errors.js";
import type { EnsureDaemonOptions } from "./daemon-manager.js";
import type { Locale } from "./i18n.js";
import { emitJsonResponse } from "./json-output.js";
import { resolveWaitTimeout, waitForCommandReadiness } from "./wait-for.js";

export type DaemonEnsureFn = (options?: EnsureDaemonOptions) => Promise<void>;

export interface DaemonSendSeam {
  json?: boolean;
  tabId?: string | number;
  /** Test seam — production uses the real daemon client. */
  send?: (request: Request) => Promise<Response>;
}

export interface ReadinessWaitOptions {
  /** Boolean JS expression polled for page readiness. */
  waitFor?: string;
  /** Wait until the tab has no in-flight network requests for a short window. */
  waitNetworkIdle?: boolean;
  /** Shared timeout budget for the wait flags (default 5000ms). */
  timeoutMs?: number;
}

export interface DaemonCommandOptions extends DaemonSendSeam {
  /** Test seam — threaded into sendCommand() for cold-start/recovery injection. */
  ensure?: DaemonEnsureFn;
}

export interface TimedDaemonCommandOptions extends DaemonSendSeam {
  /** Test seam — production uses the real daemon client with transport options. */
  send?: (request: Request, options?: SendCommandOptions) => Promise<Response>;
  /** Test seam — threaded into sendCommand() for cold-start/recovery injection. */
  ensure?: DaemonEnsureFn;
}

export interface DaemonReadinessHook {
  /** Whether to wait before sending the daemon request or after unwrapping the response. */
  phase: "before" | "after";
  /** Optional resolver for the tabId passed to `waitForCommandReadiness`. */
  resolveTabId?: (result: ResponseData) => string | number | undefined;
  /** Optional error wrapper invoked when `waitForCommandReadiness` throws. */
  onWaitError?: (
    error: unknown,
    result: ResponseData,
    tabId: string | number | undefined,
  ) => never;
}

export interface ExecuteDaemonCommandOptions {
  fallbackError: string;
  transportOptions?: SendCommandOptions;
  /**
   * When set, automatically emits JSON via `emitJsonResponse` if `commandOptions.json`
   * is true (`"pretty"` -> `pretty: true`, `"compact"` -> `pretty: false`).
   * When `readiness.phase === "after"`, JSON emission runs only after the wait succeeds.
   */
  jsonMode?: "pretty" | "compact";
  /** Optional pre-resolved sender (e.g. shared with readiness polling). */
  send?: (request: Request, sendOptions?: SendCommandOptions) => Promise<Response>;
  /** Optional locale forwarded to `unwrapCommandResponse`. */
  locale?: Locale;
  /** Optional pre- or post-command readiness wait hook. */
  readiness?: DaemonReadinessHook;
}

export interface ExecuteDaemonCommandResult {
  response: Response;
  result: ResponseData;
  /** True when `jsonMode` emitted the JSON response and the caller can return. */
  handledJson: boolean;
}

/**
 * Resolve the transport function for a command module without invoking
 * `ensureDaemon()` redundantly in production (`sendCommand` handles warm-path
 * reuse and single cold-start/recovery ensure internally).
 */
export function resolveDaemonSender(
  options: DaemonCommandOptions | TimedDaemonCommandOptions = {},
): (request: Request, sendOptions?: SendCommandOptions) => Promise<Response> {
  if (options.send) {
    return options.send;
  }
  if (options.ensure) {
    return (request: Request, sendOptions?: SendCommandOptions) =>
      sendCommand(request, { ...sendOptions, ensure: options.ensure });
  }
  return sendCommand;
}

/**
 * Invoke an injected `ensure` seam before pre-request work (e.g. readiness
 * polling or custom active-tab transport). Production calls are a no-op here
 * because `sendCommand` ensures the daemon once on demand.
 */
export async function ensureDaemonReady(
  options: { ensure?: DaemonEnsureFn } = {},
): Promise<void> {
  if (options.ensure) {
    await options.ensure();
  }
}

/**
 * Dispatch a single daemon request, unwrap errors and deliver warnings via
 * `unwrapCommandResponse`, run optional pre/post readiness waits, and
 * optionally emit `--json` output via `emitJsonResponse`.
 */
export async function executeDaemonCommand(
  request: Request,
  commandOptions: (DaemonCommandOptions | TimedDaemonCommandOptions) & ReadinessWaitOptions = {},
  execOptions: ExecuteDaemonCommandOptions,
): Promise<ExecuteDaemonCommandResult> {
  const readiness = execOptions.readiness;
  const timeoutMs = readiness ? resolveWaitTimeout(commandOptions.timeoutMs) : undefined;
  const hasWait = Boolean(commandOptions.waitFor || commandOptions.waitNetworkIdle);
  const send = execOptions.send ?? resolveDaemonSender(commandOptions);

  if (readiness?.phase === "before" && hasWait) {
    await waitForCommandReadiness({
      tabId: commandOptions.tabId,
      timeoutMs: timeoutMs!,
      send,
      waitFor: commandOptions.waitFor,
      waitNetworkIdle: commandOptions.waitNetworkIdle,
      retryTransientErrors: true,
      json: commandOptions.json,
    });
  }

  const response = execOptions.transportOptions
    ? await send(request, execOptions.transportOptions)
    : await send(request);
  const result = unwrapCommandResponse(response, execOptions.fallbackError, {
    json: commandOptions.json,
    ...(execOptions.locale !== undefined ? { locale: execOptions.locale } : {}),
  });

  if (readiness?.phase === "after" && hasWait) {
    const waitTabId = readiness.resolveTabId
      ? readiness.resolveTabId(result)
      : (result.tab ?? commandOptions.tabId);
    try {
      await waitForCommandReadiness({
        tabId: waitTabId,
        timeoutMs: timeoutMs!,
        send,
        waitFor: commandOptions.waitFor,
        waitNetworkIdle: commandOptions.waitNetworkIdle,
        retryTransientErrors: true,
        json: commandOptions.json,
      });
    } catch (waitError) {
      if (readiness.onWaitError) {
        readiness.onWaitError(waitError, result, waitTabId);
      }
      throw waitError;
    }
  }

  if (execOptions.jsonMode && commandOptions.json) {
    emitJsonResponse(response, { pretty: execOptions.jsonMode === "pretty" });
    return { response, result, handledJson: true };
  }

  return { response, result, handledJson: false };
}
