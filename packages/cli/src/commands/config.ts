/**
 * `bb-browser config` — inspect and change local CLI settings (#199, #299).
 *
 * Keys:
 * - `update-interval`: registry update-check window (default 6h, format
 *   `<positive integer><m|h|d>`, range 1m ~ 30d), stored as camelCase
 *   `updateInterval`; `BB_BROWSER_UPDATE_INTERVAL` overrides per call.
 * - `lang`: CLI language (`en` | `zh-CN`), stored as `lang`; resolution
 *   order is BB_BROWSER_LANG > config > LC_ALL > LANG > zh-CN (see `i18n.ts`).
 *
 * `config list --json` keeps the historical single interval object shape;
 * `config get|set|unset lang --json` emits the locale resolution payload.
 */

import { CliUsageError } from "../cli-errors.js";
import {
  LOCALE_ENV,
  LOCALE_KEY,
  UPDATE_INTERVAL_ENV,
  UPDATE_INTERVAL_KEY,
  resolveLocale,
  resolveUpdateInterval,
  writeLang,
  writeUpdateInterval,
  type Locale,
  type LocaleResolution,
  type UpdateIntervalResolution,
} from "../settings.js";

export interface ConfigCommandOptions {
  json?: boolean;
  configPath?: string;
  env?: NodeJS.ProcessEnv;
  /** Test seams for stdout/stderr. */
  out?: (line: string) => void;
  err?: (line: string) => void;
}

type ConfigKey = typeof UPDATE_INTERVAL_KEY | typeof LOCALE_KEY;

interface ConfigMessages {
  usageLines: string[];
  missingKey: string;
  unknownKey: (key: string) => string;
  missingIntervalValue: string;
  missingLangValue: string;
  unknownSubcommand: (sub: string) => string;
  hintPrefix: string;
  sourceLabels: {
    config: string;
    envUpdateInterval: string;
    envLang: string;
    lcAll: string;
    langEnv: string;
    default: string;
  };
  formatLine: (key: string, value: string, source: string, def: string) => string;
}

const CONFIG_MESSAGES: Record<Locale, ConfigMessages> = {
  en: {
    usageLines: [
      "Usage:",
      "  bb-browser config [list]",
      "  bb-browser config get <update-interval|lang>",
      "  bb-browser config set update-interval <duration>",
      "  bb-browser config set lang <en|zh-CN>",
      "  bb-browser config unset <update-interval|lang>",
    ],
    missingKey: "Missing config key (supported: update-interval, lang)",
    unknownKey: (key) =>
      `Unknown config key "${key}" (supported: update-interval, lang)`,
    missingIntervalValue:
      "Missing interval value. Usage: bb-browser config set update-interval <duration> (e.g. 30m, 6h, 1d)",
    missingLangValue:
      "Missing language value. Usage: bb-browser config set lang <en|zh-CN>",
    unknownSubcommand: (sub) => `Unknown config subcommand "${sub}"`,
    hintPrefix: "Hint: ",
    sourceLabels: {
      config: "config.json",
      envUpdateInterval: `env ${UPDATE_INTERVAL_ENV}`,
      envLang: `env ${LOCALE_ENV}`,
      lcAll: "env LC_ALL",
      langEnv: "env LANG",
      default: "default",
    },
    formatLine: (key, value, source, def) =>
      `${key} = ${value} (source: ${source}, default: ${def})`,
  },
  "zh-CN": {
    usageLines: [
      "用法：",
      "  bb-browser config [list]",
      "  bb-browser config get <update-interval|lang>",
      "  bb-browser config set update-interval <duration>",
      "  bb-browser config set lang <en|zh-CN>",
      "  bb-browser config unset <update-interval|lang>",
    ],
    missingKey: "缺少配置项名称（支持：update-interval、lang）",
    unknownKey: (key) => `未知配置项 "${key}"（支持：update-interval、lang）`,
    missingIntervalValue:
      "缺少间隔值。用法：bb-browser config set update-interval <duration>（例如 30m、6h、1d）",
    missingLangValue: "缺少语言值。用法：bb-browser config set lang <en|zh-CN>",
    unknownSubcommand: (sub) => `未知的 config 子命令 "${sub}"`,
    hintPrefix: "提示：",
    sourceLabels: {
      config: "config.json",
      envUpdateInterval: `环境变量 ${UPDATE_INTERVAL_ENV}`,
      envLang: `环境变量 ${LOCALE_ENV}`,
      lcAll: "环境变量 LC_ALL",
      langEnv: "环境变量 LANG",
      default: "默认值",
    },
    formatLine: (key, value, source, def) =>
      `${key} = ${value}（来源：${source}，默认：${def}）`,
  },
};

