/**
 * #42: `--timeout` used parseInt(raw, 10), so `1e9` silently became 1ms.
 * The strict parser must preserve meaningful numeric notation and reject
 * truncated / out-of-range values before any daemon work starts.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { MAX_TIMEOUT_MS, parseTimeoutMs } from "../timeout.js";

describe("--timeout strict parsing (#42)", () => {
  it("keeps exponent notation instead of truncating 1e9 to 1ms", () => {
    assert.equal(parseTimeoutMs("1e9"), 1_000_000_000);
  });

  it("parses an ordinary decimal timeout unchanged", () => {
    assert.equal(parseTimeoutMs("5000"), 5000);
  });

  it("rejects trailing garbage instead of truncating 12abc to 12", () => {
    assert.throws(() => parseTimeoutMs("12abc"), /--timeout must be a safe integer/);
  });

  it("parses hex notation with Number semantics instead of parseInt's zero", () => {
    assert.equal(parseTimeoutMs("0x10"), 16);
  });

  it("rejects separator syntax instead of truncating 1_000 to 1", () => {
    assert.throws(() => parseTimeoutMs("1_000"), /--timeout must be a safe integer/);
  });

  it("accepts the largest setTimeout-safe timeout", () => {
    assert.equal(parseTimeoutMs(String(MAX_TIMEOUT_MS)), 2_147_483_647);
  });

  it("rejects one millisecond past the upper bound", () => {
    assert.throws(
      () => parseTimeoutMs("2147483648"),
      /--timeout must be a safe integer between 0 and 2147483647ms, got "2147483648"/,
    );
  });

  it("rejects negative values", () => {
    assert.throws(() => parseTimeoutMs("-1"), /--timeout must be a safe integer/);
  });

  it("accepts zero at the parser; pressCommand still rejects non-positive timeouts", () => {
    assert.equal(parseTimeoutMs("0"), 0);
  });

  it("rejects decimals, NaN, Infinity and unsafe integers", () => {
    for (const raw of ["1.5", "NaN", "Infinity", "9007199254740993"]) {
      assert.throws(() => parseTimeoutMs(raw), /--timeout must be a safe integer/, raw);
    }
  });

  it("rejects empty or blank input instead of coercing it to zero", () => {
    for (const raw of ["", "   ", "\t\n"]) {
      assert.throws(
        () => parseTimeoutMs(raw),
        (error: unknown) =>
          error instanceof Error &&
          /--timeout must be a safe integer/.test(error.message) &&
          error.message.includes(JSON.stringify(raw)),
        `expected ${JSON.stringify(raw)} to be rejected with its original value`,
      );
    }
  });
});
