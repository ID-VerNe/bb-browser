/**
 * Strict `--timeout` parsing for the CLI (#42).
 *
 * `parseInt(raw, 10)` silently truncated inputs such as `1e9` to `1`, turning
 * a large `--wait-for` budget into a 1ms timeout. Parse with `Number()` and
 * validate against the same 32-bit ceiling #31 enforces in `pressCommand()`.
 */

/** `setTimeout` takes a signed 32-bit delay; larger values overflow to ~1ms. */
export const MAX_TIMEOUT_MS = 2_147_483_647;

/**
 * Convert a raw `--timeout` value to milliseconds, or throw a readable
 * argument error. Every rejection happens before the daemon is ensured.
 */
export function parseTimeoutMs(raw: string): number {
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 0 || value > MAX_TIMEOUT_MS) {
    throw new Error(
      `--timeout must be a safe integer between 0 and ${MAX_TIMEOUT_MS}ms, got ${JSON.stringify(raw)}`,
    );
  }
  return value;
}
