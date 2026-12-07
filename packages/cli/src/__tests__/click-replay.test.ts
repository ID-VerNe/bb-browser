/**
 * `click` must not report a click that a hidden tab dropped as a plain success
 * (#36): the daemon attaches `replay` to the result when its hidden-input
 * fallback ran, and everything except `delivered` deserves a stderr warning —
 * without failing the command, because the press really was dispatched.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { Request, Response } from "@bb-browser/shared";
import { clickCommand } from "../commands/click.js";

const noEnsure = async () => {};

/** Run a click with fixed responses and capture what the user would see. */
type ReplayStatus = "delivered" | "unverified" | "dropped" | "unknown" | "skipped";

async function runClick(replay?: ReplayStatus): Promise<{ stderr: string[]; stdout: string[] }> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const originalLog = console.log;
  const originalError = console.error;
  console.log = (line?: unknown) => stdout.push(String(line));
  console.error = (line?: unknown) => stderr.push(String(line));
  try {
    await clickCommand("1", {
      ensure: noEnsure,
      send: async (_request: Request): Promise<Response> => ({
        result: { tab: "ab12", seq: 1, ...(replay ? { replay } : {}) },
      }),
    });
  } finally {
    console.log = originalLog;
    console.error = originalError;
  }
  return { stderr, stdout };
}

describe("click replay reporting", () => {
  it("says nothing extra when the replay was confirmed", async () => {
    const { stderr, stdout } = await runClick("delivered");

    assert.deepEqual(stderr, []);
    assert.equal(stdout.length, 1);
    assert.match(stdout[0], /^已点击/);
  });

  it("warns without failing when the replay could not be verified", async () => {
    const { stderr, stdout } = await runClick("unverified");

    assert.equal(stdout.length, 1);
    assert.equal(stderr.length, 1);
    assert.match(stderr[0], /千万不要|不要盲目重试|核对页面状态/);
  });

  it("warns distinctly when the renderer dropped the replay", async () => {
    const { stderr } = await runClick("dropped");

    assert.equal(stderr.length, 1);
    assert.match(stderr[0], /重放/);
    // Only this status may suggest retrying, and only after checking the page:
    // the others mean "not confirmed", where a blind retry double submits.
    assert.match(stderr[0], /重试/);
    assert.match(stderr[0], /确认页面状态/);
    assert.doesNotMatch(stderr[0], /不要盲目重试/);
  });

  it("warns when the replay never ran", async () => {
    const { stderr } = await runClick("skipped");

    assert.equal(stderr.length, 1);
    assert.match(stderr[0], /未执行/);
  });

  it("stays silent when no fallback ran", async () => {
    const { stderr } = await runClick(undefined);

    assert.deepEqual(stderr, []);
  });
});
