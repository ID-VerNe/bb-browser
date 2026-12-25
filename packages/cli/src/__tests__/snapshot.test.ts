import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { Request, Response } from "@bb-browser/shared";
import { snapshotCommand } from "../commands/snapshot.js";

const noEnsure = async () => {};

async function captureConsoleLog(run: () => Promise<void>): Promise<string[]> {
  const lines: string[] = [];
  const orig = console.log;
  console.log = (...args: unknown[]) => {
    lines.push(args.map(String).join(" "));
  };
  try {
    await run();
  } finally {
    console.log = orig;
  }
  return lines;
}

describe("snapshotCommand --diff", () => {
  it("sends diff: true when requested and omits it otherwise", async () => {
    const sent: Request[] = [];
    const send = async (req: Request): Promise<Response> => {
      sent.push(req);
      return {
        result: {
          title: "Test",
          url: "https://example.test/",
          snapshotData: { snapshot: '- heading "Hi" <h1>', refs: {} },
        },
      };
    };

    await captureConsoleLog(() =>
      snapshotCommand({ tabId: "abcd", ensure: noEnsure, send }),
    );
    await captureConsoleLog(() =>
      snapshotCommand({ tabId: "abcd", diff: true, ensure: noEnsure, send }),
    );

    assert.equal("diff" in sent[0], false);
    assert.equal(sent[1].diff, true);
  });

  it("renders human-readable no-change status when changed is false", async () => {
    const lines = await captureConsoleLog(() =>
      snapshotCommand({
        tabId: "abcd",
        diff: true,
        ensure: noEnsure,
        send: async () => ({
          result: {
            title: "Test",
            url: "https://example.test/",
            snapshotData: {
              snapshot: "",
              refs: {},
              revision: "r1",
              baseRevision: "r1",
              diff: "",
              changed: false,
              added: 0,
              removed: 0,
            },
          },
        }),
      }),
    );

    assert.ok(lines.includes("No changes since r1"));
  });

  it("renders unified diff text when changes are present", async () => {
    const diffText = [
      "Snapshot changes since r1 (r1 -> r2, +1 -0)",
      "@@ -1,1 +1,2 @@",
      ' - heading "Demo" <h1>',
      '+- button [ref=0] "New" <button>',
    ].join("\n");

    const lines = await captureConsoleLog(() =>
      snapshotCommand({
        tabId: "abcd",
        diff: true,
        ensure: noEnsure,
        send: async () => ({
          result: {
            title: "Test",
            url: "https://example.test/",
            snapshotData: {
              snapshot: "",
              refs: {},
              revision: "r2",
              baseRevision: "r1",
              diff: diffText,
              changed: true,
              added: 1,
              removed: 0,
            },
          },
        }),
      }),
    );

    assert.ok(lines.includes(diffText));
  });

  it("renders fallback note and full snapshot when no compatible baseline exists", async () => {
    const lines = await captureConsoleLog(() =>
      snapshotCommand({
        tabId: "abcd",
        diff: true,
        ensure: noEnsure,
        send: async () => ({
          result: {
            title: "Test",
            url: "https://example.test/",
            snapshotData: {
              snapshot: '- heading "Full" <h1>',
              refs: {},
              revision: "r1",
              changed: true,
              fallbackReason: "No previous snapshot baseline for this tab",
            },
          },
        }),
      }),
    );

    assert.ok(
      lines.some((l) => l.includes("Note: No previous snapshot baseline for this tab")),
    );
    assert.ok(lines.includes('- heading "Full" <h1>'));
  });

  it("outputs structured JSON fields with --diff --json", async () => {
    const lines = await captureConsoleLog(() =>
      snapshotCommand({
        tabId: "abcd",
        diff: true,
        json: true,
        ensure: noEnsure,
        send: async () => ({
          result: {
            title: "Test",
            url: "https://example.test/",
            snapshotData: {
              snapshot: "",
              refs: {},
              revision: "r2",
              baseRevision: "r1",
              diff: "Snapshot changes since r1 (r1 -> r2, +1 -0)\n@@ -1,0 +1,1 @@\n+line",
              changed: true,
              added: 1,
              removed: 0,
            },
          },
        }),
      }),
    );

    const parsed = JSON.parse(lines.join("\n")) as Response;
    assert.equal(parsed.result?.snapshotData?.revision, "r2");
    assert.equal(parsed.result?.snapshotData?.baseRevision, "r1");
    assert.equal(parsed.result?.snapshotData?.changed, true);
    assert.equal(parsed.result?.snapshotData?.added, 1);
    assert.equal(parsed.result?.snapshotData?.removed, 0);
    assert.ok(parsed.result?.snapshotData?.diff?.startsWith("Snapshot changes since r1"));
  });
});
