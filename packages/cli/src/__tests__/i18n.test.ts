import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { normalizeLocale, resolveLocale } from "../i18n.js";
import { COMMAND_HELP, getCommandHelp } from "../command-help.js";
import { getGuideText, getHelpText } from "../index.js";
import { renderCliFailureLines } from "../cli-errors.js";
import { CdpHostUnreachableError } from "../cdp-discovery.js";
import { configCommand } from "../commands/config.js";

const CJK_RE = /[\u4e00-\u9fff]/;
const dirs: string[] = [];

function freshConfigPath(): string {
  const dir = mkdtempSync(join(tmpdir(), "bb-i18n-test-"));
  dirs.push(dir);
  return join(dir, "config.json");
}

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("locale normalization and resolution precedence", () => {
  it("normalizes common POSIX and BCP-47 locale tags", () => {
    assert.equal(normalizeLocale("en"), "en");
    assert.equal(normalizeLocale("en-US"), "en");
    assert.equal(normalizeLocale("en_US.UTF-8"), "en");
    assert.equal(normalizeLocale("EN_GB.utf8"), "en");
    assert.equal(normalizeLocale("zh"), "zh-CN");
    assert.equal(normalizeLocale("zh-CN"), "zh-CN");
    assert.equal(normalizeLocale("zh_CN.UTF-8"), "zh-CN");
    assert.equal(normalizeLocale("zh-Hans"), "zh-CN");
    assert.equal(normalizeLocale("C"), null);
    assert.equal(normalizeLocale("POSIX"), null);
    assert.equal(normalizeLocale("C.UTF-8"), null);
    assert.equal(normalizeLocale("fr_FR.UTF-8"), null);
    assert.equal(normalizeLocale(""), null);
    assert.equal(normalizeLocale(undefined), null);
  });

  it("follows strict precedence: BB_BROWSER_LANG > config.json > LC_ALL > LANG > default", () => {
    const configPath = freshConfigPath();
    writeFileSync(configPath, JSON.stringify({ lang: "zh-CN" }), "utf8");

    // 1. BB_BROWSER_LANG wins over config.json, LC_ALL, and LANG
    assert.equal(
      resolveLocale({
        configPath,
        env: {
          BB_BROWSER_LANG: "en",
          LC_ALL: "zh_CN.UTF-8",
          LANG: "zh_CN.UTF-8",
        },
      }).value,
      "en",
    );

    // 2. config.json lang wins over LC_ALL and LANG
    assert.equal(
      resolveLocale({
        configPath,
        env: {
          LC_ALL: "en_US.UTF-8",
          LANG: "en_US.UTF-8",
        },
      }).value,
      "zh-CN",
    );

    // 3. LC_ALL wins over LANG when config.json has no lang
    const emptyConfigPath = freshConfigPath();
    assert.equal(
      resolveLocale({
        configPath: emptyConfigPath,
        env: {
          LC_ALL: "en_US.UTF-8",
          LANG: "zh_CN.UTF-8",
        },
      }).value,
      "en",
    );

    // 4. LANG is used when LC_ALL is unset or neutral (C/POSIX)
    assert.equal(
      resolveLocale({
        configPath: emptyConfigPath,
        env: {
          LC_ALL: "C",
          LANG: "en_US.UTF-8",
        },
      }).value,
      "en",
    );

    // 5. Fallback default is zh-CN when all sources are unset/neutral
    assert.equal(
      resolveLocale({
        configPath: emptyConfigPath,
        env: {},
      }).value,
      "zh-CN",
    );
  });
});