function usageError(message: string, locale: Locale): CliUsageError {
  return new CliUsageError(message, CONFIG_MESSAGES[locale].usageLines.join("\n"));
}

function assertConfigKey(key: string | undefined, locale: Locale): ConfigKey {
  const m = CONFIG_MESSAGES[locale];
  if (!key) {
    throw usageError(m.missingKey, locale);
  }
  if (key !== UPDATE_INTERVAL_KEY && key !== LOCALE_KEY) {
    throw usageError(m.unknownKey(key), locale);
  }
  return key;
}

function payloadOfInterval(resolution: UpdateIntervalResolution): Record<string, unknown> {
  return {
    key: UPDATE_INTERVAL_KEY,
    value: resolution.value,
    intervalMs: resolution.ms,
    source: resolution.source,
    default: resolution.default,
    configPath: resolution.configPath,
    ...(resolution.warning ? { warning: resolution.warning } : {}),
  };
}

function payloadOfLang(resolution: LocaleResolution): Record<string, unknown> {
  return {
    key: LOCALE_KEY,
    value: resolution.value,
    source: resolution.source,
    default: resolution.default,
    configPath: resolution.configPath,
    ...(resolution.warning ? { warning: resolution.warning } : {}),
  };
}

function renderIntervalResolution(
  resolution: UpdateIntervalResolution,
  locale: Locale,
): string {
  const m = CONFIG_MESSAGES[locale];
  const source =
    resolution.source === "config"
      ? m.sourceLabels.config
      : resolution.source === "env"
        ? m.sourceLabels.envUpdateInterval
        : m.sourceLabels.default;
  return m.formatLine(UPDATE_INTERVAL_KEY, resolution.value, source, resolution.default);
}

function renderLangResolution(
  resolution: LocaleResolution,
  locale: Locale,
): string {
  const m = CONFIG_MESSAGES[locale];
  const source =
    resolution.source === "config"
      ? m.sourceLabels.config
      : resolution.source === "env"
        ? m.sourceLabels.envLang
        : resolution.source === "lc_all"
          ? m.sourceLabels.lcAll
          : resolution.source === "lang_env"
            ? m.sourceLabels.langEnv
            : m.sourceLabels.default;
  return m.formatLine(LOCALE_KEY, resolution.value, source, resolution.default);
}

