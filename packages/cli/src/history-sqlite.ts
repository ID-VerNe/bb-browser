import { chmodSync, copyFileSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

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

function getHistoryPathCandidates(): string[] {
  const home = homedir();
  const localAppData = process.env.LOCALAPPDATA || "";
  const candidates: string[] = [
    join(home, "Library/Application Support/Google/Chrome/Default/History"),
    join(home, "Library/Application Support/Microsoft Edge/Default/History"),
    join(home, "Library/Application Support/BraveSoftware/Brave-Browser/Default/History"),
    join(home, "Library/Application Support/Arc/User Data/Default/History"),
    join(home, ".config/google-chrome/Default/History"),
  ];

  if (localAppData) {
    candidates.push(
      join(localAppData, "Google/Chrome/User Data/Default/History"),
      join(localAppData, "Microsoft/Edge/User Data/Default/History")
    );
  }

  return candidates;
}

function findHistoryPath(): string | null {
  for (const historyPath of getHistoryPathCandidates()) {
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

export interface HistoryQueryDeps {
  findHistoryPath?: () => string | null;
  execFile?: (
    file: string,
    args: readonly string[],
    options: { encoding: "utf-8"; stdio: ["pipe", "pipe", "pipe"] },
  ) => string;
  baseTmpDir?: string;
}

export interface GetHistoryDomainsOptions extends HistoryQueryDeps {
  /** Include per-domain page titles in the result (default: omit for a much smaller payload). */
  includeTitles?: boolean;
}

export function runHistoryQuery<T>(
  sql: string,
  mapRow: (row: string[]) => T | null,
  deps: HistoryQueryDeps = {},
): T[] {
  const historyPath = (deps.findHistoryPath ?? findHistoryPath)();
  if (!historyPath) {
    return [];
  }

  let tmpDir: string | null = null;

  try {
    tmpDir = mkdtempSync(join(deps.baseTmpDir ?? tmpdir(), "bb-history-"));
    chmodSync(tmpDir, 0o700);
    const tmpPath = join(tmpDir, "history.db");
    copyFileSync(historyPath, tmpPath);
    chmodSync(tmpPath, 0o600);
    const output = deps.execFile
      ? deps.execFile("sqlite3", ["-separator", "\t", tmpPath, sql], {
          encoding: "utf-8",
          stdio: ["pipe", "pipe", "pipe"],
        })
      : execFileSync("sqlite3", ["-separator", "\t", tmpPath, sql], {
          encoding: "utf-8",
          stdio: ["pipe", "pipe", "pipe"],
        });

    return output
      .split("\n")
      .filter(Boolean)
      .map((line) => mapRow(line.split("\t")))
      .filter((item): item is T => item !== null);
  } catch {
    return [];
  } finally {
    if (tmpDir) {
      try {
        rmSync(tmpDir, { recursive: true, force: true });
      } catch {}
    }
  }
}

export function searchHistory(
  query?: string,
  days?: number,
  deps: HistoryQueryDeps = {},
): HistorySearchResult[] {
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
      url,
      REPLACE(IFNULL(title, ''), char(9), ' '),
      IFNULL(visit_count, 0),
      IFNULL(last_visit_time, 0)
    FROM urls
    ${whereClause}
    ORDER BY last_visit_time DESC
    LIMIT 100;
  `.trim();

  return runHistoryQuery(sql, (row) => {
    if (row.length < 4) {
      return null;
    }

    const chromeTimestamp = Number(row[3]) || 0;
    return {
      url: row[0] || "",
      title: row[1] || "",
      visitCount: Number(row[2]) || 0,
      lastVisitTime: chromeTimestamp > 0 ? chromeTimestamp / 1000000 - 11644473600 : 0,
    };
  }, deps);
}

export function getHistoryDomains(
  days?: number,
  options: GetHistoryDomainsOptions = {},
): HistoryDomainResult[] {
  const includeTitles = options.includeTitles ?? false;
  const timeWhere = buildTimeWhere(days);
  const whereClause = timeWhere ? `WHERE ${timeWhere}` : "";
  const selectTitles = includeTitles ? ",\n      GROUP_CONCAT(title, char(31)) AS titles" : "";
  const innerTitle = includeTitles ? ",\n        REPLACE(IFNULL(title, ''), char(31), ' ') AS title" : "";
  const sql = `
    SELECT
      domain,
      SUM(visit_count) AS visits${selectTitles}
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
        IFNULL(visit_count, 0) AS visit_count${innerTitle}
      FROM urls
      ${whereClause}
    )
    WHERE domain != ''
    GROUP BY domain
    ORDER BY visits DESC
    LIMIT 50;
  `.trim();

  if (!includeTitles) {
    return runHistoryQuery(sql, (row) => {
      if (row.length < 2) {
        return null;
      }

      return {
        domain: row[0] || "",
        visits: Number(row[1]) || 0,
        titles: [],
      };
    }, options);
  }

  return runHistoryQuery(sql, (row) => {
    if (row.length < 3) {
      return null;
    }

    const titles = row[2]
      ? Array.from(new Set(row[2].split(String.fromCharCode(31)).map((title) => title.trim()).filter(Boolean))).slice(0, 10)
      : [];

    return {
      domain: row[0] || "",
      visits: Number(row[1]) || 0,
      titles,
    };
  }, options);
}
