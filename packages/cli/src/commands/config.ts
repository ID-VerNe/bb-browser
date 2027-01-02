/**
 * `bb-browser config` — inspect and change layered configuration.
 *
 * Precedence order:
 *   cli > env > explicit-config (--config / BB_BROWSER_CONFIG) >
 *   project-config (./bb-browser.json) > user-config (~/.bb-browser/config.json) > default
 *
 * Supports all 14 operational keys in kebab-case or camelCase, shows effective
 * value, default value, config path, and winning source layer in both human
 * and `--json` output, and supports `--project` on `set` / `unset` to write
 * atomically to `./bb-browser.json` while preserving unknown keys.
 *
 * All config warnings are routed to stderr so `--json` stdout stays strictly
 * valid JSON. Secret values (such as `hubToken`) are never stored or echoed.
 */

import { join, resolve } from "node:path";
import {
  CONFIG_FILE_NAME,
  CONFIG_KEY_SPECS,
  ConfigError,
  defaultUserConfigPath,
  parseConfigCliValue,
  parseConfigDurationMs,
  redactCdpUrl,
  resolveConfig,
  resolveConfigKeySpec,
  writeConfigSetting,
  type ConfigKeyName,
  type ConfigSource,
  type PartialConfigValues,
  type ResolvedConfigEntry,
} from "@bb-browser/shared";
import { CliUsageError } from "../cli-errors.js";
import { resolveLocale, type Locale } from "../i18n.js";

export interface ConfigCommandOptions {
  json?: boolean;
  /** Write target is `./bb-browser.json` in `cwd` (for `set` / `unset`). */
  project?: boolean;
  /** Explicit `--config <path>` CLI flag. */
  explicitConfigPath?: string;
  /** Override user config file path (primarily for tests). */
  configPath?: string;
  /** Working directory for project config discovery / `--project` writes. */
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  /** CLI flag overrides active for this invocation (for `cli` source attribution). */
  cliFlags?: PartialConfigValues;
  /** Test seams for stdout/stderr. */
  out?: (line: string) => void;
  err?: (line: string) => void;
}

const SUPPORTED_KEYS_LIST = CONFIG_KEY_SPECS.map((s) => s.cliKey).join(", ");

interface ConfigMessages {
  usageLines: string[];
  missingKey: string;
  unknownKey: (key: string) => string;
  missingValue: (key: string) => string;
  invalidValue: (key: string, detail: string) => string;
  unknownSubcommand: (sub: string) => string;
  projectAndConfigConflict: string;
  hintPrefix: string;
  unsetLabel: string;
  emptyListLabel: string;
  sourceLabels: Record<ConfigSource, string>;
  formatLine: (
    key: string,
    value: string,
    source: string,
    def: string,
    path?: string,
  ) => string;
}

const CONFIG_MESSAGES: Record<Locale, ConfigMessages> = {
  en: {
    usageLines: [
      "Usage:",
      "  bb-browser config [list] [--config <path>] [--json]",
      "  bb-browser config get <key> [--config <path>] [--json]",
      "  bb-browser config set <key> <value> [--project] [--config <path>] [--json]",
      "  bb-browser config unset <key> [--project] [--config <path>] [--json]",
    ],
    missingKey: `Missing config key (supported: ${SUPPORTED_KEYS_LIST})`,
    unknownKey: (key) =>
      `Unknown config key "${key}" (supported: ${SUPPORTED_KEYS_LIST})`,
    missingValue: (key) =>
      `Missing value for "${key}". Usage: bb-browser config set ${key} <value>`,
    invalidValue: (key, detail) => `Invalid value for "${key}": ${detail}`,
    unknownSubcommand: (sub) => `Unknown config subcommand "${sub}"`,
    projectAndConfigConflict: "Cannot combine --project with --config",
    hintPrefix: "Warning: ",
    unsetLabel: "(unset)",
    emptyListLabel: "(none)",
    sourceLabels: {
      cli: "cli",
      env: "env",
      "explicit-config": "explicit-config",
      "project-config": "project-config",
      "user-config": "user-config",
      default: "default",
    },
    formatLine: (key, value, source, def, path) =>
      path
        ? `${key} = ${value} (source: ${source}, default: ${def}, path: ${path})`
        : `${key} = ${value} (source: ${source}, default: ${def})`,
  },
  "zh-CN": {
    usageLines: [
      "用法：",
      "  bb-browser config [list] [--config <path>] [--json]",
      "  bb-browser config get <key> [--config <path>] [--json]",
      "  bb-browser config set <key> <value> [--project] [--config <path>] [--json]",
      "  bb-browser config unset <key> [--project] [--config <path>] [--json]",
    ],
    missingKey: `缺少配置项名称（支持：${SUPPORTED_KEYS_LIST}）`,
    unknownKey: (key) =>
      `未知配置项 "${key}"（支持：${SUPPORTED_KEYS_LIST}）`,
    missingValue: (key) =>
      `缺少 "${key}" 的配置值。用法：bb-browser config set ${key} <value>`,
    invalidValue: (key, detail) => `"${key}" 的值无效：${detail}`,
    unknownSubcommand: (sub) => `未知的 config 子命令 "${sub}"`,
    projectAndConfigConflict: "不能同时指定 --project 和 --config",
    hintPrefix: "警告：",
    unsetLabel: "（未设置）",
    emptyListLabel: "（无）",
    sourceLabels: {
      cli: "cli",
      env: "env",
      "explicit-config": "explicit-config",
      "project-config": "project-config",
      "user-config": "user-config",
      default: "default",
    },
    formatLine: (key, value, source, def, path) =>
      path
        ? `${key} = ${value}（来源：${source}，默认：${def}，路径：${path}）`
        : `${key} = ${value}（来源：${source}，默认：${def}）`,
  },
};

