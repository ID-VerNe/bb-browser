/**
 * Shared stderr warning printer for observation commands (#192).
 *
 * Warnings stay in `response.result.warning` so `--json` consumers can read
 * them, while text mode surfaces them on stderr without corrupting stdout
 * values that scripts may parse.
 */

import type { Response } from "@bb-browser/shared";

export function printResultWarning(
  response: Response,
  options: { json?: boolean } = {},
): void {
  if (options.json) return;
  const warning = response.result?.warning;
  if (typeof warning === "string" && warning.trim().length > 0) {
    console.error(`提示：${warning}`);
  }
}
