import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import * as shared from "@bb-browser/shared";
import {
  buildSiteRecommendations,
  composeOpenClawSiteScript,
  composeSiteScript,
  formatSiteRecommendText,
  getAllSites,
  parseSiteMeta,
  scanSites,
} from "../commands/site.js";
import {
  findHistoryPath,
  getHistoryPathCandidates,
  queryHistoryDomains,
  querySearchHistory,
} from "../history-sqlite.js";

/**
 * Create a real Chrome-schema SQLite History database using sql.js so tests
 * work identically on Node 18, 20, and 22 without needing sqlite3 CLI.
 */
async function createChromeHistoryDb(
  dbPath: string,
  entries: Array<{ url: string; title: string; visitCount: number; daysAgo?: number }>,
): Promise<void> {
  const mod = await import("sql.js/dist/sql-wasm-browser.js");
  const initSqlJs = typeof mod.default === "function" ? mod.default : (mod as unknown as typeof mod.default);
  const { createRequire } = await import("node:module");
  const { readFileSync } = await import("node:fs");
  const req = createRequire(import.meta.url);
  const wasmBinary = readFileSync(req.resolve("sql.js/dist/sql-wasm-browser.wasm"));
  const SQL = await initSqlJs({ wasmBinary });
  const db = new SQL.Database();
  try {
    db.run(`
      CREATE TABLE urls (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        url LONGVARCHAR,
        title LONGVARCHAR,
        visit_count INTEGER DEFAULT 0 NOT NULL,
        last_visit_time INTEGER NOT NULL
      );
    `);
    const nowUnix = Math.floor(Date.now() / 1000);
    for (const entry of entries) {
      const daysAgo = entry.daysAgo ?? 1;
      const chromeTime = (nowUnix - daysAgo * 86400) * 1000000 + 11644473600000000;
      const escapedUrl = entry.url.replace(/'/g, "''");
      const escapedTitle = entry.title.replace(/'/g, "''");
      db.run(
        `INSERT INTO urls (url, title, visit_count, last_visit_time) VALUES ('${escapedUrl}', '${escapedTitle}', ${entry.visitCount}, ${chromeTime});`,
      );
    }
    const exported = (db as unknown as { export(): Uint8Array }).export();
    writeFileSync(dbPath, Buffer.from(exported));
  } finally {
    db.close();
  }
}

describe("CLI imports shared site-adapter helpers from @bb-browser/shared", () => {
  it("reuses the exact same scanning and script-composition functions", () => {
    assert.equal(getAllSites, shared.getAllSites);
    assert.equal(scanSites, shared.scanSites);
    assert.equal(parseSiteMeta, shared.parseSiteMeta);
    assert.equal(composeSiteScript, shared.composeSiteScript);
  });
});

describe("composeOpenClawSiteScript (--openclaw helper injection)", () => {
  it("prepends sibling _helper.js for twitter/* and xueqiu/* adapters", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bb-openclaw-helper-"));
    try {
      const twitterDir = join(dir, "twitter");
      const xueqiuDir = join(dir, "xueqiu");
      mkdirSync(twitterDir, { recursive: true });
      mkdirSync(xueqiuDir, { recursive: true });

      writeFileSync(
        join(twitterDir, "_helper.js"),
        `function findGraphQLQueryId(op, fb) { return op + ':' + fb; }
async function findTransactionIdGenerator() { return () => 'tx-123'; }\n`,
        "utf-8",
      );
      const twitterSearch = join(twitterDir, "search.js");
      writeFileSync(
        twitterSearch,
        `/* @meta\n{"name":"twitter/search","domain":"x.com","args":{"query":{"required":true}}}\n*/\nasync function(args) {
          const qid = findGraphQLQueryId('SearchTimeline', 'fallback');
          const gen = await findTransactionIdGenerator();
          return { qid, tx: gen(), query: args.query };
        }`,
        "utf-8",
      );

      writeFileSync(
        join(xueqiuDir, "_helper.js"),
        `function xueqiuJson(url) { return Promise.resolve({ ok: true, url }); }\n`,
        "utf-8",
      );
      const xueqiuHot = join(xueqiuDir, "hot.js");
      writeFileSync(
        xueqiuHot,
        `/* @meta\n{"name":"xueqiu/hot","domain":"xueqiu.com","args":{}}\n*/\nasync function() { return await xueqiuJson('/v4/statuses/public_timeline_by_category.json'); }`,
        "utf-8",
      );

      const twScript = composeOpenClawSiteScript(twitterSearch, { query: "claude code" });
      assert.equal(twScript.includes("function findGraphQLQueryId"), true);
      assert.equal(twScript.includes("async function findTransactionIdGenerator"), true);
      assert.equal(twScript.includes("@meta"), false);
      const twFn = new Function(`return (${twScript});`)() as () => Promise<unknown>;
      assert.deepEqual(await twFn(), {
        qid: "SearchTimeline:fallback",
        tx: "tx-123",
        query: "claude code",
      });

      const xqScript = composeOpenClawSiteScript(xueqiuHot, {});
      assert.equal(xqScript.includes("function xueqiuJson"), true);
      assert.equal(xqScript.includes("@meta"), false);
      const xqFn = new Function(`return (${xqScript});`)() as () => Promise<unknown>;
      assert.deepEqual(await xqFn(), {
        ok: true,
        url: "/v4/statuses/public_timeline_by_category.json",
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("wraps all real bb-sites twitter/* and xueqiu/* adapters with _helper.js when bb-sites is present", () => {
    const bbSitesDir = resolve(process.cwd(), "../../..", "bb-sites");
    if (!existsSync(join(bbSitesDir, "twitter", "_helper.js"))) return;

    const sites = scanSites(bbSitesDir, "community");
    assert.equal(
      sites.some((s) => s.name.endsWith("/_helper") || s.name.includes("/_")),
      false,
      "underscore-prefixed helpers must never appear in scanned sites",
    );

    const twitterSites = sites.filter((s) => s.name.startsWith("twitter/"));
    const xueqiuSites = sites.filter((s) => s.name.startsWith("xueqiu/"));
    assert.ok(twitterSites.length >= 9, `expected >= 9 twitter adapters, got ${twitterSites.length}`);
    assert.ok(xueqiuSites.length >= 6, `expected >= 6 xueqiu adapters, got ${xueqiuSites.length}`);

    const twitterHelper = shared.readSiteHelperScript(twitterSites[0].filePath).trim();
    const xueqiuHelper = shared.readSiteHelperScript(xueqiuSites[0].filePath).trim();
    assert.ok(twitterHelper.includes("function findGraphQLQueryId"));
    assert.ok(xueqiuHelper.includes("function xueqiuJson"));

    for (const site of twitterSites) {
      const script = composeOpenClawSiteScript(site.filePath, {});
      assert.equal(script.includes(twitterHelper), true, site.name);
      assert.doesNotThrow(() => new Function(`return (${script});`), `syntax error in ${site.name}`);
    }

    for (const site of xueqiuSites) {
      const script = composeOpenClawSiteScript(site.filePath, {});
      assert.equal(script.includes(xueqiuHelper), true, site.name);
      assert.doesNotThrow(() => new Function(`return (${script});`), `syntax error in ${site.name}`);
    }
  });
});

describe("buildSiteRecommendations & formatSiteRecommendText", () => {
  const sampleSites: shared.SiteMeta[] = [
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
      name: "eastmoney/stock",
      description: "Eastmoney stock",
      domain: "quote.eastmoney.com",
      args: {},
      filePath: "/sites/eastmoney/stock.js",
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

  it("matches www.reddit.com, www.zhihu.com, movie.douban.com, quote.eastmoney.com, news.ycombinator.com, and twitter.com", () => {
    const historyResult = {
      status: "ok" as const,
      items: [
        { domain: "www.reddit.com", visits: 50, titles: [] },
        { domain: "www.zhihu.com", visits: 40, titles: [] },
        { domain: "movie.douban.com", visits: 30, titles: [] },
        { domain: "quote.eastmoney.com", visits: 25, titles: [] },
        { domain: "news.ycombinator.com", visits: 20, titles: [] },
        { domain: "twitter.com", visits: 15, titles: [] },
        { domain: "notion.so", visits: 12, titles: [] },
      ],
    };

    const output = buildSiteRecommendations(historyResult, sampleSites, 30);
    assert.equal(output.days, 30);
    assert.equal(output.diagnostic, undefined);
    assert.deepEqual(
      output.available.map((a) => a.domain),
      [
        "www.reddit.com",
        "www.zhihu.com",
        "movie.douban.com",
        "quote.eastmoney.com",
        "news.ycombinator.com",
        "twitter.com",
      ],
    );
    assert.deepEqual(output.not_available, [{ domain: "notion.so", visits: 12 }]);
  });

  it("returns structured diagnostic and actionable guidance when history file is missing", () => {
    const output = buildSiteRecommendations({ status: "no_history_file", items: [] }, sampleSites, 30);
    assert.equal(output.days, 30);
    assert.deepEqual(output.available, []);
    assert.deepEqual(output.not_available, []);
    assert.equal(output.diagnostic?.status, "no_history_file");

    const text = formatSiteRecommendText(output);
    assert.equal(text.includes("未找到受支持的本地浏览器历史记录文件"), true);
    assert.equal(text.includes("bb-browser site list"), true);
  });

  it("returns structured diagnostic and actionable guidance when database read fails", () => {
    const output = buildSiteRecommendations(
      { status: "read_error", items: [], error: "database is locked" },
      sampleSites,
      14,
    );
    assert.equal(output.days, 14);
    assert.deepEqual(output.available, []);
    assert.deepEqual(output.not_available, []);
    assert.equal(output.diagnostic?.status, "read_error");
    assert.equal(output.diagnostic?.error, "database is locked");

    const text = formatSiteRecommendText(output);
    assert.equal(text.includes("database is locked"), true);
    assert.equal(text.includes("bb-browser site list"), true);
  });
});

describe("cross-platform SQLite history reader", () => {
  it("discovers Windows LOCALAPPDATA Chrome and Edge History paths", () => {
    const dir = mkdtempSync(join(tmpdir(), "bb-win-history-"));
    try {
      const edgeHistoryDir = join(dir, "Microsoft", "Edge", "User Data", "Default");
      mkdirSync(edgeHistoryDir, { recursive: true });
      const edgeHistory = join(edgeHistoryDir, "History");
      writeFileSync(edgeHistory, "", "utf-8");

      const candidates = getHistoryPathCandidates({ LOCALAPPDATA: dir }, join(dir, "empty-home"));
      assert.equal(
        candidates.some((p) => p.includes(join("Google", "Chrome", "User Data", "Default", "History"))),
        true,
      );
      assert.equal(
        candidates.some((p) => p.includes(join("Microsoft", "Edge", "User Data", "Default", "History"))),
        true,
      );

      const found = findHistoryPath({ env: { LOCALAPPDATA: dir }, home: join(dir, "empty-home") });
      assert.equal(found, edgeHistory);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reads Chrome History via sql.js WASM fallback and cleans up temp copy", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bb-sqlite-wasm-"));
    const tempCopyDir = join(dir, "tmp-copies");
    mkdirSync(tempCopyDir, { recursive: true });
    const historyDb = join(dir, "History");

    try {
      await createChromeHistoryDb(historyDb, [
        { url: "https://www.reddit.com/r/typescript", title: "TypeScript", visitCount: 30 },
        { url: "https://news.ycombinator.com/news", title: "Hacker News", visitCount: 20 },
        { url: "https://twitter.com/home", title: "Twitter", visitCount: 10 },
      ]);

      const domainRes = await queryHistoryDomains(30, {
        historyPath: historyDb,
        engine: "sql.js",
        tempDir: tempCopyDir,
      });
      assert.equal(domainRes.status, "ok");
      assert.equal(domainRes.engine, "sql.js");
      assert.deepEqual(
        domainRes.items.map((i) => ({ domain: i.domain, visits: i.visits })),
        [
          { domain: "www.reddit.com", visits: 30 },
          { domain: "news.ycombinator.com", visits: 20 },
          { domain: "twitter.com", visits: 10 },
        ],
      );

      const searchRes = await querySearchHistory("Hacker", 30, {
        historyPath: historyDb,
        engine: "sql.js",
        tempDir: tempCopyDir,
      });
      assert.equal(searchRes.status, "ok");
      assert.equal(searchRes.items.length, 1);
      assert.equal(searchRes.items[0].url, "https://news.ycombinator.com/news");

      // Temp copy must be cleaned up
      assert.deepEqual(readdirSync(tempCopyDir), []);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reads Chrome History via auto engine (node:sqlite on Node 22.5+, sql.js on Node 18-21)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bb-sqlite-auto-"));
    const historyDb = join(dir, "History");
    try {
      await createChromeHistoryDb(historyDb, [
        { url: "https://www.zhihu.com/hot", title: "知乎热榜", visitCount: 42 },
      ]);

      const res = await queryHistoryDomains(30, { historyPath: historyDb, engine: "auto" });
      assert.equal(res.status, "ok");
      assert.ok(res.engine === "node:sqlite" || res.engine === "sql.js");
      assert.equal(res.items.length, 1);
      assert.equal(res.items[0].domain, "www.zhihu.com");
      assert.equal(res.items[0].visits, 42);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("returns no_history_file when no database exists", async () => {
    const res = await queryHistoryDomains(30, { historyPath: "/nonexistent/bb-browser/History" });
    assert.equal(res.status, "no_history_file");
    assert.deepEqual(res.items, []);
  });

  it("returns read_error and still cleans up temp copy when database is corrupted", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bb-sqlite-corrupt-"));
    const tempCopyDir = join(dir, "tmp-copies");
    mkdirSync(tempCopyDir, { recursive: true });
    const corruptDb = join(dir, "History");
    writeFileSync(corruptDb, "this is not a valid sqlite database", "utf-8");

    try {
      const res = await queryHistoryDomains(30, {
        historyPath: corruptDb,
        engine: "sql.js",
        tempDir: tempCopyDir,
      });
      assert.equal(res.status, "read_error");
      assert.deepEqual(res.items, []);
      assert.ok(res.error && res.error.length > 0);
      assert.deepEqual(readdirSync(tempCopyDir), []);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
