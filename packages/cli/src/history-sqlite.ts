import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdtempSync,
  rmSync,
} from "node:fs";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

export interface HistoryDomainResult {
  domain: string;
  visits: number;
  titles: string[];
}

/**
 * 读取历史数据库失败的分类。未找到 History 文件属于正常场景，
 * 直接返回空数组且不触发 `onError`；以下码对应可向用户展示的脱敏提示。
 */
export type HistoryReadErrorCode =
  | "sqlite_unavailable"
  | "copy_failed"
  | "query_failed";

export type HistoryReadReason =
  | "missing_table"
  | "corrupt"
  | "locked"
  | "other";

export interface HistoryReadErrorInfo {
  code: HistoryReadErrorCode;
  reason?: HistoryReadReason;
  /** 固定的、不含绝对路径/用户名/SQL 的用户可读文案。 */
  message: string;
  /** 原始异常，仅在需要调试时由调用方自行处理；默认不展示给终端用户。 */
  cause?: unknown;
}

const HISTORY_ERROR_MESSAGES = {
  sqlite_unavailable:
    "当前 Node.js 运行时不支持内置 SQLite（需要 Node.js 22 或更高版本），已跳过浏览器历史读取。",
  copy_failed:
    "无法复制浏览器历史数据库（文件可能被独占锁定或没有读取权限），已跳过本次历史统计。",
  missing_table:
    "历史数据库中缺少 urls 表（可能不是有效的 Chrome History 文件），已跳过。",
  corrupt: "浏览器历史数据库已损坏或格式无法识别，已跳过。",
  locked:
    "浏览器历史数据库正被占用（SQLITE_BUSY），已跳过；关闭浏览器后重试可获得完整结果。",
  query_failed: "读取浏览器历史数据库失败，已跳过。",
} as const;

/** Chrome 运行时可能处于 WAL 模式，未 checkpoint 的数据在 -wal 侧车文件中。 */
const HISTORY_SIDECAR_SUFFIXES = ["-wal", "-shm"] as const;

