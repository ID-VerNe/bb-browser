/**
 * trace 命令 - 录制操作 + 网络请求的统一时间线
 */

import path from "node:path";
import type { Request, Response, TraceEntry } from "@bb-browser/shared";
import { sendCommand } from "../client.js";
import { emitJsonResponse } from "../json-output.js";
import { CliCommandError, CliUsageError, unwrapCommandResponse } from "../cli-errors.js";
import type { ParsedArgs } from "../parse-args.js";
import {
  createParsedArgs,
  parseSinceValue,
  resolveTabId,
  type RequestBuildDefaults,
} from "../request-builder-utils.js";

export type TraceSubCommand = "start" | "stop" | "status" | "events" | "body" | "export";

const VALID_TRACE_SUBCOMMANDS = new Set<TraceSubCommand>([
  "start",
  "stop",
  "status",
  "events",
  "body",
  "export",
]);

export interface TraceOptions {
  json?: boolean;
  tabId?: string | number;
  since?: number | string;
  type?: string;
  filter?: string;
  limit?: number;
  requestId?: string;
  excludeStatic?: boolean;
  path?: string;
  screenshots?: boolean;
  snapshots?: boolean;
  /** Test seam — production uses the real daemon client. */
  send?: (request: Request) => Promise<Response>;
}

/** Pure request builder for `trace <start|stop|export|status|events|body>`. */
export function buildTraceRequest(
  parsed: ParsedArgs,
  defaults: RequestBuildDefaults = {},
): Request {
  const subCommand = parsed.args[0] as TraceSubCommand | undefined;
  if (!subCommand || !VALID_TRACE_SUBCOMMANDS.has(subCommand)) {
    throw new CliUsageError(
      "用法：bb-browser trace <start|stop|export|status|events|body> [path|requestId] [--tab <tabId>]",
    );
  }

  const tabId = resolveTabId(parsed, defaults);
  const request: Request = {
    method: "trace",
    action: subCommand,
    ...(tabId !== undefined ? { tabId } : {}),
  };

  if (subCommand === "start") {
    if (parsed.flags.screenshots) request.screenshots = true;
    if (parsed.flags.snapshots) request.snapshots = true;
  }

  if (subCommand === "stop" || subCommand === "export") {
    const outputPath = parsed.args[1];
    if (outputPath) {
      request.path = path.resolve(process.cwd(), outputPath);
    }
  }

  if (subCommand === "events") {
    const since = parseSinceValue(parsed.flags.since);
    if (since !== undefined) request.since = since;
    if (parsed.flags.type) request.traceType = parsed.flags.type;
    if (parsed.flags.filter) request.filter = parsed.flags.filter;
    const hasLimit =
      parsed.flags.limit !== undefined || parsed.rawValues?.limit !== undefined;
    if (hasLimit) {
      const limitInput =
        parsed.rawValues?.limit !== undefined ? parsed.rawValues.limit : parsed.flags.limit;
      if (typeof limitInput === "string") {
        const trimmed = limitInput.trim();
        if (!/^[1-9]\d*$/.test(trimmed)) {
          throw new CliUsageError(
            `Invalid --limit ${JSON.stringify(limitInput)}: expected a positive integer`,
          );
        }
        request.limit = Number(trimmed);
      } else if (typeof limitInput === "number" && Number.isInteger(limitInput) && limitInput > 0) {
        request.limit = limitInput;
      } else {
        throw new CliUsageError(
          `Invalid --limit ${String(limitInput)}: expected a positive integer`,
        );
      }
    }
    if (parsed.flags.excludeStatic) request.excludeStatic = true;
  }

  if (subCommand === "body") {
    const requestId = parsed.flags["request-id"] || parsed.args[1];
    if (requestId) request.requestId = requestId;
  }

  return request;
}

