/**
 * Issue #361: every per-command help page renders in English without
 * residual CJK under `BB_BROWSER_LANG=en` (explicit locale, not ambient),
 * while zh-CN keeps the registry source verbatim. The structured English
 * overlay is also checked for flag/arg/note alignment so a typo cannot
 * silently drop a translation.
 *
 * The fixed zh-CN environment from `./setup.ts` does not affect these cases
 * because every assertion passes an explicit locale to `getCommandHelp`.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import {
  COMMAND_HELP_EN,
  SHARED_OPTION_EN,
  getCommandHelp,
} from "../command-help.js";
import { COMMAND_REGISTRY } from "../command-registry.js";
import { USAGE_LINE_EN } from "../usage-copy.js";

// CJK Unified Ideographs (basic block). Help text is otherwise ASCII; any
// genuinely untranslatable Chinese example/brand data should be listed here
// as an exact substring with a reason. Issue #361 translates the only
// in-example placeholder (`[adapter-name] 描述`), so the list is intentionally
// empty.
const ALLOWED_CJK_SUBSTRINGS: string[] = [];

const CJK = /[一-鿿]/;

function stripAllowed(text: string): string {
  let out = text;
  for (const allowed of ALLOWED_CJK_SUBSTRINGS) {
    out = out.split(allowed).join("");
  }
  return out;
}

describe("per-command English help coverage (#361)", () => {
  it("locks the command count at 55 (no registry count change)", () => {
    assert.equal(Object.keys(COMMAND_REGISTRY).length, 55);
  });

  it("renders every command in English without unexpected CJK", () => {
    const offenders: string[] = [];
    for (const name of Object.keys(COMMAND_REGISTRY)) {
      const en = getCommandHelp(name, "en") ?? "";
      if (CJK.test(stripAllowed(en))) {
        const lines = en
          .split("\n")
          .filter((l) => CJK.test(stripAllowed(l)))
          .map((l) => `    ${l.trim()}`)
          .join("\n");
        offenders.push(`${name}:\n${lines}`);
      }
      assert.ok(en.length > 0, `${name} en help should be non-empty`);
    }
    assert.equal(
      offenders.length,
      0,
      `English help still contains CJK:\n${offenders.join("\n\n")}`,
    );
  });

  it("keeps zh-CN summaries Chinese (no accidental English fallback)", () => {
    for (const [name, entry] of Object.entries(COMMAND_REGISTRY)) {
      const zh = getCommandHelp(name, "zh-CN") ?? "";
      assert.ok(
        CJK.test(entry.summary) && CJK.test(zh),
        `${name} zh help should retain its Chinese summary`,
      );
    }
  });

  it("aligns overlay args/options keys and note counts with the registry", () => {
    for (const [name, overlay] of Object.entries(COMMAND_HELP_EN)) {
      const entry = COMMAND_REGISTRY[name];
      assert.ok(entry, `overlay references unknown command ${name}`);

      const argTokens = new Set((entry.args ?? []).map(([token]) => token));
      for (const token of Object.keys(overlay.args ?? {})) {
        assert.ok(
          argTokens.has(token),
          `${name}: English arg overlay key ${token} is not a registry arg`,
        );
        assert.ok(
          !CJK.test(overlay.args![token]),
          `${name}.args.${token} should be English`,
        );
      }

      const optionTokens = new Set(
        (entry.options ?? []).map(([token]) => token),
      );
      for (const token of Object.keys(overlay.options ?? {})) {
        assert.ok(
          optionTokens.has(token),
          `${name}: English option overlay key ${token} is not a registry option`,
        );
        assert.ok(
          !CJK.test(overlay.options![token]),
          `${name}.options.${token} should be English`,
        );
      }

      if (overlay.notes) {
        assert.equal(
          overlay.notes.length,
          entry.notes?.length ?? 0,
          `${name}: English notes count must match registry notes`,
        );
        for (const note of overlay.notes) {
          assert.ok(!CJK.test(note), `${name}: note should be English`);
        }
      }

      if (overlay.summary) {
        assert.ok(!CJK.test(overlay.summary), `${name}: summary should be English`);
      }
    }
  });

  it("shared option table keys are valid registry flags and English", () => {
    const allFlags = new Set<string>();
    for (const entry of Object.values(COMMAND_REGISTRY)) {
      for (const [token] of entry.options ?? []) allFlags.add(token);
    }
    // Common options are appended separately and are not part of per-command
    // options arrays; --json is the only shared table entry today.
    for (const [flag, en] of Object.entries(SHARED_OPTION_EN)) {
      assert.ok(!CJK.test(en), `shared option ${flag} should be English`);
      if (flag !== "--json") {
        assert.ok(allFlags.has(flag), `shared flag ${flag} not found`);
      }
    }
    assert.equal(SHARED_OPTION_EN["--json"], "Output as JSON");
  });
});

describe("index.ts usage-literal enumeration guard (#361)", () => {
  it("maps every static Chinese string literal in index dispatch to English", () => {
    // Source-level guard: any double-quoted CJK literal in index.ts that is a
    // user-facing dispatch message must be translated by usage-copy, unless it
    // is an explicit locale ternary prefix or the already-handled star hint.
    const indexPath = path.resolve(import.meta.dirname, "../index.ts");
    const source = readFileSync(indexPath, "utf8");
    const lines = source.split("\n");

    const handledTernaryFragments = new Set([
      "错误：", // MCP catch prefix, chosen by locale ternary
      "提示：", // result warning prefix, chosen by locale ternary
      "运行 bb-browser --help 查看可用命令", // unknown-command zh branch, chosen by locale ternary
    ]);

    const cjkString = /"([^"]*[一-鿿][^"]*)"/g;
    const unmapped: string[] = [];

    lines.forEach((raw, i) => {
      const trimmed = raw.trim();
      if (trimmed.startsWith("//") || trimmed.startsWith("*")) return;
      let m: RegExpExecArray | null;
      cjkString.lastIndex = 0;
      while ((m = cjkString.exec(raw)) !== null) {
        const literal = m[1];
        if (handledTernaryFragments.has(literal)) continue;
        // The star GitHub hint is localized via starGhHint(); the exact zh
        // source is the same string.
        if (literal.startsWith("需要先安装并登录 GitHub CLI")) continue;
        unmapped.push(`L${i + 1}: ${literal}`);
      }
    });

    // Every collected literal must be an exact key of the English overlay or
    // the test fails and lists the missing translation.
    const known = new Set(Object.keys(USAGE_LINE_EN));
    const missing = unmapped.filter((entry) => {
      const value = entry.slice(entry.indexOf(": ") + 2);
      return !known.has(value);
    });

    assert.equal(
      missing.length,
      0,
      `index.ts contains Chinese usage literals without an English overlay:\n${missing.join("\n")}`,
    );
  });
});