function usageError(message: string, locale: Locale): CliUsageError {
  return new CliUsageError(message, CONFIG_MESSAGES[locale].usageLines.join("\n"));
}

function sanitizeDisplayValue<K extends ConfigKeyName>(
  configKey: K,
  value: unknown,
): unknown {
  if (configKey === "cdpWsUrl" && typeof value === "string") {
    return redactCdpUrl(value);
  }
  return value;
}

function formatDisplayValue(
  configKey: ConfigKeyName,
  value: unknown,
  locale: Locale,
): string {
  const m = CONFIG_MESSAGES[locale];
  const safe = sanitizeDisplayValue(configKey, value);
  if (safe === undefined || safe === null) return m.unsetLabel;
  if (Array.isArray(safe)) {
    return safe.length > 0 ? safe.join(", ") : m.emptyListLabel;
  }
  return String(safe);
}

function entryToJsonPayload(entry: ResolvedConfigEntry): Record<string, unknown> {
  const safeValue = sanitizeDisplayValue(entry.configKey, entry.value);
  const payload: Record<string, unknown> = {
    key: entry.key,
    configKey: entry.configKey,
    value: safeValue === undefined ? null : safeValue,
    default: entry.default === undefined ? null : entry.default,
    source: entry.source,
    configPath: entry.configPath,
    ...(entry.envVar ? { envVar: entry.envVar } : {}),
  };
  if (entry.configKey === "updateInterval" && typeof entry.value === "string") {
    const ms = parseConfigDurationMs(entry.value);
    if (ms !== null) {
      payload.intervalMs = ms;
    }
  }
  return payload;
}

function renderEntryLine(entry: ResolvedConfigEntry, locale: Locale): string {
  const m = CONFIG_MESSAGES[locale];
  const valStr = formatDisplayValue(entry.configKey, entry.value, locale);
  const defStr = formatDisplayValue(entry.configKey, entry.default, locale);
  const sourceBase = m.sourceLabels[entry.source];
  const sourceStr =
    entry.source === "env" && entry.envVar
      ? `${sourceBase} (${entry.envVar})`
      : sourceBase;
  const showPath =
    entry.source === "explicit-config" ||
    entry.source === "project-config" ||
    entry.source === "user-config";
  return m.formatLine(
    entry.key,
    valStr,
    sourceStr,
    defStr,
    showPath ? entry.configPath : undefined,
  );
}

function resolveWithLangFallback(options: {
  cliFlags?: PartialConfigValues;
  env: NodeJS.ProcessEnv;
  cwd: string;
  explicitConfigPath?: string;
  userConfigPath?: string;
  locale: Locale;
}) {
  let resolved;
  try {
    resolved = resolveConfig({
      cliFlags: options.cliFlags,
      env: options.env,
      cwd: options.cwd,
      explicitConfigPath: options.explicitConfigPath,
      userConfigPath: options.userConfigPath,
      locale: options.locale,
    });
  } catch (err) {
    if (err instanceof ConfigError) {
      throw new CliUsageError(err.message);
    }
    throw err;
  }

  // If `lang` fell back to default in resolveConfig, honor POSIX LC_ALL / LANG
  // just like `resolveLocale()` does so `config get lang` stays consistent.
  if (resolved.entries.lang.source === "default") {
    const localeRes = resolveLocale({
      env: options.env,
      configPath: resolved.configPaths.user,
    });
    if (localeRes.source === "lc_all" || localeRes.source === "lang_env") {
      resolved.values.lang = localeRes.value;
      resolved.entries.lang = {
        ...resolved.entries.lang,
        value: localeRes.value,
        source: "env",
        envVar: localeRes.source === "lc_all" ? "LC_ALL" : "LANG",
      };
    }
  }

  return resolved;
}

