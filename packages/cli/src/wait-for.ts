/**
 * CLI-side polling waits shared by commands that accept `--wait-for` and/or
 * `--wait-network-idle`.
 *
 * Both waits are orchestration over existing daemon commands (`eval` and
 * `network`) — no extra protocol methods are needed.
 */

import { MAX_TIMEOUT_MS, type NetworkRequestInfo, type Request, type Response } from "@bb-browser/shared";
import { printWarningMessage } from "./result-warning.js";

const POLL_INTERVAL_MS = 100;
const NETWORK_IDLE_MS = 500;
const MAX_LISTED_REQUESTS = 500;
export const DEFAULT_WAIT_TIMEOUT_MS = 5000;

export type CommandSender = (request: Request) => Promise<Response>;

/**
 * CDP evaluates against the execution context that existed when the command
 * started. A full-document navigation can destroy that context while a poll is
 * in flight; these errors are transient and should be retried until the caller's
 * deadline, unlike a real exception in the user's predicate.
 */
const TRANSIENT_NAVIGATION_ERROR_PATTERNS = [
  /execution context was destroyed/i,
  /cannot find context with specified id/i,
  /execution context is destroyed/i,
];

export function isTransientNavigationError(message: unknown): boolean {
  return typeof message === "string" &&
    TRANSIENT_NAVIGATION_ERROR_PATTERNS.some(pattern => pattern.test(message));
}

/** Validate and resolve the shared `--timeout` budget for wait flags. */
export function resolveWaitTimeout(timeoutMs?: number): number {
  const resolved = timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS;
  if (!Number.isFinite(resolved) || resolved <= 0) {
    throw new Error(`--timeout must be a positive number of milliseconds, got ${timeoutMs}`);
  }
  if (resolved > MAX_TIMEOUT_MS) {
    throw new Error(
      `--timeout must be at most ${MAX_TIMEOUT_MS}ms (~24.8 days), got ${resolved}; ` +
      "larger delays overflow setTimeout and fire immediately",
    );
  }
  return resolved;
}

/**
 * Poll a page predicate through the existing `eval` command.
 *
 * React-Select's Enter handler bails out when `focusedOption` is still unset,
 * which is the normal state immediately after filling a query into an async
 * combobox. No protocol change is needed: `eval` already runs with
 * awaitPromise enabled on the daemon side, so the expression may be async.
 */
export interface PredicateWaitOptions {
  /** Retry CDP context-destroyed errors caused by an in-flight navigation. */
  retryTransientErrors?: boolean;
  /** Human-readable condition description for timeout messages (defaults to the expression). */
  label?: string;
  /** Prefix for non-transient eval failures (defaults to `--wait-for failed`). */
  errorPrefix?: string;
  /** Suppress stderr warnings when running in JSON mode. */
  json?: boolean;
  /** Shared set to avoid printing duplicate warnings across repeated polls. */
  seenWarnings?: Set<string>;
}

export async function waitForPredicate(
  expression: string,
  timeoutMs: number,
  tabId: string | number | undefined,
  send: CommandSender,
  deadline: number = Date.now() + timeoutMs,
  options: PredicateWaitOptions = {},
): Promise<void> {
  // Wrap in an async IIFE so a promise expression is awaited rather than
  // coerced to a truthy Promise object.
  const script = `(async () => !!(await (${expression})))()`;
  const label = options.label ?? expression;
  const errorPrefix = options.errorPrefix ?? "--wait-for failed";
  const seenWarnings = options.seenWarnings ?? new Set<string>();
  const timeoutError = () => new Error(`Timed out after ${timeoutMs}ms waiting for: ${label}`);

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

    if (response.error) {
      const message = response.error.message;
      if (options.retryTransientErrors && isTransientNavigationError(message)) {
        if (Date.now() >= deadline) throw timeoutError();
        await new Promise(resolve =>
          setTimeout(resolve, Math.min(POLL_INTERVAL_MS, Math.max(0, deadline - Date.now()))),
        );
        continue;
      }
      throw new Error(`${errorPrefix}: ${message}`);
    }
    const pollWarning = response.result?.warning;
    if (typeof pollWarning === "string" && pollWarning.trim().length > 0 && !seenWarnings.has(pollWarning)) {
      seenWarnings.add(pollWarning);
      printWarningMessage(pollWarning, { json: options.json });
    }
    if (response.result?.result === true) {
      // The predicate may have resolved at the very edge of the budget; do not
      // continue after the caller's wall-clock allowance has expired.
      if (Date.now() >= deadline) throw timeoutError();
      return;
    }
    if (Date.now() >= deadline) throw timeoutError();
    await new Promise(resolve => setTimeout(resolve, Math.min(POLL_INTERVAL_MS, Math.max(0, deadline - Date.now()))));
  }
}

export interface NetworkIdleWaitOptions {
  tabId?: string | number;
  timeoutMs: number;
  send: CommandSender;
  /** Shared wall-clock deadline when another wait already consumed budget. */
  deadline?: number;
  /** How long the in-flight count must stay at zero (default 500ms). */
  idleMs?: number;
  pollMs?: number;
  /** Retry transient context/navigation errors until the deadline. */
  retryTransientErrors?: boolean;
  /** Suppress stderr warnings when running in JSON mode. */
  json?: boolean;
  /** Shared set to avoid printing duplicate warnings across repeated polls. */
  seenWarnings?: Set<string>;
}

