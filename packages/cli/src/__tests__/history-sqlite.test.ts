import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import {
  classifyHistoryError,
  findHistoryPath,
  getHistoryDomains,
  getHistoryPathCandidates,
  parseTitlesJson,
  runHistoryQuery,
  type HistoryReadErrorInfo,
} from "../history-sqlite.js";

// node:sqlite 仅 Node 22+ 可用；测试 fixture 直接通过 createRequire 加载，
// 避免依赖 @types/node 20 的类型声明。
const testRequire = createRequire(import.meta.url);
const originalEmitWarning = process.emitWarning;
process.emitWarning = ((warning: unknown, ...args: unknown[]) => {
  const text =
    typeof warning === "string"
      ? warning
      : warning instanceof Error
        ? warning.message
        : "";
  if (/sqlite/i.test(text)) {
    return;
  }
  return (originalEmitWarning as (...a: unknown[]) => void)(
    warning,
    ...args,
  );
}) as typeof process.emitWarning;

let DatabaseSyncCtor: (new (path: string) => TestSqliteDb) | null = null;
try {
  DatabaseSyncCtor = testRequire("node:sqlite").DatabaseSync;
} catch {
  DatabaseSyncCtor = null;
}
const sqliteAvailable = typeof DatabaseSyncCtor === "function";

