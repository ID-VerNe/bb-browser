/**
 * Keyboard chord parsing for the `press` command (#201).
 *
 * The CLI historically split on "+" with an exact, case-sensitive modifier list
 * and the daemon ignored the resulting `modifiers` array, so `Control+V` was
 * dispatched as a single literal `V` key. This module is the single canonical
 * parser used by both the CLI (request shape) and the daemon (CDP mapping).
 */

export type ModifierName = "Control" | "Alt" | "Shift" | "Meta";

export interface ParsedKeyCombo {
  /** Main (non-modifier) key token, e.g. `"V"` or `"Tab"`. */
  key: string;
  /** Canonical modifier names, deduplicated and in deterministic CDP order. */
  modifiers: ModifierName[];
  /** CDP `Input.dispatchKeyEvent` modifier bitmask (Alt=1, Ctrl=2, Meta=4, Shift=8). */
  modifierBits: number;
  /** True for a Ctrl/Cmd+V paste chord (including Ctrl+Shift+V). */
  isPaste: boolean;
  /** Normalized display form, e.g. `"Control+V"`. */
  display: string;
}

const MODIFIER_ALIASES: Record<string, ModifierName> = {
  control: "Control",
  ctrl: "Control",
  alt: "Alt",
  option: "Alt",
  shift: "Shift",
  meta: "Meta",
  command: "Meta",
  cmd: "Meta",
};

/** CDP modifier bit values (see `Input.dispatchKeyEvent` `modifiers`). */
export const MODIFIER_BITS: Record<ModifierName, number> = {
  Alt: 1,
  Control: 2,
  Meta: 4,
  Shift: 8,
};

/** Deterministic wire order when several modifiers are held. */
const MODIFIER_ORDER: ModifierName[] = ["Control", "Alt", "Shift", "Meta"];

function canonicalModifier(token: string): ModifierName | undefined {
  return MODIFIER_ALIASES[token.trim().toLowerCase()];
}

interface EmbeddedCombo {
  main: string;
  modifiers: ModifierName[];
}

/**
 * Parse a chord written as a single string (`"Control+V"`, `"ctrl+shift+p"`).
 * A bare modifier (`"Shift"`) is returned as the main key with no modifiers so
 * the daemon dispatches that modifier's own down/up pair.
 */
function parseEmbedded(raw: string): EmbeddedCombo {
  const parts = raw.split("+");
  const modifiers: ModifierName[] = [];
  let main = "";

  for (const part of parts) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const canonical = canonicalModifier(trimmed);
    if (canonical) {
      if (!modifiers.includes(canonical)) modifiers.push(canonical);
    } else {
      main = trimmed;
    }
  }

  // A lone "+" is the literal plus key. A chord with only modifiers and no
  // main key (e.g. "Control+Shift") leaves main empty rather than treating
  // the whole raw string as a key.
  if (!main) {
    if (raw.trim() === "+") {
      main = "+";
    } else if (!raw.includes("+")) {
      main = raw.trim();
    }
  }

  // Bare modifier: the modifier itself is the key being pressed, not a held
  // prefix of another key.
  const mainAsModifier = canonicalModifier(main);
  if (mainAsModifier && modifiers.includes(mainAsModifier)) {
    return { main, modifiers: modifiers.filter((m) => m !== mainAsModifier) };
  }

  return { main, modifiers };
}

/**
 * Parse a press key.
 *
 * `input` is either the full chord (`"Control+V"`) or the already-split main
 * key (`"V"`). `explicitModifiers` carries the CLI-parsed modifier list (the
 * `modifiers` request field) and is merged with any embedded modifiers.
 */
export function parseKeyCombo(
  input: string,
  explicitModifiers?: readonly string[],
): ParsedKeyCombo {
  const raw = typeof input === "string" ? input : "";
  const embedded = parseEmbedded(raw);

  const seen = new Set<ModifierName>();
  const modifiers: ModifierName[] = [];
  const add = (name: ModifierName) => {
    if (!seen.has(name)) {
      seen.add(name);
      modifiers.push(name);
    }
  };

  for (const name of embedded.modifiers) add(name);
  for (const token of explicitModifiers ?? []) {
    const canonical = canonicalModifier(String(token));
    if (canonical) add(canonical);
  }

  modifiers.sort(
    (a, b) => MODIFIER_ORDER.indexOf(a) - MODIFIER_ORDER.indexOf(b),
  );

  const modifierBits = modifiers.reduce(
    (bits, name) => bits | MODIFIER_BITS[name],
    0,
  );
  const isPaste =
    mainIsV(embedded.main) &&
    (modifiers.includes("Control") || modifiers.includes("Meta"));
  const display = modifiers.length
    ? `${modifiers.join("+")}+${embedded.main}`
    : embedded.main;

  return {
    key: embedded.main,
    modifiers,
    modifierBits,
    isPaste,
    display,
  };
}

function mainIsV(key: string): boolean {
  return key.trim().toUpperCase() === "V";
}
