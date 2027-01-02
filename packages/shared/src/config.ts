/**
 * Layered configuration loader, validator, and resolver for bb-browser.
 *
 * Strict precedence order:
 *   1. CLI flags (`cli`)
 *   2. Environment variables (`env`)
 *   3. Explicit `--config <path>` or `BB_BROWSER_CONFIG` (`explicit-config`)
 *   4. Auto-discovered project `./bb-browser.json` up to git root (`project-config`)
 *   5. User `~/.bb-browser/config.json` honoring `BB_BROWSER_HOME` (`user-config`)
 *   6. Built-in defaults (`default`)
 *
 * Security model:
 *   - Auto-discovered project configs apply ONLY allowlisted safe keys
 *     (`timeout`, `session`, `json`, `noAutoUpdate`, `contentBoundaries`,
 *     `allowedDomains`). Sensitive/other keys are ignored with a plain warning
 *     (never echoing secret values such as `hubToken`).
 *   - An auto-discovered project config can NEVER widen or clear `allowedDomains`
 *     set by user config, environment variables, or CLI flags.
 *   - Explicit `--config` / `BB_BROWSER_CONFIG` fails fast with `ConfigError`
 *     on missing files, invalid JSON, or schema errors; auto-discovered project
 *     and user configs fall back gracefully with non-fatal warnings.
 */

import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { isIP } from "node:net";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { MAX_TIMEOUT_MS } from "./constants.js";
import { validateSessionName } from "./session.js";

export type ConfigLocale = "en" | "zh-CN";

export type ConfigSource =
  | "cli"
  | "env"
  | "explicit-config"
  | "project-config"
  | "user-config"
  | "default";

export type ConfigKeyName =
  | "updateInterval"
  | "lang"
  | "timeout"
  | "session"
  | "json"
  | "noAutoUpdate"
  | "cdpHost"
  | "cdpPort"
  | "cdpWsUrl"
  | "allowedDomains"
  | "contentBoundaries"
  | "noChrome"
  | "noAutoDialog"
  | "noStreamerDownload";

export type ConfigCliKeyName =
  | "update-interval"
  | "lang"
  | "timeout"
  | "session"
  | "json"
  | "no-auto-update"
  | "cdp-host"
  | "cdp-port"
  | "cdp-ws-url"
  | "allowed-domains"
  | "content-boundaries"
  | "no-chrome"
  | "no-auto-dialog"
  | "no-streamer-download";

export interface ConfigValues {
  updateInterval: string;
  lang: ConfigLocale;
  timeout: number;
  session: string | undefined;
  json: boolean;
  noAutoUpdate: boolean;
  cdpHost: string;
  cdpPort: number;
  cdpWsUrl: string | undefined;
  allowedDomains: string[];
  contentBoundaries: boolean;
  noChrome: boolean;
  noAutoDialog: boolean;
  noStreamerDownload: boolean;
}

export type PartialConfigValues = Partial<ConfigValues>;

export interface ConfigKeySpec<K extends ConfigKeyName = ConfigKeyName> {
  readonly configKey: K;
  readonly cliKey: ConfigCliKeyName;
  readonly valueType: "duration" | "locale" | "integer" | "string" | "boolean" | "ws-url" | "domain-list";
  readonly envVar: string;
  readonly defaultValue: ConfigValues[K];
  readonly projectAllowlisted: boolean;
}

