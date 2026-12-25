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