export async function traceCommand(
  subCommand: TraceSubCommand,
  options: TraceOptions = {}
): Promise<void> {
  const positionalArg =
    subCommand === "stop" || subCommand === "export"
      ? options.path
      : subCommand === "body"
        ? options.requestId
        : undefined;
  const args = positionalArg !== undefined ? [subCommand, positionalArg] : [subCommand];
  const request = buildTraceRequest(
    createParsedArgs("trace", args, {
      since: options.since !== undefined ? String(options.since) : undefined,
      type: options.type,
      filter: options.filter,
      limit: options.limit,
      "request-id": options.requestId,
      excludeStatic: options.excludeStatic,
      screenshots: options.screenshots,
      snapshots: options.snapshots,
    }),
    { defaultTabId: options.tabId },
  );

  const send = options.send ?? sendCommand;
  const response = await send(request);
  const data = unwrapCommandResponse(response, "Trace command failed", { json: options.json });

  if (options.json) {
    emitJsonResponse(response);
    return;
  }

  switch (subCommand) {
    case "start": {
      const status = data?.traceStatus;
      console.log("Trace started");
      if (status?.tracedTabs?.length) {
        console.log(`Tracing tabs: ${status.tracedTabs.join(', ')}`);
      }
      if (status?.screenshots || status?.snapshots) {
        const extras = [
          status.screenshots ? "screenshots" : null,
          status.snapshots ? "snapshots" : null,
        ].filter(Boolean);
        console.log(`Capture options: ${extras.join(", ")}`);
      }
      console.log("\nOperate the browser, then run 'bb-browser trace events' to see the timeline.");
      break;
    }

    case "stop": {
      const status = data?.traceStatus;
      console.log(`Trace stopped (${status?.eventCount ?? 0} events recorded)`);
      const exported = data?.traceExportPath ?? status?.exportPath;
      if (exported) {
        console.log(`Exported trace bundle to: ${exported}`);
      }
      console.log("Data preserved — use 'trace events' to query, 'trace start' to begin a new session.");
      break;
    }

    case "export": {
      const exported = data?.traceExportPath ?? data?.traceStatus?.exportPath;
      console.log(`Exported trace bundle to: ${exported ?? "(unknown)"}`);
      break;
    }

    case "status": {
      const status = data?.traceStatus;
      if (status?.recording) {
        console.log(`Recording (${status.eventCount} events)`);
        if (status.tracedTabs?.length) {
          console.log(`Tabs: ${status.tracedTabs.join(', ')}`);
        }
      } else if (status?.eventCount) {
        console.log(`Stopped (${status.eventCount} events in buffer)`);
      } else {
        console.log("No active trace session");
      }
      break;
    }

    case "events": {
      const events = (data?.traceEvents || []) as TraceEntry[];
      const cursor = (data as Record<string, unknown>)?.cursor;

      if (events.length === 0) {
        console.log("No events");
        break;
      }

      // Print timeline
      for (const e of events) {
        const tabStr = `[${e.tab}]`;
        switch (e.type) {
          case 'action': {
            const src = e.source === 'human' ? ' (human)' : '';
            const ref = e.ref !== undefined ? ` ref=${e.ref}` : '';
            const val = e.value ? ` "${e.value}"` : '';
            const key = e.key ? ` ${e.key}` : '';
            const info = e.text ? ` "${e.text}"` : '';
            const role = e.role ? ` [${e.role}]` : '';
            const shot = e.screenshot ? ` screenshot=${e.screenshot}` : '';
            const snap = e.snapshot ? ` snapshot=${e.snapshot}` : '';
            console.log(`  ${e.seq}  ${tabStr}  action${src}    ${e.action}${ref}${role}${info}${val}${key}${shot}${snap}`);
            break;
          }
          case 'request': {
            const trigger = e.triggerSeq ? `  trigger:${e.triggerSeq}` : '';
            const body = e.body ? ` (body: ${e.body.length}B)` : '';
            console.log(`  ${e.seq}  ${tabStr}  request      ${e.method} ${e.url}${body}${trigger}`);
            break;
          }
          case 'response': {
            const size = e.bodySize ? ` ${e.bodySize}B` : '';
            const mime = e.mimeType ? ` ${e.mimeType}` : '';
            console.log(`  ${e.seq}  ${tabStr}  response     ${e.requestId} → ${e.status}${mime}${size}`);
            break;
          }
          case 'navigation': {
            const from = e.from ? ` (from: ${e.from})` : '';
            console.log(`  ${e.seq}  ${tabStr}  navigation   ${e.url}${from}`);
            break;
          }
          case 'console': {
            console.log(`  ${e.seq}  ${tabStr}  console      [${e.level}] ${e.text}`);
            break;
          }
          case 'error': {
            console.log(`  ${e.seq}  ${tabStr}  error        ${e.message}`);
            break;
          }
        }
      }

      console.log(`\n${events.length} events, cursor: ${cursor}`);
      break;
    }

    case "body": {
      const body = data?.traceBody;
      if (!body) {
        throw new CliCommandError("No body data returned");
      }
      if (body.requestBody) {
        console.log("=== Request Body ===");
        console.log(body.requestBody);
        console.log("");
      }
      if (body.body) {
        if (body.requestBody) {
          console.log("=== Response Body ===");
        }
        if (body.base64Encoded) {
          console.log(`[base64 encoded, ${body.body.length} chars]`);
        } else {
          console.log(body.body);
        }
      }
      break;
    }
  }
}
