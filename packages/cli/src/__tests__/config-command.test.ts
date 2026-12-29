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
  it("lists the default 6h interval and zh-CN language", () => {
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

  it("merges a lang-only warning into list --json without adding a lang key", () => {
    const configPath = freshConfigPath();
    const { out, err } = run(["list"], {
      configPath,
      json: true,
      env: { BB_BROWSER_LANG: "fr" },
    });
    assert.equal(out.length, 1);
    const payload = JSON.parse(out[0]);
    assert.equal(payload.key, "update-interval");
    assert.equal("lang" in payload, false, "list --json stays a single interval object");
    assert.match(payload.warning, /BB_BROWSER_LANG/);
    assert.deepEqual(err, [], "json mode keeps stderr clean");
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

describe("config command lang (#299)", () => {
  it("sets, gets, lists, and unsets lang with the JSON payload shape", () => {
    const configPath = freshConfigPath();

    // Setting en switches the response locale for that same invocation.
    const set = run(["set", "lang", "en"], { configPath, env: {} });
    assert.match(set.out[0], /^lang = en \(source: config\.json, default: zh-CN\)/);
    assert.deepEqual(JSON.parse(readFileSync(configPath, "utf8")), { lang: "en" });

    const got = run(["get", "lang"], { configPath, env: {} });
    assert.match(got.out[0], /lang = en/);

    const list = run(["list"], { configPath, env: {} });
    assert.equal(list.out.length, 2);
    assert.match(list.out[1], /lang = en \(source: config\.json/);

    // Unset removes the file value; with no env the default zh-CN applies.
    const unset = run(["unset", "lang"], { configPath, env: {} });
    assert.match(unset.out[0], /lang = zh-CN（来源：默认值/);
    assert.deepEqual(JSON.parse(readFileSync(configPath, "utf8")), {});
  });

  it("normalizes POSIX/BCP-47 values on set", () => {
    const configPath = freshConfigPath();
    run(["set", "lang", "zh_CN.UTF-8"], { configPath, env: {} });
    assert.deepEqual(JSON.parse(readFileSync(configPath, "utf8")), {
      lang: "zh-CN",
    });
    run(["set", "lang", "en_US"], { configPath, env: {} });
    assert.deepEqual(JSON.parse(readFileSync(configPath, "utf8")), {
      lang: "en",
    });
  });

  it("emits the lang JSON object and keeps the interval list contract", () => {
    const configPath = freshConfigPath();
    run(["set", "lang", "en"], { configPath, json: true, env: {} });
    const got = JSON.parse(
      run(["get", "lang"], { configPath, json: true, env: {} }).out[0],
    );
    assert.deepEqual(got, {
      key: "lang",
      value: "en",
      source: "config",
      default: "zh-CN",
      configPath,
    });

    // `config list --json` remains the historical single interval object.
    const list = JSON.parse(
      run(["list"], { configPath, json: true, env: {} }).out[0],
    );
    assert.equal(list.key, "update-interval");
    assert.equal(list.value, "6h");
  });

  it("treats BB_BROWSER_LANG as an env source and falls back to LC_ALL/LANG", () => {
    const configPath = freshConfigPath();

    const envOverride = run(["get", "lang"], {
      configPath,
      env: { BB_BROWSER_LANG: "en" },
    });
    assert.match(envOverride.out[0], /lang = en \(source: env BB_BROWSER_LANG/);

    const lcAll = run(["get", "lang"], {
      configPath,
      env: { LC_ALL: "zh_CN.UTF-8" },
    });
    assert.match(lcAll.out[0], /lang = zh-CN（来源：环境变量 LC_ALL/);

    const langEnv = run(["get", "lang"], {
      configPath,
      env: { LANG: "en_US.UTF-8" },
    });
    assert.match(langEnv.out[0], /lang = en \(source: env LANG/);

    // Neutral POSIX values are ignored and fall through to the default.
    const neutral = run(["get", "lang"], {
      configPath,
      env: { LC_ALL: "C.UTF-8", LANG: "C" },
    });
    assert.match(neutral.out[0], /lang = zh-CN（来源：默认值/);
  });

  it("rejects invalid lang values without writing", () => {
    const configPath = freshConfigPath();
    assert.throws(
      () => run(["set", "lang", "fr"], { configPath, env: {} }),
      CliUsageError,
    );
    assert.throws(
      () => run(["set", "lang"], { configPath, env: {} }),
      CliUsageError,
    );
    assert.throws(() => readFileSync(configPath, "utf8"), /ENOENT/);
  });

  it("renders English text under en without CJK in the list lines", () => {
    const configPath = freshConfigPath();
    run(["set", "lang", "en"], { configPath, env: {} });
    const { out } = run(["list"], { configPath, env: { BB_BROWSER_LANG: "en" } });
    assert.ok(out.every((line) => !/[一-鿿]/.test(line)), out.join("\n"));
    assert.match(out[1], /^lang = en \(source: env BB_BROWSER_LANG/);
  });
});
