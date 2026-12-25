import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  composeSiteScript,
  findMatchingSites,
  getAllSites,
  getRegistrableDomain,
  isSiteAdapterFile,
  matchSiteDomain,
  normalizeHostname,
  parseSiteMeta,
  scanSites,
  stripWww,
  type SiteMeta,
} from "../site-adapter.js";

function withTempDir(fn: (dir: string) => void | Promise<void>): Promise<void> | void {
  const dir = mkdtempSync(join(tmpdir(), "bb-shared-site-"));
  try {
    const result = fn(dir);
    if (result && typeof (result as Promise<void>).then === "function") {
      return (result as Promise<void>).finally(() => {
        rmSync(dir, { recursive: true, force: true });
      });
    }
  } finally {
    // Sync cleanup handled below if not async
  }
  rmSync(dir, { recursive: true, force: true });
}

describe("isSiteAdapterFile & scanSites", () => {
  it("excludes underscore-prefixed files such as _helper.js", () => {
    assert.equal(isSiteAdapterFile("search.js"), true);
    assert.equal(isSiteAdapterFile("twitter/search.js"), true);
    assert.equal(isSiteAdapterFile("_helper.js"), false);
    assert.equal(isSiteAdapterFile("twitter/_helper.js"), false);
    assert.equal(isSiteAdapterFile("_internal.js"), false);
    assert.equal(isSiteAdapterFile("site.json"), false);
  });

  it("skips _helper.js files during directory scanning and rejects them in parseSiteMeta", () => {
    withTempDir((dir) => {
      const twitterDir = join(dir, "twitter");
      const xueqiuDir = join(dir, "xueqiu");
      mkdirSync(twitterDir, { recursive: true });
      mkdirSync(xueqiuDir, { recursive: true });

      const twitterHelper = join(twitterDir, "_helper.js");
      writeFileSync(twitterHelper, "function findGraphQLQueryId() { return 'abc'; }\n", "utf-8");
      writeFileSync(
        join(twitterDir, "search.js"),
        `/* @meta\n{"name":"twitter/search","description":"Search tweets","domain":"x.com","args":{}}\n*/\nasync function() { return findGraphQLQueryId(); }`,
        "utf-8",
      );

      const xueqiuHelper = join(xueqiuDir, "_helper.js");
      writeFileSync(xueqiuHelper, "function xueqiuJson() { return { ok: true }; }\n", "utf-8");
      writeFileSync(
        join(xueqiuDir, "hot.js"),
        `/* @meta\n{"name":"xueqiu/hot","description":"Xueqiu hot","domain":"xueqiu.com","args":{}}\n*/\nasync function() { return xueqiuJson(); }`,
        "utf-8",
      );

      assert.equal(parseSiteMeta(twitterHelper, "community", dir), null);
      assert.equal(parseSiteMeta(xueqiuHelper, "community", dir), null);

      const sites = scanSites(dir, "community");
      const names = sites.map((s) => s.name).sort();
      assert.deepEqual(names, ["twitter/search", "xueqiu/hot"]);
    });
  });

  it("merges sibling site.json and @meta aliases and lets local override community", () => {
    withTempDir((dir) => {
      const communityDir = join(dir, "community");
      const localDir = join(dir, "local");
      mkdirSync(join(communityDir, "hackernews"), { recursive: true });
      mkdirSync(join(localDir, "hackernews"), { recursive: true });

      writeFileSync(
        join(communityDir, "hackernews", "site.json"),
        JSON.stringify({ name: "hackernews", domain: "news.ycombinator.com" }),
        "utf-8",
      );
      writeFileSync(
        join(communityDir, "hackernews", "top.js"),
        `/* @meta\n{"name":"hackernews/top","description":"community","domain":"hacker-news.firebaseio.com","args":{}}\n*/\nasync function() { return []; }`,
        "utf-8",
      );
      writeFileSync(
        join(localDir, "hackernews", "top.js"),
        `/* @meta\n{"name":"hackernews/top","description":"local override","domain":"hacker-news.firebaseio.com","aliases":["news.ycombinator.com"],"args":{}}\n*/\nasync function() { return []; }`,
        "utf-8",
      );

      const communitySites = scanSites(communityDir, "community");
      assert.equal(communitySites.length, 1);
      assert.deepEqual(communitySites[0].aliases, ["news.ycombinator.com"]);

      const merged = getAllSites({ communityDir, localDir });
      assert.equal(merged.length, 1);
      assert.equal(merged[0].source, "local");
      assert.equal(merged[0].description, "local override");
      assert.deepEqual(merged[0].aliases, ["news.ycombinator.com"]);
    });
  });
});