export function getHistoryPathCandidates(
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): string[] {
  const localAppData = env.LOCALAPPDATA || "";
  const candidates: string[] = [];

  if (localAppData) {
    // Windows：Chrome/Edge/Brave/Arc 均位于 <LocalAppData>\<Browser>\User Data\<Profile>\History
    candidates.push(
      join(
        localAppData,
        "Google",
        "Chrome",
        "User Data",
        "Default",
        "History",
      ),
      join(
        localAppData,
        "Google",
        "Chrome Beta",
        "User Data",
        "Default",
        "History",
      ),
      join(
        localAppData,
        "Google",
        "Chrome Dev",
        "User Data",
        "Default",
        "History",
      ),
      join(
        localAppData,
        "Google",
        "Chrome SxS",
        "User Data",
        "Default",
        "History",
      ),
      join(
        localAppData,
        "Microsoft",
        "Edge",
        "User Data",
        "Default",
        "History",
      ),
      join(
        localAppData,
        "BraveSoftware",
        "Brave-Browser",
        "User Data",
        "Default",
        "History",
      ),
      join(localAppData, "Arc", "User Data", "Default", "History"),
    );
  }

  // macOS
  candidates.push(
    join(
      home,
      "Library/Application Support/Google/Chrome/Default/History",
    ),
    join(
      home,
      "Library/Application Support/Google/Chrome Beta/Default/History",
    ),
    join(
      home,
      "Library/Application Support/Google/Chrome Dev/Default/History",
    ),
    join(
      home,
      "Library/Application Support/Google/Chrome SxS/Default/History",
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
  );

  // Linux
  candidates.push(
    join(home, ".config/google-chrome/Default/History"),
    join(home, ".config/chromium/Default/History"),
    join(home, ".config/microsoft-edge/Default/History"),
    join(
      home,
      ".config/BraveSoftware/Brave-Browser/Default/History",
    ),
  );

  return candidates;
}

export function findHistoryPath(
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): string | null {
  for (const historyPath of getHistoryPathCandidates(env, home)) {
    if (existsSync(historyPath)) {
      return historyPath;
    }
  }
  return null;
}

function buildTimeWhere(days?: number): string {
  if (!days || days <= 0) {
    return "";
  }

  return `last_visit_time > (strftime('%s', 'now') - ${Math.floor(days)}*86400) * 1000000 + 11644473600000000`;
}

export interface HistoryQueryDeps {
  findHistoryPath?: () => string | null;
  baseTmpDir?: string;
  /** 读取失败时的脱敏回调；缺库（无 History 文件）不会触发。 */
  onError?: (info: HistoryReadErrorInfo) => void;
  /**
   * 测试 seam：在已复制的临时数据库上执行 SQL，返回按列序的字符串行。
   * 生产环境默认使用 Node 内置 node:sqlite。
   */
  queryRows?: (dbPath: string, sql: string) => string[][];
}

export interface GetHistoryDomainsOptions extends HistoryQueryDeps {
  /** Include per-domain page titles in the result (default: omit for a much smaller payload). */
  includeTitles?: boolean;
}

interface NodeSqliteStatement {
  all(): unknown[];
  setReadBigInts?(enabled: boolean): void;
  setReturnArrays?(enabled: boolean): void;
}

interface NodeSqliteDatabase {
  prepare(sql: string): NodeSqliteStatement;
  close(): void;
}

interface NodeSqliteModule {
  DatabaseSync: new (
    path: string,
    options?: { readOnly?: boolean },
  ) => NodeSqliteDatabase;
}

let cachedNodeSqlite: NodeSqliteModule | null | undefined;

/**
 * 懒加载 Node 22+ 内置 SQLite。加载期间临时屏蔽其 ExperimentalWarning
 * （仅在真正读取历史时才加载，避免污染其它 CLI 命令的 stderr）。
 */
function loadNodeSqlite(): NodeSqliteModule | null {
  if (cachedNodeSqlite !== undefined) {
    return cachedNodeSqlite;
  }

  try {
    const require = createRequire(import.meta.url);
    const originalEmitWarning = process.emitWarning;
    process.emitWarning = ((warning: string | Error, ...args: unknown[]) => {
      const text =
        typeof warning === "string" ? warning : warning?.message ?? "";
      if (/sqlite/i.test(text)) {
        return;
      }
      return (
        originalEmitWarning as (
          w: string | Error,
          ...rest: unknown[]
        ) => void
      )(warning, ...args);
    }) as typeof process.emitWarning;

    try {
      cachedNodeSqlite = require("node:sqlite") as NodeSqliteModule;
    } finally {
      process.emitWarning = originalEmitWarning;
    }
  } catch {
    cachedNodeSqlite = null;
  }

  return cachedNodeSqlite;
}

function normalizeCell(value: unknown): string {
  if (value === null || value === undefined) {
    // 与旧 sqlite3 CLI 一致：NULL 输出为空字符串。
    return "";
  }
  if (typeof value === "bigint") {
    return value.toString();
  }
  if (typeof value === "string") {
    return value;
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? String(value) : "";
  }
  return String(value);
}

function rowToStrings(row: unknown): string[] {
  if (Array.isArray(row)) {
    return row.map(normalizeCell);
  }
  if (row && typeof row === "object") {
    // 兼容未开启 setReturnArrays 的运行时：按对象键顺序取值。
    return Object.values(row as Record<string, unknown>).map(normalizeCell);
  }
  return [];
}

function isRetryableOpenError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /unable to open database file|sqlite_readonly|database is locked|sqlite_busy|cannot open/i.test(
    message,
  );
}

function executeQuery(
  sqlite: NodeSqliteModule,
  dbPath: string,
  sql: string,
  readOnly: boolean,
): string[][] {
  const db = new sqlite.DatabaseSync(dbPath, { readOnly });
  try {
    const statement = db.prepare(sql);
    // Chrome 时间戳超过 Number.MAX_SAFE_INTEGER，必须以 bigint 返回再转字符串。
    statement.setReadBigInts?.(true);
    statement.setReturnArrays?.(true);
    const result = statement.all();
    return Array.isArray(result) ? result.map(rowToStrings) : [];
  } finally {
    db.close();
  }
}

function queryWithNodeSqlite(dbPath: string, sql: string): string[][] {
  const sqlite = loadNodeSqlite();
  if (!sqlite) {
    throw new Error(
      "node:sqlite is not available in this Node.js runtime",
    );
  }

  try {
    return executeQuery(sqlite, dbPath, sql, true);
  } catch (firstError) {
    // 只读打开 WAL 副本在个别情况下需要恢复/创建 -shm，退回私有临时文件的读写连接。
    if (isRetryableOpenError(firstError)) {
      return executeQuery(sqlite, dbPath, sql, false);
    }
    throw firstError;
  }
}

/**
 * 复制主库及 WAL 侧车文件。侧车复制失败时 best-effort 忽略，
 * 退回仅主库（可能缺少最近尚未 checkpoint 的访问记录）。
 */
