/**
 * `snapshot` is what SKILL.md tells agents to run; the CLI method is `snap`.
 *
 * The pure normaliser is tested directly. Importing index.ts would run main()
 * and reference the build-time version constant, so the end-to-end assertion
 * runs the built entry point when it is available (turbo builds before test).
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { normalizeCommand } from "../command-alias.js";

describe("command aliases", () => {
  it("resolves snapshot to snap and leaves other commands alone", () => {
    assert.equal(normalizeCommand("snapshot"), "snap");
    assert.equal(normalizeCommand("snap"), "snap");
    assert.equal(normalizeCommand("snapshott"), "snapshott");
    assert.equal(normalizeCommand(""), "");
  });

  it("resolves skill to skills (#287)", () => {
    assert.equal(normalizeCommand("skill"), "skills");
    assert.equal(normalizeCommand("skills"), "skills");
  });

  it("accepts snapshot through the built CLI", (t) => {
    const entry = path.resolve(import.meta.dirname, "../../dist/index.js");
    if (!existsSync(entry)) {
      t.skip("build the CLI to run this end-to-end alias check");
      return;
    }
    // --help short-circuits before daemon discovery, so no browser is needed.
    // It now prints the alias's own command help (#145) rather than the global manual.
    const result = spawnSync(process.execPath, [entry, "snapshot", "--help"], {
      encoding: "utf8",
      timeout: 30000,
    });
    assert.equal(result.status, 0, `snapshot --help failed:\n${result.stderr}`);
    assert.match(result.stdout, /bb-browser snap \[options\] --tab <tabId>/);
    assert.doesNotMatch(result.stderr, /未知命令/);
  });

});