export const CONFIG_FILE_NAME = "bb-browser.json";
export const USER_CONFIG_FILE_NAME = "config.json";
export const CONFIG_ENV_VAR = "BB_BROWSER_CONFIG";

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const DEFAULT_UPDATE_INTERVAL_MS = 6 * HOUR_MS;
const MIN_UPDATE_INTERVAL_MS = MINUTE_MS;
const MAX_UPDATE_INTERVAL_MS = 30 * DAY_MS;
const DURATION_RE = /^(\d+)([mhd])$/;
const UNIT_MS: Record<string, number> = { m: MINUTE_MS, h: HOUR_MS, d: DAY_MS };
const ALLOWED_DOMAIN_HOST_PATTERN =
  /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export const CONFIG_KEY_SPECS: readonly ConfigKeySpec[] = [
  {
    configKey: "updateInterval",
    cliKey: "update-interval",
    valueType: "duration",
    envVar: "BB_BROWSER_UPDATE_INTERVAL",
    defaultValue: "6h",
    projectAllowlisted: false,
  },
  {
    configKey: "lang",
    cliKey: "lang",
    valueType: "locale",
    envVar: "BB_BROWSER_LANG",
    defaultValue: "zh-CN",
    projectAllowlisted: false,
  },
  {
    configKey: "timeout",
    cliKey: "timeout",
    valueType: "integer",
    envVar: "BB_BROWSER_TIMEOUT",
    defaultValue: 30000,
    projectAllowlisted: true,
  },
  {
    configKey: "session",
    cliKey: "session",
    valueType: "string",
    envVar: "BB_BROWSER_SESSION",
    defaultValue: undefined,
    projectAllowlisted: true,
  },
  {
    configKey: "json",
    cliKey: "json",
    valueType: "boolean",
    envVar: "BB_BROWSER_JSON",
    defaultValue: false,
    projectAllowlisted: true,
  },
  {
    configKey: "noAutoUpdate",
    cliKey: "no-auto-update",
    valueType: "boolean",
    envVar: "BB_BROWSER_NO_AUTO_UPDATE",
    defaultValue: false,
    projectAllowlisted: true,
  },
  {
    configKey: "cdpHost",
    cliKey: "cdp-host",
    valueType: "string",
    envVar: "BB_BROWSER_CDP_HOST",
    defaultValue: "127.0.0.1",
    projectAllowlisted: false,
  },
  {
    configKey: "cdpPort",
    cliKey: "cdp-port",
    valueType: "integer",
    envVar: "BB_BROWSER_CDP_PORT",
    defaultValue: 9222,
    projectAllowlisted: false,
  },
  {
    configKey: "cdpWsUrl",
    cliKey: "cdp-ws-url",
    valueType: "ws-url",
    envVar: "BB_BROWSER_CDP_WS_URL",
    defaultValue: undefined,
    projectAllowlisted: false,
  },
  {
    configKey: "allowedDomains",
    cliKey: "allowed-domains",
    valueType: "domain-list",
    envVar: "BB_ALLOWED_DOMAINS",
    defaultValue: [],
    projectAllowlisted: true,
  },
  {
    configKey: "contentBoundaries",
    cliKey: "content-boundaries",
    valueType: "boolean",
    envVar: "BB_CONTENT_BOUNDARIES",
    defaultValue: false,
    projectAllowlisted: true,
  },
  {
    configKey: "noChrome",
    cliKey: "no-chrome",
    valueType: "boolean",
    envVar: "BB_BROWSER_NO_CHROME",
    defaultValue: false,
    projectAllowlisted: false,
  },
  {
    configKey: "noAutoDialog",
    cliKey: "no-auto-dialog",
    valueType: "boolean",
    envVar: "BB_BROWSER_NO_AUTO_DIALOG",
    defaultValue: false,
    projectAllowlisted: false,
  },
  {
    configKey: "noStreamerDownload",
    cliKey: "no-streamer-download",
    valueType: "boolean",
    envVar: "BB_NO_STREAMER_DOWNLOAD",
    defaultValue: false,
    projectAllowlisted: false,
  },
] as const;

export const PROJECT_CONFIG_ALLOWLIST: ReadonlySet<ConfigKeyName> = new Set(
  CONFIG_KEY_SPECS.filter((s) => s.projectAllowlisted).map((s) => s.configKey),
);

const SPEC_BY_CONFIG_KEY = new Map<string, ConfigKeySpec>(
  CONFIG_KEY_SPECS.map((s) => [s.configKey, s]),
);

const SPEC_BY_ANY_KEY = new Map<string, ConfigKeySpec>();
for (const spec of CONFIG_KEY_SPECS) {
  SPEC_BY_ANY_KEY.set(spec.configKey, spec);
  SPEC_BY_ANY_KEY.set(spec.cliKey, spec);
}

export function resolveConfigKeySpec(rawKey: string): ConfigKeySpec | undefined {
  return SPEC_BY_ANY_KEY.get(rawKey);
}

export class ConfigError extends Error {
  readonly filePath?: string;

  constructor(message: string, filePath?: string) {
    super(message);
    this.name = "ConfigError";
    this.filePath = filePath;
  }
}

