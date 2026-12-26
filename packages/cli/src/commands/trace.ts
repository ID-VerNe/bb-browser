/**
 * trace 命令 - 录制操作 + 网络请求的统一时间线
 */

import path from "node:path";
import type { Request, Response, TraceEntry } from "@bb-browser/shared";
import { sendCommand } from "../client.js";
import { emitJsonResponse } from "../json-output.js";
import { unwrapCommandResponse } from "../cli-errors.js";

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

export async function traceCommand(
  subCommand: 'start' | 'stop' | 'status' | 'events' | 'body' | 'export',
  options: TraceOptions = {}
): Promise<void> {
  const request: Record<string, unknown> = {
    method: "trace",
    action: subCommand,
    tabId: options.tabId,
  };

  if (subCommand === "start") {
    if (options.screenshots) request.screenshots = true;
    if (options.snapshots) request.snapshots = true;
  }

  if ((subCommand === "stop" || subCommand === "export") && options.path) {
    request.path = path.resolve(process.cwd(), options.path);
  }

  // events-specific params
  if (subCommand === 'events') {
    if (options.since !== undefined) request.since = Number(options.since);
    if (options.type) request.traceType = options.type;
    if (options.filter) request.filter = options.filter;
    if (options.limit) request.limit = Number(options.limit);
    if (options.excludeStatic) request.excludeStatic = true;
  }

  // body-specific params
  if (subCommand === 'body') {
    request.requestId = options.requestId;
  }

  const send = options.send ?? sendCommand;
  const response = await send(request as unknown as Request);
  const data = unwrapCommandResponse(response, "Trace command failed");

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
        console.error("No body data returned");
        break;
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
