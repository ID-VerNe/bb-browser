import { copyFileSync, existsSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export interface HistorySearchResult {
  url: string;
  title: string;
  visitCount: number;
  lastVisitTime: number;
}

export interface HistoryDomainResult {
  domain: string;
  visits: number;
  titles: string[];
}

export type HistoryQueryStatus = "ok" | "no_history_file" | "read_error";

export type HistorySqliteEngine = "node:sqlite" | "sql.js";

export interface HistoryQueryResult<T> {
  status: HistoryQueryStatus;
  items: T[];
  historyPath?: string;
  engine?: HistorySqliteEngine;
  error?: string;
}

export interface HistoryQueryOptions {
  /** Override the history file path (primarily for tests). */
  historyPath?: string;
  /** Override candidate search paths (primarily for tests). */
  candidatePaths?: string[];
  /** Override SQLite engine selection (`"auto"` tries `node:sqlite` then `sql.js`). */
  engine?: "auto" | HistorySqliteEngine;
  /** Override environment variables for path discovery (tests). */
  env?: NodeJS.ProcessEnv;
  /** Override home directory for path discovery (tests). */
  home?: string;
  /** Override temp directory for database copies (tests). */
  tempDir?: string;
}

interface NodeSqliteModule {
  DatabaseSync: new (
    path: string,
    options?: { readOnly?: boolean },
  ) => {
    prepare(sql: string): { all(): Array<Record<string, unknown>> };
    close(): void;
  };
}

let cachedNodeSqlite: Promise<NodeSqliteModule | null> | null = null;
let cachedSqlJs: Promise<import("sql.js/dist/sql-wasm-browser.js").SqlJsStatic> | null = null;

export function getHistoryPathCandidates(
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): string[] {
  const localAppData = env.LOCALAPPDATA || "";
  const candidates: string[] = [];

  if (localAppData) {
    candidates.push(
      join(localAppData, "Google", "Chrome", "User Data", "Default", "History"),
      join(localAppData, "Microsoft", "Edge", "User Data", "Default", "History"),
      join(localAppData, "BraveSoftware", "Brave-Browser", "User Data", "Default", "History"),
    );
  }

  candidates.push(
    join(home, "Library/Application Support/Google/Chrome/Default/History"),
    join(home, "Library/Application Support/Microsoft Edge/Default/History"),
    join(home, "Library/Application Support/BraveSoftware/Brave-Browser/Default/History"),
    join(home, "Library/Application Support/Arc/User Data/Default/History"),
    join(home, ".config/google-chrome/Default/History"),
    join(home, ".config/chromium/Default/History"),
    join(home, ".config/microsoft-edge/Default/History"),
  );

  return candidates;
}

export function findHistoryPath(options: HistoryQueryOptions = {}): string | null {
  if (options.historyPath !== undefined) {
    return existsSync(options.historyPath) ? options.historyPath : null;
  }

  const candidates = options.candidatePaths ?? getHistoryPathCandidates(options.env, options.home);
  for (const historyPath of candidates) {
    if (existsSync(historyPath)) {
      return historyPath;
    }
  }
  return null;
}

function sqlEscape(value: string): string {
  return value.replace(/'/g, "''");
}

function buildTimeWhere(days?: number): string {
  if (!days || days <= 0) {
    return "";
  }

  return `last_visit_time > (strftime('%s', 'now') - ${Math.floor(days)}*86400) * 1000000 + 11644473600000000`;
}

async function loadNodeSqlite(): Promise<NodeSqliteModule | null> {
  if (!cachedNodeSqlite) {
    cachedNodeSqlite = (async () => {
      try {
        const specifier = "node:sqlite";
        const mod = (await import(specifier)) as Partial<NodeSqliteModule>;
        if (typeof mod.DatabaseSync === "function") {
          return mod as NodeSqliteModule;
        }
        return null;
      } catch {
        return null;
      }
    })();
  }
  return cachedNodeSqlite;
}

function resolveSqlJsWasmBinary(): Uint8Array {
  // 1. Bundled dist/cli.js or packages/cli/dist/index.js: wasm sits alongside the bundle
  try {
    const siblingWasm = join(dirname(fileURLToPath(import.meta.url)), "sql-wasm-browser.wasm");
    if (existsSync(siblingWasm)) {
      return readFileSync(siblingWasm);
    }
  } catch {
    // Fall through to node_modules resolution
  }

  // 2. Development / tsx from source: resolve from installed sql.js package
  const req = createRequire(import.meta.url);
  const pkgWasm = req.resolve("sql.js/dist/sql-wasm-browser.wasm");
  return readFileSync(pkgWasm);
}

async function loadSqlJs(): Promise<import("sql.js/dist/sql-wasm-browser.js").SqlJsStatic> {
  if (!cachedSqlJs) {
    cachedSqlJs = (async () => {
      const mod = await import("sql.js/dist/sql-wasm-browser.js");
      const initSqlJs =
        typeof mod.default === "function"
          ? mod.default
          : (mod as unknown as typeof mod.default);
      const wasmBinary = resolveSqlJsWasmBinary();
      return initSqlJs({ wasmBinary });
    })();
  }
  return cachedSqlJs;
}

async function queryWithNodeSqlite(
  dbPath: string,
  sql: string,
): Promise<Array<Record<string, unknown>>> {
  const sqlite = await loadNodeSqlite();
  if (!sqlite) {
    throw new Error("node:sqlite is not available in this Node.js runtime");
  }
  const db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
  try {
    const stmt = db.prepare(sql);
    return stmt.all();
  } finally {
    db.close();
  }
}

async function queryWithSqlJs(
  dbPath: string,
  sql: string,
): Promise<Array<Record<string, unknown>>> {
  const SQL = await loadSqlJs();
  const data = readFileSync(dbPath);
  const db = new SQL.Database(data);
  try {
    const results = db.exec(sql);
    if (results.length === 0) return [];
    const { columns, values } = results[0];
    return values.map((row) => {
      const record: Record<string, unknown> = {};
      for (let i = 0; i < columns.length; i++) {
        record[columns[i]] = row[i];
      }
      return record;
    });
  } finally {
    db.close();
  }
}

async function executeSqliteQuery(
  dbPath: string,
  sql: string,
  preferredEngine: "auto" | HistorySqliteEngine = "auto",
): Promise<{ engine: HistorySqliteEngine; rows: Array<Record<string, unknown>> }> {
  if (preferredEngine === "node:sqlite") {
    return {
      engine: "node:sqlite",
      rows: await queryWithNodeSqlite(dbPath, sql),
    };
  }
  if (preferredEngine === "sql.js") {
    return {
      engine: "sql.js",
      rows: await queryWithSqlJs(dbPath, sql),
    };
  }

  const nodeSqlite = await loadNodeSqlite();
  if (nodeSqlite) {
    const db = new nodeSqlite.DatabaseSync(dbPath, { readOnly: true });
    try {
      return {
        engine: "node:sqlite",
        rows: db.prepare(sql).all(),
      };
    } finally {
      db.close();
    }
  }

  return {
    engine: "sql.js",
    rows: await queryWithSqlJs(dbPath, sql),
  };
}

function asString(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === null || value === undefined) return "";
  return String(value);
}

function asNumber(value: unknown): number {
  if (typeof value === "number") return Number.isFinite(value) ? value : 0;
  if (typeof value === "bigint") return Number(value);
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

async function runHistoryQuery<T>(
  sql: string,
  mapRow: (row: Record<string, unknown>) => T | null,
  options: HistoryQueryOptions = {},
): Promise<HistoryQueryResult<T>> {
  const historyPath = findHistoryPath(options);
  if (!historyPath) {
    return {
      status: "no_history_file",
      items: [],
    };
  }

  const baseTmpDir = options.tempDir ?? tmpdir();
  const tmpPath = join(
    baseTmpDir,
    `bb-history-${Date.now()}-${Math.random().toString(36).slice(2)}.db`,
  );

  try {
    copyFileSync(historyPath, tmpPath);
    const { engine, rows } = await executeSqliteQuery(tmpPath, sql, options.engine ?? "auto");
    const items = rows
      .map((row) => mapRow(row))
      .filter((item): item is T => item !== null);
    return {
      status: "ok",
      items,
      historyPath,
      engine,
    };
  } catch (error) {
    return {
      status: "read_error",
      items: [],
      historyPath,
      error: error instanceof Error ? error.message : String(error),
    };
  } finally {
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      // Best-effort cleanup of temp history copy
    }
  }
}

export async function querySearchHistory(
  query?: string,
  days?: number,
  options: HistoryQueryOptions = {},
): Promise<HistoryQueryResult<HistorySearchResult>> {
  const conditions: string[] = [];
  const trimmedQuery = query?.trim();

  if (trimmedQuery) {
    const escapedQuery = sqlEscape(trimmedQuery);
    conditions.push(`(url LIKE '%${escapedQuery}%' OR title LIKE '%${escapedQuery}%')`);
  }

  const timeWhere = buildTimeWhere(days);
  if (timeWhere) {
    conditions.push(timeWhere);
  }

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
  const sql = `
    SELECT
      url AS url,
      REPLACE(IFNULL(title, ''), char(9), ' ') AS title,
      IFNULL(visit_count, 0) AS visit_count,
      IFNULL(last_visit_time, 0) AS last_visit_time
    FROM urls
    ${whereClause}
    ORDER BY last_visit_time DESC
    LIMIT 100;
  `.trim();

  return runHistoryQuery(
    sql,
    (row) => {
      const chromeTimestamp = asNumber(row.last_visit_time);
      return {
        url: asString(row.url),
        title: asString(row.title),
        visitCount: asNumber(row.visit_count),
        lastVisitTime: chromeTimestamp > 0 ? chromeTimestamp / 1000000 - 11644473600 : 0,
      };
    },
    options,
  );
}

export async function searchHistory(
  query?: string,
  days?: number,
  options: HistoryQueryOptions = {},
): Promise<HistorySearchResult[]> {
  const result = await querySearchHistory(query, days, options);
  return result.items;
}

export async function queryHistoryDomains(
  days?: number,
  options: HistoryQueryOptions = {},
): Promise<HistoryQueryResult<HistoryDomainResult>> {
  const timeWhere = buildTimeWhere(days);
  const whereClause = timeWhere ? `WHERE ${timeWhere}` : "";
  const sql = `
    SELECT
      domain AS domain,
      SUM(visit_count) AS visits,
      GROUP_CONCAT(title, char(31)) AS titles
    FROM (
      SELECT
        CASE
          WHEN instr(url, '//') > 0 AND instr(substr(url, instr(url, '//') + 2), '/') > 0
            THEN substr(
              substr(url, instr(url, '//') + 2),
              1,
              instr(substr(url, instr(url, '//') + 2), '/') - 1
            )
          WHEN instr(url, '//') > 0 THEN substr(url, instr(url, '//') + 2)
          WHEN instr(url, '/') > 0 THEN substr(url, 1, instr(url, '/') - 1)
          ELSE url
        END AS domain,
        IFNULL(visit_count, 0) AS visit_count,
        REPLACE(IFNULL(title, ''), char(31), ' ') AS title
      FROM urls
      ${whereClause}
    )
    WHERE domain != ''
    GROUP BY domain
    ORDER BY visits DESC
    LIMIT 50;
  `.trim();

  return runHistoryQuery(
    sql,
    (row) => {
      const domain = asString(row.domain);
      if (!domain) return null;
      const rawTitles = asString(row.titles);
      const titles = rawTitles
        ? Array.from(
            new Set(
              rawTitles
                .split(String.fromCharCode(31))
                .map((title) => title.trim())
                .filter(Boolean),
            ),
          ).slice(0, 10)
        : [];

      return {
        domain,
        visits: asNumber(row.visits),
        titles,
      };
    },
    options,
  );
}

export async function getHistoryDomains(
  days?: number,
  options: HistoryQueryOptions = {},
): Promise<HistoryDomainResult[]> {
  const result = await queryHistoryDomains(days, options);
  return result.items;
}