interface ConfigMessages {
  missingExplicitFile: (path: string) => string;
  unreadableExplicitFile: (path: string, reason: string) => string;
  invalidExplicitJson: (path: string, reason: string) => string;
  nonObjectExplicitJson: (path: string) => string;
  unknownExplicitKey: (path: string, key: string) => string;
  invalidExplicitValue: (path: string, key: string, reason: string) => string;
  corruptConfigWarning: (path: string) => string;
  ignoredProjectKeysWarning: (path: string, keys: string[]) => string;
  invalidConfigValueWarning: (path: string, key: string, reason: string) => string;
  invalidEnvValueWarning: (envVar: string, reason: string) => string;
  projectAllowedDomainsWideningWarning: (path: string) => string;
  writeFailed: (path: string, reason: string) => string;
}

const CONFIG_ENGINE_MESSAGES: Record<ConfigLocale, ConfigMessages> = {
  en: {
    missingExplicitFile: (p) => `Config file not found: ${p}`,
    unreadableExplicitFile: (p, reason) => `Failed to read config file ${p}: ${reason}`,
    invalidExplicitJson: (p, reason) => `Invalid JSON in config file ${p}: ${reason}`,
    nonObjectExplicitJson: (p) => `Config file ${p} must contain a JSON object`,
    unknownExplicitKey: (p, key) => `Unknown config key "${key}" in ${p}`,
    invalidExplicitValue: (p, key, reason) => `Invalid value for "${key}" in ${p}: ${reason}`,
    corruptConfigWarning: (p) => `Config file ${p} could not be parsed; ignoring`,
    ignoredProjectKeysWarning: (p, keys) =>
      `Ignoring non-allowlisted key(s) in project config ${p}: ${keys.join(", ")} (use --config to load trusted config files)`,
    invalidConfigValueWarning: (p, key, reason) =>
      `Ignoring invalid config "${key}" in ${p}: ${reason}`,
    invalidEnvValueWarning: (envVar, reason) => `Ignoring invalid ${envVar}: ${reason}`,
    projectAllowedDomainsWideningWarning: (p) =>
      `Ignoring allowedDomains in project config ${p}: project config cannot widen or clear allowedDomains from user config`,
    writeFailed: (p, reason) => `Failed to write config file ${p}: ${reason}`,
  },
  "zh-CN": {
    missingExplicitFile: (p) => `找不到配置文件：${p}`,
    unreadableExplicitFile: (p, reason) => `无法读取配置文件 ${p}：${reason}`,
    invalidExplicitJson: (p, reason) => `配置文件 ${p} 不是合法的 JSON：${reason}`,
    nonObjectExplicitJson: (p) => `配置文件 ${p} 必须是 JSON 对象`,
    unknownExplicitKey: (p, key) => `配置文件 ${p} 包含未知配置项 "${key}"`,
    invalidExplicitValue: (p, key, reason) => `配置文件 ${p} 中 "${key}" 的值无效：${reason}`,
    corruptConfigWarning: (p) => `配置文件 ${p} 无法解析，已忽略`,
    ignoredProjectKeysWarning: (p, keys) =>
      `忽略项目配置 ${p} 中不在安全白名单内的配置项：${keys.join(", ")}（请使用 --config 加载受信任的配置文件）`,
    invalidConfigValueWarning: (p, key, reason) =>
      `忽略配置文件 ${p} 中无效的 "${key}"：${reason}`,
    invalidEnvValueWarning: (envVar, reason) => `忽略无效的环境变量 ${envVar}：${reason}`,
    projectAllowedDomainsWideningWarning: (p) =>
      `忽略项目配置 ${p} 中的 allowedDomains：自动发现的项目配置不能放宽或清空用户配置的域名白名单`,
    writeFailed: (p, reason) => `无法写入配置文件 ${p}：${reason}`,
  },
};

export function defaultUserConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  const home = env.BB_BROWSER_HOME?.trim() || join(homedir(), ".bb-browser");
  return join(home, USER_CONFIG_FILE_NAME);
}

/**
 * Walk upward from `cwd` looking for `./bb-browser.json`, stopping at the
 * nearest `.git` directory/file (inclusive) or the filesystem root.
 */
