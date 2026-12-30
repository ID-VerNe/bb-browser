/**
 * Shared stderr warning printer for observation commands (#192).
 *
 * Warnings stay in `response.result.warning` so `--json` consumers can read
 * them, while text mode surfaces them on stderr without corrupting stdout
 * values that scripts may parse.
 */

import type { Response } from "@bb-browser/shared";
import { getCliLocale, type Locale } from "./i18n.js";

const WARNING_PREFIX: Record<Locale, string> = {
  en: "Hint: ",
  "zh-CN": "提示：",
};

let cliJsonOutputMode = false;

/**
 * Configure whether the active CLI invocation is running in machine-readable
 * output mode (`--json`, `--jq`, or MCP). When enabled, stderr warning lines
 * are suppressed so structured output stays clean.
 */
export function setCliJsonOutputMode(enabled: boolean): void {
  cliJsonOutputMode = enabled;
}

export function isCliJsonOutputMode(): boolean {
  return cliJsonOutputMode;
}

export function printResultWarning(
  response: Response,
  options: { json?: boolean; locale?: Locale } = {},
): void {
  if (options.json ?? cliJsonOutputMode) return;
  const warning = response.result?.warning;
  if (typeof warning === "string" && warning.trim().length > 0) {
    const locale = options.locale ?? getCliLocale();
    console.error(`${WARNING_PREFIX[locale]}${warning}`);
  }
}

export function printWarningMessage(
  warning: string | undefined,
  options: { json?: boolean; locale?: Locale } = {},
): void {
  if (options.json ?? cliJsonOutputMode) return;
  if (typeof warning === "string" && warning.trim().length > 0) {
    const locale = options.locale ?? getCliLocale();
    console.error(`${WARNING_PREFIX[locale]}${warning}`);
  }
}

export function printStepWarning(
  stepIndex: number,
  method: string,
  warning: string | undefined,
  options: { json?: boolean; locale?: Locale } = {},
): void {
  if (options.json ?? cliJsonOutputMode) return;
  if (typeof warning === "string" && warning.trim().length > 0) {
    const locale = options.locale ?? getCliLocale();
    console.error(`${WARNING_PREFIX[locale]}[${stepIndex}] ${method}: ${warning}`);
  }
}
