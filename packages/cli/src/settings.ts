/**
 * Local CLI settings (~/.bb-browser/config.json): the update-check interval
 * (#38 / #199) and the CLI language (`lang`, #299).
 *
 * The registry check window defaults to 6h. Users can change it with
 * `bb-browser config set update-interval <duration>`; the env var
 * `BB_BROWSER_UPDATE_INTERVAL` overrides the file for one environment without
 * mutating it. Resolution order: env > config.json > default (6h).
 *
 * `lang` is resolved separately by `resolveLocale()` in `i18n.ts`
 * (BB_BROWSER_LANG > config.json > LC_ALL > LANG > zh-CN); this module only
 * persists and validates the file value.
 */

import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { CliUsageError } from "./cli-errors.js";
import {
  DEFAULT_LOCALE,
  LOCALE_ENV,
  LOCALE_KEY,
  getCliLocale,
  normalizeLocale,
  resolveLocale,
  type Locale,
  type LocaleResolution,
  type ResolveLocaleOptions,
} from "./i18n.js";

export {
  DEFAULT_LOCALE,
  LOCALE_ENV,
  LOCALE_KEY,
  resolveLocale,
  type Locale,
  type LocaleResolution,
  type ResolveLocaleOptions,
};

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
  settings: { updateInterval?: string; lang?: Locale };
  /** File exists but is not a JSON object. */
  corrupt: boolean;
  /** Stored `updateInterval` failed validation and was ignored. */
  invalidUpdateInterval?: string;
  /** Stored `lang` failed validation and was ignored. */
  invalidLang?: string;
}

export function defaultConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  const home = env.BB_BROWSER_HOME?.trim() || join(homedir(), ".bb-browser");
  return join(home, "config.json");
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

export function parseUpdateInterval(
  raw: string,
  locale: Locale = getCliLocale(),
): { value: string; ms: number } {
  const ms = parseDuration(raw);
  if (ms === null) {
    if (locale === "en") {
      throw new CliUsageError(
        `Invalid update interval: ${JSON.stringify(raw)}`,
        "Format: <positive integer><m|h|d>, range 1m ~ 30d (e.g. 30m, 6h, 1d)",
      );
    }
    throw new CliUsageError(
      `无效的更新间隔: ${JSON.stringify(raw)}`,
      "格式：<正整数><m|h|d>，范围 1m ~ 30d（例如 30m、6h、1d）",
    );
  }
  return { value: formatDuration(ms), ms };
}

/**
 * Validate a user-supplied `lang` value for `config set lang`. Accepts the
 * same POSIX/BCP-47 normalization as the locale resolver (e.g. `zh_CN.UTF-8`).
 */
export function parseLangSetting(
  raw: string,
  locale: Locale = getCliLocale(),
): Locale {
  const normalized = normalizeLocale(raw);
  if (!normalized) {
    if (locale === "en") {
      throw new CliUsageError(
        `Invalid language: ${JSON.stringify(raw)}`,
        "Supported values: en, zh-CN",
      );
    }
    throw new CliUsageError(
      `无效的语言设置: ${JSON.stringify(raw)}`,
      "支持的值：en、zh-CN",
    );
  }
  return normalized;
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
  const record = parsed as Record<string, unknown>;

  const rawInterval = record.updateInterval;
  if (rawInterval !== undefined) {
    if (typeof rawInterval === "string") {
      const ms = parseDuration(rawInterval);
      if (ms !== null) {
        result.settings.updateInterval = formatDuration(ms);
      } else {
        result.invalidUpdateInterval = rawInterval;
      }
    } else {
      result.invalidUpdateInterval = JSON.stringify(rawInterval);
    }
  }

  const rawLang = record.lang;
  if (rawLang !== undefined) {
    if (typeof rawLang === "string") {
      const normalized = normalizeLocale(rawLang);
      if (normalized) {
        result.settings.lang = normalized;
      } else {
        result.invalidLang = rawLang;
      }
    } else {
      result.invalidLang = JSON.stringify(rawLang);
    }
  }

  return result;
}

/**
 * Read-modify-write the config file while preserving unknown keys. Uses a
 * temp file + rename so concurrent CLI invocations never see a half-written
 * file. Missing or corrupt JSON starts from a clean object.
 */
