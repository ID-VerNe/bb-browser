/**
 * Shared static regex safety checks to guard against catastrophic backtracking
 * (ReDoS) in user- or caller-supplied regular expressions (`read --filter`,
 * `source grep`, etc.).
 */

export const MAX_REGEX_PATTERN_LENGTH = 256;

const REGEX_META_PATTERN = /[\\^$.|?*+()[\]{}]/;

/** Returns true when `pattern` contains no regex metacharacters. */
export function isLiteralRegexPattern(pattern: string): boolean {
  return !REGEX_META_PATTERN.test(pattern);
}

/**
 * Linear-time static check rejecting regex constructs prone to catastrophic
 * backtracking:
 * - backreferences (`\1`..`\9`) outside character classes
 * - nested quantifiers (e.g. `(a+)+`, `(a*)*`, `((a+)){2,}`)
 * - quantified alternations (e.g. `(a|aa)+`, `((a|b))+`, `(a|b){2,}`)
 */
export function hasUnsafeRegex(pattern: string): boolean {
  interface GroupFrame {
    hasQuantifier: boolean;
    hasAlternation: boolean;
  }
  const stack: GroupFrame[] = [{ hasQuantifier: false, hasAlternation: false }];
  let inCharClass = false;
  let lastClosedGroup: GroupFrame | null = null;

  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === "\\") {
      const next = pattern[i + 1];
      if (next && next >= "1" && next <= "9" && !inCharClass) {
        return true; // Backreference
      }
      i++;
      lastClosedGroup = null;
      continue;
    }
    if (inCharClass) {
      if (ch === "]") inCharClass = false;
      continue;
    }
    if (ch === "[") {
      inCharClass = true;
      lastClosedGroup = null;
      continue;
    }
    if (ch === "(") {
      stack.push({ hasQuantifier: false, hasAlternation: false });
      lastClosedGroup = null;
      continue;
    }
    if (ch === ")") {
      if (stack.length > 1) {
        lastClosedGroup = stack.pop()!;
        const parent = stack[stack.length - 1];
        if (lastClosedGroup.hasQuantifier) parent.hasQuantifier = true;
        if (lastClosedGroup.hasAlternation) parent.hasAlternation = true;
      } else {
        lastClosedGroup = null;
      }
      continue;
    }
    if (ch === "|") {
      stack[stack.length - 1].hasAlternation = true;
      lastClosedGroup = null;
      continue;
    }
    const isQuantifier = ch === "+" || ch === "*" || ch === "{";
    if (isQuantifier) {
      let unboundedOrMulti = ch === "+" || ch === "*";
      if (ch === "{") {
        const closeBrace = pattern.indexOf("}", i + 1);
        if (closeBrace > i + 1) {
          const body = pattern.slice(i + 1, closeBrace);
          const match = /^(\d+)(,(\d*))?$/.exec(body);
          if (match) {
            const min = Number(match[1]);
            const hasComma = match[2] !== undefined;
            const max = match[3] ? Number(match[3]) : undefined;
            unboundedOrMulti = hasComma || min > 1 || (max !== undefined && max > 1);
            i = closeBrace;
          }
        }
      }
      if (unboundedOrMulti) {
        if (lastClosedGroup && (lastClosedGroup.hasQuantifier || lastClosedGroup.hasAlternation)) {
          return true;
        }
        stack[stack.length - 1].hasQuantifier = true;
      }
      lastClosedGroup = null;
      continue;
    }
    if (ch === "?") {
      // Optional modifier or lazy quantifier — does not clear lastClosedGroup if preceded by quantifier.
      lastClosedGroup = null;
      continue;
    }
    lastClosedGroup = null;
  }
  return false;
}

/**
 * Validate a caller-supplied regex pattern against the shared length cap and
 * catastrophic-backtracking static check. Throws a descriptive `Error` when
 * the pattern is oversized or unsafe.
 */
export function validateSafeRegexPattern(pattern: string, label = "Pattern"): void {
  if (pattern.length > MAX_REGEX_PATTERN_LENGTH) {
    throw new Error(
      `${label} too long (${pattern.length} chars; max ${MAX_REGEX_PATTERN_LENGTH})`,
    );
  }
  if (!isLiteralRegexPattern(pattern) && hasUnsafeRegex(pattern)) {
    throw new Error(
      `${label} uses unsafe regex constructs (nested quantifiers, quantified alternations, or backreferences) that may cause catastrophic backtracking`,
    );
  }
}