export interface CommandReadinessOptions {
  tabId?: string | number;
  timeoutMs: number;
  send: CommandSender;
  waitFor?: string;
  waitNetworkIdle?: boolean;
  /** Shared wall-clock deadline when another wait already consumed budget. */
  deadline?: number;
  /** Retry context-destroyed errors after click/open-triggered navigation. */
  retryTransientErrors?: boolean;
  /** Suppress stderr warnings when running in JSON mode. */
  json?: boolean;
}

/**
 * Fallback in-flight check for daemons that predate `pendingRequests`.
 *
 * CDP reuses a requestId across redirects and emits one request entry per hop,
 * so the ring buffer can hold both an obsolete hop and the current one. Only
 * the latest entry per requestId reflects the live state (same map semantics
 * as TabState.networkByRequestId) — counting every entry would leave a stale
 * hop without a status and make the idle wait time out forever.
 */
export function countInFlightRequests(requests: readonly NetworkRequestInfo[]): number {
  const latest = new Map<string, NetworkRequestInfo>();
  for (const request of requests) latest.set(request.requestId, request);

  let count = 0;
  for (const request of latest.values()) {
    if (
      request.status === undefined &&
      !request.failed &&
      request.type !== "WebSocket" &&
      request.type !== "EventSource" &&
      request.type !== "Media"
    ) {
      count += 1;
    }
  }
  return count;
}

/**
 * Wait until the tab has had zero in-flight network requests for `idleMs`.
 *
 * Polling `network requests` keeps this free of protocol changes. New daemons
 * answer with a scalar `pendingRequests` count, so the poll asks for only one
 * request entry; older daemons fall back to fetching the full list once.
 */
export async function waitForNetworkIdle(options: NetworkIdleWaitOptions): Promise<void> {
  const { tabId, timeoutMs, send, retryTransientErrors = false } = options;
  const deadline = options.deadline ?? Date.now() + timeoutMs;
  const idleMs = options.idleMs ?? NETWORK_IDLE_MS;
  const pollMs = options.pollMs ?? POLL_INTERVAL_MS;
  const timeoutError = () => new Error(`Timed out after ${timeoutMs}ms waiting for network idle`);
  const seenWarnings = options.seenWarnings ?? new Set<string>();

  let quietSince: number | null = null;
  let legacyList = false;

  for (;;) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw timeoutError();

    const request = send({
      method: "network",
      action: "requests",
      tabId,
      limit: legacyList ? MAX_LISTED_REQUESTS : 1,
    });
    request.catch(() => {});
    let timer: ReturnType<typeof setTimeout> | undefined;
    const response = await Promise.race([
      request,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(timeoutError()), remaining);
      }),
    ]).finally(() => clearTimeout(timer));

    if (response.error) {
      const message = response.error.message;
      if (retryTransientErrors && isTransientNavigationError(message)) {
        if (Date.now() >= deadline) throw timeoutError();
        await new Promise(resolve =>
          setTimeout(resolve, Math.min(pollMs, Math.max(0, deadline - Date.now()))),
        );
        continue;
      }
      throw new Error(`--wait-network-idle failed: ${message}`);
    }

    const result = response.result;
    const pollWarning = result?.warning;
    if (typeof pollWarning === "string" && pollWarning.trim().length > 0 && !seenWarnings.has(pollWarning)) {
      seenWarnings.add(pollWarning);
      printWarningMessage(pollWarning, { json: options.json });
    }
    let pending: number;
    if (typeof result?.pendingRequests === "number") {
      pending = result.pendingRequests;
    } else if (!legacyList) {
      // Daemon from before pendingRequests was reported: retry with full list.
      legacyList = true;
      continue;
    } else {
      pending = countInFlightRequests(result?.networkRequests ?? []);
    }

    const now = Date.now();
    if (pending === 0) {
      if (quietSince === null) quietSince = now;
      if (now - quietSince >= idleMs) {
        if (now >= deadline) throw timeoutError();
        return;
      }
    } else {
      quietSince = null;
    }
    if (Date.now() >= deadline) throw timeoutError();
    await new Promise(resolve => setTimeout(resolve, Math.min(pollMs, Math.max(0, deadline - Date.now()))));
  }
}

/**
 * Run the shared CLI readiness sequence: predicate first, then network idle.
 * Both waits share one deadline so a long predicate does not grant a second
 * full timeout to network-idle polling.
 */
export async function waitForCommandReadiness(
  options: CommandReadinessOptions,
): Promise<void> {
  const deadline = options.deadline ?? Date.now() + options.timeoutMs;
  const retryTransientErrors = options.retryTransientErrors === true;
  const seenWarnings = new Set<string>();

  if (options.waitFor) {
    await waitForPredicate(
      options.waitFor,
      options.timeoutMs,
      options.tabId,
      options.send,
      deadline,
      { retryTransientErrors, json: options.json, seenWarnings },
    );
  }

  if (options.waitNetworkIdle) {
    await waitForNetworkIdle({
      tabId: options.tabId,
      timeoutMs: options.timeoutMs,
      send: options.send,
      deadline,
      retryTransientErrors,
      json: options.json,
      seenWarnings,
    });
  }
}
