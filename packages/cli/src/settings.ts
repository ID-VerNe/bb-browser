/**
 * Local CLI settings (~/.bb-browser/config.json) and the update-check interval
 * (#38 / #199).
 *
 * The registry check window defaults to 6h. Users can change it with
 * `bb-browser config set update-interval <duration>`; the env var
 * `BB_BROWSER_UPDATE_INTERVAL` overrides the file for one environment without
 * mutating it. Resolution order: env > config.json > default (6h).
 */

import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { CliUsageError } from "./cli-errors.js";

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

export const DEFAULT_UPDATE_INTERVAL_MS = 6 * HOUR_MS;
export const MIN_UPDATE_INTERVAL_MS = MINUTE_MS;
export const MAX_UPDATE_INTERVAL_MS = 30 * DAY_MS;
export const UPDATE_INTERVAL_ENV = "BB_BROWSER_UPDATE_INTERVAL";
/** CLI / JSON key; the config file stores the camelCase `updateInterval`. */
export const UPDATE_INTERVAL_KEY = "update-interval";

const DURATION_RE = /^(\d+)([mhd])$/;
const UNIT_MS: Record<string, number> = { m: MINUTE_MS, h: HOUR_MS, d: DAY_MS };

export interface UpdateIntervalResolution {
  /** Canonical duration string, e.g. "6h" / "30m" / "2d". */
  value: string;
  ms: number;
  source: "env" | "config" | "default";
  default: string;
  configPath: string;
  /** Non-fatal problem with an env/config value that was ignored. */
  warning?: string;
}

export interface LoadConfigResult {
  configPath: string;
  /** Valid, canonical settings parsed from the file. */
  settings: { updateInterval?: string };
  /** File exists but is not a JSON object. */
  corrupt: boolean;
  /** Stored `updateInterval` failed validation and was ignored. */
  invalidUpdateInterval?: string;
}

export function defaultConfigPath(): string {
  return join(homedir(), ".bb-browser", "config.json");
}

/**
 * Parse `<positive integer><m|h|d>` into milliseconds. Returns null when the
 * format is wrong or the value is outside [1 minute, 30 days].
 */
export function parseDuration(raw: string): number | null {
  const match = DURATION_RE.exec(raw.trim());
  if (!match) return null;
  const amount = Number(match[1]);
  if (!Number.isSafeInteger(amount) || amount <= 0) return null;
  const ms = amount * UNIT_MS[match[2]];
  if (!Number.isSafeInteger(ms)) return null;
  if (ms < MIN_UPDATE_INTERVAL_MS || ms > MAX_UPDATE_INTERVAL_MS) return null;
  return ms;
}

/** Canonical formatting: whole days, else whole hours, else minutes. */
export function formatDuration(ms: number): string {
  if (ms % DAY_MS === 0) return `${ms / DAY_MS}d`;
  if (ms % HOUR_MS === 0) return `${ms / HOUR_MS}h`;
  return `${Math.round(ms / MINUTE_MS)}m`;
}

export const DEFAULT_UPDATE_INTERVAL = formatDuration(DEFAULT_UPDATE_INTERVAL_MS);

export function parseUpdateInterval(raw: string): { value: string; ms: number } {
  const ms = parseDuration(raw);
  if (ms === null) {
    throw new CliUsageError(
      `无效的更新间隔: ${JSON.stringify(raw)}`,
      "格式：<正整数><m|h|d>，范围 1m ~ 30d（例如 30m、6h、1d）",
    );
  }
  return { value: formatDuration(ms), ms };
}

export function loadConfig(
  configPath: string = defaultConfigPath(),
): LoadConfigResult {
  const result: LoadConfigResult = {
    configPath,
    settings: {},
    corrupt: false,
  };
  let text: string;
  try {
    text = readFileSync(configPath, "utf8");
  } catch {
    // Missing file is the normal "no overrides" case.
    return result;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    result.corrupt = true;
    return result;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    result.corrupt = true;
    return result;
  }
  const raw = (parsed as Record<string, unknown>).updateInterval;
  if (raw === undefined) return result;
  if (typeof raw === "string") {
    const ms = parseDuration(raw);
    if (ms !== null) {
      result.settings.updateInterval = formatDuration(ms);
    } else {
      result.invalidUpdateInterval = raw;
    }
  } else {
    result.invalidUpdateInterval = JSON.stringify(raw);
  }
  return result;
}

