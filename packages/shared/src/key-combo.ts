/**
 * Keyboard chord parsing for the `press` command (#201).
 *
 * The CLI historically split on "+" with an exact, case-sensitive modifier list
 * and the daemon ignored the resulting `modifiers` array, so `Control+V` was
 * dispatched as a single literal `V` key. This module is the single canonical
 * parser used by both the CLI (request shape) and the daemon (CDP mapping).
 */

export type ModifierName = "Control" | "Alt" | "Shift" | "Meta";

/** A token that is not a known modifier but looks like a misspelled one. */
export interface ModifierTypo {
  token: string;
  suggestion: ModifierName;
}

export interface ParsedKeyCombo {
  /** Main (non-modifier) key token, e.g. `"V"` or `"Tab"`; empty for a modifier-only chord. */
  key: string;
  /** Canonical modifier names, deduplicated and in deterministic CDP order. */
  modifiers: ModifierName[];
  /** CDP `Input.dispatchKeyEvent` modifier bitmask (Alt=1, Ctrl=2, Meta=4, Shift=8). */
  modifierBits: number;
  /** True for a Ctrl/Cmd+V paste chord (including Ctrl+Shift+V). */
  isPaste: boolean;
  /** Normalized display form, e.g. `"Control+V"` or `"Control+Shift"`. */
  display: string;
  /** Unrecognized tokens that are close to a modifier alias (e.g. `Crtl`). */
  modifierTypos: ModifierTypo[];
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

/**
 * Damerau–Levenshtein edit distance (adjacent transposition costs 1), used only
 * to suggest a corrected modifier spelling. `Crtl` -> `ctrl` is therefore 1.
 */
function editDistance(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  const d: number[][] = Array.from({ length: m + 1 }, () =>
    new Array<number>(n + 1).fill(0),
  );
  for (let i = 0; i <= m; i++) d[i][0] = i;
  for (let j = 0; j <= n; j++) d[0][j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const cost = a.charCodeAt(i - 1) === b.charCodeAt(j - 1) ? 0 : 1;
      d[i][j] = Math.min(
        d[i - 1][j] + 1,
        d[i][j - 1] + 1,
        d[i - 1][j - 1] + cost,
      );
      if (
        i > 1 &&
        j > 1 &&
        a[i - 1] === b[j - 2] &&
        a[i - 2] === b[j - 1]
      ) {
        d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
      }
    }
  }
  return d[m][n];
}

/**
 * Return the closest known modifier for a token that is not an exact alias,
 * or undefined when the token is not modifier-like. The threshold keeps real
 * single/double-character keys (e.g. `V`, `Tab`) from being flagged.
 */
function suggestModifier(token: string): ModifierName | undefined {
  const normalized = token.trim().toLowerCase();
  if (!normalized) return undefined;
  let best: { alias: string; name: ModifierName; distance: number } | undefined;
  for (const [alias, name] of Object.entries(MODIFIER_ALIASES)) {
    const distance = editDistance(normalized, alias);
    if (!best || distance < best.distance) best = { alias, name, distance };
  }
  if (!best || best.distance === 0 || best.distance > 2) return undefined;
  // Short modifier names should be only one typo/transposition away; longer
  // names tolerate up to two dropped/changed letters.
  if (normalized.length <= 4 && best.distance > 1) return undefined;
  return best.name;
}

interface EmbeddedCombo {
  main: string;
  modifiers: ModifierName[];
  typos: ModifierTypo[];
}

/**
 * Parse a chord written as a single string (`"Control+V"`, `"ctrl+shift+p"`).
 * A bare modifier (`"Shift"`) is returned as the main key with no modifiers so
 * the daemon dispatches that modifier's own down/up pair.
 */
function parseEmbedded(raw: string): EmbeddedCombo {
  const parts = raw.split("+");
  const modifiers: ModifierName[] = [];
  const typos: ModifierTypo[] = [];
  let main = "";

  for (const part of parts) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const canonical = canonicalModifier(trimmed);
    if (canonical) {
      if (!modifiers.includes(canonical)) modifiers.push(canonical);
    } else {
      main = trimmed;
      const suggestion = suggestModifier(trimmed);
      if (suggestion) {
        const typo = { token: trimmed, suggestion };
        if (!typos.some((t) => t.token === trimmed)) typos.push(typo);
      }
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
    return { main, modifiers: modifiers.filter((m) => m !== mainAsModifier), typos };
  }

  return { main, modifiers, typos };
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

  const typos: ModifierTypo[] = [...embedded.typos];
  const addTypo = (token: string, suggestion: ModifierName) => {
    if (!typos.some((t) => t.token === token)) {
      typos.push({ token, suggestion });
    }
  };

  for (const name of embedded.modifiers) add(name);
  for (const token of explicitModifiers ?? []) {
    const canonical = canonicalModifier(String(token));
    if (canonical) {
      add(canonical);
    } else {
      const suggestion = suggestModifier(String(token));
      if (suggestion) addTypo(String(token).trim(), suggestion);
    }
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
  // A modifier-only chord (no main key) displays just the modifiers.
  const display = embedded.main
    ? modifiers.length
      ? `${modifiers.join("+")}+${embedded.main}`
      : embedded.main
    : modifiers.join("+");

  return {
    key: embedded.main,
    modifiers,
    modifierBits,
    isPaste,
    display,
    modifierTypos: typos,
  };
}

function mainIsV(key: string): boolean {
  return key.trim().toUpperCase() === "V";
}

/**
 * Format the user-facing error for tokens that look like misspelled modifiers.
 * The CLI rejects these before sending a request; the daemon keeps the same
 * message for Hub callers that send a raw chord in `key`.
 */
export function formatModifierTypoError(typos: readonly ModifierTypo[]): string {
  const details = typos
    .map((t) => `"${t.token}"（是否想写 ${t.suggestion}？）`)
    .join("、");
  return `无法识别的修饰键：${details}。支持 Control/Ctrl、Meta/Cmd/Command、Alt/Option、Shift（大小写不敏感）。`;
}
