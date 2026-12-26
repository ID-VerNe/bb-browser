/**
 * Client — routes all commands through the daemon HTTP API
 */

import type { Request, Response } from "@bb-browser/shared";
import { applyJq } from "./jq.js";
import { daemonCommand, ensureDaemon } from "./daemon-manager.js";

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
}

export async function sendCommand(
  request: Request,
  options: SendCommandOptions = {},
): Promise<Response> {
  await ensureDaemon();
  const payload =
    request.session === undefined && defaultSession !== undefined
      ? { ...request, session: defaultSession }
      : request;
  return daemonCommand(payload, options.timeoutMs);
}
