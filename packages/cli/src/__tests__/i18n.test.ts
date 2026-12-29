/**
 * #299 — locale resolution, normalization, config lang, and the typed
 * bilingual catalog surfaces.
 *
 * All resolver calls pass an explicit env + temp config path so the ambient
 * developer shell (LANG/BB_BROWSER_LANG) cannot make these flaky.
 */

import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_LOCALE,
  LOCALE_ENV,
  normalizeLocale,
  resolveLocale,
} from "../i18n.js";
import { getHelpText } from "../help-text.js";
import { renderCliFailureLines } from "../cli-errors.js";
import { CdpHostUnreachableError } from "../cdp-discovery.js";

const dirs: string[] = [];

function tempConfig(): string {
  const dir = mkdtempSync(join(tmpdir(), "bb-i18n-"));
  dirs.push(dir);
  return join(dir, "config.json");
}

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("normalizeLocale", () => {
  it("maps POSIX/BCP-47 spellings to en/zh-CN", () => {
    assert.equal(normalizeLocale("en"), "en");
    assert.equal(normalizeLocale("en_US.UTF-8"), "en");
    assert.equal(normalizeLocale("en-US"), "en");
    assert.equal(normalizeLocale("EN_GB"), "en");
    assert.equal(normalizeLocale("zh-CN"), "zh-CN");
    assert.equal(normalizeLocale("zh_CN.UTF-8"), "zh-CN");
    assert.equal(normalizeLocale("zh-Hans"), "zh-CN");
    assert.equal(normalizeLocale("zh-TW"), "zh-CN");
    assert.equal(normalizeLocale("  zh_CN  "), "zh-CN");
  });

  it("ignores neutral C/POSIX values and empty strings", () => {
    assert.equal(normalizeLocale("C"), null);
    assert.equal(normalizeLocale("POSIX"), null);
    assert.equal(normalizeLocale("C.UTF-8"), null);
    assert.equal(normalizeLocale(""), null);
    assert.equal(normalizeLocale("   "), null);
    assert.equal(normalizeLocale(undefined), null);
    assert.equal(normalizeLocale(null), null);
  });

  it("returns null for unsupported languages", () => {
    assert.equal(normalizeLocale("fr"), null);
    assert.equal(normalizeLocale("de-DE"), null);
    assert.equal(normalizeLocale("not-a-locale"), null);
  });
});

describe("resolveLocale precedence", () => {
  it("falls back to zh-CN when nothing is set", () => {
    const res = resolveLocale({ env: {}, configPath: tempConfig() });
    assert.equal(res.value, DEFAULT_LOCALE);
    assert.equal(res.source, "default");
    assert.equal(res.default, "zh-CN");
    assert.equal(res.warning, undefined);
  });

  it("uses LC_ALL then LANG in order", () => {
    const path = tempConfig();
    assert.equal(
      resolveLocale({ env: { LC_ALL: "zh_CN.UTF-8" }, configPath: path }).source,
      "lc_all",
    );
    assert.equal(
      resolveLocale({ env: { LANG: "en_US.UTF-8" }, configPath: path }).value,
      "en",
    );
    assert.equal(
      resolveLocale({ env: { LANG: "en_US.UTF-8" }, configPath: path }).source,
      "lang_env",
    );
    // Neutral LC_ALL is ignored; LANG still applies.
    const neutral = resolveLocale({
      env: { LC_ALL: "C.UTF-8", LANG: "en_US.UTF-8" },
      configPath: path,
    });
    assert.equal(neutral.value, "en");
    assert.equal(neutral.source, "lang_env");
  });

  it("prefers config.json over LC_ALL/LANG", () => {
    const path = tempConfig();
    writeFileSync(path, JSON.stringify({ lang: "en" }));
    const res = resolveLocale({
      env: { LC_ALL: "zh_CN.UTF-8", LANG: "zh_CN.UTF-8" },
      configPath: path,
    });
    assert.equal(res.value, "en");
    assert.equal(res.source, "config");
  });

  it("prefers BB_BROWSER_LANG over config and every env var", () => {
    const path = tempConfig();
    writeFileSync(path, JSON.stringify({ lang: "zh-CN" }));
    const res = resolveLocale({
      env: {
        [LOCALE_ENV]: "en",
        LC_ALL: "zh_CN.UTF-8",
        LANG: "zh_CN.UTF-8",
      },
      configPath: path,
    });
    assert.equal(res.value, "en");
    assert.equal(res.source, "env");
  });

  it("ignores an invalid BB_BROWSER_LANG with a warning and continues", () => {
    const path = tempConfig();
    const res = resolveLocale({
      env: { [LOCALE_ENV]: "fr" },
      configPath: path,
    });
    assert.equal(res.value, "zh-CN");
    assert.equal(res.source, "default");
    assert.match(res.warning ?? "", /BB_BROWSER_LANG/);
  });

  it("ignores an invalid config lang with a warning and falls to env", () => {
    const path = tempConfig();
    writeFileSync(path, JSON.stringify({ lang: "fr" }));
    const res = resolveLocale({
      env: { LANG: "en_US.UTF-8" },
      configPath: path,
    });
    assert.equal(res.value, "en");
    assert.equal(res.source, "lang_env");
    assert.match(res.warning ?? "", /lang/);
  });

  it("reports a corrupt config file as a warning without throwing", () => {
    const path = tempConfig();
    writeFileSync(path, "{broken");
    const res = resolveLocale({ env: {}, configPath: path });
    assert.equal(res.value, "zh-CN");
    assert.match(res.warning ?? "", /无法解析|could not be parsed/);
  });
});

describe("bilingual catalog surfaces", () => {
  it("global help has a complete English translation and Chinese default", () => {
    const en = getHelpText("en");
    const zh = getHelpText("zh-CN");
    assert.ok(en.length > 1000);
    assert.ok(zh.length > 1000);
    // The English overview must not leak CJK copy. Command syntax and
    // example paths are ASCII; adapter data is not part of this static text.
    assert.doesNotMatch(en, /[一-鿿]/, "English help contains Chinese");
    assert.match(zh, /[一-鿿]/);
    // New lang config lines are present in both locales.
    assert.match(en, /config set lang/);
    assert.match(zh, /config set lang/);
  });

  it("localizes the failure prefix", () => {
    assert.equal(renderCliFailureLines("boom", undefined, "en")[0], "Error: boom");
    assert.equal(
      renderCliFailureLines("boom", undefined, "zh-CN")[0],
      "错误：boom",
    );
  });

  it("localizes the explicit-CDP-host error", () => {
    const en = new CdpHostUnreachableError("10.0.0.9", 9222, "en");
    const zh = new CdpHostUnreachableError("10.0.0.9", 9222, "zh-CN");
    assert.doesNotMatch(en.message, /[一-鿿]/);
    assert.match(zh.message, /连不上/);
    assert.match(en.message, /10\.0\.0\.9:9222/);
  });
});