interface TestSqliteStatement {
  run(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
}
interface TestSqliteDb {
  exec(sql: string): void;
  prepare(sql: string): TestSqliteStatement;
  close(): void;
}

const CHROME_EPOCH_OFFSET_US = 11644473600000000n;
function chromeTimestamp(unixSeconds: number): bigint {
  return BigInt(unixSeconds) * 1000000n + CHROME_EPOCH_OFFSET_US;
}

interface HistoryRow {
  url: string;
  title?: string | null;
  visits: number;
  lastVisit?: bigint;
}

function openTestDb(dbPath: string): TestSqliteDb {
  assert.ok(DatabaseSyncCtor, "node:sqlite should be available");
  return new DatabaseSyncCtor(dbPath);
}

function createHistoryDb(dbPath: string, rows: HistoryRow[]): void {
  const db = openTestDb(dbPath);
  try {
    db.exec(
      `CREATE TABLE urls (
        id INTEGER PRIMARY KEY,
        url TEXT NOT NULL,
        title TEXT,
        visit_count INTEGER DEFAULT 0,
        last_visit_time INTEGER DEFAULT 0
      );`,
    );
    const insert = db.prepare(
      "INSERT INTO urls (url, title, visit_count, last_visit_time) VALUES (?, ?, ?, ?)",
    );
    const nowSec = Math.floor(Date.now() / 1000);
    for (const row of rows) {
      insert.run(
        row.url,
        row.title === undefined ? null : row.title,
        row.visits,
        row.lastVisit ?? chromeTimestamp(nowSec),
      );
    }
  } finally {
    db.close();
  }
}

describe("getHistoryPathCandidates cross-platform paths", () => {
  it("includes Windows Chrome/Edge/Brave/Arc Default profiles", () => {
    const env = { LOCALAPPDATA: "C:\\Users\\tester\\AppData\\Local" };
    const home = "C:\\Users\\tester";
    const paths = getHistoryPathCandidates(env, home);

    for (const expected of [
      join(
        env.LOCALAPPDATA,
        "Google",
        "Chrome",
        "User Data",
        "Default",
        "History",
      ),
      join(
        env.LOCALAPPDATA,
        "Google",
        "Chrome Beta",
        "User Data",
        "Default",
        "History",
      ),
      join(
        env.LOCALAPPDATA,
        "Microsoft",
        "Edge",
        "User Data",
        "Default",
        "History",
      ),
      join(
        env.LOCALAPPDATA,
        "BraveSoftware",
        "Brave-Browser",
        "User Data",
        "Default",
        "History",
      ),
      join(env.LOCALAPPDATA, "Arc", "User Data", "Default", "History"),
    ]) {
      assert.ok(paths.includes(expected), `missing Windows candidate: ${expected}`);
    }
  });

  it("includes macOS Chrome/Edge/Brave/Arc paths", () => {
    const home = "/Users/tester";
    const paths = getHistoryPathCandidates({}, home);

    for (const expected of [
      join(
        home,
        "Library/Application Support/Google/Chrome/Default/History",
      ),
      join(
        home,
        "Library/Application Support/Microsoft Edge/Default/History",
      ),
      join(
        home,
        "Library/Application Support/BraveSoftware/Brave-Browser/Default/History",
      ),
      join(
        home,
        "Library/Application Support/Arc/User Data/Default/History",
      ),
    ]) {
      assert.ok(paths.includes(expected), `missing macOS candidate: ${expected}`);
    }
  });

  it("includes Linux Chrome/Chromium/Edge/Brave paths", () => {
    const home = "/home/tester";
    const paths = getHistoryPathCandidates({}, home);

    for (const expected of [
      join(home, ".config/google-chrome/Default/History"),
      join(home, ".config/chromium/Default/History"),
      join(home, ".config/microsoft-edge/Default/History"),
      join(
        home,
        ".config/BraveSoftware/Brave-Browser/Default/History",
      ),
    ]) {
      assert.ok(paths.includes(expected), `missing Linux candidate: ${expected}`);
    }
  });

  it("returns the first existing History file and null when absent", () => {
    const root = mkdtempSync(join(tmpdir(), "bb-history-paths-"));
    try {
      const localAppData = join(root, "AppData", "Local");
      const home = join(root, "home");
      const chromeHistory = join(
        localAppData,
        "Google",
        "Chrome",
        "User Data",
        "Default",
        "History",
      );
      mkdirSync(dirname(chromeHistory), { recursive: true });
      writeFileSync(chromeHistory, "sqlite-bytes");

      const found = findHistoryPath(
        { LOCALAPPDATA: localAppData },
        home,
      );
      assert.equal(found, chromeHistory);

      const emptyRoot = mkdtempSync(join(tmpdir(), "bb-history-no-path-"));
      try {
        assert.equal(
          findHistoryPath(
            { LOCALAPPDATA: join(emptyRoot, "local") },
            join(emptyRoot, "home"),
          ),
          null,
        );
      } finally {
        rmSync(emptyRoot, { recursive: true, force: true });
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("runHistoryQuery temp copy isolation and error classification", () => {
  let root: string;
  let fakeHistoryPath: string;

  before(() => {
    root = mkdtempSync(join(tmpdir(), "bb-history-unit-"));
    fakeHistoryPath = join(root, "History");
    writeFileSync(fakeHistoryPath, "fake-sqlite-bytes");
    // WAL 侧车也应被复制并收紧权限。
    writeFileSync(`${fakeHistoryPath}-wal`, "fake-wal");
    writeFileSync(`${fakeHistoryPath}-shm`, "fake-shm");
  });

  after(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("creates private temp dir/file, queries via seam, and cleans up", () => {
    let observedDir = "";
    let observedDirMode = 0;
    let observedFileMode = 0;

    const results = runHistoryQuery(
      "SELECT 1;",
      (row) => row.join("|"),
      {
        findHistoryPath: () => fakeHistoryPath,
        baseTmpDir: root,
        queryRows: (dbPath) => {
          observedDir = dirname(dbPath);
          assert.ok(existsSync(dbPath), "copied db should exist during query");
          if (process.platform !== "win32") {
            observedDirMode = statSync(observedDir).mode & 0o777;
            observedFileMode = statSync(dbPath).mode & 0o777;
            for (const suffix of ["-wal", "-shm"]) {
              const sidePath = `${dbPath}${suffix}`;
              if (existsSync(sidePath)) {
                assert.equal(
                  statSync(sidePath).mode & 0o777,
                  0o600,
                  `${suffix} sidecar should be 0600`,
                );
              }
            }
          }
          return [
            ["a", "b"],
            ["c", "d"],
          ];
        },
      },
    );

    assert.deepEqual(results, ["a|b", "c|d"]);

    if (process.platform !== "win32") {
      assert.equal(observedDirMode, 0o700);
      assert.equal(observedFileMode, 0o600);
    }

    assert.equal(existsSync(observedDir), false, "temp dir removed after query");
    const leftovers = readdirSync(root).filter((name) =>
      name.startsWith("bb-history-"),
    );
    assert.deepEqual(leftovers, []);
  });

  it("cleans up and reports query error when the query throws", () => {
    let observedDir = "";
    const errors: HistoryReadErrorInfo[] = [];

    const results = runHistoryQuery(
      "SELECT 1;",
      (row) => row,
      {
        findHistoryPath: () => fakeHistoryPath,
        baseTmpDir: root,
        queryRows: (dbPath) => {
          observedDir = dirname(dbPath);
          throw new Error("boom");
        },
        onError: (info) => {
          errors.push(info);
        },
      },
    );

    assert.deepEqual(results, []);
    assert.ok(observedDir);
    assert.equal(existsSync(observedDir), false, "temp dir removed on error");
    assert.equal(errors[0]?.code, "query_failed");
    assert.equal(errors[0]?.reason, "other");
  });

  it("returns [] and does not call onError when no history file exists", () => {
    let called = false;
    const results = runHistoryQuery(
      "SELECT 1;",
      (row) => row,
      {
        findHistoryPath: () => null,
        onError: () => {
          called = true;
        },
      },
    );

    assert.deepEqual(results, []);
    assert.equal(called, false);
  });

  it("classifies copy failures without leaking the absolute path", () => {
    const directoryAsHistory = join(root, "a-directory");
    mkdirSync(directoryAsHistory);
    const errors: HistoryReadErrorInfo[] = [];

    const results = runHistoryQuery(
      "SELECT 1;",
      (row) => row,
      {
        findHistoryPath: () => directoryAsHistory,
        baseTmpDir: root,
        onError: (info) => {
          errors.push(info);
        },
      },
    );

    assert.deepEqual(results, []);
    assert.equal(errors[0]?.code, "copy_failed");
    assert.ok(errors[0]?.message.length > 0);
    assert.ok(
      !errors[0].message.includes(root),
      "user-facing message must not contain the temp/home absolute path",
    );
  });

  it("classifies engine, copy, missing-table, corrupt and locked errors", () => {
    assert.equal(
      classifyHistoryError(new Error("node:sqlite unavailable"), "engine")
        .code,
      "sqlite_unavailable",
    );
    assert.equal(
      classifyHistoryError(new Error("EBUSY copy failed"), "copy").code,
      "copy_failed",
    );

    const missingTable = classifyHistoryError(
      new Error("no such table: urls"),
      "query",
    );
    assert.equal(missingTable.code, "query_failed");
    assert.equal(missingTable.reason, "missing_table");

    const corrupt = classifyHistoryError(
      new Error("file is not a database"),
      "query",
    );
    assert.equal(corrupt.reason, "corrupt");

    const locked = classifyHistoryError(
      new Error("SQLITE_BUSY: database is locked"),
      "query",
    );
    assert.equal(locked.reason, "locked");

    const other = classifyHistoryError(new Error("weird failure"), "query");
    assert.equal(other.reason, "other");

    for (const info of [
      missingTable,
      corrupt,
      locked,
      other,
      classifyHistoryError(new Error("x"), "copy"),
    ]) {
      assert.ok(!/[A-Za-z]:\\|\/Users\/|\/home\//.test(info.message));
    }
  });
});

describe("getHistoryDomains with real node:sqlite fixtures", () => {
  const skip = !sqliteAvailable
    ? "node:sqlite is not available in this Node runtime"
    : false;

  let workDir: string;

  before(() => {
    workDir = mkdtempSync(join(tmpdir(), "bb-history-real-"));
  });

  after(() => {
    rmSync(workDir, { recursive: true, force: true });
  });

  it("aggregates domains and leaves no temp dirs behind", { skip }, () => {
    const dbPath = join(workDir, "agg.db");
    const nowSec = Math.floor(Date.now() / 1000);
    createHistoryDb(dbPath, [
      {
        url: "https://github.com/ID-VerNe/bb-browser",
        title: "bb-browser repo",
        visits: 10,
        lastVisit: chromeTimestamp(nowSec),
      },
      {
        url: "https://example.com/dollar",
        title: "literal $(id) title",
        visits: 3,
        lastVisit: chromeTimestamp(nowSec - 1),
      },
      {
        url: "https://example.com/backtick",
        title: "literal `uname` title",
        visits: 2,
        lastVisit: chromeTimestamp(nowSec - 2),
      },
      {
        url: "https://example.com/backslash",
        title: 'path\\to\\"quoted\\"',
        visits: 4,
        lastVisit: chromeTimestamp(nowSec - 3),
      },
      {
        url: "https://example.com/quote",
        title: "it's a single quote",
        visits: 5,
        lastVisit: chromeTimestamp(nowSec - 4),
      },
    ]);

    const domains = getHistoryDomains(30, {
      findHistoryPath: () => dbPath,
      baseTmpDir: workDir,
    });

    assert.equal(domains.length, 2);
    assert.equal(domains[0].domain, "example.com");
    assert.equal(domains[0].visits, 14);
    assert.deepEqual(domains[0].titles, []);
    assert.equal(domains[1].domain, "github.com");
    assert.equal(domains[1].visits, 10);

    const leftovers = readdirSync(workDir).filter((name) =>
      name.startsWith("bb-history-"),
    );
    assert.deepEqual(leftovers, []);
  });

  it("filters by days window", { skip }, () => {
    const dbPath = join(workDir, "days.db");
    const nowSec = Math.floor(Date.now() / 1000);
    createHistoryDb(dbPath, [
      {
        url: "https://recent.example.com/a",
        title: "Recent A",
        visits: 5,
        lastVisit: chromeTimestamp(nowSec - 2 * 86400),
      },
      {
        url: "https://recent.example.com/b",
        title: "Recent B",
        visits: 3,
        lastVisit: chromeTimestamp(nowSec - 2 * 86400),
      },
      {
        url: "https://old.example.com/a",
        title: "Old A",
        visits: 100,
        lastVisit: chromeTimestamp(nowSec - 20 * 86400),
      },
    ]);

    assert.deepEqual(
      getHistoryDomains(7, { findHistoryPath: () => dbPath }),
      [{ domain: "recent.example.com", visits: 8, titles: [] }],
    );

    assert.deepEqual(
      getHistoryDomains(30, { findHistoryPath: () => dbPath }),
      [
        { domain: "old.example.com", visits: 100, titles: [] },
        { domain: "recent.example.com", visits: 8, titles: [] },
      ],
    );
  });

  it("handles NULL visit_count and URL domain edge cases", { skip }, () => {
    const dbPath = join(workDir, "edge.db");
    createHistoryDb(dbPath, [
      {
        url: "https://no-trailing-slash.example.com",
        title: "No Slash",
        visits: 4,
      },
      {
        url: "no-scheme.example.com/path/to/page",
        title: "No Scheme",
        visits: 3,
      },
      { url: "bare-host.example.com", title: "Bare Host", visits: 2 },
      {
        url: "https://null-visits.example.com/x",
        title: "Null Visits",
        visits: 0,
      },
      { url: "", title: "Empty URL", visits: 99 },
    ]);

    // 直接写 NULL visit_count，覆盖 IFNULL 分支。
    const db = openTestDb(dbPath);
    db.exec(
      "UPDATE urls SET visit_count = NULL WHERE url = 'https://null-visits.example.com/x';",
    );
    db.close();

    assert.deepEqual(
      getHistoryDomains(30, { findHistoryPath: () => dbPath }),
      [
        { domain: "no-trailing-slash.example.com", visits: 4, titles: [] },
        { domain: "no-scheme.example.com", visits: 3, titles: [] },
        { domain: "bare-host.example.com", visits: 2, titles: [] },
        { domain: "null-visits.example.com", visits: 0, titles: [] },
      ],
    );
  });

  it("deduplicates and caps titles at 10", { skip }, () => {
    const dbPath = join(workDir, "titles.db");
    const rows: HistoryRow[] = [
      { url: "https://docs.example.com/0", title: "  ", visits: 1 },
      { url: "https://docs.example.com/null", title: null, visits: 1 },
      { url: "https://docs.example.com/dup1", title: "  Alpha  ", visits: 2 },
      { url: "https://docs.example.com/dup2", title: "Alpha", visits: 3 },
    ];
    for (let i = 1; i <= 12; i++) {
      rows.push({
        url: `https://docs.example.com/p${i}`,
        title: `Page ${i}`,
        visits: 1,
      });
    }
    createHistoryDb(dbPath, rows);

    const results = getHistoryDomains(30, {
      findHistoryPath: () => dbPath,
      includeTitles: true,
    });

    assert.equal(results.length, 1);
    assert.equal(results[0].domain, "docs.example.com");
    assert.equal(results[0].visits, 1 + 1 + 2 + 3 + 12);
    assert.equal(results[0].titles.length, 10);
    assert.equal(new Set(results[0].titles).size, 10);
    assert.equal(results[0].titles[0], "Alpha");
  });

  it("preserves titles with tabs, newlines, quotes, backslashes and char(31)", {
    skip,
  }, () => {
    const dbPath = join(workDir, "special.db");
    createHistoryDb(dbPath, [
      {
        url: "https://special.example.com/1",
        title: "Tab\tSeparated",
        visits: 2,
      },
      {
        url: "https://special.example.com/2",
        title: "Line1\nLine2",
        visits: 3,
      },
      {
        url: "https://special.example.com/3",
        title: 'Quoted "double" and \'single\'',
        visits: 4,
      },
      {
        url: "https://special.example.com/4",
        title: "Path\\to\\file",
        visits: 5,
      },
      {
        url: "https://special.example.com/5",
        title: "Unit\x1fSeparator",
        visits: 6,
      },
    ]);

    const results = getHistoryDomains(30, {
      findHistoryPath: () => dbPath,
      includeTitles: true,
    });

    assert.equal(results.length, 1);
    assert.equal(results[0].visits, 20);
    assert.deepEqual(results[0].titles, [
      "Tab\tSeparated",
      "Line1\nLine2",
      'Quoted "double" and \'single\'',
      "Path\\to\\file",
      "Unit\x1fSeparator",
    ]);
  });

  it("returns empty array for a valid database with no urls rows", { skip }, () => {
    const dbPath = join(workDir, "empty-rows.db");
    createHistoryDb(dbPath, []);

    assert.deepEqual(
      getHistoryDomains(30, { findHistoryPath: () => dbPath }),
      [],
    );
  });

  it("reports missing urls table and corrupt file via onError", { skip }, () => {
    const noTablePath = join(workDir, "no-table.db");
    const db = openTestDb(noTablePath);
    db.exec("CREATE TABLE other(x INTEGER);");
    db.close();

    const corruptPath = join(workDir, "corrupt.db");
    writeFileSync(corruptPath, "this is not a sqlite database");

    const errors: Array<{ reason?: string; message: string }> = [];

    assert.deepEqual(
      getHistoryDomains(30, {
        findHistoryPath: () => noTablePath,
        onError: (info) => errors.push(info),
      }),
      [],
    );
    assert.deepEqual(
      getHistoryDomains(30, {
        findHistoryPath: () => corruptPath,
        onError: (info) => errors.push(info),
      }),
      [],
    );

    assert.equal(errors[0]?.reason, "missing_table");
    assert.equal(errors[1]?.reason, "corrupt");
    for (const info of errors) {
      assert.ok(!info.message.includes(workDir));
    }
  });

  it("reads a live WAL database by copying sidecar files", { skip }, () => {
    const dbPath = join(workDir, "wal-History");
    const writer = openTestDb(dbPath);
    writer.exec("PRAGMA journal_mode=WAL;");
    writer.exec(
      "CREATE TABLE urls (id INTEGER PRIMARY KEY, url TEXT, title TEXT, visit_count INTEGER, last_visit_time INTEGER);",
    );
    const nowSec = Math.floor(Date.now() / 1000);
    const stmt = writer.prepare(
      "INSERT INTO urls (url, title, visit_count, last_visit_time) VALUES (?, ?, ?, ?)",
    );
    stmt.run(
      "https://wal.example.com/page",
      "WAL page",
      9,
      chromeTimestamp(nowSec),
    );
    // 保持写连接打开（不 close），模拟 Chrome 运行中。

    try {
      const results = getHistoryDomains(30, {
        findHistoryPath: () => dbPath,
        baseTmpDir: workDir,
      });
      assert.deepEqual(results, [
        { domain: "wal.example.com", visits: 9, titles: [] },
      ]);
    } finally {
      writer.close();
    }
  });

  it("copies and queries the database while a write transaction is held", {
    skip,
  }, () => {
    const dbPath = join(workDir, "locked-History");
    createHistoryDb(dbPath, [
      { url: "https://locked.example.com/x", visits: 2, title: "X" },
    ]);

    const writer = openTestDb(dbPath);
    writer.exec("BEGIN IMMEDIATE;");
    try {
      const errors: unknown[] = [];
      const results = getHistoryDomains(30, {
        findHistoryPath: () => dbPath,
        baseTmpDir: workDir,
        onError: (info) => errors.push(info),
      });
      assert.deepEqual(results, [
        { domain: "locked.example.com", visits: 2, titles: [] },
      ]);
      assert.deepEqual(errors, []);
    } finally {
      writer.exec("ROLLBACK;");
      writer.close();
    }
  });

  it("returns Chrome timestamps as decimal strings without BigInt range errors", {
    skip,
  }, () => {
    const dbPath = join(workDir, "bigint.db");
    createHistoryDb(dbPath, [
      {
        url: "https://ts.example.com/x",
        visits: 1,
        lastVisit: 12345678901234567n,
      },
    ]);

    const values = runHistoryQuery(
      "SELECT last_visit_time AS t FROM urls",
      (row) => row[0],
      { findHistoryPath: () => dbPath, baseTmpDir: workDir },
    );
    assert.deepEqual(values, ["12345678901234567"]);
  });
});

describe("parseTitlesJson defensive parsing", () => {
  it("returns [] for empty, invalid JSON and non-arrays", () => {
    assert.deepEqual(parseTitlesJson(undefined), []);
    assert.deepEqual(parseTitlesJson(""), []);
    assert.deepEqual(parseTitlesJson("{not-valid-json"), []);
    assert.deepEqual(parseTitlesJson('{"title":"nope"}'), []);
  });

  it("filters, trims, dedupes and caps at 10", () => {
    const raw = JSON.stringify([
      null,
      42,
      "  Kept  ",
      "Kept",
      "",
      "   ",
      ...Array.from({ length: 12 }, (_, i) => `Page ${i + 1}`),
    ]);
    assert.deepEqual(parseTitlesJson(raw), [
      "Kept",
      ...Array.from({ length: 9 }, (_, i) => `Page ${i + 1}`),
    ]);
  });
});