export function configCommand(
  args: string[],
  options: ConfigCommandOptions = {},
): void {
  const json = options.json === true;
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  const out = options.out ?? ((line: string) => console.log(line));
  const err = options.err ?? ((line: string) => console.error(line));

  const userConfigPath = options.configPath ?? defaultUserConfigPath(env);
  let locale: Locale = resolveLocale({ env, configPath: userConfigPath }).value;

  const emitWarnings = (warnings: readonly string[]) => {
    const seen = new Set<string>();
    for (const warning of warnings) {
      if (warning && !seen.has(warning)) {
        seen.add(warning);
        err(`${CONFIG_MESSAGES[locale].hintPrefix}${warning}`);
      }
    }
  };

  const resolveNow = () => {
    const res = resolveWithLangFallback({
      cliFlags: options.cliFlags,
      env,
      cwd,
      explicitConfigPath: options.explicitConfigPath,
      userConfigPath,
      locale,
    });
    locale = res.values.lang;
    return res;
  };

  const sub = args[0] ?? "list";

  switch (sub) {
    case "list": {
      const resolved = resolveNow();
      const entries = CONFIG_KEY_SPECS.map((spec) => resolved.entries[spec.configKey]);
      if (json) {
        out(
          JSON.stringify({
            configPaths: resolved.configPaths,
            entries: entries.map(entryToJsonPayload),
          }),
        );
        emitWarnings(resolved.warnings);
        return;
      }
      for (const entry of entries) {
        out(renderEntryLine(entry, locale));
      }
      emitWarnings(resolved.warnings);
      return;
    }

    case "get": {
      const rawKey = args[1];
      if (!rawKey) {
        throw usageError(CONFIG_MESSAGES[locale].missingKey, locale);
      }
      const spec = resolveConfigKeySpec(rawKey);
      if (!spec) {
        throw usageError(CONFIG_MESSAGES[locale].unknownKey(rawKey), locale);
      }
      const resolved = resolveNow();
      const entry = resolved.entries[spec.configKey];
      if (json) {
        out(JSON.stringify(entryToJsonPayload(entry)));
        emitWarnings(resolved.warnings);
        return;
      }
      out(renderEntryLine(entry, locale));
      emitWarnings(resolved.warnings);
      return;
    }

    case "set": {
      if (options.project && options.explicitConfigPath) {
        throw usageError(CONFIG_MESSAGES[locale].projectAndConfigConflict, locale);
      }
      const rawKey = args[1];
      if (!rawKey) {
        throw usageError(CONFIG_MESSAGES[locale].missingKey, locale);
      }
      const spec = resolveConfigKeySpec(rawKey);
      if (!spec) {
        throw usageError(CONFIG_MESSAGES[locale].unknownKey(rawKey), locale);
      }
      const rawVal = args[2];
      if (rawVal === undefined) {
        throw usageError(CONFIG_MESSAGES[locale].missingValue(spec.cliKey), locale);
      }
      const parsed = parseConfigCliValue(spec.configKey, rawVal);
      if (!parsed.ok) {
        throw usageError(
          CONFIG_MESSAGES[locale].invalidValue(spec.cliKey, parsed.error),
          locale,
        );
      }

      const targetPath = options.project
        ? join(cwd, CONFIG_FILE_NAME)
        : options.explicitConfigPath
          ? resolve(cwd, options.explicitConfigPath)
          : userConfigPath;

      writeConfigSetting(targetPath, spec.configKey, parsed.value, locale);

      const resolved = resolveNow();
      const entry = resolved.entries[spec.configKey];
      if (json) {
        out(JSON.stringify(entryToJsonPayload(entry)));
        emitWarnings(resolved.warnings);
        return;
      }
      out(renderEntryLine(entry, locale));
      emitWarnings(resolved.warnings);
      return;
    }

    case "unset": {
      if (options.project && options.explicitConfigPath) {
        throw usageError(CONFIG_MESSAGES[locale].projectAndConfigConflict, locale);
      }
      const rawKey = args[1];
      if (!rawKey) {
        throw usageError(CONFIG_MESSAGES[locale].missingKey, locale);
      }
      const spec = resolveConfigKeySpec(rawKey);
      if (!spec) {
        throw usageError(CONFIG_MESSAGES[locale].unknownKey(rawKey), locale);
      }

      const targetPath = options.project
        ? join(cwd, CONFIG_FILE_NAME)
        : options.explicitConfigPath
          ? resolve(cwd, options.explicitConfigPath)
          : userConfigPath;

      writeConfigSetting(targetPath, spec.configKey, undefined, locale);

      const resolved = resolveNow();
      const entry = resolved.entries[spec.configKey];
      if (json) {
        out(JSON.stringify(entryToJsonPayload(entry)));
        emitWarnings(resolved.warnings);
        return;
      }
      out(renderEntryLine(entry, locale));
      emitWarnings(resolved.warnings);
      return;
    }

    default: {
      throw usageError(CONFIG_MESSAGES[locale].unknownSubcommand(sub), locale);
    }
  }
}
