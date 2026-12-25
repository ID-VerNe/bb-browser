import { after, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const originalHome = process.env.BB_BROWSER_HOME;
const tempHome = mkdtempSync(join(tmpdir(), "bb-browser-site-meta-"));
process.env.BB_BROWSER_HOME = tempHome;

const {
  COMMUNITY_SITES_DIR,
  LOCAL_SITES_DIR,
  getAllSites,
  parseSiteMeta,
  scanSites,
} = await import("../site-meta.js");

function writeAdapter(filePath: string, content: string): string {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, content, "utf-8");
  return filePath;
}

beforeEach(() => {
  rmSync(LOCAL_SITES_DIR, { recursive: true, force: true });
  rmSync(COMMUNITY_SITES_DIR, { recursive: true, force: true });
});

after(() => {
  if (originalHome === undefined) {
    delete process.env.BB_BROWSER_HOME;
  } else {
    process.env.BB_BROWSER_HOME = originalHome;
  }
  rmSync(tempHome, { recursive: true, force: true });
});

describe("site-meta paths", () => {
  it("derives LOCAL_SITES_DIR and COMMUNITY_SITES_DIR from BB_BROWSER_HOME", () => {
    assert.equal(LOCAL_SITES_DIR, join(tempHome, "sites"));
    assert.equal(COMMUNITY_SITES_DIR, join(tempHome, "bb-sites"));
  });
});

describe("parseSiteMeta", () => {
  it("parses @meta JSON blocks with all supported fields", () => {
    const filePath = writeAdapter(
      join(LOCAL_SITES_DIR, "example", "search.js"),
      `/* @meta
{
  "name": "example/custom-search",
  "description": "Search example.com",
  "domain": "example.com",
  "startPath": "/search",
  "args": {
    "query": { "required": true, "description": "Search query" },
    "limit": { "required": false, "description": "Max items" }
  },
  "capabilities": ["search"],
  "readOnly": true,
  "example": "bb-browser site example/custom-search hello"
}
*/
async function(args) { return args; }
`,
    );

    const meta = parseSiteMeta(filePath, "local");
    assert.deepEqual(meta, {
      name: "example/custom-search",
      description: "Search example.com",
      domain: "example.com",
      startPath: "/search",
      args: {
        query: { required: true, description: "Search query" },
        limit: { required: false, description: "Max items" },
      },
      capabilities: ["search"],
      readOnly: true,
      example: "bb-browser site example/custom-search hello",
      filePath,
      source: "local",
    });
  });

  it("derives default name from relative path when @meta omits name and ignores non-string startPath", () => {
    const filePath = writeAdapter(
      join(COMMUNITY_SITES_DIR, "github", "issues", "list.js"),
      `/* @meta
{
  "description": "List issues",
  "domain": "github.com",
  "startPath": 123
}
*/
async function() { return []; }
`,
    );

    const meta = parseSiteMeta(filePath, "community");
    assert.deepEqual(meta, {
      name: "github/issues/list",
      description: "List issues",
      domain: "github.com",
      startPath: undefined,
      args: {},
      capabilities: undefined,
      readOnly: undefined,
      example: undefined,
      filePath,
      source: "community",
    });
  });

  it("falls back to legacy // @tag comments when @meta block is absent or invalid JSON", () => {
    const filePath = writeAdapter(
      join(COMMUNITY_SITES_DIR, "legacy", "feed.js"),
      `/* @meta
{ invalid json
*/
// @name legacy/custom-feed
// @description Read legacy feed
// @domain news.example.com
// @args topic, limit
// @example bb-browser site legacy/custom-feed tech 10
async function() { return []; }
`,
    );

    const meta = parseSiteMeta(filePath, "community");
    assert.deepEqual(meta, {
      name: "legacy/custom-feed",
      description: "Read legacy feed",
      domain: "news.example.com",
      args: {
        topic: { required: true },
        limit: { required: true },
      },
      example: "bb-browser site legacy/custom-feed tech 10",
      filePath,
      source: "community",
    });
  });

  it("returns null when the file cannot be read", () => {
    const missingPath = join(LOCAL_SITES_DIR, "does-not-exist.js");
    assert.equal(parseSiteMeta(missingPath, "local"), null);
  });
});

describe("scanSites", () => {
  it("returns an empty array when the directory does not exist", () => {
    assert.deepEqual(scanSites(join(tempHome, "nonexistent"), "community"), []);
  });

  it("walks nested directories, skips hidden directories, and ignores non-.js files", () => {
    writeAdapter(
      join(COMMUNITY_SITES_DIR, "alpha", "one.js"),
      `/* @meta
{ "description": "Alpha one", "domain": "alpha.example" }
*/
async function() {}
`,
    );
    writeAdapter(
      join(COMMUNITY_SITES_DIR, "alpha", "nested", "two.js"),
      `// @description Alpha two
// @domain alpha.example
async function() {}
`,
    );
    writeAdapter(
      join(COMMUNITY_SITES_DIR, ".git", "ignored.js"),
      `/* @meta
{ "name": "should-not-load" }
*/
async function() {}
`,
    );
    writeAdapter(
      join(COMMUNITY_SITES_DIR, ".hidden", "nested", "ignored.js"),
      `/* @meta
{ "name": "also-ignored" }
*/
async function() {}
`,
    );
    writeAdapter(
      join(COMMUNITY_SITES_DIR, "alpha", "README.md"),
      "# not an adapter\n",
    );

    const scanned = scanSites(COMMUNITY_SITES_DIR, "community");
    const names = scanned.map((site) => site.name).sort();
    assert.deepEqual(names, ["alpha/nested/two", "alpha/one"]);
    assert.ok(scanned.every((site) => site.source === "community"));
  });
});

describe("getAllSites", () => {
  it("prefers local adapters over community adapters on name collision and sorts alphabetically", () => {
    writeAdapter(
      join(COMMUNITY_SITES_DIR, "zeta", "feed.js"),
      `/* @meta
{ "name": "zeta/feed", "description": "Community zeta", "domain": "zeta.example" }
*/
async function() {}
`,
    );
    writeAdapter(
      join(COMMUNITY_SITES_DIR, "shared", "item.js"),
      `/* @meta
{ "name": "shared/item", "description": "Community version", "domain": "shared.example" }
*/
async function() {}
`,
    );
    writeAdapter(
      join(LOCAL_SITES_DIR, "shared", "item.js"),
      `/* @meta
{ "name": "shared/item", "description": "Local override", "domain": "shared.example" }
*/
async function() {}
`,
    );
    writeAdapter(
      join(LOCAL_SITES_DIR, "alpha", "home.js"),
      `/* @meta
{ "name": "alpha/home", "description": "Local alpha", "domain": "alpha.example" }
*/
async function() {}
`,
    );

    const all = getAllSites();
    assert.deepEqual(
      all.map((s) => ({ name: s.name, description: s.description, source: s.source })),
      [
        { name: "alpha/home", description: "Local alpha", source: "local" },
        { name: "shared/item", description: "Local override", source: "local" },
        { name: "zeta/feed", description: "Community zeta", source: "community" },
      ],
    );
  });
});
