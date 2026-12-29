/**
 * Zero-dependency CLI locale resolver for `bb-browser`.
 *
 * Supported locales: `en` and `zh-CN`.
 * Resolution order (strict):
 *   1. `BB_BROWSER_LANG`
 *   2. `~/.bb-browser/config.json` (`lang` key, managed via `bb-browser config`)
 *   3. `LC_ALL`
 *   4. `LANG`
 *   5. Default fallback (`zh-CN`)
 *
 * Each user-facing module owns a typed `Record<Locale, Messages>` catalog
 * (see `commands/config.ts`, `commands/site.ts`, `commands/daemon.ts`,
 * `cdp-discovery.ts`, ...). The resolver here only decides *which* locale is
 * active and produces non-fatal warnings for invalid sources.
 */

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export type Locale = "en" | "zh-CN";

export type LocaleSource = "env" | "config" | "lc_all" | "lang_env" | "default";

export const DEFAULT_LOCALE: Locale = "zh-CN";
export const LOCALE_ENV = "BB_BROWSER_LANG";
export const LOCALE_KEY = "lang";
export const SUPPORTED_LOCALES: readonly Locale[] = ["en", "zh-CN"];

export interface LocaleResolution {
  value: Locale;
  source: LocaleSource;
  default: Locale;
  configPath: string;
  /** Non-fatal problem with an env/config value that was ignored. */
  warning?: string;
}

export interface ResolveLocaleOptions {
  env?: NodeJS.ProcessEnv;
  configPath?: string;
}

export function defaultLocaleConfigPath(): string {
  return join(homedir(), ".bb-browser", "config.json");
}

/**
 * Normalize a locale tag (e.g. `en`, `en_US.UTF-8`, `zh-CN`, `zh_CN.UTF-8`,
 * `zh-Hans`) into one of the supported CLI locales, or `null` when it is
 * unrecognized, empty, or a neutral POSIX value (`C`, `POSIX`, `C.UTF-8`).
 */
export function normalizeLocale(raw: string | undefined | null): Locale | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  // Strip charset (`.UTF-8`) and modifier (`@euro`) suffixes.
  const base = trimmed
    .split(/[.@]/, 1)[0]
    .toLowerCase()
    .replace(/_/g, "-");
  if (!base || base === "c" || base === "posix") return null;
  if (base === "en" || base.startsWith("en-")) return "en";
  if (base === "zh" || base.startsWith("zh-")) return "zh-CN";
  return null;
}

function readConfigLang(configPath: string): {
  lang?: Locale;
  corrupt: boolean;
  invalidLang?: string;
} {
  let text: string;
  try {
    text = readFileSync(configPath, "utf8");
  } catch {
    // Missing file is the normal "no override" case.
    return { corrupt: false };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { corrupt: true };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { corrupt: true };
  }
  const raw = (parsed as Record<string, unknown>).lang;
  if (raw === undefined) return { corrupt: false };
  if (typeof raw === "string") {
    const normalized = normalizeLocale(raw);
    if (normalized) return { lang: normalized, corrupt: false };
    return { corrupt: false, invalidLang: raw };
  }
  return { corrupt: false, invalidLang: JSON.stringify(raw) };
}

type WarningKind = "invalidEnv" | "corruptConfig" | "invalidConfig";

function formatWarning(
  locale: Locale,
  kind: WarningKind,
  detail: string,
): string {
  if (locale === "en") {
    switch (kind) {
      case "invalidEnv":
        return `Ignoring invalid ${LOCALE_ENV}=${detail} (supported: en, zh-CN)`;
      case "corruptConfig":
        return `Config file ${detail} could not be parsed; using default`;
      case "invalidConfig":
        return `Ignoring invalid config lang=${detail} (supported: en, zh-CN)`;
    }
  }
  switch (kind) {
    case "invalidEnv":
      return `忽略无效的 ${LOCALE_ENV}=${detail}（支持：en、zh-CN）`;
    case "corruptConfig":
      return `配置文件 ${detail} 无法解析，已使用默认值`;
    case "invalidConfig":
      return `忽略无效的配置 lang=${detail}（支持：en、zh-CN）`;
  }
}

/**
 * Resolve the effective CLI locale in strict order:
 * `BB_BROWSER_LANG` > config.json `lang` > `LC_ALL` > `LANG` > default.
 *
 * Invalid sources are ignored and collected into `warning`; the resolver
 * never throws so a bad environment/config cannot break every command.
 */
export function resolveLocale(options: ResolveLocaleOptions = {}): LocaleResolution {
  const env = options.env ?? process.env;
  const configPath = options.configPath ?? defaultLocaleConfigPath();
  const pendingWarnings: Array<{ kind: WarningKind; detail: string }> = [];

  const finalize = (value: Locale, source: LocaleSource): LocaleResolution => {
    const sep = value === "en" ? "; " : "；";
    const warning = pendingWarnings.length
      ? pendingWarnings.map((w) => formatWarning(value, w.kind, w.detail)).join(sep)
      : undefined;
    return {
      value,
      source,
      default: DEFAULT_LOCALE,
      configPath,
      ...(warning ? { warning } : {}),
    };
  };

  // 1. BB_BROWSER_LANG
  const rawEnv = env[LOCALE_ENV];
  if (rawEnv !== undefined && rawEnv.trim() !== "") {
    const normalized = normalizeLocale(rawEnv);
    if (normalized) return finalize(normalized, "env");
    pendingWarnings.push({ kind: "invalidEnv", detail: JSON.stringify(rawEnv) });
  }

  // 2. ~/.bb-browser/config.json `lang`
  const configResult = readConfigLang(configPath);
  if (configResult.corrupt) {
    pendingWarnings.push({ kind: "corruptConfig", detail: configPath });
  }
  if (configResult.invalidLang !== undefined) {
    pendingWarnings.push({
      kind: "invalidConfig",
      detail: JSON.stringify(configResult.invalidLang),
    });
  }
  if (configResult.lang) {
    return finalize(configResult.lang, "config");
  }

  // 3. LC_ALL
  const fromLcAll = normalizeLocale(env.LC_ALL);
  if (fromLcAll) {
    return finalize(fromLcAll, "lc_all");
  }

  // 4. LANG
  const fromLang = normalizeLocale(env.LANG);
  if (fromLang) {
    return finalize(fromLang, "lang_env");
  }

  // 5. Default fallback
  return finalize(DEFAULT_LOCALE, "default");
}

export function getCliLocale(options?: ResolveLocaleOptions): Locale {
  return resolveLocale(options).value;
}

/** Pick a locale-specific catalog entry; defaults to the resolved CLI locale. */
export function pickLocale<T>(
  catalog: Record<Locale, T>,
  locale: Locale = getCliLocale(),
): T {
  return catalog[locale];
}
