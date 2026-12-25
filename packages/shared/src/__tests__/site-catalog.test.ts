import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  findSite,
  getAllSites,
  isValidDirectSiteName,
  parseSiteMeta,
  resolveDirectSitePath,
  scanSites,
} from "../site-catalog.js";

async function writeAdapter(
  rootDir: string,
  relPath: string,
  content: string,
): Promise<string> {
  const fullPath = join(rootDir, ...relPath.split("/"));
  await mkdir(join(fullPath, ".."), { recursive: true });
  await writeFile(fullPath, content, "utf-8");
  return fullPath;
}

describe("site-catalog (shared async loader)", () => {
  it("parses /* @meta */ JSON and legacy // @tag fallbacks", async () => {
    const dir = await mkdtemp(join(tmpdir(), "bb-shared-catalog-"));
    try {
      const jsonFile = await writeAdapter(
        dir,
        "hn/top.js",
        `/* @meta\n{"name":"hn/top","description":"Top stories","domain":"news.ycombinator.com","startPath":"/news","readOnly":true,"example":"bb-browser site hn/top","args":{"limit":{"required":false,"description":"Count"}}}\n*/\nasync function() { return []; }`,
      );
      const legacyFile = await writeAdapter(
        dir,
        "legacy/search.js",
        `// @description Legacy search\n// @domain example.com\n// @args query, limit\n// @example bb-browser site legacy/search hi\nasync function() { return []; }`,
      );

      const jsonMeta = await parseSiteMeta(jsonFile, "community", dir);
      assert.ok(jsonMeta);
      assert.equal(jsonMeta.name, "hn/top");
      assert.equal(jsonMeta.description, "Top stories");
      assert.equal(jsonMeta.domain, "news.ycombinator.com");
      assert.equal(jsonMeta.startPath, "/news");
      assert.equal(jsonMeta.readOnly, true);
      assert.equal(jsonMeta.example, "bb-browser site hn/top");
      assert.deepEqual(jsonMeta.args, { limit: { required: false, description: "Count" } });
      assert.equal(jsonMeta.source, "community");

      const legacyMeta = await parseSiteMeta(legacyFile, "local", dir);
      assert.ok(legacyMeta);
      assert.equal(legacyMeta.name, "legacy/search");
      assert.equal(legacyMeta.description, "Legacy search");
      assert.equal(legacyMeta.domain, "example.com");
      assert.deepEqual(legacyMeta.args, {
        query: { required: true },
        limit: { required: true },
      });
      assert.equal(legacyMeta.example, "bb-browser site legacy/search hi");
      assert.equal(legacyMeta.source, "local");

      const missing = await parseSiteMeta(join(dir, "nope.js"), "local", dir);
      assert.equal(missing, null);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("scans directories asynchronously, ignores dot dirs, enforces local-over-community precedence, and sorts alphabetically", async () => {
    const root = await mkdtemp(join(tmpdir(), "bb-shared-catalog-"));
    const localDir = join(root, "sites");
    const communityDir = join(root, "bb-sites");
    try {
      await writeAdapter(
        communityDir,
        "zeta/list.js",
        `/* @meta\n{"name":"zeta/list","description":"Community zeta","domain":"zeta.example"}\n*/\nasync function() {}`,
      );
      await writeAdapter(
        communityDir,
        "alpha/feed.js",
        `/* @meta\n{"name":"alpha/feed","description":"Community alpha","domain":"alpha.example"}\n*/\nasync function() {}`,
      );
      await writeAdapter(
        communityDir,
        ".git/ignored.js",
        `/* @meta\n{"name":"git/ignored","description":"Should be ignored"}\n*/\nasync function() {}`,
      );
      await writeAdapter(
        localDir,
        "alpha/feed.js",
        `/* @meta\n{"name":"alpha/feed","description":"Local override","domain":"alpha.example"}\n*/\nasync function() {}`,
      );

      const communityOnly = await scanSites(communityDir, "community");
      assert.equal(communityOnly.length, 2);

      const all = await getAllSites({ localDir, communityDir });
      assert.deepEqual(
        all.map((s) => s.name),
        ["alpha/feed", "zeta/list"],
      );
      assert.equal(all[0].source, "local");
      assert.equal(all[0].description, "Local override");
      assert.equal(all[1].source, "community");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("rejects path traversal and absolute paths in direct site lookup", () => {
    assert.equal(isValidDirectSiteName("hackernews/top"), true);
    assert.equal(isValidDirectSiteName("a/b/c"), true);
    assert.equal(isValidDirectSiteName(""), false);
    assert.equal(isValidDirectSiteName("../secret"), false);
    assert.equal(isValidDirectSiteName("a/../../secret"), false);
    assert.equal(isValidDirectSiteName("./foo"), false);
    assert.equal(isValidDirectSiteName("/etc/passwd"), false);
    assert.equal(isValidDirectSiteName("foo\\bar"), false);
    assert.equal(isValidDirectSiteName("C:/Windows/win"), false);
    assert.equal(resolveDirectSitePath("/tmp/sites", "../escape"), null);
    assert.equal(resolveDirectSitePath("/tmp/sites", "/abs/path"), null);
  });

  it("findSite probes local then community directly without calling full scan on hit, and falls back on miss", async () => {
    const root = await mkdtemp(join(tmpdir(), "bb-shared-find-"));
    const localDir = join(root, "sites");
    const communityDir = join(root, "bb-sites");
    try {
      await writeAdapter(
        communityDir,
        "hn/top.js",
        `/* @meta\n{"name":"hn/top","description":"Community HN","domain":"news.ycombinator.com"}\n*/\nasync function() {}`,
      );
      await writeAdapter(
        communityDir,
        "misc/custom-file.js",
        `/* @meta\n{"name":"alias/special","description":"Custom named adapter","domain":"alias.example"}\n*/\nasync function() {}`,
      );
      await writeAdapter(
        localDir,
        "demo/local.js",
        `/* @meta\n{"name":"demo/local","description":"Local demo","domain":"demo.example"}\n*/\nasync function() {}`,
      );
      await writeAdapter(
        root,
        "outside.js",
        `/* @meta\n{"name":"../outside","description":"Outside root"}\n*/\nasync function() {}`,
      );

      let fallbackCalls = 0;
      const getAllSitesSpy = async () => {
        fallbackCalls += 1;
        return getAllSites({ localDir, communityDir });
      };

      // Direct hit in local
      const localHit = await findSite("demo/local", {
        localDir,
        communityDir,
        getAllSites: getAllSitesSpy,
      });
      assert.equal(localHit?.source, "local");
      assert.equal(fallbackCalls, 0);

      // Direct hit in community
      const communityHit = await findSite("hn/top", {
        localDir,
        communityDir,
        getAllSites: getAllSitesSpy,
      });
      assert.equal(communityHit?.source, "community");
      assert.equal(fallbackCalls, 0);

      // Path traversal must not read ../outside.js
      const traversal = await findSite("../outside", {
        localDir,
        communityDir,
        getAllSites: getAllSitesSpy,
      });
      assert.equal(traversal, null);
      assert.equal(fallbackCalls, 1);

      // Miss on direct path falls back to full scan for custom @meta.name
      const aliasHit = await findSite("alias/special", {
        localDir,
        communityDir,
        getAllSites: getAllSitesSpy,
      });
      assert.equal(aliasHit?.name, "alias/special");
      assert.equal(fallbackCalls, 2);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
