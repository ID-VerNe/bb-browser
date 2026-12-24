/**
 * Keyboard chord parsing tests (#201).
 *
 * The parser is the single source of truth for the CLI request shape
 * (`key` + `modifiers`) and the daemon's CDP modifier bitmask, so these tests
 * pin aliases, case-insensitivity, bit values, and the paste detection.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  MODIFIER_BITS,
  formatModifierTypoError,
  parseKeyCombo,
} from "../key-combo.js";

describe("parseKeyCombo", () => {
  it("keeps a plain single key untouched", () => {
    const combo = parseKeyCombo("Enter");
    assert.equal(combo.key, "Enter");
    assert.deepEqual(combo.modifiers, []);
    assert.equal(combo.modifierBits, 0);
    assert.equal(combo.isPaste, false);
    assert.equal(combo.display, "Enter");
  });

  it("parses Control+V and maps it to the Ctrl bit", () => {
    const combo = parseKeyCombo("Control+V");
    assert.equal(combo.key, "V");
    assert.deepEqual(combo.modifiers, ["Control"]);
    assert.equal(combo.modifierBits, MODIFIER_BITS.Control);
    assert.equal(combo.modifierBits, 2);
    assert.equal(combo.isPaste, true);
    assert.equal(combo.display, "Control+V");
  });

  it("accepts the Ctrl alias and lowercase input", () => {
    const combo = parseKeyCombo("ctrl+v");
    assert.equal(combo.key, "v");
    assert.deepEqual(combo.modifiers, ["Control"]);
    assert.equal(combo.modifierBits, 2);
    assert.equal(combo.isPaste, true);
  });

  it("treats Meta/Cmd/Command as the Meta modifier and detects paste", () => {
    for (const chord of ["Meta+V", "cmd+v", "Command+V"]) {
      const combo = parseKeyCombo(chord);
      assert.equal(combo.key.toUpperCase(), "V", chord);
      assert.deepEqual(combo.modifiers, ["Meta"], chord);
      assert.equal(combo.modifierBits, 4, chord);
      assert.equal(combo.isPaste, true, chord);
    }
  });

  it("recognizes Alt/Option and Shift", () => {
    const alt = parseKeyCombo("Option+ArrowLeft");
    assert.equal(alt.key, "ArrowLeft");
    assert.deepEqual(alt.modifiers, ["Alt"]);
    assert.equal(alt.modifierBits, 1);

    const shiftTab = parseKeyCombo("Shift+Tab");
    assert.equal(shiftTab.key, "Tab");
    assert.deepEqual(shiftTab.modifiers, ["Shift"]);
    assert.equal(shiftTab.modifierBits, 8);
    assert.equal(shiftTab.isPaste, false);
  });

  it("parses multi-modifier chords with deterministic order and no dupes", () => {
    const combo = parseKeyCombo("Shift+Ctrl+Alt+Meta+P");
    assert.equal(combo.key, "P");
    assert.deepEqual(combo.modifiers, ["Control", "Alt", "Shift", "Meta"]);
    assert.equal(combo.modifierBits, 1 | 2 | 4 | 8);
  });

  it("leaves the main key empty for a modifier-only chord", () => {
    const combo = parseKeyCombo("Control+Shift");
    assert.equal(combo.key, "");
    assert.deepEqual(combo.modifiers, ["Control", "Shift"]);
  });

  it("does not mark Ctrl+A or plain V as paste", () => {
    assert.equal(parseKeyCombo("Control+A").isPaste, false);
    assert.equal(parseKeyCombo("V").isPaste, false);
    // Ctrl+Shift+V is still a paste chord (paste without formatting).
    assert.equal(parseKeyCombo("Control+Shift+V").isPaste, true);
  });

  it("merges the CLI's explicit modifiers array with an embedded chord", () => {
    // CLI shape: main key split out, modifiers canonicalized separately.
    const cli = parseKeyCombo("v", ["Control"]);
    assert.equal(cli.key, "v");
    assert.deepEqual(cli.modifiers, ["Control"]);
    assert.equal(cli.isPaste, true);

    // Aliases in the explicit array are normalized too.
    const alias = parseKeyCombo("v", ["ctrl"]);
    assert.deepEqual(alias.modifiers, ["Control"]);

    // Embedded and explicit modifiers are unioned and deduplicated.
    const merged = parseKeyCombo("Shift+V", ["Control"]);
    assert.deepEqual(merged.modifiers, ["Control", "Shift"]);
    assert.equal(merged.modifierBits, 2 | 8);
  });

  it("preserves a literal plus key and a bare modifier", () => {
    const plus = parseKeyCombo("+");
    assert.equal(plus.key, "+");
    assert.deepEqual(plus.modifiers, []);

    const bare = parseKeyCombo("Shift");
    assert.equal(bare.key, "Shift");
    assert.deepEqual(bare.modifiers, []);
  });

  it("falls back to the raw string for empty/whitespace input", () => {
    const combo = parseKeyCombo("   ");
    assert.equal(combo.key, "");
    assert.deepEqual(combo.modifiers, []);
  });

  it("detects misspelled modifiers without treating them as a main key", () => {
    const typo = parseKeyCombo("Crtl+V");
    assert.equal(typo.key, "V");
    assert.deepEqual(typo.modifierTypos, [
      { token: "Crtl", suggestion: "Control" },
    ]);
    // The typo is not a recognized modifier, so no paste shortcut is inferred.
    assert.equal(typo.isPaste, false);

    const explicitTypo = parseKeyCombo("v", ["Cntrl"]);
    assert.deepEqual(explicitTypo.modifierTypos, [
      { token: "Cntrl", suggestion: "Control" },
    ]);

    // Real single-character keys are not flagged as modifier typos.
    assert.deepEqual(parseKeyCombo("V").modifierTypos, []);
    assert.deepEqual(parseKeyCombo("Tab").modifierTypos, []);
    // Exact aliases are not flagged either.
    assert.deepEqual(parseKeyCombo("Ctrl+V").modifierTypos, []);
  });

  it("formats modifier typos with the token, suggestion, and supported aliases", () => {
    const message = formatModifierTypoError([
      { token: "Crtl", suggestion: "Control" },
    ]);
    assert.equal(
      message,
      "无法识别的修饰键：\"Crtl\"（是否想写 Control？）。支持 Control/Ctrl、Meta/Cmd/Command、Alt/Option、Shift（大小写不敏感）。",
    );
  });

  it("supports modifier-only chords with a clean display", () => {
    const chord = parseKeyCombo("Control+Shift");
    assert.equal(chord.key, "");
    assert.deepEqual(chord.modifiers, ["Control", "Shift"]);
    assert.equal(chord.display, "Control+Shift");

    const explicit = parseKeyCombo("", ["Control", "Shift"]);
    assert.equal(explicit.key, "");
    assert.deepEqual(explicit.modifiers, ["Control", "Shift"]);
    assert.equal(explicit.display, "Control+Shift");
  });
});
