/**
 * Tests for:
 * - Expanded built-in `--jq` subset (`!=`, `<`, `<=`, `>=`, slices, `length`, `keys`, `contains`, helpful errors)
 * - Uniform `--jq` / `--json` output across `site` subcommands
 * - Local catalog reads (`site list`, `site search`, `site info`) without starting the daemon
 * - Enriched `site info` metadata (`pattern`, `startPath`, `source`, `filePath`)
 * - User-input `Invalid argument` classification (no bug-report / login hints)
 * - OpenClaw `--tab` matching and bounded readiness polling
 */

import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Response, SiteMeta } from "@bb-browser/shared";
import { applyJq } from "../jq.js";
import { siteCommand } from "../commands/site.js";

describe("applyJq expanded subset", () => {
  const sample = {
    items: [
      { id: 1, title: "Alpha post", score: 10, tags: ["news", "tech"] },
      { id: 2, title: "Beta update", score: 50, tags: ["release"] },
      { id: 3, title: "Gamma guide", score: 30, tags: ["docs", "tech"] },
      { id: 4, title: "Delta note", score: 5, tags: ["misc"] },
    ],
    meta: { total: 4, source: "test" },
  };

  it("supports !=, <, <=, >= inside select()", () => {
    assert.deepEqual(
      applyJq(sample, ".items[] | select(.score != 10) | .id"),
      [2, 3, 4],
    );
    assert.deepEqual(
      applyJq(sample, ".items[] | select(.score < 30) | .id"),
      [1, 4],
    );
    assert.deepEqual(
      applyJq(sample, ".items[] | select(.score <= 30) | .id"),
      [1, 3, 4],
    );
    assert.deepEqual(
      applyJq(sample, ".items[] | select(.score >= 30) | .id"),
      [2, 3],
    );
  });

  it("supports array and string slices", () => {
    assert.deepEqual(
      applyJq(sample, ".items[0:2] | .[].id"),
      [1, 2],
    );
    assert.deepEqual(
      applyJq(sample, ".items[:2] | .[].id"),
      [1, 2],
    );
    assert.deepEqual(
      applyJq(sample, ".items[2:] | .[].id"),
      [3, 4],
    );
    assert.deepEqual(
      applyJq(sample, ".items[-2:] | .[].id"),
      [3, 4],
    );
    assert.deepEqual(applyJq({ text: "abcdef" }, ".text[1:4]"), ["bcd"]);
  });

  it("supports length, keys, and contains()", () => {
    assert.deepEqual(applyJq(sample, ".items | length"), [4]);
    assert.deepEqual(applyJq(sample, ".meta | length"), [2]);
    assert.deepEqual(applyJq(sample, ".meta | keys"), [["source", "total"]]);
    assert.deepEqual(applyJq(sample, ".items | keys"), [[0, 1, 2, 3]]);
    assert.deepEqual(applyJq(sample, '.items[0].title | contains("Alpha")'), [true]);
    assert.deepEqual(applyJq(sample, '.items[0].tags | contains("tech")'), [true]);
    assert.deepEqual(
      applyJq(sample, '.items[] | select(.title | contains("guide")) | .id'),
      [3],
    );
  });

  it("gives syntax examples and a --json | jq pipe suggestion on unsupported expressions", () => {
    assert.throws(
      () => applyJq(sample, ".items | map(.id)"),
      (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        assert.match(msg, /不支持的内置 --jq 表达式/);
        assert.match(msg, /select\(/);
        assert.match(msg, /--json \| jq/);
        return true;
      },
    );
  });
});

describe("site commands: local catalog, --jq, metadata, validation, and OpenClaw", () => {
  let tmpDir: string;
  let adapterFilePath: string;
  let demoSite: SiteMeta;

  before(() => {
    tmpDir = mkdtempSync(path.join(os.tmpdir(), "bb-site-test-"));
    const localDir = path.join(tmpDir, "sites", "demo");
    mkdirSync(localDir, { recursive: true });
    adapterFilePath = path.join(localDir, "item.js");
    writeFileSync(
      adapterFilePath,
      `/* @meta
{
  "name": "demo/item",
  "description": "Fetch a demo item by numeric ID",
  "domain": "demo.example.com",
  "startPath": "/items",
  "args": {
    "id": { "required": true, "pattern": "^[0-9]+$", "description": "Numeric item ID (e.g. 42)" }
  },
  "capabilities": ["read"],
  "readOnly": true,
  "example": "bb-browser site demo/item 42"
}
*/
async function(args) {
  return { id: args.id };
}
`,
      "utf8",
    );

    demoSite = {
      name: "demo/item",
      description: "Fetch a demo item by numeric ID",
      domain: "demo.example.com",
      startPath: "/items",
      args: {
        id: { required: true, pattern: "^[0-9]+$", description: "Numeric item ID (e.g. 42)" },
      },
      capabilities: ["read"],
      readOnly: true,
      example: "bb-browser site demo/item 42",
      source: "local",
      filePath: adapterFilePath,
    };
  });

  after(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  async function captureOutput(fn: () => Promise<void>): Promise<{ logs: string[]; errors: string[] }> {
    const logs: string[] = [];
    const errors: string[] = [];
    const origLog = console.log;
    const origErr = console.error;
    console.log = (...parts: unknown[]) => { logs.push(parts.map(String).join(" ")); };
    console.error = (...parts: unknown[]) => { errors.push(parts.map(String).join(" ")); };
    try {
      await fn();
    } finally {
      console.log = origLog;
      console.error = origErr;
    }
    return { logs, errors };
  }

  it("runs site list, search, and info locally without calling daemon", async () => {
    let daemonCalled = false;
    const neverDaemon = async (): Promise<Response> => {
      daemonCalled = true;
      throw new Error("daemon must not be called for local catalog commands");
    };
    const localSeams = {
      loadSites: async () => [demoSite],
      lookupSite: async (name: string) => (name === "demo/item" ? demoSite : null),
      send: neverDaemon,
    };

    const listOut = await captureOutput(() =>
      siteCommand(["list"], { json: true, ...localSeams }),
    );
    const listed = JSON.parse(listOut.logs.join("\n")) as Array<{ name: string }>;
    assert.ok(listed.some((s) => s.name === "demo/item"));

    const searchOut = await captureOutput(() =>
      siteCommand(["search", "demo"], { json: true, ...localSeams }),
    );
    const searched = JSON.parse(searchOut.logs.join("\n")) as Array<{ name: string }>;
    assert.ok(searched.some((s) => s.name === "demo/item"));

    const infoOut = await captureOutput(() =>
      siteCommand(["info", "demo/item"], { json: true, ...localSeams }),
    );
    const info = JSON.parse(infoOut.logs.join("\n")) as Record<string, unknown>;
    assert.equal(info.name, "demo/item");
    assert.equal(info.startPath, "/items");
    assert.equal(info.source, "local");
    assert.equal(info.filePath, adapterFilePath);
    const args = info.args as Record<string, { pattern?: string }>;
    assert.equal(args.id.pattern, "^[0-9]+$");

    const infoText = await captureOutput(() =>
      siteCommand(["info", "demo/item"], { ...localSeams }),
    );
    const text = infoText.logs.join("\n");
    assert.match(text, /起始路径：\/items/);
    assert.match(text, /来源：local/);
    assert.match(text, new RegExp(adapterFilePath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    assert.match(text, /\[pattern: \^\[0-9\]\+\$\]/);

    assert.equal(daemonCalled, false);
  });

  it("supports --jq across site subcommands", async () => {
    const localSeams = {
      loadSites: async () => [demoSite],
      lookupSite: async (name: string) => (name === "demo/item" ? demoSite : null),
    };

    const listJq = await captureOutput(() =>
      siteCommand(["list"], { jq: '.[] | select(.name == "demo/item") | .domain', ...localSeams }),
    );
    assert.equal(listJq.logs.join("\n"), "demo.example.com");

    const searchJq = await captureOutput(() =>
      siteCommand(["search", "demo"], { jq: "length", ...localSeams }),
    );
    assert.equal(searchJq.logs.join("\n"), "1");

    const infoJq = await captureOutput(() =>
      siteCommand(["info", "demo/item"], { jq: ".startPath", ...localSeams }),
    );
    assert.equal(infoJq.logs.join("\n"), "/items");

    const runJq = await captureOutput(() =>
      siteCommand(["run", "demo/item", "42"], {
        jq: ".id",
        ...localSeams,
        send: async () => ({ result: { result: { id: "42" } } } as unknown as Response),
      }),
    );
    assert.equal(runJq.logs.join("\n"), "42");
  });

  it("classifies Invalid argument pattern mismatches as user input errors without bug-report hints", async () => {
    let caught: (Error & { context?: { hint?: string; action?: string; reportHint?: string } }) | undefined;
    try {
      await siteCommand(["run", "demo/item", "not-a-number"], {
        lookupSite: async () => demoSite,
        send: async () => ({
          error: {
            message: 'Invalid argument "id": value "not-a-number" does not match pattern ^[0-9]+$',
          },
        } as unknown as Response),
      });
    } catch (err) {
      caught = err as Error & { context?: { hint?: string; action?: string; reportHint?: string } };
    }

    assert.ok(caught, "site run should throw on invalid argument");
    const combined = [
      caught.message,
      caught.context?.hint,
      caught.context?.action,
      caught.context?.reportHint,
    ]
      .filter(Boolean)
      .join("\n");
    assert.match(combined, /Invalid argument "id"/);
    assert.match(combined, /Numeric item ID/);
    assert.match(combined, /bb-browser site info demo\/item/);
    assert.equal(caught.context?.reportHint, undefined);
    assert.doesNotMatch(combined, /gh issue create/);
    assert.doesNotMatch(combined, /Please log in/);
  });

  it("honors --tab and polls readiness via ocWaitForTabReady in --openclaw mode", async () => {
    const waitedTargets: string[] = [];
    let evaluatedTarget: string | undefined;
    let openedUrls: string[] = [];

    const mockOc = {
      ocGetTabs: () => [
        { targetId: "abcdef123456", url: "https://demo.example.com/items", title: "Demo", type: "page" },
      ],
      ocFindTabByDomain: (
        tabs: Array<{ targetId: string; url: string; title: string; type: string }>,
        domain: string,
      ) => tabs.find((t) => t.url.includes(domain)),
      ocOpenTab: (url: string) => {
        openedUrls.push(url);
        return "newtab999";
      },
      ocEvaluate: (targetId: string) => {
        evaluatedTarget = targetId;
        return { id: "42" };
      },
      ocWaitForTabReady: async (targetId: string) => {
        waitedTargets.push(targetId);
      },
    };

    const lookupSite = async () => demoSite;

    // 1. Existing tab matched by --tab prefix
    const matchedOut = await captureOutput(() =>
      siteCommand(["run", "demo/item", "42"], {
        openclaw: true,
        tabId: "abcdef",
        json: true,
        lookupSite,
        openclawBridge: mockOc,
      }),
    );
    assert.equal(evaluatedTarget, "abcdef123456");
    assert.equal(openedUrls.length, 0);
    assert.deepEqual(JSON.parse(matchedOut.logs.join("\n")), { result: { id: "42" } });

    // 2. Unknown --tab fails clearly
    await assert.rejects(
      () =>
        captureOutput(() =>
          siteCommand(["run", "demo/item", "42"], {
            openclaw: true,
            tabId: "doesnotexist",
            lookupSite,
            openclawBridge: mockOc,
          }),
        ),
      /OpenClaw tab "doesnotexist" not found/,
    );

    // 3. Newly opened tab polls readiness instead of fixed sleep
    openedUrls = [];
    waitedTargets.length = 0;
    const openedOut = await captureOutput(() =>
      siteCommand(["run", "demo/item", "42"], {
        openclaw: true,
        json: true,
        lookupSite,
        openclawBridge: {
          ...mockOc,
          ocGetTabs: () => [],
        },
      }),
    );
    assert.deepEqual(openedUrls, ["https://demo.example.com/items"]);
    assert.deepEqual(waitedTargets, ["newtab999"]);
    assert.deepEqual(JSON.parse(openedOut.logs.join("\n")), { result: { id: "42" } });
  });
});