export function configCommand(
  args: string[],
  options: ConfigCommandOptions = {},
): void {
  const json = options.json === true;
  const out = options.out ?? ((line: string) => console.log(line));
  const err = options.err ?? ((line: string) => console.error(line));
  const resolveOptions = {
    configPath: options.configPath,
    env: options.env,
  };

  let locale: Locale = resolveLocale(resolveOptions).value;
  const sub = args[0] ?? "list";

  const emitWarnings = (...warnings: Array<string | undefined>) => {
    for (const warning of warnings) {
      if (warning) err(`${CONFIG_MESSAGES[locale].hintPrefix}${warning}`);
    }
  };

  switch (sub) {
    case "list": {
      const intervalRes = resolveUpdateInterval(resolveOptions);
      const langRes = resolveLocale(resolveOptions);
      locale = langRes.value;
      if (json) {
        // Historical list --json contract: a single interval payload. The
        // `lang` key is not added to this object; only its non-fatal warning
        // is merged into the existing `warning` field so a bad
        // BB_BROWSER_LANG/config lang is not lost in machine mode (#299 N2).
        const payload = payloadOfInterval(intervalRes);
        const warnings = [intervalRes.warning, langRes.warning].filter(
          (w): w is string => Boolean(w),
        );
        const deduped = warnings.filter((w, i) => warnings.indexOf(w) === i);
        if (deduped.length > 0) {
          payload.warning = deduped.join(locale === "en" ? "; " : "；");
        }
        out(JSON.stringify(payload));
        return;
      }
      out(renderIntervalResolution(intervalRes, locale));
      out(renderLangResolution(langRes, locale));
      const seen = new Set<string>();
      for (const w of [intervalRes.warning, langRes.warning]) {
        if (w && !seen.has(w)) {
          seen.add(w);
          err(`${CONFIG_MESSAGES[locale].hintPrefix}${w}`);
        }
      }
      return;
    }

    case "get": {
      const key = assertConfigKey(args[1], locale);
      if (key === LOCALE_KEY) {
        const langRes = resolveLocale(resolveOptions);
        locale = langRes.value;
        if (json) {
          out(JSON.stringify(payloadOfLang(langRes)));
          return;
        }
        out(renderLangResolution(langRes, locale));
        emitWarnings(langRes.warning);
        return;
      }
      const intervalRes = resolveUpdateInterval(resolveOptions);
      if (json) {
        out(JSON.stringify(payloadOfInterval(intervalRes)));
        return;
      }
      out(renderIntervalResolution(intervalRes, locale));
      emitWarnings(intervalRes.warning);
      return;
    }

    case "set": {
      const key = assertConfigKey(args[1], locale);
      const raw = args[2];
      if (key === LOCALE_KEY) {
        if (raw === undefined) {
          throw usageError(CONFIG_MESSAGES[locale].missingLangValue, locale);
        }
        writeLang(raw, options.configPath, locale);
        const langRes = resolveLocale(resolveOptions);
        locale = langRes.value;
        if (json) {
          out(JSON.stringify(payloadOfLang(langRes)));
          return;
        }
        out(renderLangResolution(langRes, locale));
        emitWarnings(langRes.warning);
        return;
      }
      if (raw === undefined) {
        throw usageError(CONFIG_MESSAGES[locale].missingIntervalValue, locale);
      }
      writeUpdateInterval(raw, options.configPath, locale);
      const intervalRes = resolveUpdateInterval(resolveOptions);
      if (json) {
        out(JSON.stringify(payloadOfInterval(intervalRes)));
        return;
      }
      out(renderIntervalResolution(intervalRes, locale));
      emitWarnings(intervalRes.warning);
      return;
    }

    case "unset": {
      const key = assertConfigKey(args[1], locale);
      if (key === LOCALE_KEY) {
        writeLang(undefined, options.configPath, locale);
        const langRes = resolveLocale(resolveOptions);
        locale = langRes.value;
        if (json) {
          out(JSON.stringify(payloadOfLang(langRes)));
          return;
        }
        out(renderLangResolution(langRes, locale));
        emitWarnings(langRes.warning);
        return;
      }
      writeUpdateInterval(undefined, options.configPath, locale);
      const intervalRes = resolveUpdateInterval(resolveOptions);
      if (json) {
        out(JSON.stringify(payloadOfInterval(intervalRes)));
        return;
      }
      out(renderIntervalResolution(intervalRes, locale));
      emitWarnings(intervalRes.warning);
      return;
    }

    default: {
      throw usageError(CONFIG_MESSAGES[locale].unknownSubcommand(sub), locale);
    }
  }
}
