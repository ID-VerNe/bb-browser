import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

import {
  getHistoryDomains,
  runHistoryQuery,
  searchHistory,
} from "../history-sqlite.js";

function hasSqlite3(): boolean {
  const res = spawnSync("sqlite3", ["--version"], { stdio: "ignore" });
  return res.status === 0;
}

describe("runHistoryQuery temp dir isolation and subprocess safety", () => {
  let root: string;
  let fakeHistoryPath: string;
  let baseTmpDir: string;

  before(() => {
    root = mkdtempSync(join(tmpdir(), "bb-history-unit-"));
    fakeHistoryPath = join(root, "History");
    baseTmpDir = join(root, "tmp");
    writeFileSync(fakeHistoryPath, "fake-sqlite-bytes");
    // Ensure baseTmpDir exists
    const probe = mkdtempSync(join(root, "tmp-"));
    rmSync(probe, { recursive: true, force: true });
    baseTmpDir = root;
  });

  after(() => {
    if (root) {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("creates 0700 temp dir and 0600 db copy, calls sqlite3 via execFileSync argv, and cleans up", () => {
    let observedDir = "";
    let observedPath = "";
    let observedFile = "";
    let observedArgs: readonly string[] = [];
    let observedDirMode = 0;
    let observedFileMode = 0;

    const results = runHistoryQuery(
      "SELECT 1;",
      (row) => row.join("|"),
      {
        findHistoryPath: () => fakeHistoryPath,
        baseTmpDir,
        execFile: (file, args, options) => {
          observedFile = file;
          observedArgs = args;
          assert.equal(options.encoding, "utf-8");
          assert.deepEqual(options.stdio, ["pipe", "pipe", "pipe"]);

          observedPath = args[2];
          observedDir = dirname(observedPath);
          assert.ok(basename(observedDir).startsWith("bb-history-"));
          assert.equal(existsSync(observedPath), true);

          if (process.platform !== "win32") {
            observedDirMode = statSync(observedDir).mode & 0o777;
            observedFileMode = statSync(observedPath).mode & 0o777;
          }

          return "a\tb\n";
        },
      },
    );

    assert.equal(observedFile, "sqlite3");
    assert.deepEqual(observedArgs, ["-separator", "\t", observedPath, "SELECT 1;"]);
    assert.deepEqual(results, ["a|b"]);

    if (process.platform !== "win32") {
      assert.equal(observedDirMode, 0o700);
      assert.equal(observedFileMode, 0o600);
    }

    assert.equal(existsSync(observedDir), false, "temp dir should be removed after query");
    const leftovers = readdirSync(baseTmpDir).filter((name) => name.startsWith("bb-history-"));
    assert.deepEqual(leftovers, []);
  });

  it("cleans up private temp dir and returns [] when sqlite3 throws", () => {
    let observedDir = "";

    const results = runHistoryQuery(
      "SELECT 1;",
      (row) => row,
      {
        findHistoryPath: () => fakeHistoryPath,
        baseTmpDir,
        execFile: (_file, args) => {
          observedDir = dirname(args[2]);
          assert.equal(existsSync(observedDir), true);
          throw new Error("sqlite3 failed");
        },
      },
    );

    assert.deepEqual(results, []);
    assert.ok(observedDir.length > 0);
    assert.equal(existsSync(observedDir), false, "temp dir should be removed on error");
  });

  it("returns [] when no history database exists", () => {
    let called = false;
    const results = runHistoryQuery(
      "SELECT 1;",
      (row) => row,
      {
        findHistoryPath: () => null,
        execFile: () => {
          called = true;
          return "";
        },
      },
    );

    assert.deepEqual(results, []);
    assert.equal(called, false);
  });
});

describe("searchHistory & getHistoryDomains with real sqlite3", () => {
  const skip = !hasSqlite3() ? "sqlite3 not available" : false;
  let root: string;
  let historyDbPath: string;
  let baseTmpDir: string;

  before(() => {
    if (skip) return;
    root = mkdtempSync(join(tmpdir(), "bb-history-real-"));
    historyDbPath = join(root, "History");
    baseTmpDir = root;

    // Chrome timestamp = (unix_seconds + 11644473600) * 1000000
    const nowChromeUs = (Math.floor(Date.now() / 1000) + 11644473600) * 1000000;

    const initSql = `
      CREATE TABLE urls (
        id INTEGER PRIMARY KEY,
        url TEXT NOT NULL,
        title TEXT,
        visit_count INTEGER DEFAULT 0,
        last_visit_time INTEGER DEFAULT 0
      );
      INSERT INTO urls (url, title, visit_count, last_visit_time) VALUES
        ('https://github.com/ID-VerNe/bb-browser', 'bb-browser repo', 10, ${nowChromeUs}),
        ('https://example.com/dollar', 'literal $(id) title', 3, ${nowChromeUs - 1000}),
        ('https://example.com/backtick', 'literal \`uname\` title', 2, ${nowChromeUs - 2000}),
        ('https://example.com/backslash', 'path\\to\\"quoted\\"', 4, ${nowChromeUs - 3000}),
        ('https://example.com/quote', 'it''s a single quote', 5, ${nowChromeUs - 4000});
    `;

    execFileSync("sqlite3", [historyDbPath, initSql], { stdio: "pipe" });
  });

  after(() => {
    if (root) {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("handles $(...) command substitution payload without executing a shell", { skip }, () => {
    const marker = join(root, "pwned-dollar");
    const injected = searchHistory(`$(touch ${marker})`, undefined, {
      findHistoryPath: () => historyDbPath,
      baseTmpDir,
    });
    assert.deepEqual(injected, []);
    assert.equal(existsSync(marker), false, "shell command inside $() must not execute");

    const literal = searchHistory("$(id)", undefined, {
      findHistoryPath: () => historyDbPath,
      baseTmpDir,
    });
    assert.equal(literal.length, 1);
    assert.equal(literal[0].url, "https://example.com/dollar");
    assert.equal(literal[0].title, "literal $(id) title");
  });

  it("handles backtick payload without executing a shell", { skip }, () => {
    const marker = join(root, "pwned-backtick");
    const injected = searchHistory(`\`touch ${marker}\``, undefined, {
      findHistoryPath: () => historyDbPath,
      baseTmpDir,
    });
    assert.deepEqual(injected, []);
    assert.equal(existsSync(marker), false, "shell command inside backticks must not execute");

    const literal = searchHistory("`uname`", undefined, {
      findHistoryPath: () => historyDbPath,
      baseTmpDir,
    });
    assert.equal(literal.length, 1);
    assert.equal(literal[0].url, "https://example.com/backtick");
  });

  it("handles backslashes and double quotes without breaking out of arguments", { skip }, () => {
    const marker = join(root, "pwned-backslash");
    const injected = searchHistory(`\\"; touch ${marker}; #`, undefined, {
      findHistoryPath: () => historyDbPath,
      baseTmpDir,
    });
    assert.deepEqual(injected, []);
    assert.equal(existsSync(marker), false, "backslash-quote payload must not execute");

    const literal = searchHistory(`path\\to\\"quoted\\"`, undefined, {
      findHistoryPath: () => historyDbPath,
      baseTmpDir,
    });
    assert.equal(literal.length, 1);
    assert.equal(literal[0].url, "https://example.com/backslash");
  });

  it("escapes single quotes via sqlEscape and matches literal single-quote titles", { skip }, () => {
    const literal = searchHistory("it's a single quote", undefined, {
      findHistoryPath: () => historyDbPath,
      baseTmpDir,
    });
    assert.equal(literal.length, 1);
    assert.equal(literal[0].url, "https://example.com/quote");
  });

  it("aggregates domains in getHistoryDomains and leaves no temp dirs behind", { skip }, () => {
    const domains = getHistoryDomains(30, {
      findHistoryPath: () => historyDbPath,
      baseTmpDir,
    });
    assert.equal(domains.length, 2);
    assert.equal(domains[0].domain, "example.com");
    assert.equal(domains[0].visits, 14);
    assert.equal(domains[1].domain, "github.com");
    assert.equal(domains[1].visits, 10);

    const leftovers = readdirSync(baseTmpDir).filter((name) => name.startsWith("bb-history-"));
    assert.deepEqual(leftovers, []);
  });
});

describe("getHistoryDomains title omission and payload size", () => {
  const skip = !hasSqlite3() ? "sqlite3 not available" : false;
  const CHROME_EPOCH_OFFSET_US = 11644473600000000n;
  let workDir: string;

  function toChromeTimestamp(unixSeconds: number): string {
    return (BigInt(Math.floor(unixSeconds)) * 1000000n + CHROME_EPOCH_OFFSET_US).toString();
  }

  function createSqliteDb(dbPath: string, sql: string): void {
    execFileSync("sqlite3", [dbPath], {
      input: sql,
      stdio: ["pipe", "pipe", "pipe"],
    });
  }

  before(() => {
    workDir = mkdtempSync(join(tmpdir(), "bb-history-sqlite-test-"));
  });

  after(() => {
    if (workDir) rmSync(workDir, { recursive: true, force: true });
  });

  it("handles 20,000+ URLs across 50 domains without ENOBUFS and keeps stdout below 2 KiB", { skip }, () => {
    const dbPath = join(workDir, "large-history.db");
    const nowSec = Math.floor(Date.now() / 1000);
    const recentTs = toChromeTimestamp(nowSec - 3600);
    const domainCount = 50;
    const urlsPerDomain = 400; // 20,000 URLs total
    const longTitleSuffix = "A".repeat(80);

    const lines: string[] = [
      "PRAGMA synchronous = OFF;",
      "PRAGMA journal_mode = MEMORY;",
      "CREATE TABLE urls (id INTEGER PRIMARY KEY, url TEXT, title TEXT, visit_count INTEGER, last_visit_time INTEGER);",
      "BEGIN TRANSACTION;",
    ];

    for (let d = 1; d <= domainCount; d++) {
      const domain = `site${String(d).padStart(2, "0")}.example.com`;
      const visitsPerUrl = d; // distinct totals: d * 400
      for (let u = 1; u <= urlsPerDomain; u++) {
        const url = `https://${domain}/page/${u}`;
        const title = `Title ${d}-${u} ${longTitleSuffix}`;
        lines.push(
          `INSERT INTO urls (url, title, visit_count, last_visit_time) VALUES ('${url}', '${title}', ${visitsPerUrl}, ${recentTs});`,
        );
      }
    }

    lines.push("COMMIT;");
    createSqliteDb(dbPath, lines.join("\n"));

    const results = getHistoryDomains(30, { findHistoryPath: () => dbPath });

    assert.equal(results.length, domainCount);
    for (let i = 0; i < domainCount; i++) {
      const expectedDomainNum = domainCount - i;
      const expectedDomain = `site${String(expectedDomainNum).padStart(2, "0")}.example.com`;
      const expectedVisits = expectedDomainNum * urlsPerDomain;
      assert.equal(results[i].domain, expectedDomain);
      assert.equal(results[i].visits, expectedVisits);
      assert.deepEqual(results[i].titles, []);
    }

    // Verify 2-column TSV payload size stays well below 2 KiB (>1,000x smaller than 1,790,090 bytes)
    const serializedTsv = results.map((r) => `${r.domain}\t${r.visits}\n`).join("");
    const payloadBytes = Buffer.byteLength(serializedTsv, "utf-8");
    assert.ok(payloadBytes < 2048, `Expected TSV payload < 2048 bytes, got ${payloadBytes}`);
  });

  it("filters by days window", { skip }, () => {
    const dbPath = join(workDir, "days-filter.db");
    const nowSec = Math.floor(Date.now() / 1000);
    const twoDaysAgo = toChromeTimestamp(nowSec - 2 * 86400);
    const twentyDaysAgo = toChromeTimestamp(nowSec - 20 * 86400);

    createSqliteDb(
      dbPath,
      `
      CREATE TABLE urls (id INTEGER PRIMARY KEY, url TEXT, title TEXT, visit_count INTEGER, last_visit_time INTEGER);
      INSERT INTO urls (url, title, visit_count, last_visit_time) VALUES
        ('https://recent.example.com/a', 'Recent A', 5, ${twoDaysAgo}),
        ('https://recent.example.com/b', 'Recent B', 3, ${twoDaysAgo}),
        ('https://old.example.com/a', 'Old A', 100, ${twentyDaysAgo});
      `,
    );

    const last7Days = getHistoryDomains(7, { findHistoryPath: () => dbPath });
    assert.deepEqual(last7Days, [{ domain: "recent.example.com", visits: 8, titles: [] }]);

    const last30Days = getHistoryDomains(30, { findHistoryPath: () => dbPath });
    assert.deepEqual(last30Days, [
      { domain: "old.example.com", visits: 100, titles: [] },
      { domain: "recent.example.com", visits: 8, titles: [] },
    ]);
  });

  it("returns empty array for missing database path", { skip }, () => {
    const missingPath = join(workDir, "does-not-exist.db");
    assert.deepEqual(getHistoryDomains(30, { findHistoryPath: () => missingPath }), []);
    assert.deepEqual(getHistoryDomains(30, { findHistoryPath: () => "" }), []);
  });

  it("preserves URL domain extraction and null visit_count handling", { skip }, () => {
    const dbPath = join(workDir, "edge-cases.db");
    const nowSec = Math.floor(Date.now() / 1000);
    const recentTs = toChromeTimestamp(nowSec - 60);

    createSqliteDb(
      dbPath,
      `
      CREATE TABLE urls (id INTEGER PRIMARY KEY, url TEXT, title TEXT, visit_count INTEGER, last_visit_time INTEGER);
      INSERT INTO urls (url, title, visit_count, last_visit_time) VALUES
        ('https://no-trailing-slash.example.com', 'No Slash', 4, ${recentTs}),
        ('no-scheme.example.com/path/to/page', 'No Scheme', 3, ${recentTs}),
        ('bare-host.example.com', 'Bare Host', 2, ${recentTs}),
        ('https://null-visits.example.com/x', 'Null Visits', NULL, ${recentTs}),
        ('', 'Empty URL', 99, ${recentTs});
      `,
    );

    const results = getHistoryDomains(30, { findHistoryPath: () => dbPath });
    assert.deepEqual(results, [
      { domain: "no-trailing-slash.example.com", visits: 4, titles: [] },
      { domain: "no-scheme.example.com", visits: 3, titles: [] },
      { domain: "bare-host.example.com", visits: 2, titles: [] },
      { domain: "null-visits.example.com", visits: 0, titles: [] },
    ]);
  });

  it("supports includeTitles: true with deduplication and 10-title cap", { skip }, () => {
    const dbPath = join(workDir, "include-titles.db");
    const nowSec = Math.floor(Date.now() / 1000);
    const recentTs = toChromeTimestamp(nowSec - 60);

    const inserts: string[] = [
      "CREATE TABLE urls (id INTEGER PRIMARY KEY, url TEXT, title TEXT, visit_count INTEGER, last_visit_time INTEGER);",
      // Duplicate, blank, and whitespace-padded titles plus 12 distinct titles
      `INSERT INTO urls (url, title, visit_count, last_visit_time) VALUES ('https://docs.example.com/0', '  ', 1, ${recentTs});`,
      `INSERT INTO urls (url, title, visit_count, last_visit_time) VALUES ('https://docs.example.com/null', NULL, 1, ${recentTs});`,
      `INSERT INTO urls (url, title, visit_count, last_visit_time) VALUES ('https://docs.example.com/dup1', '  Alpha  ', 2, ${recentTs});`,
      `INSERT INTO urls (url, title, visit_count, last_visit_time) VALUES ('https://docs.example.com/dup2', 'Alpha', 3, ${recentTs});`,
    ];

    for (let i = 1; i <= 12; i++) {
      inserts.push(
        `INSERT INTO urls (url, title, visit_count, last_visit_time) VALUES ('https://docs.example.com/p${i}', 'Page ${i}', 1, ${recentTs});`,
      );
    }

    createSqliteDb(dbPath, inserts.join("\n"));

    const results = getHistoryDomains(30, { findHistoryPath: () => dbPath, includeTitles: true });
    assert.equal(results.length, 1);
    assert.equal(results[0].domain, "docs.example.com");
    assert.equal(results[0].visits, 1 + 1 + 2 + 3 + 12);
    assert.equal(results[0].titles.length, 10);
    assert.equal(new Set(results[0].titles).size, 10);
    assert.equal(results[0].titles[0], "Alpha");
  });
});
