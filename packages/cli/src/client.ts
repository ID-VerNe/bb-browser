/**
 * Client — routes all commands through the daemon HTTP API
 */

import type { BatchRequest, BatchResponse, Request, Response } from "@bb-browser/shared";
import { applyJq } from "./jq.js";
import { daemonBatch, daemonCommand, ensureDaemon } from "./daemon-manager.js";

let jqExpression: string | undefined;

export function setJqExpression(expression?: string): void {
  jqExpression = expression;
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
  return daemonCommand(request, options.timeoutMs);
}

export async function sendBatch(
  request: BatchRequest,
  options: SendCommandOptions = {},
): Promise<BatchResponse> {
  await ensureDaemon();
  return daemonBatch(request, options.timeoutMs);
}
