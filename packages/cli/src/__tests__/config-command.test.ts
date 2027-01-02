/**
 * `bb-browser config` command: list/get/set/unset for all 14 operational keys,
 * layered source attribution, `--project`, `--config`, `--json`, and i18n.
 */

import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CONFIG_KEY_SPECS } from "@bb-browser/shared";
import { configCommand } from "../commands/config.js";
import { CliUsageError } from "../cli-errors.js";

const dirs: string[] = [];

function freshTempDir(prefix = "bb-config-cmd-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function freshConfigPath(): { configPath: string; cwd: string } {
  const root = freshTempDir();
  const cwd = freshTempDir("bb-config-cwd-");
  return { configPath: join(root, "config.json"), cwd };
}

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function run(
  args: string[],
  options: {
    configPath: string;
    cwd: string;
    json?: boolean;
    project?: boolean;
    explicitConfigPath?: string;
    env?: NodeJS.ProcessEnv;
  },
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
  it("lists all 14 operational keys with defaults", () => {
    const { configPath, cwd } = freshConfigPath();
    const { out, err } = run([], { configPath, cwd, env: {} });
    assert.equal(out.length, CONFIG_KEY_SPECS.length);
    assert.equal(out.length, 14);
    assert.match(out[0], /update-interval = 6h（来源：default，默认：6h）/);
    assert.match(out[1], /lang = zh-CN（来源：default，默认：zh-CN）/);
    assert.deepEqual(err, []);
  });

  it("sets, gets, and unsets update-interval (kebab-case and camelCase)", () => {
    const { configPath, cwd } = freshConfigPath();
    const set = run(["set", "update-interval", "12h"], { configPath, cwd, env: {} });
    assert.match(set.out[0], /update-interval = 12h（来源：user-config，默认：6h，路径：/);
    assert.deepEqual(JSON.parse(readFileSync(configPath, "utf8")), {
      updateInterval: "12h",
    });

    const got = run(["get", "updateInterval"], { configPath, cwd, env: {} });
    assert.match(got.out[0], /update-interval = 12h/);

    const unset = run(["unset", "update-interval"], { configPath, cwd, env: {} });
    assert.match(unset.out[0], /update-interval = 6h（来源：default/);
    assert.deepEqual(JSON.parse(readFileSync(configPath, "utf8")), {});
  });

  it("shows env overrides as the effective source after set", () => {
    const { configPath, cwd } = freshConfigPath();
    const { out } = run(["set", "update-interval", "12h"], {
      configPath,
      cwd,
      env: { BB_BROWSER_UPDATE_INTERVAL: "30m" },
    });
    assert.match(out[0], /update-interval = 30m（来源：env \(BB_BROWSER_UPDATE_INTERVAL\)/);
  });

  it("prints warnings to stderr in text mode", () => {
    const { configPath, cwd } = freshConfigPath();
    writeFileSync(configPath, "{broken", "utf8");
    const { out, err } = run(["list"], { configPath, cwd, env: {} });
    assert.match(out[0], /update-interval = 6h/);
    assert.equal(err.length, 1);
    assert.match(err[0], /^警告：/);
  });

  it("supports --project set/unset writing to ./bb-browser.json and preserving unknown keys", () => {
    const { configPath, cwd } = freshConfigPath();
    const projectPath = join(cwd, "bb-browser.json");
    writeFileSync(
      projectPath,
      JSON.stringify({ $schema: "./bb-browser.schema.json", customNote: "keep-me" }),
      "utf8",
    );

    const setRes = run(["set", "timeout", "15000"], {
      configPath,
      cwd,
      project: true,
      env: { BB_BROWSER_LANG: "en" },
    });
    assert.match(setRes.out[0], /timeout = 15000 \(source: project-config, default: 30000, path:/);
    assert.deepEqual(JSON.parse(readFileSync(projectPath, "utf8")), {
      $schema: "./bb-browser.schema.json",
      customNote: "keep-me",
      timeout: 15000,
    });

    const unsetRes = run(["unset", "timeout"], {
      configPath,
      cwd,
      project: true,
      env: { BB_BROWSER_LANG: "en" },
    });
    assert.match(unsetRes.out[0], /timeout = 30000 \(source: default/);
    assert.deepEqual(JSON.parse(readFileSync(projectPath, "utf8")), {
      $schema: "./bb-browser.schema.json",
      customNote: "keep-me",
    });
  });

  it("redacts credentials in cdp-ws-url when displaying", () => {
    const { configPath, cwd } = freshConfigPath();
    const { out } = run(["set", "cdp-ws-url", "wss://user:supersecret@cdp.example.com/devtools/browser/1?token=abc"], {
      configPath,
      cwd,
      env: { BB_BROWSER_LANG: "en" },
    });
    assert.doesNotMatch(out[0], /supersecret/);
    assert.doesNotMatch(out[0], /token=abc/);
    assert.match(out[0], /cdp\.example\.com/);
  });
});

describe("config command --json output", () => {
  it("returns configPaths and all 14 entries for config list --json", () => {
    const { configPath, cwd } = freshConfigPath();
    const { out, err } = run(["list"], { configPath, cwd, json: true, env: {} });
    assert.equal(out.length, 1);
    assert.deepEqual(err, []);
    const payload = JSON.parse(out[0]);
    assert.equal(payload.configPaths.user, configPath);
    assert.equal(payload.configPaths.project, null);
    assert.equal(payload.configPaths.explicit, null);
    assert.equal(payload.entries.length, 14);

    const interval = payload.entries.find((e: { key: string }) => e.key === "update-interval");
    assert.deepEqual(interval, {
      key: "update-interval",
      configKey: "updateInterval",
      value: "6h",
      intervalMs: 6 * 60 * 60 * 1000,
      source: "default",
      default: "6h",
      configPath,
    });
  });

  it("routes warnings to stderr in --json mode so stdout remains strictly valid JSON", () => {
    const { configPath, cwd } = freshConfigPath();
    writeFileSync(configPath, "{broken", "utf8");
    const { out, err } = run(["list"], { configPath, cwd, json: true, env: {} });
    assert.equal(out.length, 1);
    const parsed = JSON.parse(out[0]);
    assert.equal(parsed.entries.length, 14);
    assert.equal(err.length, 1);
    assert.match(err[0], /无法解析/);
  });

  it("reports user-config, project-config, explicit-config, and env sources in get --json", () => {
    const { configPath, cwd } = freshConfigPath();
    run(["set", "update-interval", "1d"], { configPath, cwd, json: true, env: {} });
    const userJson = JSON.parse(
      run(["get", "update-interval"], { configPath, cwd, json: true, env: {} }).out[0],
    );
    assert.equal(userJson.source, "user-config");
    assert.equal(userJson.value, "1d");
    assert.equal(userJson.intervalMs, 24 * 60 * 60 * 1000);

    const envJson = JSON.parse(
      run(["get", "update-interval"], {
        configPath,
        cwd,
        json: true,
        env: { BB_BROWSER_UPDATE_INTERVAL: "30m" },
      }).out[0],
    );
    assert.equal(envJson.source, "env");
    assert.equal(envJson.value, "30m");
    assert.equal(envJson.envVar, "BB_BROWSER_UPDATE_INTERVAL");

    const explicitPath = join(freshTempDir("bb-explicit-"), "custom.json");
    writeFileSync(explicitPath, JSON.stringify({ timeout: 45000 }), "utf8");
    const explicitJson = JSON.parse(
      run(["get", "timeout"], {
        configPath,
        cwd,
        explicitConfigPath: explicitPath,
        json: true,
        env: {},
      }).out[0],
    );
    assert.equal(explicitJson.source, "explicit-config");
    assert.equal(explicitJson.value, 45000);
    assert.equal(explicitJson.configPath, explicitPath);
  });

  it("supports setting and getting all operational key types (boolean, number, array, string)", () => {
    const { configPath, cwd } = freshConfigPath();
    run(["set", "timeout", "12000"], { configPath, cwd, json: true, env: {} });
    run(["set", "session", "work"], { configPath, cwd, json: true, env: {} });
    run(["set", "json", "true"], { configPath, cwd, json: true, env: {} });
    run(["set", "no-auto-update", "1"], { configPath, cwd, json: true, env: {} });
    run(["set", "cdp-host", "127.0.0.1"], { configPath, cwd, json: true, env: {} });
    run(["set", "cdp-port", "9222"], { configPath, cwd, json: true, env: {} });
    run(["set", "allowed-domains", "example.com,*.example.org"], { configPath, cwd, json: true, env: {} });
    run(["set", "content-boundaries", "true"], { configPath, cwd, json: true, env: {} });
    run(["set", "no-chrome", "true"], { configPath, cwd, json: true, env: {} });
    run(["set", "no-auto-dialog", "true"], { configPath, cwd, json: true, env: {} });
    run(["set", "no-streamer-download", "true"], { configPath, cwd, json: true, env: {} });

    const written = JSON.parse(readFileSync(configPath, "utf8"));
    assert.deepEqual(written, {
      timeout: 12000,
      session: "work",
      json: true,
      noAutoUpdate: true,
      cdpHost: "127.0.0.1",
      cdpPort: 9222,
      allowedDomains: ["example.com", "*.example.org"],
      contentBoundaries: true,
      noChrome: true,
      noAutoDialog: true,
      noStreamerDownload: true,
    });
  });
});

describe("config command validation", () => {
  it("rejects unknown keys (including removed openclaw and secret hubToken) with CliUsageError", () => {
    const { configPath, cwd } = freshConfigPath();
    assert.throws(() => run(["get", "theme"], { configPath, cwd, env: {} }), CliUsageError);
    assert.throws(() => run(["set", "theme", "dark"], { configPath, cwd, env: {} }), CliUsageError);
    assert.throws(() => run(["unset", "theme"], { configPath, cwd, env: {} }), CliUsageError);
    assert.throws(() => run(["set", "openclaw", "true"], { configPath, cwd, env: {} }), CliUsageError);
    assert.throws(() => run(["get", "openclaw"], { configPath, cwd, env: {} }), CliUsageError);
    assert.throws(() => run(["set", "hubToken", "secret"], { configPath, cwd, env: {} }), CliUsageError);
    assert.throws(() => run(["bogus"], { configPath, cwd, env: {} }), CliUsageError);
    assert.throws(() => run(["get"], { configPath, cwd, env: {} }), CliUsageError);
  });

  it("rejects combining --project with --config", () => {
    const { configPath, cwd } = freshConfigPath();
    assert.throws(
      () =>
        run(["set", "timeout", "5000"], {
          configPath,
          cwd,
          project: true,
          explicitConfigPath: join(cwd, "other.json"),
          env: {},
        }),
      CliUsageError,
    );
  });

  it("rejects invalid durations, ports, timeouts, and missing values without writing", () => {
    const { configPath, cwd } = freshConfigPath();
    assert.throws(() => run(["set", "update-interval", "2w"], { configPath, cwd, env: {} }), CliUsageError);
    assert.throws(() => run(["set", "update-interval", "0h"], { configPath, cwd, env: {} }), CliUsageError);
    assert.throws(() => run(["set", "update-interval"], { configPath, cwd, env: {} }), CliUsageError);
    assert.throws(() => run(["set", "cdp-port", "70000"], { configPath, cwd, env: {} }), CliUsageError);
    assert.throws(() => run(["set", "timeout", "-1"], { configPath, cwd, env: {} }), CliUsageError);
    assert.throws(() => readFileSync(configPath, "utf8"), /ENOENT/);
  });
});

describe("config command lang (#299)", () => {
  it("sets, gets, lists, and unsets lang with the JSON payload shape", () => {
    const { configPath, cwd } = freshConfigPath();

    const set = run(["set", "lang", "en"], { configPath, cwd, env: {} });
    assert.match(set.out[0], /^lang = en \(source: user-config, default: zh-CN, path:/);
    assert.deepEqual(JSON.parse(readFileSync(configPath, "utf8")), { lang: "en" });

    const got = run(["get", "lang"], { configPath, cwd, env: {} });
    assert.match(got.out[0], /lang = en/);

    const list = run(["list"], { configPath, cwd, env: {} });
    assert.equal(list.out.length, 14);
    assert.match(list.out[1], /lang = en \(source: user-config/);

    const unset = run(["unset", "lang"], { configPath, cwd, env: {} });
    assert.match(unset.out[0], /lang = zh-CN（来源：default/);
    assert.deepEqual(JSON.parse(readFileSync(configPath, "utf8")), {});
  });

  it("normalizes POSIX/BCP-47 values on set", () => {
    const { configPath, cwd } = freshConfigPath();
    run(["set", "lang", "zh_CN.UTF-8"], { configPath, cwd, env: {} });
    assert.deepEqual(JSON.parse(readFileSync(configPath, "utf8")), {
      lang: "zh-CN",
    });
    run(["set", "lang", "en_US"], { configPath, cwd, env: {} });
    assert.deepEqual(JSON.parse(readFileSync(configPath, "utf8")), {
      lang: "en",
    });
  });

  it("emits the lang JSON object with user-config source", () => {
    const { configPath, cwd } = freshConfigPath();
    run(["set", "lang", "en"], { configPath, cwd, json: true, env: {} });
    const got = JSON.parse(
      run(["get", "lang"], { configPath, cwd, json: true, env: {} }).out[0],
    );
    assert.deepEqual(got, {
      key: "lang",
      configKey: "lang",
      value: "en",
      source: "user-config",
      default: "zh-CN",
      configPath,
    });
  });

  it("treats BB_BROWSER_LANG as an env source and falls back to LC_ALL/LANG", () => {
    const { configPath, cwd } = freshConfigPath();

    const envOverride = run(["get", "lang"], {
      configPath,
      cwd,
      env: { BB_BROWSER_LANG: "en" },
    });
    assert.match(envOverride.out[0], /lang = en \(source: env \(BB_BROWSER_LANG\)/);

    const lcAll = run(["get", "lang"], {
      configPath,
      cwd,
      env: { LC_ALL: "zh_CN.UTF-8" },
    });
    assert.match(lcAll.out[0], /lang = zh-CN（来源：env \(LC_ALL\)/);

    const langEnv = run(["get", "lang"], {
      configPath,
      cwd,
      env: { LANG: "en_US.UTF-8" },
    });
    assert.match(langEnv.out[0], /lang = en \(source: env \(LANG\)/);

    const neutral = run(["get", "lang"], {
      configPath,
      cwd,
      env: { LC_ALL: "C.UTF-8", LANG: "C" },
    });
    assert.match(neutral.out[0], /lang = zh-CN（来源：default/);
  });

  it("rejects invalid lang values without writing", () => {
    const { configPath, cwd } = freshConfigPath();
    assert.throws(() => run(["set", "lang", "fr"], { configPath, cwd, env: {} }), CliUsageError);
    assert.throws(() => run(["set", "lang"], { configPath, cwd, env: {} }), CliUsageError);
    assert.throws(() => readFileSync(configPath, "utf8"), /ENOENT/);
  });

  it("renders English text under en without CJK in the list lines", () => {
    const { configPath, cwd } = freshConfigPath();
    run(["set", "lang", "en"], { configPath, cwd, env: {} });
    const { out } = run(["list"], { configPath, cwd, env: { BB_BROWSER_LANG: "en" } });
    assert.ok(out.every((line) => !/[\u4e00-\u9fff]/.test(line)), out.join("\n"));
    assert.match(out[1], /^lang = en \(source: env \(BB_BROWSER_LANG\)/);
  });
});