function writeConfigKey(
  configPath: string,
  mutate: (existing: Record<string, unknown>) => void,
  locale: Locale = getCliLocale({ configPath }),
): void {
  let existing: Record<string, unknown> = {};
  try {
    const raw = JSON.parse(readFileSync(configPath, "utf8"));
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      existing = raw as Record<string, unknown>;
    }
  } catch {
    // Missing or corrupt file: start from a clean object.
  }

  mutate(existing);

  const tmp = `${configPath}.${process.pid}.tmp`;
  try {
    mkdirSync(dirname(configPath), { recursive: true });
    writeFileSync(tmp, `${JSON.stringify(existing, null, 2)}\n`, "utf8");
    renameSync(tmp, configPath);
  } catch (error) {
    try { unlinkSync(tmp); } catch {}
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(
      locale === "en"
        ? `Failed to write config file ${configPath}: ${message}`
        : `无法写入配置文件 ${configPath}: ${message}`,
    );
  }
}

/**
 * Write or remove `updateInterval` in config.json, preserving unknown keys
 * for forward compatibility. `value === undefined` removes the key (restores
 * the default).
 */
export function writeUpdateInterval(
  value: string | undefined,
  configPath: string = defaultConfigPath(),
  locale: Locale = getCliLocale({ configPath }),
): { value?: string; ms?: number } {
  const parsed = value === undefined ? undefined : parseUpdateInterval(value, locale);
  writeConfigKey(
    configPath,
    (existing) => {
      if (parsed) {
        existing.updateInterval = parsed.value;
      } else {
        delete existing.updateInterval;
      }
    },
    locale,
  );
  return parsed ?? {};
}

/**
 * Write or remove `lang` in config.json, preserving `updateInterval` and any
 * unknown keys. `value === undefined` removes the key (restores the default
 * resolution, which may still come from LC_ALL/LANG).
 */
export function writeLang(
  value: string | undefined,
  configPath: string = defaultConfigPath(),
  locale: Locale = getCliLocale({ configPath }),
): { value?: Locale } {
  const parsed = value === undefined ? undefined : parseLangSetting(value, locale);
  writeConfigKey(
    configPath,
    (existing) => {
      if (parsed) {
        existing.lang = parsed;
      } else {
        delete existing.lang;
      }
    },
    locale,
  );
  return parsed ? { value: parsed } : {};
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
  const configPath = options.configPath ?? defaultConfigPath(env);
  const locale = getCliLocale({ env, configPath });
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
      locale === "en"
        ? `Ignoring invalid ${UPDATE_INTERVAL_ENV}=${JSON.stringify(rawEnv)} (format: <positive integer><m|h|d>, range 1m ~ 30d)`
        : `忽略无效的 ${UPDATE_INTERVAL_ENV}=${JSON.stringify(rawEnv)}（格式：<正整数><m|h|d>，范围 1m ~ 30d）`,
    );
  }

  const loaded = loadConfig(configPath);
  if (loaded.corrupt) {
    warnings.push(
      locale === "en"
        ? `Config file ${configPath} could not be parsed; using default`
        : `配置文件 ${configPath} 无法解析，已使用默认值`,
    );
  }
  if (loaded.invalidUpdateInterval !== undefined) {
    warnings.push(
      locale === "en"
        ? `Ignoring invalid config updateInterval=${JSON.stringify(loaded.invalidUpdateInterval)} (format: <positive integer><m|h|d>, range 1m ~ 30d)`
        : `忽略无效的配置 updateInterval=${JSON.stringify(loaded.invalidUpdateInterval)}（格式：<正整数><m|h|d>，范围 1m ~ 30d）`,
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
      ...(warnings.length ? { warning: warnings.join(locale === "en" ? "; " : "；") } : {}),
    };
  }
  return {
    value: DEFAULT_UPDATE_INTERVAL,
    ms: DEFAULT_UPDATE_INTERVAL_MS,
    source: "default",
    default: DEFAULT_UPDATE_INTERVAL,
    configPath,
    ...(warnings.length ? { warning: warnings.join(locale === "en" ? "; " : "；") } : {}),
  };
}
