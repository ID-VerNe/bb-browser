/**
 * Strict `--timeout` parsing for the CLI (#42).
 *
 * `parseInt(raw, 10)` silently truncated inputs such as `1e9` to `1`, turning
 * a large `--wait-for` budget into a 1ms timeout. Parse with `Number()` and
 * validate against the same 32-bit ceiling #31 enforces in `pressCommand()`.
 */

import { MAX_TIMEOUT_MS } from "@bb-browser/shared";

/** `setTimeout` takes a signed 32-bit delay; larger values overflow to ~1ms. */
export { MAX_TIMEOUT_MS };

/**
 * Convert a raw `--timeout` value to milliseconds, or throw a readable
 * argument error. Every rejection happens before the daemon is ensured.
 */
export function parseTimeoutMs(raw: string): number {
  const reject = (): never => {
    throw new Error(
      `--timeout must be a safe integer between 0 and ${MAX_TIMEOUT_MS}ms, got ${JSON.stringify(raw)}`,
    );
  };

  // `Number("")`, `Number("   ")` and `Number("\t\n")` are all 0, which would
  // only surface later as a confusing `got 0` from pressCommand. An empty
  // --timeout is a mistake, not a request for a zero timeout.
  if (raw.trim() === "") reject();

  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 0 || value > MAX_TIMEOUT_MS) {
    reject();
  }
  return value;
}