function copyHistoryDatabase(source: string, destination: string): void {
  copyFileSync(source, destination);
  // 临时副本可能继承源文件/umask 的宽松权限，统一收紧为仅当前用户可读写。
  chmodSync(destination, 0o600);

  for (const suffix of HISTORY_SIDECAR_SUFFIXES) {
    const sideSource = `${source}${suffix}`;
    if (!existsSync(sideSource)) {
      continue;
    }
    try {
      const sideDestination = `${destination}${suffix}`;
      copyFileSync(sideSource, sideDestination);
      chmodSync(sideDestination, 0o600);
    } catch {
      // 侧车文件被独占或复制失败不阻断主库读取。
    }
  }
}

/**
 * 把底层异常归类为脱敏的可读错误。stage 标识失败发生在复制还是查询阶段。
 */
export function classifyHistoryError(
  error: unknown,
  stage: "engine" | "copy" | "query",
): HistoryReadErrorInfo {
  const rawMessage =
    error instanceof Error ? error.message : String(error ?? "");

  if (
    stage === "engine" ||
    /node:sqlite|cannot find module 'node:sqlite'|err_module_not_found/i.test(
      rawMessage,
    )
  ) {
    return {
      code: "sqlite_unavailable",
      message: HISTORY_ERROR_MESSAGES.sqlite_unavailable,
      cause: error,
    };
  }

  if (stage === "copy") {
    return {
      code: "copy_failed",
      message: HISTORY_ERROR_MESSAGES.copy_failed,
      cause: error,
    };
  }

  if (/no such table/i.test(rawMessage)) {
    return {
      code: "query_failed",
      reason: "missing_table",
      message: HISTORY_ERROR_MESSAGES.missing_table,
      cause: error,
    };
  }

  if (
    /not a database|database disk image is malformed|file is not a database/i.test(
      rawMessage,
    )
  ) {
    return {
      code: "query_failed",
      reason: "corrupt",
      message: HISTORY_ERROR_MESSAGES.corrupt,
      cause: error,
    };
  }

  if (/sqlite_busy|database is locked|database table is locked/i.test(rawMessage)) {
    return {
      code: "query_failed",
      reason: "locked",
      message: HISTORY_ERROR_MESSAGES.locked,
      cause: error,
    };
  }

  return {
    code: "query_failed",
    reason: "other",
    message: HISTORY_ERROR_MESSAGES.query_failed,
    cause: error,
  };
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
  let stage: "copy" | "query" = "copy";

  try {
    if (!deps.queryRows && loadNodeSqlite() === null) {
      deps.onError?.(
        classifyHistoryError(
          new Error("node:sqlite is not available"),
          "engine",
        ),
      );
      return [];
    }

    tmpDir = mkdtempSync(join(deps.baseTmpDir ?? tmpdir(), "bb-history-"));
    chmodSync(tmpDir, 0o700);
    const tmpPath = join(tmpDir, "history.db");

    copyHistoryDatabase(historyPath, tmpPath);

    stage = "query";
    const rows = deps.queryRows
      ? deps.queryRows(tmpPath, sql)
      : queryWithNodeSqlite(tmpPath, sql);

    return rows
      .map((row) => mapRow(row))
      .filter((item): item is T => item !== null);
  } catch (error) {
    deps.onError?.(classifyHistoryError(error, stage));
    return [];
  } finally {
    if (tmpDir) {
      try {
        rmSync(tmpDir, { recursive: true, force: true });
      } catch {
        // 临时目录清理失败不影响主流程；系统临时目录会自行回收。
      }
    }
  }
}

export function parseTitlesJson(raw: string | undefined): string[] {
  if (!raw) {
    return [];
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }

  if (!Array.isArray(parsed)) {
    return [];
  }

  return Array.from(
    new Set(
      parsed
        .filter((item): item is string => typeof item === "string")
        .map((title) => title.trim())
        .filter(Boolean),
    ),
  ).slice(0, 10);
}

export function getHistoryDomains(
  days?: number,
  options: GetHistoryDomainsOptions = {},
): HistoryDomainResult[] {
  const includeTitles = options.includeTitles ?? false;
  const timeWhere = buildTimeWhere(days);
  const whereClause = timeWhere ? `WHERE ${timeWhere}` : "";
  const selectTitles = includeTitles ? ",\n      json_group_array(title) AS titles" : "";
  const innerTitle = includeTitles ? ",\n        IFNULL(title, '') AS title" : "";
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

    const titles = parseTitlesJson(row[2]);

    return {
      domain: row[0] || "",
      visits: Number(row[1]) || 0,
      titles,
    };
  }, options);
}
