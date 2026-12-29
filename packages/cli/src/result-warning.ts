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

export function printResultWarning(
  response: Response,
  options: { json?: boolean; locale?: Locale } = {},
): void {
  if (options.json) return;
  const warning = response.result?.warning;
  if (typeof warning === "string" && warning.trim().length > 0) {
    const locale = options.locale ?? getCliLocale();
    console.error(`${WARNING_PREFIX[locale]}${warning}`);
  }
}
