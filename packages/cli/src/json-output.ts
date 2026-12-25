/**
 * Shared `--json` output helper for daemon-backed CLI commands.
 *
 * `--json` changes the output format only and must never mask daemon errors
 * with exit code 0. Setting `process.exitCode = 1` (instead of calling
 * `process.exit(1)`) allows stdout to flush cleanly and keeps command handlers
 * testable in-process.
 */

import type { Response } from "@bb-browser/shared";

export interface EmitJsonOptions {
  /** Pretty-print with 2-space indentation when true (default: false). */
  pretty?: boolean;
}

export function emitJsonResponse(
  response: Response,
  options: EmitJsonOptions = {},
): void {
  console.log(
    options.pretty
      ? JSON.stringify(response, null, 2)
      : JSON.stringify(response),
  );
  if (response.error) {
    process.exitCode = 1;
  }
}