describe("composeSiteScript", () => {
  it("strips @meta and prepends sibling _helper.js in both iife and function modes", async () => {
    await withTempDir(async (dir) => {
      const helperPath = join(dir, "_helper.js");
      const adapterPath = join(dir, "search.js");
      writeFileSync(
        helperPath,
        "function helperGreet(name) { return 'hello:' + name; }\n",
        "utf-8",
      );
      writeFileSync(
        adapterPath,
        `/* @meta\n{"name":"demo/search","domain":"demo.example","args":{"q":{"required":true}}}\n*/\nasync function(args) { return { greeting: helperGreet(args.q) }; }`,
        "utf-8",
      );

      const iife = composeSiteScript(adapterPath, { q: "world" }, { mode: "iife" });
      assert.equal(iife.includes("@meta"), false);
      assert.equal(iife.includes("function helperGreet"), true);
      const iifeResult = await new Function(`return (${iife});`)();
      assert.deepEqual(iifeResult, { greeting: "hello:world" });

      const fnExpr = composeSiteScript(adapterPath, { q: "openclaw" }, { mode: "function" });
      assert.equal(fnExpr.includes("@meta"), false);
      assert.equal(fnExpr.includes("function helperGreet"), true);
      assert.equal(fnExpr.startsWith("async () => {"), true);
      const fn = new Function(`return (${fnExpr});`)() as () => Promise<unknown>;
      const fnResult = await fn();
      assert.deepEqual(fnResult, { greeting: "hello:openclaw" });
    });
  });

  it("works when no sibling _helper.js exists", async () => {
    await withTempDir(async (dir) => {
      const adapterPath = join(dir, "plain.js");
      writeFileSync(
        adapterPath,
        `/* @meta\n{"name":"demo/plain","domain":"demo.example","args":{}}\n*/\nasync function(args) { return { ok: true, v: args.v }; }`,
        "utf-8",
      );

      const fnExpr = composeSiteScript(adapterPath, { v: "1" }, { mode: "function" });
      const fn = new Function(`return (${fnExpr});`)() as () => Promise<unknown>;
      assert.deepEqual(await fn(), { ok: true, v: "1" });
    });
  });
});

describe("domain matching", () => {
  const catalog: SiteMeta[] = [
    {
      name: "reddit/hot",
      description: "Reddit hot",
      domain: "old.reddit.com",
      aliases: ["www.reddit.com"],
      args: {},
      filePath: "/sites/reddit/hot.js",
      source: "community",
    },
    {
      name: "reddit/search",
      description: "Reddit search",
      domain: "www.reddit.com",
      args: {},
      filePath: "/sites/reddit/search.js",
      source: "community",
    },
    {
      name: "zhihu/hot",
      description: "Zhihu hot",
      domain: "www.zhihu.com",
      args: {},
      filePath: "/sites/zhihu/hot.js",
      source: "community",
    },
    {
      name: "douban/movie",
      description: "Douban movie",
      domain: "movie.douban.com",
      args: {},
      filePath: "/sites/douban/movie.js",
      source: "community",
    },
    {
      name: "douban/search",
      description: "Douban search",
      domain: "www.douban.com",
      args: {},
      filePath: "/sites/douban/search.js",
      source: "community",
    },
    {
      name: "eastmoney/stock",
      description: "Eastmoney stock",
      domain: "quote.eastmoney.com",
      args: {},
      filePath: "/sites/eastmoney/stock.js",
      source: "community",
    },
    {
      name: "eastmoney/news",
      description: "Eastmoney news",
      domain: "www.eastmoney.com",
      args: {},
      filePath: "/sites/eastmoney/news.js",
      source: "community",
    },
    {
      name: "hackernews/top",
      description: "HN top",
      domain: "hacker-news.firebaseio.com",
      aliases: ["news.ycombinator.com"],
      args: {},
      filePath: "/sites/hackernews/top.js",
      source: "community",
    },
    {
      name: "twitter/search",
      description: "Twitter search",
      domain: "x.com",
      args: {},
      filePath: "/sites/twitter/search.js",
      source: "community",
    },
  ];

  it("normalizes hostnames, strips www., and computes registrable domains", () => {
    assert.equal(normalizeHostname("WWW.Reddit.COM:443"), "www.reddit.com");
    assert.equal(stripWww("www.zhihu.com"), "zhihu.com");
    assert.equal(getRegistrableDomain("old.reddit.com"), "reddit.com");
    assert.equal(getRegistrableDomain("movie.douban.com"), "douban.com");
    assert.equal(getRegistrableDomain("hacker-news.firebaseio.com"), "hacker-news.firebaseio.com");
    assert.equal(getRegistrableDomain("news.bbc.co.uk"), "bbc.co.uk");
  });

  it("matches www., subdomains, registrable domains, site.json aliases, and twitter/x aliases", () => {
    assert.deepEqual(
      findMatchingSites("www.reddit.com", catalog).map((s) => s.name),
      ["reddit/hot", "reddit/search"],
    );
    assert.deepEqual(
      findMatchingSites("zhihu.com", catalog).map((s) => s.name),
      ["zhihu/hot"],
    );
    assert.deepEqual(
      findMatchingSites("www.zhihu.com", catalog).map((s) => s.name),
      ["zhihu/hot"],
    );
    assert.deepEqual(
      findMatchingSites("movie.douban.com", catalog).map((s) => s.name),
      ["douban/movie", "douban/search"],
    );
    assert.deepEqual(
      findMatchingSites("quote.eastmoney.com", catalog).map((s) => s.name),
      ["eastmoney/news", "eastmoney/stock"],
    );
    assert.deepEqual(
      findMatchingSites("news.ycombinator.com", catalog).map((s) => s.name),
      ["hackernews/top"],
    );
    assert.deepEqual(
      findMatchingSites("twitter.com", catalog).map((s) => s.name),
      ["twitter/search"],
    );
    assert.deepEqual(
      findMatchingSites("mobile.twitter.com", catalog).map((s) => s.name),
      ["twitter/search"],
    );
  });

  it("does not false-match unrelated subdomains on multi-tenant hosts or suffix collisions", () => {
    assert.equal(
      matchSiteDomain("other-app.firebaseio.com", { domain: "hacker-news.firebaseio.com" }),
      false,
    );
    assert.equal(matchSiteDomain("evil-reddit.com", { domain: "old.reddit.com" }), false);
    assert.equal(matchSiteDomain("notx.com", { domain: "x.com" }), false);
    assert.equal(matchSiteDomain("localhost", { domain: "x.com" }), false);
  });
});
