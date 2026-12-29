/**
 * Client — routes all commands through the daemon HTTP API
 */

import type { BatchRequest, BatchResponse, Request, Response } from "@bb-browser/shared";
import { applyJq } from "./jq.js";
import {
  clearDaemonCache,
  daemonBatch,
  daemonCommand,
  ensureDaemon,
  isRecoverableWarmDispatchError,
  resolveWarmDaemonInfo,
  warnIfProtocolMismatch,
  type EnsureDaemonOptions,
} from "./daemon-manager.js";

let jqExpression: string | undefined;
let defaultSession: string | undefined;

export function setJqExpression(expression?: string): void {
  jqExpression = expression;
}

export function setDefaultSession(session?: string): void {
  defaultSession = session;
}

export function getDefaultSession(): string | undefined {
  return defaultSession;
}

function printJqResults(response: Response): never {
  const target = response.result ?? response;
  const results = applyJq(target, jqExpression || ".");
  for (const result of results) {
    console.log(typeof result === "string" ? result : JSON.stringify(result));
  }
  process.exit(0);
}

export function handleJqResponse(response: Response): void {
  if (jqExpression) {
    printJqResults(response);
  }
}

export interface SendCommandOptions {
  /** Transport timeout override in ms (eval --timeout, #183). */
  timeoutMs?: number;
  /**
   * Readiness/recovery function. Defaults to {@link ensureDaemon}. Test seams
   * inject a fake so a connection-failure recovery never spawns a real daemon.
   */
  ensure?: (options?: EnsureDaemonOptions) => Promise<void>;
}

/**
 * Dispatch a request with optimistic warm-daemon reuse (#293).
 *
 * The common warm path does no network preflight: a version-matched live
 * record in daemon.json is enough to POST directly. Cold/stale/explicit-CDP
 * cases run the full `ensureDaemon()` path first. A connection-stage failure
 * or HTTP 401 (request never reached the command handler) triggers exactly one
 * cache-clear + forced full readiness recovery and the same request is
 * retried once. Timeouts, 4xx/5xx other than 401, ambiguous socket resets and
 * application error envelopes are never retried.
 */
async function dispatchWithRecovery<T>(
  send: () => Promise<T>,
  options: SendCommandOptions,
): Promise<T> {
  const ensureFn = options.ensure ?? ensureDaemon;

  const warmInfo = await resolveWarmDaemonInfo();
  if (!warmInfo) {
    await ensureFn();
  } else {
    // Protocol mismatch is warning-only and deduplicated per process.
    warnIfProtocolMismatch({
      running: true,
      protocolVersion: warmInfo.protocolVersion,
    });
  }

  try {
    return await send();
  } catch (error) {
    if (!isRecoverableWarmDispatchError(error)) {
      throw error;
    }

    // One recovery attempt only. The forced full check handles a PID that is
    // alive but whose HTTP server is gone; clearDaemonCache drops the stale
    // in-memory record so ensureDaemon re-reads daemon.json.
    clearDaemonCache();
    await ensureFn({ forceFullHealthCheck: true });
    return await send();
  }
}

export async function sendCommand(
  request: Request,
  options: SendCommandOptions = {},
): Promise<Response> {
  const payload =
    request.session === undefined && defaultSession !== undefined
      ? { ...request, session: defaultSession }
      : request;
  return dispatchWithRecovery(
    () => daemonCommand(payload, options.timeoutMs),
    options,
  );
}

export async function sendBatch(
  request: BatchRequest,
  options: SendCommandOptions = {},
): Promise<BatchResponse> {
  const payload: BatchRequest =
    defaultSession !== undefined
      ? {
          ...request,
          commands: request.commands.map((cmd) =>
            cmd.session === undefined ? { ...cmd, session: defaultSession } : cmd,
          ),
        }
      : request;
  return dispatchWithRecovery(
    () => daemonBatch(payload, options.timeoutMs),
    options,
  );
}