/**
 * Write or remove `updateInterval` in config.json, preserving unknown keys for
 * forward compatibility. `value === undefined` removes the key (restores the
 * default). Uses a temp file + rename so concurrent CLI invocations never see
 * a half-written file.
 */
export function writeUpdateInterval(
  value: string | undefined,
  configPath: string = defaultConfigPath(),
): { value?: string; ms?: number } {
  const parsed = value === undefined ? undefined : parseUpdateInterval(value);
  let existing: Record<string, unknown> = {};
  try {
    const raw = JSON.parse(readFileSync(configPath, "utf8"));
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      existing = raw as Record<string, unknown>;
    }
  } catch {
    // Missing or corrupt file: start from a clean object.
  }

  if (parsed) {
    existing.updateInterval = parsed.value;
  } else {
    delete existing.updateInterval;
  }

  const tmp = `${configPath}.${process.pid}.tmp`;
  try {
    mkdirSync(dirname(configPath), { recursive: true });
    writeFileSync(tmp, `${JSON.stringify(existing, null, 2)}\n`, "utf8");
    renameSync(tmp, configPath);
  } catch (error) {
    try { unlinkSync(tmp); } catch {}
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`无法写入配置文件 ${configPath}: ${message}`);
  }
  return parsed ?? {};
}

export interface ResolveUpdateIntervalOptions {
  env?: NodeJS.ProcessEnv;
  configPath?: string;
}

/**
 * Effective update-check interval: env > config.json > 6h default. Never
 * throws: invalid values are ignored with a warning so a bad config file or
 * environment variable cannot break every command.
 */
export function resolveUpdateInterval(
  options: ResolveUpdateIntervalOptions = {},
): UpdateIntervalResolution {
  const env = options.env ?? process.env;
  const configPath = options.configPath ?? defaultConfigPath();
  const warnings: string[] = [];

  const rawEnv = env[UPDATE_INTERVAL_ENV];
  if (rawEnv !== undefined && rawEnv.trim() !== "") {
    const ms = parseDuration(rawEnv);
    if (ms !== null) {
      return {
        value: formatDuration(ms),
        ms,
        source: "env",
        default: DEFAULT_UPDATE_INTERVAL,
        configPath,
      };
    }
    warnings.push(
      `忽略无效的 ${UPDATE_INTERVAL_ENV}=${JSON.stringify(rawEnv)}（格式：<正整数><m|h|d>，范围 1m ~ 30d）`,
    );
  }

  const loaded = loadConfig(configPath);
  if (loaded.corrupt) {
    warnings.push(`配置文件 ${configPath} 无法解析，已使用默认值`);
  }
  if (loaded.invalidUpdateInterval !== undefined) {
    warnings.push(
      `忽略无效的配置 updateInterval=${JSON.stringify(loaded.invalidUpdateInterval)}（格式：<正整数><m|h|d>，范围 1m ~ 30d）`,
    );
  }
  if (loaded.settings.updateInterval) {
    const ms = parseDuration(loaded.settings.updateInterval)!;
    return {
      value: loaded.settings.updateInterval,
      ms,
      source: "config",
      default: DEFAULT_UPDATE_INTERVAL,
      configPath,
      ...(warnings.length ? { warning: warnings.join("；") } : {}),
    };
  }
  return {
    value: DEFAULT_UPDATE_INTERVAL,
    ms: DEFAULT_UPDATE_INTERVAL_MS,
    source: "default",
    default: DEFAULT_UPDATE_INTERVAL,
    configPath,
    ...(warnings.length ? { warning: warnings.join("；") } : {}),
  };
}