describe("config command lang key", () => {
  it("supports set, get, list, and unset for lang in en and zh-CN", () => {
    const configPath = freshConfigPath();
    const run = (args: string[], opts: { json?: boolean; env?: NodeJS.ProcessEnv } = {}) => {
      const out: string[] = [];
      const err: string[] = [];
      configCommand(args, {
        configPath,
        json: opts.json,
        env: opts.env ?? {},
        out: (line) => out.push(line),
        err: (line) => err.push(line),
      });
      return { out, err };
    };

    const setEn = run(["set", "lang", "en"]);
    assert.equal(setEn.err.length, 0);
    assert.ok(!CJK_RE.test(setEn.out.join("\n")), `Expected English output, got: ${setEn.out.join("\n")}`);
    assert.match(setEn.out[0], /lang = en \(source: config\.json, default: zh-CN\)/);
    assert.deepEqual(JSON.parse(readFileSync(configPath, "utf8")), { lang: "en" });

    const gotJson = JSON.parse(run(["get", "lang"], { json: true }).out[0]);
    assert.deepEqual(gotJson, {
      key: "lang",
      value: "en",
      source: "config",
      default: "zh-CN",
      configPath,
    });

    const listEn = run(["list"]);
    assert.equal(listEn.out.length, 2);
    assert.ok(!CJK_RE.test(listEn.out.join("\n")));

    const unset = run(["unset", "lang"]);
    assert.match(unset.out[0], /lang = zh-CN（来源：默认值/);
    assert.deepEqual(JSON.parse(readFileSync(configPath, "utf8")), {});
  });
});

describe("English catalog has zero Chinese characters", () => {
  it("renders main help, guide, and all 36 command help pages in pure English", () => {
    const mainHelp = getHelpText("en");
    assert.ok(!CJK_RE.test(mainHelp), "Main --help in en contains Chinese characters");
    assert.match(mainHelp, /Usage:/);

    const guide = getGuideText("en");
    assert.ok(!CJK_RE.test(guide), "guide in en contains Chinese characters");
    assert.match(guide, /bb-browser/);

    const commands = Object.keys(COMMAND_HELP);
    assert.equal(commands.length, 36);
    for (const cmd of commands) {
      const rendered = getCommandHelp(cmd, "en");
      assert.ok(rendered, `Missing en help for command: ${cmd}`);
      assert.ok(!CJK_RE.test(rendered), `Command help '${cmd}' in en contains Chinese characters:\n${rendered}`);
    }
  });

  it("renders CLI errors and CDP host errors in English when locale is en", () => {
    const prev = process.env.BB_BROWSER_LANG;
    process.env.BB_BROWSER_LANG = "en";
    try {
      const errLines = renderCliFailureLines("Missing URL", { tab: "abcd" }, "en");
      assert.ok(!CJK_RE.test(errLines.join("\n")));
      assert.match(errLines[0], /^Error: /);
      assert.equal(errLines[1], "tab: abcd");

      const cdpErr = new CdpHostUnreachableError("192.168.1.10", 9222);
      assert.ok(!CJK_RE.test(cdpErr.message), `CdpHostUnreachableError contains Chinese: ${cdpErr.message}`);
    } finally {
      if (prev === undefined) delete process.env.BB_BROWSER_LANG;
      else process.env.BB_BROWSER_LANG = prev;
    }
  });

  it("renders zh-CN catalogs consistently", () => {
    assert.match(getHelpText("zh-CN"), /浏览器自动化工具/);
    assert.match(getGuideText("zh-CN"), /如何把任意网站封装成/);
    assert.match(getCommandHelp("open", "zh-CN") ?? "", /用法:/);
    const errLines = renderCliFailureLines("缺少 URL", { tab: "abcd" }, "zh-CN");
    assert.match(errLines[0], /^错误：/);
    assert.equal(errLines[1], "tab: abcd");
  });

  it("emits zero Chinese characters from built CLI binary under BB_BROWSER_LANG=en", () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const cliDist = resolve(here, "../../dist/index.js");
    const env = { ...process.env, BB_BROWSER_LANG: "en", LC_ALL: "", LANG: "" };

    for (const args of [["--help"], ["guide"], ["open", "--help"], ["site", "--help"], ["config", "--help"]]) {
      const output = execFileSync(process.execPath, [cliDist, ...args], {
        env,
        encoding: "utf8",
      });
      assert.ok(!CJK_RE.test(output), `CLI '${args.join(" ")}' under BB_BROWSER_LANG=en leaked Chinese:\n${output}`);
    }

    let stderr = "";
    try {
      execFileSync(process.execPath, [cliDist, "nonexistent-command"], {
        env,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
      assert.fail("Expected unknown command to exit non-zero");
    } catch (e) {
      stderr = (e as { stderr?: string }).stderr ?? "";
    }
    assert.ok(!CJK_RE.test(stderr), `CLI error under BB_BROWSER_LANG=en leaked Chinese:\n${stderr}`);
    assert.match(stderr, /^Error:/m);
  });
});
