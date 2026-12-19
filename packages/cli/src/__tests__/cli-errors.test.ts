/**
 * #160 §2/§3: validation errors under `--json` keep a machine-readable JSON
 * contract, and `--jq` is rejected on commands outside the supported set.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  CliUsageError,
  argvWantsJson,
  isJqSupportedCommand,
  renderCliErrorJson,
  renderCliUsageText,
} from "../cli-errors.js";
import { parseArgs } from "../parse-args.js";

describe("CliUsageError rendering (#160 §2)", () => {
  it("JSON error keeps the main-catch shape { error: { message } }", () => {
    const err = new CliUsageError('错误：未知属性 "bogus"', "支持的属性：text, url");
    const payload = JSON.parse(renderCliErrorJson(err.message));
    assert.deepEqual(payload, { error: { message: '错误：未知属性 "bogus"' } });
    assert.equal(typeof payload.error.message, "string");
  });

  it("text path preserves the original stderr lines verbatim", () => {
    const err = new CliUsageError(
      "错误：缺少 ref 参数",
      "用法：bb-browser click <ref> --tab <tabId>",
    );
    assert.deepEqual(renderCliUsageText(err), [
      "错误：缺少 ref 参数",
      "用法：bb-browser click <ref> --tab <tabId>",
    ]);
  });

  it("text path without usage is a single line", () => {
    const err = new CliUsageError("Missing --tab. Run 'bb-browser tab list' to see open tabs.");
    assert.deepEqual(renderCliUsageText(err), [
      "Missing --tab. Run 'bb-browser tab list' to see open tabs.",
    ]);
  });

  it("argvWantsJson detects --json, --json=true, --jq and inline forms", () => {
    assert.equal(argvWantsJson(["node", "bb", "--json", "fill"]), true);
    assert.equal(argvWantsJson(["node", "bb", "--json=true", "fill"]), true);
    assert.equal(argvWantsJson(["node", "bb", "--jq", ".x"]), true);
    assert.equal(argvWantsJson(["node", "bb", "--jq=.x"]), true);
    assert.equal(argvWantsJson(["node", "bb", "fill"]), false);
    assert.equal(argvWantsJson(["node", "bb", "--json=maybe"]), false);
  });
});

describe("--jq command scope (#160 §3)", () => {
  it("only site supports --jq", () => {
    assert.equal(isJqSupportedCommand("site"), true);
    for (const cmd of ["snap", "click", "fill", "get", "eval", "network", "tab", "status"]) {
      assert.equal(isJqSupportedCommand(cmd), false, `--jq must be rejected on ${cmd}`);
    }
    assert.equal(isJqSupportedCommand(null), false);
    assert.equal(isJqSupportedCommand(undefined), false);
  });

  it("parses --jq on a non-site command but dispatch rejects it", () => {
    const parsed = parseArgs(["node", "bb", "snap", "--jq", ".x", "--tab", "t1"]);
    assert.equal(parsed.flags.jq, ".x");
    assert.equal(isJqSupportedCommand(parsed.command), false);
  });

  it("parses --jq on site and keeps it supported", () => {
    const parsed = parseArgs(["node", "bb", "site", "reddit/thread", "--jq", ".items"]);
    assert.equal(parsed.flags.jq, ".items");
    assert.equal(isJqSupportedCommand(parsed.command), true);
  });
});

describe("CLI end-to-end validation output (built artifact only)", () => {
  const entry = path.resolve(import.meta.dirname, "../../dist/index.js");

  function run(argv: string[]) {
    const home = mkdtempSync(path.join(tmpdir(), "bb-cli-errors-test-"));
    try {
      return spawnSync(process.execPath, [entry, ...argv], {
        encoding: "utf8",
        timeout: 30000,
        env: { ...process.env, BB_BROWSER_HOME: home, BB_BROWSER_NO_AUTO_UPDATE: "1" },
      });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }

  it("emits a parseable JSON error for missing arguments under --json", (t) => {
    if (!existsSync(entry)) {
      t.skip("build the CLI to run this end-to-end validation check");
      return;
    }
    const cases: string[][] = [
      ["fill", "--json"],
      ["get", "bogus", "--json"],
      ["frobnicate", "--json"],
      ["click", "--json", "--tab", "t1"],
      ["goto", "--json", "--tab", "t1"],
    ];
    for (const argv of cases) {
      const result = run(argv);
      assert.notEqual(result.status, 0, `${argv.join(" ")} should exit non-zero`);
      const payload = JSON.parse(result.stdout.trim());
      assert.ok(payload.error?.message, `${argv.join(" ")} should carry error.message`);
      assert.equal(result.stderr.trim(), "", `${argv.join(" ")} JSON error should stay on stdout`);
    }
  });

  it("rejects --jq on non-site commands with a JSON error", (t) => {
    if (!existsSync(entry)) {
      t.skip("build the CLI to run this end-to-end validation check");
      return;
    }
    const result = run(["snap", "--jq", ".x", "--tab", "t1"]);
    assert.notEqual(result.status, 0);
    const payload = JSON.parse(result.stdout.trim());
    assert.match(payload.error.message, /--jq 仅支持 site 命令/);
  });

  it("keeps plain text stderr errors without --json", (t) => {
    if (!existsSync(entry)) {
      t.skip("build the CLI to run this end-to-end validation check");
      return;
    }
    const result = run(["open"]);
    assert.notEqual(result.status, 0);
    assert.equal(result.stdout.trim(), "", "text error must not leak to stdout");
    assert.match(result.stderr, /错误：缺少 URL 参数/);
  });

  it("emits a JSON error for site subcommand validation under --json", (t) => {
    if (!existsSync(entry)) {
      t.skip("build the CLI to run this end-to-end validation check");
      return;
    }
    const result = run(["site", "search", "--json"]);
    assert.notEqual(result.status, 0);
    const payload = JSON.parse(result.stdout.trim());
    assert.ok(payload.error?.message || payload.error, "site JSON error payload");
  });
});
