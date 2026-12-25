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
  CliCommandError,
  CliUsageError,
  argvWantsJson,
  extractCliErrorContext,
  isJqSupportedCommand,
  renderCliErrorJson,
  renderCliFailureLines,
  renderCliUsageText,
  reportCommandFailure,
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

  it("rejects --jq on a non-site command during parseArgs", () => {
    assert.throws(
      () => parseArgs(["node", "bb", "snap", "--jq", ".x", "--tab", "t1"]),
      /--jq 仅支持 site 命令（当前命令: snap）/,
    );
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

  it("rejects unknown flags, trailing value flags, invalid integers, and unsupported flags before daemon work", (t) => {
    if (!existsSync(entry)) {
      t.skip("build the CLI to run this end-to-end validation check");
      return;
    }
    const cases: Array<{ argv: string[]; pattern: RegExp }> = [
      { argv: ["snap", "--compcat", "--tab", "t1"], pattern: /Unknown flag: --compcat/ },
      { argv: ["network", "requests", "--limit"], pattern: /Missing value for --limit/ },
      { argv: ["network", "requests", "--limit", "abc", "--tab", "t1"], pattern: /--limit must be a positive integer/ },
      { argv: ["snap", "--full", "--tab", "t1"], pattern: /Flag --full is not supported by command "snap"/ },
    ];
    for (const { argv, pattern } of cases) {
      const textResult = run(argv);
      assert.equal(textResult.status, 1, `${argv.join(" ")} text mode should exit 1`);
      assert.equal(textResult.stdout.trim(), "", `${argv.join(" ")} text error should stay on stderr`);
      assert.match(textResult.stderr, pattern);

      const jsonResult = run(["--json", ...argv]);
      assert.equal(jsonResult.status, 1, `${argv.join(" ")} --json mode should exit 1`);
      assert.equal(jsonResult.stderr.trim(), "", `${argv.join(" ")} JSON error should stay on stdout`);
      const payload = JSON.parse(jsonResult.stdout.trim());
      assert.match(payload.error.message, pattern);
    }
  });
});

describe("command failure tab context (#208)", () => {
  const timeoutMessage = "Timed out after 20ms waiting for: false";

  it("keeps the historical JSON shape when no tab context is attached", () => {
    const payload = JSON.parse(renderCliErrorJson(timeoutMessage));
    assert.deepEqual(payload, { error: { message: timeoutMessage } });
  });

  it("merges tab and tabId into the JSON error object", () => {
    const error = new CliCommandError(timeoutMessage, {
      tab: "abcd",
      tabId: "target-abcd",
    });
    const context = extractCliErrorContext(error);
    assert.ok(context);
    const payload = JSON.parse(renderCliErrorJson(error.message, context));
    assert.deepEqual(payload, {
      error: { message: timeoutMessage, tab: "abcd", tabId: "target-abcd" },
    });
  });

  it("omits empty/duplicate context fields", () => {
    assert.deepEqual(
      JSON.parse(renderCliErrorJson("m", { tab: "abcd", tabId: "abcd" })),
      { error: { message: "m", tab: "abcd" } },
    );
    assert.deepEqual(
      JSON.parse(renderCliErrorJson("m", { tab: "", tabId: "" })),
      { error: { message: "m" } },
    );
  });

  it("extracts context from CliCommandError and plain attached properties", () => {
    const fromClass = extractCliErrorContext(
      new CliCommandError("m", { tab: "a", tabId: "t" }),
    );
    assert.equal(fromClass?.tab, "a");
    assert.equal(fromClass?.tabId, "t");

    const plain = Object.assign(new Error("m"), { tab: "a", tabId: "t" });
    const fromPlain = extractCliErrorContext(plain);
    assert.equal(fromPlain?.tab, "a");
    assert.equal(fromPlain?.tabId, "t");

    assert.equal(extractCliErrorContext(new Error("m")), undefined);
    assert.equal(extractCliErrorContext(null), undefined);
  });

  it("renders the text error line plus a copyable tab line", () => {
    assert.deepEqual(renderCliFailureLines("boom"), ["错误：boom"]);
    assert.deepEqual(renderCliFailureLines("boom", { tab: "abcd" }), [
      "错误：boom",
      "tab: abcd",
    ]);
  });

  it("reportCommandFailure emits JSON to stdout and returns exit code 1", () => {
    const logs: string[] = [];
    const errors: string[] = [];
    const originalLog = console.log;
    const originalError = console.error;
    console.log = (...args: unknown[]) => logs.push(args.map(String).join(" "));
    console.error = (...args: unknown[]) => errors.push(args.map(String).join(" "));
    try {
      const code = reportCommandFailure(
        new CliCommandError(timeoutMessage, { tab: "abcd", tabId: "target-abcd" }),
        true,
      );
      assert.equal(code, 1);
      assert.equal(errors.length, 0, "JSON errors must stay on stdout");
      assert.equal(logs.length, 1);
      assert.deepEqual(JSON.parse(logs[0]), {
        error: { message: timeoutMessage, tab: "abcd", tabId: "target-abcd" },
      });
    } finally {
      console.log = originalLog;
      console.error = originalError;
    }
  });

  it("reportCommandFailure emits tab text to stderr without JSON", () => {
    const logs: string[] = [];
    const errors: string[] = [];
    const originalLog = console.log;
    const originalError = console.error;
    console.log = (...args: unknown[]) => logs.push(args.map(String).join(" "));
    console.error = (...args: unknown[]) => errors.push(args.map(String).join(" "));
    try {
      const code = reportCommandFailure(
        new CliCommandError(timeoutMessage, { tab: "abcd" }),
        false,
      );
      assert.equal(code, 1);
      assert.equal(logs.length, 0, "text errors must stay on stderr");
      assert.deepEqual(errors, [`错误：${timeoutMessage}`, "tab: abcd"]);
    } finally {
      console.log = originalLog;
      console.error = originalError;
    }
  });

  it("reportCommandFailure preserves plain-error text output", () => {
    const errors: string[] = [];
    const originalError = console.error;
    console.error = (...args: unknown[]) => errors.push(args.map(String).join(" "));
    try {
      const code = reportCommandFailure(new Error("boom"), false);
      assert.equal(code, 1);
      assert.deepEqual(errors, ["错误：boom"]);
    } finally {
      console.error = originalError;
    }
  });
});
