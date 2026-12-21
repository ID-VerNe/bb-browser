/**
 * Shared timeout helpers (#183).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  DaemonTimeoutError,
  MAX_TIMEOUT_MS,
  formatEvalTimeoutMessage,
} from "../index.js";

describe("eval timeout message (#183)", () => {
  it("reports the effective budget, how to raise it, and the side-effect warning", () => {
    const message = formatEvalTimeoutMessage(30000);
    assert.match(message, /eval timed out after 30000ms/);
    assert.match(message, /--timeout <ms>/);
    assert.match(message, /BB_BROWSER_TIMEOUT/);
    assert.match(message, /inspect the page state before retrying/);
    assert.match(message, /may have already made changes/);
  });

  it("uses the actual override threshold rather than a hardcoded default", () => {
    assert.match(formatEvalTimeoutMessage(120000), /eval timed out after 120000ms/);
    assert.doesNotMatch(formatEvalTimeoutMessage(120000), /30000/);
  });

  it("DaemonTimeoutError carries the transport budget in its message", () => {
    const error = new DaemonTimeoutError(1234);
    assert.ok(error instanceof Error);
    assert.equal(error.name, "DaemonTimeoutError");
    assert.equal(error.timeoutMs, 1234);
    assert.equal(error.message, "Daemon request timed out after 1234ms");
    assert.equal(MAX_TIMEOUT_MS, 2_147_483_647);
  });
});
