import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import type { Request, Response } from "@bb-browser/shared";
import { parseArgs } from "../parse-args.js";
import { networkCommand, parseHeaderFlags } from "../commands/network.js";
import { downloadCommand } from "../commands/download.js";
import { traceCommand } from "../commands/trace.js";
import { recordCommand } from "../commands/record.js";

describe("parseArgs new flags", () => {
  it("collects repeatable --header values and parses --resource-type, --screenshots, --snapshots, --cursor", () => {
    const parsed = parseArgs([
      "node",
      "bb-browser",
      "network",
      "route",
      "*/api/*",
      "--header",
      "X-One: 1",
      "--header=X-Two: 2",
      "--resource-type",
      "fetch",
      "--screenshots",
      "--snapshots",
      "--cursor",
    ]);
    assert.equal(parsed.command, "network");
    assert.deepEqual(parsed.args, ["route", "*/api/*"]);
    assert.deepEqual(parsed.flags.headers, ["X-One: 1", "X-Two: 2"]);
    assert.equal(parsed.flags.resourceType, "fetch");
    assert.equal(parsed.flags.screenshots, true);
    assert.equal(parsed.flags.snapshots, true);
    assert.equal(parsed.flags.cursor, true);
  });
});

describe("networkCommand extensions", () => {
  it("rejects malformed --header values before calling daemon", async () => {
    let called = false;
    await assert.rejects(
      networkCommand("route", "*/api/*", {
        headers: ["MissingColon"],
        send: async () => {
          called = true;
          return { result: { routeCount: 1 } };
        },
      }),
      /Invalid --header/,
    );
    assert.equal(called, false);
    assert.deepEqual(parseHeaderFlags(["X-A: 1", "X-B: hello:world"]), {
      "X-A": "1",
      "X-B": "hello:world",
    });
  });

  it("sends headers, resourceType, routes, and offline commands correctly", async () => {
    const sent: Request[] = [];
    const send = async (req: Request): Promise<Response> => {
      sent.push(req);
      if (req.action === "route") return { result: { routeCount: 1 } };
      if (req.action === "routes") {
        return {
          result: {
            routeCount: 1,
            networkRoutes: [
              { pattern: "*/api/*", action: "fulfill", status: 200, headers: { "X-A": "1" }, resourceType: "Fetch" },
            ],
          },
        };
      }
      if (req.action === "offline") return { result: { offline: req.offline } };
      return { result: {} };
    };

    await networkCommand("route", "*/api/*", {
      body: '{"ok":true}',
      headers: ["X-A: 1"],
      resourceType: "fetch",
      send,
    });
    assert.deepEqual(sent[0].routeOptions, {
      abort: undefined,
      body: '{"ok":true}',
      headers: { "X-A": "1" },
      resourceType: "fetch",
    });

    await networkCommand("routes", undefined, { send });
    assert.equal(sent[1].action, "routes");

    await networkCommand("offline", "on", { send });
    assert.equal(sent[2].action, "offline");
    assert.equal(sent[2].offline, true);

    await assert.rejects(
      networkCommand("offline", "maybe", { send }),
      /Invalid offline state/,
    );
  });
});

describe("downloadCommand extensions", () => {
  it("supports download list, download wait, and --timeout transport forwarding", async () => {
    const calls: Array<{ req: Request; opts?: { timeoutMs?: number } }> = [];
    const send = async (req: Request, opts?: { timeoutMs?: number }): Promise<Response> => {
      calls.push({ req, opts });
      if (req.action === "list") {
        return {
          result: {
            downloads: [
              {
                guid: "g1",
                url: "https://example.com/a.pdf",
                suggestedFilename: "a.pdf",
                state: "completed",
                receivedBytes: 100,
                totalBytes: 100,
                seq: 5,
                startedAt: 1,
              },
            ],
          },
        };
      }
      return {
        result: {
          downloadedFile: {
            path: req.path!,
            bytes: 100,
            suggestedFilename: "a.pdf",
            url: "https://example.com/a.pdf",
            guid: "g1",
          },
        },
      };
    };

    await downloadCommand("list", undefined, { since: "3", send, ensure: async () => {} });
    assert.equal(calls[0].req.action, "list");
    assert.equal(calls[0].req.since, 3);

    await downloadCommand("wait", "out.pdf", {
      timeoutMs: 12_000,
      since: "last_action",
      send,
      ensure: async () => {},
    });
    assert.equal(calls[1].req.action, "wait");
    assert.equal(calls[1].req.path, path.resolve(process.cwd(), "out.pdf"));
    assert.equal(calls[1].req.timeoutMs, 12_000);
    assert.equal(calls[1].opts?.timeoutMs, 17_000);

    await downloadCommand("@9", "clicked.pdf", {
      timeoutMs: 15_000,
      send,
      ensure: async () => {},
    });
    assert.equal(calls[2].req.ref, "9");
    assert.equal(calls[2].req.timeoutMs, 15_000);
    assert.equal(calls[2].opts?.timeoutMs, 20_000);
  });
});

describe("traceCommand & recordCommand extensions", () => {
  it("sends trace start flags, stop/export paths, and record subcommands", async () => {
    const sent: Request[] = [];
    const send = async (req: Request): Promise<Response> => {
      sent.push(req);
      if (req.method === "trace") {
        return {
          result: {
            traceExportPath: req.path,
            traceStatus: { recording: req.action === "start", eventCount: 2, tracedTabs: ["t1"] },
            traceEvents: [
              { type: "console", seq: 1, ts: 1, tab: "t1", level: "log", text: "hi" },
              { type: "error", seq: 2, ts: 2, tab: "t1", message: "boom" },
            ],
          },
        };
      }
      return {
        result: {
          recordStatus: {
            recording: req.action === "start",
            path: req.path ?? "/tmp/out.webm",
            frames: 5,
            durationMs: 1000,
            cursor: req.cursor,
          },
        },
      };
    };

    await traceCommand("start", { screenshots: true, snapshots: true, send });
    assert.equal(sent[0].screenshots, true);
    assert.equal(sent[0].snapshots, true);

    await traceCommand("export", { path: "my-trace.zip", send });
    assert.equal(sent[1].action, "export");
    assert.equal(sent[1].path, path.resolve(process.cwd(), "my-trace.zip"));

    await traceCommand("events", { send });
    assert.equal(sent[2].action, "events");

    await recordCommand("start", "demo.webm", { cursor: true, tabId: "t1", send });
    assert.equal(sent[3].method, "record");
    assert.equal(sent[3].action, "start");
    assert.equal(sent[3].path, path.resolve(process.cwd(), "demo.webm"));
    assert.equal(sent[3].cursor, true);

    await recordCommand("stop", undefined, { send });
    assert.equal(sent[4].action, "stop");

    await recordCommand("status", undefined, { send });
    assert.equal(sent[5].action, "status");
  });
});
