import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { parseArgs } from "../parse-args.js";
import { resolveDaemonCli } from "../commands/daemon.js";
import {
  assertDaemonPolicyMatch,
  buildDaemonSpawnSpec,
  extractRequestedContainmentPolicy,
} from "../daemon-manager.js";
import { buildInitScriptRequest, formatInitScriptList } from "../commands/init-script.js";
import { CliUsageError } from "../cli-errors.js";

describe("CLI --init-script flag parsing and forwarding", () => {
  it("parses repeatable --init-script flags in order", () => {
    const parsed = parseArgs([
      "node",
      "bb-browser",
      "daemon",
      "start",
      "--init-script",
      "./a.js",
      "--init-script=./b.js",
    ]);
    assert.equal(parsed.command, "daemon");
    assert.deepEqual(parsed.flags.initScripts, ["./a.js", "./b.js"]);

    const action = resolveDaemonCli(
      ["start", "--init-script", "./a.js", "--init-script=./b.js"],
      parsed.args,
    );
    assert.deepEqual(action, {
      kind: "start",
      args: ["--init-script", "./a.js", "--init-script=./b.js"],
    });
  });

  it("forwards launchOptions.initScripts in buildDaemonSpawnSpec without duplicating daemonArgs", () => {
    const specFromLaunch = buildDaemonSpawnSpec(
      "/app/daemon.js",
      { host: "127.0.0.1", port: 9222, protocol: "http" },
      {},
      [],
      undefined,
      { initScripts: ["/tmp/a.js", "/tmp/b.js"] },
    );
    assert.ok(specFromLaunch.args.includes("--init-script"));
    const idxA = specFromLaunch.args.indexOf("/tmp/a.js");
    const idxB = specFromLaunch.args.indexOf("/tmp/b.js");
    assert.ok(idxA > 0 && idxB > idxA);

    const specFromDaemonArgs = buildDaemonSpawnSpec(
      "/app/daemon.js",
      { host: "127.0.0.1", port: 9222, protocol: "http" },
      {},
      ["--init-script", "/tmp/a.js"],
      undefined,
      { initScripts: ["/tmp/a.js"] },
    );
    const occurrences = specFromDaemonArgs.args.filter((a) => a === "--init-script");
    assert.equal(occurrences.length, 1, "must not duplicate --init-script already in daemonArgs");
  });
});

describe("extractRequestedContainmentPolicy and assertDaemonPolicyMatch for --init-script", () => {
  it("normalizes repeatable --init-script paths preserving order", () => {
    const cwd = "/workspace/project";
    const policy = extractRequestedContainmentPolicy(
      ["--init-script", "./a.js", "--init-script=./b.js"],
      cwd,
    );
    assert.deepEqual(policy.initScripts, [
      path.resolve(cwd, "./a.js"),
      path.resolve(cwd, "./b.js"),
    ]);
  });

  it("allows matching ordered initScripts and fails closed on mismatch or different order", () => {
    const a = path.resolve("./a.js");
    const b = path.resolve("./b.js");
    const other = path.resolve("./other.js");

    // Exact match passes
    assert.doesNotThrow(() =>
      assertDaemonPolicyMatch(
        { running: true, initScripts: [a, b] },
        ["--init-script", "./a.js", "--init-script", "./b.js"],
      ),
    );

    // Different order fails closed
    assert.throws(
      () =>
        assertDaemonPolicyMatch(
          { running: true, initScripts: [a, b] },
          ["--init-script", "./b.js", "--init-script", "./a.js"],
        ),
      /initScripts.*bb-browser daemon stop/s,
    );

    // Different script fails closed
    assert.throws(
      () =>
        assertDaemonPolicyMatch(
          { running: true, initScripts: [a] },
          ["--init-script", other],
        ),
      /initScripts.*running:.*requested:/s,
    );

    // Older daemon omitting initScripts fails closed
    assert.throws(
      () =>
        assertDaemonPolicyMatch(
          { running: true },
          ["--init-script", a],
        ),
      /unknown \(older daemon\)/,
    );

    // Fallback global launchOptions.initScripts also checked when daemonArgs is omitted
    assert.throws(
      () => assertDaemonPolicyMatch({ running: true, initScripts: [] }, undefined, [a]),
      /initScripts/,
    );
  });
});

describe("buildInitScriptRequest and formatting", () => {
  it("builds add, list, remove, clear requests and validates usage", () => {
    assert.deepEqual(
      buildInitScriptRequest(parseArgs(["node", "bb-browser", "init-script"])),
      { method: "init_script", action: "list" },
    );
    assert.deepEqual(
      buildInitScriptRequest(parseArgs(["node", "bb-browser", "init-script", "list"])),
      { method: "init_script", action: "list" },
    );
    assert.deepEqual(
      buildInitScriptRequest(parseArgs(["node", "bb-browser", "init-script", "add", "./stub.js"])),
      { method: "init_script", action: "add", path: path.resolve("./stub.js") },
    );
    assert.deepEqual(
      buildInitScriptRequest(parseArgs(["node", "bb-browser", "init-script", "remove", "init-1"])),
      { method: "init_script", action: "remove", scriptId: "init-1" },
    );
    assert.deepEqual(
      buildInitScriptRequest(parseArgs(["node", "bb-browser", "init-script", "clear"])),
      { method: "init_script", action: "clear" },
    );

    assert.throws(
      () => buildInitScriptRequest(parseArgs(["node", "bb-browser", "init-script", "add"])),
      CliUsageError,
    );
    assert.throws(
      () => buildInitScriptRequest(parseArgs(["node", "bb-browser", "init-script", "remove"])),
      CliUsageError,
    );
    assert.throws(
      () => buildInitScriptRequest(parseArgs(["node", "bb-browser", "init-script", "bogus"])),
      CliUsageError,
    );
  });

  it("formats init script lists in English and zh-CN", () => {
    assert.equal(formatInitScriptList([], "en"), "No active init scripts.");
    assert.equal(formatInitScriptList([], "zh-CN"), "当前没有活跃的初始化脚本。");

    const formatted = formatInitScriptList(
      [{ id: "init-1", path: "/tmp/a.js", label: "/tmp/a.js", origin: "startup" }],
      "en",
    );
    assert.match(formatted, /Active init scripts \(1\):/);
    assert.match(formatted, /init-1\s+\[startup\]\s+\/tmp\/a\.js/);
  });
});
