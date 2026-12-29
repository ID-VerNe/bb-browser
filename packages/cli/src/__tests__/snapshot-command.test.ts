import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { Request, Response } from "@bb-browser/shared";
import { snapshotCommand, buildSnapshotRequest } from "../commands/snapshot.js";
import { parseArgs } from "../parse-args.js";

async function captureLogs(run: () => Promise<void>): Promise<string[]> {
  const logs: string[] = [];
  const originalLog = console.log;
  console.log = (...parts: unknown[]) => logs.push(parts.map(String).join(" "));
  try {
    await run();
  } finally {
    console.log = originalLog;
  }
  return logs;
}

describe("snapshot --diff CLI", () => {
  it("builds a daemon request with diff and tab id", () => {
    const parsed = parseArgs([
      "node",
      "bb-browser",
      "snap",
      "--diff",
      "--tab",
      "t1",
    ]);
    assert.deepEqual(
      buildSnapshotRequest(parsed, { defaultTabId: "t1" }),
      { method: "snap", diff: true, tabId: "t1" },
    );
  });

  it("prints the no-change revision message without an empty tree", async () => {
    const sent: Request[] = [];
    const logs = await captureLogs(() =>
      snapshotCommand({
        tabId: "t1",
        diff: true,
        ensure: async () => {},
        send: async (request) => {
          sent.push(request);
          return {
            result: {
              title: "Example",
              url: "https://example.com",
              snapshotData: {
                snapshot: "",
                refs: {},
                revision: "r3",
                baseRevision: "r3",
                diff: "",
                changed: false,
                added: 0,
                removed: 0,
              },
            },
          } satisfies Response;
        },
      }),
    );

    assert.deepEqual(sent, [{ method: "snap", diff: true, tabId: "t1" }]);
    assert.ok(logs.some((line) => line === "标题: Example"));
    assert.ok(logs.some((line) => line === "URL: https://example.com"));
    assert.ok(logs.some((line) => line === "No changes since r3"));
    assert.equal(logs.some((line) => line.includes("- text")), false);
  });

  it("prints the daemon diff text", async () => {
    const logs = await captureLogs(() =>
      snapshotCommand({
        tabId: "t1",
        diff: true,
        ensure: async () => {},
        send: async () =>
          ({
            result: {
              title: "Example",
              url: "https://example.com",
              snapshotData: {
                snapshot: "",
                refs: {},
                revision: "r2",
                baseRevision: "r1",
                changed: true,
                added: 1,
                removed: 1,
                diff: [
                  "Snapshot changes since r1 (r1 -> r2, +1 -1)",
                  '- text "Before"',
                  '+ text "After"',
                ].join("\n"),
              },
            },
          }) satisfies Response,
      }),
    );

    const output = logs.join("\n");
    assert.match(output, /Snapshot changes since r1/);
    assert.match(output, /- text "Before"/);
    assert.match(output, /\+ text "After"/);
  });

  it("prints fallback reason and full snapshot when no incremental baseline is available", async () => {
    const logs = await captureLogs(() =>
      snapshotCommand({
        tabId: "t1",
        diff: true,
        ensure: async () => {},
        send: async () =>
          ({
            result: {
              title: "Example",
              url: "https://example.com",
              snapshotData: {
                snapshot: '- text "Current"',
                refs: {},
                revision: "r1",
                changed: true,
                fallbackReason: "No previous snapshot baseline for this tab",
              },
            },
          }) satisfies Response,
      }),
    );

    const output = logs.join("\n");
    assert.match(output, /No previous snapshot baseline/);
    assert.match(output, /- text "Current"/);
  });

  it("keeps JSON output as the raw daemon response", async () => {
    const logs = await captureLogs(() =>
      snapshotCommand({
        tabId: "t1",
        diff: true,
        json: true,
        ensure: async () => {},
        send: async () =>
          ({
            result: {
              title: "Example",
              snapshotData: {
                snapshot: "",
                refs: {},
                changed: false,
                baseRevision: "r1",
                revision: "r1",
              },
            },
          }) satisfies Response,
      }),
    );

    assert.equal(logs.length, 1);
    const parsed = JSON.parse(logs[0]);
    assert.equal(parsed.result.snapshotData.changed, false);
    assert.equal(parsed.result.snapshotData.baseRevision, "r1");
  });
});
