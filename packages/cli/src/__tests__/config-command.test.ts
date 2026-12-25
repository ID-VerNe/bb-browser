/**
 * #199 — `bb-browser config` command: list/get/set/unset update-interval.
 */

import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { configCommand } from "../commands/config.js";
import { CliUsageError } from "../cli-errors.js";

const dirs: string[] = [];

function freshConfigPath(): string {
  const dir = mkdtempSync(join(tmpdir(), "bb-config-cmd-"));
  dirs.push(dir);
  return join(dir, "config.json");
}

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function run(
  args: string[],
  options: { configPath: string; json?: boolean; env?: NodeJS.ProcessEnv },
) {
  const out: string[] = [];
  const err: string[] = [];
  configCommand(args, {
    ...options,
    out: (line) => out.push(line),
    err: (line) => err.push(line),
  });
  return { out, err };
}

describe("config command text output", () => {
  it("lists the default 6h interval", () => {
    const configPath = freshConfigPath();
    const { out, err } = run([], { configPath, env: {} });
    assert.equal(out.length, 2);
    assert.match(out[0], /update-interval = 6h（来源：默认值，默认：6h）/);
    assert.match(out[1], /lang = zh-CN（来源：默认值，默认：zh-CN）/);
    assert.deepEqual(err, []);
  });

  it("sets, gets, and unsets update-interval", () => {
    const configPath = freshConfigPath();
    const set = run(["set", "update-interval", "12h"], { configPath, env: {} });
    assert.match(set.out[0], /update-interval = 12h（来源：config\.json，默认：6h）/);
    assert.deepEqual(JSON.parse(readFileSync(configPath, "utf8")), {
      updateInterval: "12h",
    });

    const got = run(["get", "update-interval"], { configPath, env: {} });
    assert.match(got.out[0], /update-interval = 12h/);

    const unset = run(["unset", "update-interval"], { configPath, env: {} });
    assert.match(unset.out[0], /update-interval = 6h（来源：默认值/);
    assert.deepEqual(JSON.parse(readFileSync(configPath, "utf8")), {});
  });

  it("shows env overrides as the effective source after set", () => {
    const configPath = freshConfigPath();
    const { out } = run(["set", "update-interval", "12h"], {
      configPath,
      env: { BB_BROWSER_UPDATE_INTERVAL: "30m" },
    });
    assert.match(out[0], /update-interval = 30m（来源：环境变量 BB_BROWSER_UPDATE_INTERVAL/);
  });

  it("prints warnings to stderr in text mode", () => {
    const configPath = freshConfigPath();
    writeFileSync(configPath, "{broken", "utf8");
    const { out, err } = run(["list"], { configPath, env: {} });
    assert.match(out[0], /update-interval = 6h/);
    assert.equal(err.length, 1);
    assert.match(err[0], /^提示：/);
  });
});

describe("config command --json output", () => {
  it("returns the stable payload shape", () => {
    const configPath = freshConfigPath();
    const { out } = run(["list"], { configPath, json: true, env: {} });
    assert.equal(out.length, 1);
    assert.deepEqual(JSON.parse(out[0]), {
      key: "update-interval",
      value: "6h",
      intervalMs: 6 * 60 * 60 * 1000,
      source: "default",
      default: "6h",
      configPath,
    });
  });

  it("reports config/env sources and warnings", () => {
    const configPath = freshConfigPath();
    run(["set", "update-interval", "1d"], { configPath, json: true, env: {} });
    const configJson = JSON.parse(
      run(["get", "update-interval"], { configPath, json: true, env: {} }).out[0],
    );
    assert.equal(configJson.source, "config");
    assert.equal(configJson.value, "1d");
    assert.equal(configJson.intervalMs, 24 * 60 * 60 * 1000);

    const envJson = JSON.parse(
      run(["get", "update-interval"], {
        configPath,
        json: true,
        env: { BB_BROWSER_UPDATE_INTERVAL: "30m" },
      }).out[0],
    );
    assert.equal(envJson.source, "env");
    assert.equal(envJson.value, "30m");

    writeFileSync(configPath, "{broken", "utf8");
    const { out, err } = run(["list"], { configPath, json: true, env: {} });
    const warned = JSON.parse(out[0]);
    assert.equal(warned.source, "default");
    assert.match(warned.warning, /无法解析/);
    assert.deepEqual(err, [], "json mode keeps stderr clean and embeds the warning");
  });
});

describe("config command validation", () => {
  it("rejects unknown keys and subcommands with CliUsageError", () => {
    const configPath = freshConfigPath();
    assert.throws(() => run(["get", "theme"], { configPath, env: {} }), CliUsageError);
    assert.throws(() => run(["set", "theme", "dark"], { configPath, env: {} }), CliUsageError);
    assert.throws(() => run(["unset", "theme"], { configPath, env: {} }), CliUsageError);
    assert.throws(() => run(["bogus"], { configPath, env: {} }), CliUsageError);
    assert.throws(() => run(["get"], { configPath, env: {} }), CliUsageError);
  });

  it("rejects invalid durations and missing values without writing", () => {
    const configPath = freshConfigPath();
    assert.throws(
      () => run(["set", "update-interval", "2w"], { configPath, env: {} }),
      CliUsageError,
    );
    assert.throws(
      () => run(["set", "update-interval", "0h"], { configPath, env: {} }),
      CliUsageError,
    );
    assert.throws(
      () => run(["set", "update-interval"], { configPath, env: {} }),
      CliUsageError,
    );
    assert.throws(() => readFileSync(configPath, "utf8"), /ENOENT/);
  });
});