export function discoverProjectConfig(cwd: string = process.cwd()): string | null {
  let dir = resolve(cwd);
  while (true) {
    const candidate = join(dir, CONFIG_FILE_NAME);
    try {
      if (existsSync(candidate) && statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {
      // Unreadable path; continue walking.
    }
    if (existsSync(join(dir, ".git"))) {
      return null;
    }
    const parent = dirname(dir);
    if (parent === dir) {
      return null;
    }
    dir = parent;
  }
}

export function normalizeConfigLocale(raw: string | undefined | null): ConfigLocale | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const base = trimmed.split(/[.@]/, 1)[0].toLowerCase().replace(/_/g, "-");
  if (!base || base === "c" || base === "posix") return null;
  if (base === "en" || base.startsWith("en-")) return "en";
  if (base === "zh" || base.startsWith("zh-")) return "zh-CN";
  return null;
}

export function parseConfigDurationMs(raw: string): number | null {
  const match = DURATION_RE.exec(raw.trim());
  if (!match) return null;
  const amount = Number(match[1]);
  if (!Number.isSafeInteger(amount) || amount <= 0) return null;
  const ms = amount * UNIT_MS[match[2]];
  if (!Number.isSafeInteger(ms)) return null;
  if (ms < MIN_UPDATE_INTERVAL_MS || ms > MAX_UPDATE_INTERVAL_MS) return null;
  return ms;
}

export function formatConfigDuration(ms: number): string {
  if (ms % DAY_MS === 0) return `${ms / DAY_MS}d`;
  if (ms % HOUR_MS === 0) return `${ms / HOUR_MS}h`;
  return `${Math.round(ms / MINUTE_MS)}m`;
}

export function parseConfigAllowedDomains(
  raw: string | readonly string[],
): { ok: true; value: string[] } | { ok: false; error: string } {
  const tokens =
    typeof raw === "string"
      ? raw.split(",")
      : raw.flatMap((entry) => entry.split(","));
  const result: string[] = [];
  const seen = new Set<string>();

  for (const token of tokens) {
    const trimmed = token.trim();
    if (!trimmed) continue;
    const normalized = trimmed.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
    if (!normalized) continue;

    if (normalized.startsWith("*.")) {
      const base = normalized.slice(2);
      if (!base || base.includes("*") || !ALLOWED_DOMAIN_HOST_PATTERN.test(base)) {
        return {
          ok: false,
          error: `invalid domain pattern "${trimmed}" (expected hostname or "*.domain")`,
        };
      }
    } else if (normalized.includes("*")) {
      return {
        ok: false,
        error: `invalid domain pattern "${trimmed}" (wildcard must be "*.domain")`,
      };
    } else if (!ALLOWED_DOMAIN_HOST_PATTERN.test(normalized) && isIP(normalized) === 0) {
      return {
        ok: false,
        error: `invalid domain entry "${trimmed}" (expected bare hostname or "*.domain")`,
      };
    }

    if (!seen.has(normalized)) {
      seen.add(normalized);
      result.push(normalized);
    }
  }
  return { ok: true, value: result };
}

/**
 * Returns true if every hostname matched by `projectPattern` is already matched
 * by at least one pattern in `userPatterns`.
 * Matches `packages/daemon/src/security.ts` semantics:
 * - exact pattern matches only exact host
 * - `*.example.com` matches only strict subdomains (`a.example.com`), not `example.com`
 */
export function isDomainPatternSubset(
  projectPattern: string,
  userPatterns: readonly string[],
): boolean {
  const p = projectPattern.trim().toLowerCase();
  for (const rawUser of userPatterns) {
    const u = rawUser.trim().toLowerCase();
    if (p === u) return true;
    if (u.startsWith("*.")) {
      const userBase = u.slice(2);
      if (p.startsWith("*.")) {
        const projBase = p.slice(2);
        if (projBase.endsWith(`.${userBase}`)) return true;
      } else if (p.endsWith(`.${userBase}`)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Returns true if `projectDomains` does not widen or clear `userDomains`.
 * If `userDomains` is empty (unrestricted), any `projectDomains` is allowed.
 * If `userDomains` is non-empty, `projectDomains` must be non-empty and every
 * entry must be a subset of `userDomains`.
 */
export function isAllowedDomainsNarrowing(
  projectDomains: readonly string[],
  userDomains: readonly string[],
): boolean {
  if (userDomains.length === 0) return true;
  if (projectDomains.length === 0) return false;
  return projectDomains.every((pattern) => isDomainPatternSubset(pattern, userDomains));
}

function validateJsonValue<K extends ConfigKeyName>(
  key: K,
  raw: unknown,
): { ok: true; value: ConfigValues[K] } | { ok: false; error: string } {
  switch (key) {
    case "updateInterval": {
      if (typeof raw !== "string") {
        return { ok: false, error: "expected duration string (e.g. \"6h\", \"30m\", \"1d\")" };
      }
      const ms = parseConfigDurationMs(raw);
      if (ms === null) {
        return { ok: false, error: "expected <positive integer><m|h|d> in range 1m..30d" };
      }
      return { ok: true, value: formatConfigDuration(ms) as ConfigValues[K] };
    }
    case "lang": {
      if (typeof raw !== "string") {
        return { ok: false, error: "expected string (\"en\" or \"zh-CN\")" };
      }
      const normalized = normalizeConfigLocale(raw);
      if (!normalized) {
        return { ok: false, error: "expected \"en\" or \"zh-CN\"" };
      }
      return { ok: true, value: normalized as ConfigValues[K] };
    }
    case "timeout": {
      if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw < 0 || raw > MAX_TIMEOUT_MS) {
        return { ok: false, error: `expected integer between 0 and ${MAX_TIMEOUT_MS}` };
      }
      return { ok: true, value: raw as ConfigValues[K] };
    }
    case "session": {
      if (typeof raw !== "string") {
        return { ok: false, error: "expected non-empty string matching [a-zA-Z0-9_-]+" };
      }
      try {
        return { ok: true, value: validateSessionName(raw) as ConfigValues[K] };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    }
    case "json":
    case "noAutoUpdate":
    case "contentBoundaries":
    case "noChrome":
    case "noAutoDialog":
    case "noStreamerDownload": {
      if (typeof raw !== "boolean") {
        return { ok: false, error: "expected boolean (true or false)" };
      }
      return { ok: true, value: raw as ConfigValues[K] };
    }
    case "cdpHost": {
      if (typeof raw !== "string" || raw.trim().length === 0) {
        return { ok: false, error: "expected non-empty hostname string" };
      }
      return { ok: true, value: raw.trim() as ConfigValues[K] };
    }
    case "cdpPort": {
      if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw < 1 || raw > 65535) {
        return { ok: false, error: "expected integer port between 1 and 65535" };
      }
      return { ok: true, value: raw as ConfigValues[K] };
    }
    case "cdpWsUrl": {
      if (typeof raw !== "string" || raw.trim().length === 0) {
        return { ok: false, error: "expected ws:// or wss:// URL string" };
      }
      const trimmed = raw.trim();
      if (!/^wss?:\/\/.+/i.test(trimmed)) {
        return { ok: false, error: "expected ws:// or wss:// URL" };
      }
      try {
        const parsed = new URL(trimmed);
        if (parsed.protocol !== "ws:" && parsed.protocol !== "wss:") {
          return { ok: false, error: "expected ws:// or wss:// URL" };
        }
      } catch {
        return { ok: false, error: "malformed WebSocket URL" };
      }
      return { ok: true, value: trimmed as ConfigValues[K] };
    }
    case "allowedDomains": {
      if (!Array.isArray(raw) || !raw.every((item) => typeof item === "string")) {
        return { ok: false, error: "expected array of domain strings" };
      }
      for (const item of raw) {
        if (item.trim().length === 0) {
          return { ok: false, error: "domain entries must be non-empty strings" };
        }
      }
      const parsed = parseConfigAllowedDomains(raw);
      if (!parsed.ok) return parsed;
      return { ok: true, value: parsed.value as ConfigValues[K] };
    }
  }
}

/**
 * Parse a CLI string input (e.g. from `bb-browser config set <key> <raw>`) into
 * a validated, canonical config value.
 */
export function parseConfigCliValue<K extends ConfigKeyName>(
  key: K,
  raw: string,
): { ok: true; value: ConfigValues[K] } | { ok: false; error: string } {
  const spec = SPEC_BY_CONFIG_KEY.get(key)!;
  switch (spec.valueType) {
    case "duration":
    case "locale":
    case "string":
    case "ws-url":
      return validateJsonValue(key, raw);
    case "integer": {
      const trimmed = raw.trim();
      if (trimmed === "" || !/^-?\d+$/.test(trimmed)) {
        return {
          ok: false,
          error:
            key === "cdpPort"
              ? "expected integer port between 1 and 65535"
              : `expected integer between 0 and ${MAX_TIMEOUT_MS}`,
        };
      }
      return validateJsonValue(key, Number(trimmed));
    }
    case "boolean": {
      const lower = raw.trim().toLowerCase();
      if (lower === "true" || lower === "1" || lower === "yes" || lower === "on") {
        return { ok: true, value: true as ConfigValues[K] };
      }
      if (lower === "false" || lower === "0" || lower === "no" || lower === "off") {
        return { ok: true, value: false as ConfigValues[K] };
      }
      return { ok: false, error: "expected boolean (true or false)" };
    }
    case "domain-list": {
      const trimmed = raw.trim();
      if (trimmed === "") {
        return { ok: true, value: [] as unknown as ConfigValues[K] };
      }
      const parsed = parseConfigAllowedDomains(trimmed);
      if (!parsed.ok) return parsed;
      return { ok: true, value: parsed.value as ConfigValues[K] };
    }
  }
}

function parseEnvBoolean(raw: string): boolean | null {
  const lower = raw.trim().toLowerCase();
  if (lower === "1" || lower === "true") return true;
  if (lower === "0" || lower === "false") return false;
  return null;
}

export interface LoadedConfigFile {
  path: string;
  exists: boolean;
  values: PartialConfigValues;
  warnings: string[];
  ignoredProjectKeys: string[];
}

export function loadConfigFile(
  filePath: string,
  mode: "explicit" | "project" | "user",
  locale: ConfigLocale = "en",
): LoadedConfigFile {
  const msg = CONFIG_ENGINE_MESSAGES[locale];
  const result: LoadedConfigFile = {
    path: filePath,
    exists: false,
    values: {},
    warnings: [],
    ignoredProjectKeys: [],
  };

  let text: string;
  try {
    text = readFileSync(filePath, "utf8");
    result.exists = true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (mode === "explicit") {
      if (code === "ENOENT") {
        throw new ConfigError(msg.missingExplicitFile(filePath), filePath);
      }
      throw new ConfigError(
        msg.unreadableExplicitFile(filePath, err instanceof Error ? err.message : String(err)),
        filePath,
      );
    }
    return result;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    if (mode === "explicit") {
      throw new ConfigError(
        msg.invalidExplicitJson(filePath, err instanceof Error ? err.message : String(err)),
        filePath,
      );
    }
    result.warnings.push(msg.corruptConfigWarning(filePath));
    return result;
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    if (mode === "explicit") {
      throw new ConfigError(msg.nonObjectExplicitJson(filePath), filePath);
    }
    result.warnings.push(msg.corruptConfigWarning(filePath));
    return result;
  }

  const record = parsed as Record<string, unknown>;
  const ignoredKeys: string[] = [];

  for (const [rawKey, rawVal] of Object.entries(record)) {
    if (rawKey === "$schema") {
      if (mode === "explicit" && typeof rawVal !== "string") {
        throw new ConfigError(
          msg.invalidExplicitValue(filePath, "$schema", "expected string"),
          filePath,
        );
      }
      continue;
    }

    const spec = SPEC_BY_CONFIG_KEY.get(rawKey);

    if (mode === "project") {
      if (!spec || !PROJECT_CONFIG_ALLOWLIST.has(spec.configKey)) {
        ignoredKeys.push(rawKey);
        continue;
      }
    } else if (mode === "explicit") {
      if (!spec) {
        throw new ConfigError(msg.unknownExplicitKey(filePath, rawKey), filePath);
      }
    } else {
      // User config preserves unknown keys silently for backward compatibility.
      if (!spec) continue;
    }

    const validated = validateJsonValue(spec.configKey, rawVal);
    if (!validated.ok) {
      if (mode === "explicit") {
        throw new ConfigError(
          msg.invalidExplicitValue(filePath, rawKey, validated.error),
          filePath,
        );
      }
      result.warnings.push(msg.invalidConfigValueWarning(filePath, rawKey, validated.error));
      continue;
    }

    (result.values as Record<string, unknown>)[spec.configKey] = validated.value;
  }

  if (ignoredKeys.length > 0) {
    result.ignoredProjectKeys = ignoredKeys;
    result.warnings.push(msg.ignoredProjectKeysWarning(filePath, ignoredKeys));
  }

  return result;
}

export interface ResolvedConfigEntry<K extends ConfigKeyName = ConfigKeyName> {
  key: ConfigCliKeyName;
  configKey: K;
  value: ConfigValues[K];
  default: ConfigValues[K];
  source: ConfigSource;
  configPath: string;
  envVar?: string;
}

export interface ResolveConfigOptions {
  /** CLI flag overrides (only keys actually passed on CLI should be present). */
  cliFlags?: PartialConfigValues;
  /** Environment variables (defaults to process.env). */
  env?: NodeJS.ProcessEnv;
  /** Working directory for project `./bb-browser.json` discovery. */
  cwd?: string;
  /** Explicit `--config <path>` CLI flag (takes precedence over `BB_BROWSER_CONFIG`). */
  explicitConfigPath?: string;
  /** Override user config path (defaults to `$BB_BROWSER_HOME/config.json` or `~/.bb-browser/config.json`). */
  userConfigPath?: string;
  /** Override warning/error locale. */
  locale?: ConfigLocale;
}

export interface ResolvedConfig {
  values: ConfigValues;
  entries: { [K in ConfigKeyName]: ResolvedConfigEntry<K> };
  warnings: string[];
  configPaths: {
    user: string;
    project: string | null;
    explicit: string | null;
  };
  /** Effective `updateInterval` in milliseconds. */
  updateIntervalMs: number;
}

function detectEarlyLocale(
  cliFlags: PartialConfigValues | undefined,
  env: NodeJS.ProcessEnv,
  explicitLocale?: ConfigLocale,
): ConfigLocale {
  if (explicitLocale) return explicitLocale;
  if (cliFlags?.lang) return cliFlags.lang;
  const fromBb = normalizeConfigLocale(env.BB_BROWSER_LANG);
  if (fromBb) return fromBb;
  const fromLc = normalizeConfigLocale(env.LC_ALL);
  if (fromLc) return fromLc;
  const fromLang = normalizeConfigLocale(env.LANG);
  if (fromLang) return fromLang;
  return "zh-CN";
}

function readEnvOverrides(
  env: NodeJS.ProcessEnv,
  locale: ConfigLocale,
): { values: PartialConfigValues; warnings: string[] } {
  const msg = CONFIG_ENGINE_MESSAGES[locale];
  const values: PartialConfigValues = {};
  const warnings: string[] = [];

  for (const spec of CONFIG_KEY_SPECS) {
    const raw = env[spec.envVar];
    if (raw === undefined || raw.trim() === "") continue;

    if (spec.valueType === "boolean") {
      const boolVal = parseEnvBoolean(raw);
      if (boolVal === null) {
        warnings.push(msg.invalidEnvValueWarning(spec.envVar, "expected 1/0 or true/false"));
        continue;
      }
      (values as Record<string, unknown>)[spec.configKey] = boolVal;
      continue;
    }

    const parsed = parseConfigCliValue(spec.configKey, raw);
    if (!parsed.ok) {
      warnings.push(msg.invalidEnvValueWarning(spec.envVar, parsed.error));
      continue;
    }
    (values as Record<string, unknown>)[spec.configKey] = parsed.value;
  }

  return { values, warnings };
}

/**
 * Resolve all operational config keys in strict layered precedence:
 *   cli > env > explicit-config > project-config > user-config > default.
 */
export function resolveConfig(options: ResolveConfigOptions = {}): ResolvedConfig {
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  const userPath = options.userConfigPath ?? defaultUserConfigPath(env);
  const rawExplicit =
    options.explicitConfigPath !== undefined
      ? options.explicitConfigPath.trim()
      : env[CONFIG_ENV_VAR]?.trim() || undefined;
  const explicitPath = rawExplicit ? resolve(cwd, rawExplicit) : null;
  // Auto-discover project config ONLY when neither --config nor BB_BROWSER_CONFIG is set.
  const projectPath = explicitPath ? null : discoverProjectConfig(cwd);

  const locale = detectEarlyLocale(options.cliFlags, env, options.locale);
  const msg = CONFIG_ENGINE_MESSAGES[locale];
  const warnings: string[] = [];

  // Load config file layers
  const userLoaded = loadConfigFile(userPath, "user", locale);
  warnings.push(...userLoaded.warnings);

  const projectLoaded = projectPath ? loadConfigFile(projectPath, "project", locale) : null;
  if (projectLoaded) {
    warnings.push(...projectLoaded.warnings);
  }

  // Explicit config fails fast via ConfigError.
  const explicitLoaded = explicitPath ? loadConfigFile(explicitPath, "explicit", locale) : null;

  // Enforce allowedDomains non-widening / non-clearing for auto-discovered project config.
  let effectiveProjectAllowedDomains = projectLoaded?.values.allowedDomains;
  if (
    projectLoaded &&
    effectiveProjectAllowedDomains !== undefined &&
    userLoaded.values.allowedDomains !== undefined &&
    userLoaded.values.allowedDomains.length > 0 &&
    !isAllowedDomainsNarrowing(effectiveProjectAllowedDomains, userLoaded.values.allowedDomains)
  ) {
    warnings.push(msg.projectAllowedDomainsWideningWarning(projectLoaded.path));
    effectiveProjectAllowedDomains = undefined;
  }

  // Environment layer
  const envLoaded = readEnvOverrides(env, locale);
  warnings.push(...envLoaded.warnings);

  const cliFlags = options.cliFlags ?? {};

  const values = {} as ConfigValues;
  const entries = {} as { [K in ConfigKeyName]: ResolvedConfigEntry<K> };

  for (const spec of CONFIG_KEY_SPECS) {
    const k = spec.configKey;

    const cliVal = cliFlags[k];
    const envVal = envLoaded.values[k];
    const explicitVal = explicitLoaded?.values[k];
    const projectVal =
      k === "allowedDomains" ? effectiveProjectAllowedDomains : projectLoaded?.values[k];
    const userVal = userLoaded.values[k];

    let resolvedVal: unknown;
    let source: ConfigSource;
    let winningPath = userPath;

    if (cliVal !== undefined) {
      resolvedVal = cliVal;
      source = "cli";
    } else if (envVal !== undefined) {
      resolvedVal = envVal;
      source = "env";
    } else if (explicitVal !== undefined && explicitPath) {
      resolvedVal = explicitVal;
      source = "explicit-config";
      winningPath = explicitPath;
    } else if (projectVal !== undefined && projectPath) {
      resolvedVal = projectVal;
      source = "project-config";
      winningPath = projectPath;
    } else if (userVal !== undefined) {
      resolvedVal = userVal;
      source = "user-config";
      winningPath = userPath;
    } else {
      resolvedVal = Array.isArray(spec.defaultValue) ? [...spec.defaultValue] : spec.defaultValue;
      source = "default";
      winningPath = explicitPath ?? projectPath ?? userPath;
    }

    (values as unknown as Record<string, unknown>)[k] = resolvedVal;
    (entries as unknown as Record<string, ResolvedConfigEntry>)[k] = {
      key: spec.cliKey,
      configKey: k,
      value: resolvedVal as ConfigValues[typeof k],
      default: (Array.isArray(spec.defaultValue)
        ? [...spec.defaultValue]
        : spec.defaultValue) as ConfigValues[typeof k],
      source,
      configPath: winningPath,
      ...(source === "env" ? { envVar: spec.envVar } : {}),
    };
  }

  const updateIntervalMs =
    parseConfigDurationMs(values.updateInterval) ?? DEFAULT_UPDATE_INTERVAL_MS;

  return {
    values,
    entries,
    warnings,
    configPaths: {
      user: userPath,
      project: projectPath,
      explicit: explicitPath,
    },
    updateIntervalMs,
  };
}

/**
 * Atomically write or remove a single config key in a JSON config file while
 * preserving all unknown keys (including `$schema`).
 */
export function writeConfigSetting<K extends ConfigKeyName>(
  configPath: string,
  key: K,
  value: ConfigValues[K] | undefined,
  locale: ConfigLocale = "en",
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

  if (value === undefined) {
    delete existing[key];
  } else {
    existing[key] = value;
  }

  const tmp = `${configPath}.${process.pid}.${Date.now()}.tmp`;
  try {
    mkdirSync(dirname(configPath), { recursive: true });
    writeFileSync(tmp, `${JSON.stringify(existing, null, 2)}\n`, "utf8");
    renameSync(tmp, configPath);
  } catch (error) {
    try {
      unlinkSync(tmp);
    } catch {}
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(CONFIG_ENGINE_MESSAGES[locale].writeFailed(configPath, reason));
  }
}
