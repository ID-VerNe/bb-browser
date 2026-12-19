/**
 * Shared URL normalization for navigation commands (`open` / `goto`).
 *
 * Pure functions, no node dependencies: the CLI (local trusted path) and the
 * daemon (CLI + Hub invoke paths) import these so the two entry points
 * normalize the same way. The daemon's scheme policy lives in `security.ts`;
 * this module owns the scheme classification lists and the parse helpers.
 */

/** Scheme separator: `xxx:`. */
export const SCHEME_PATTERN = /^([A-Za-z][A-Za-z0-9+.-]*):/;
/** `host:port` — a colon that is not a scheme separator. */
export const HOST_PORT_PATTERN = /^[A-Za-z0-9._-]+:\d+(?:[/?#]|$)/;

/** Schemes allowed for every caller. */
export const ALLOWED_SCHEMES_ANY_SOURCE = new Set(["http:", "https:"]);
/** Schemes allowed locally only; refused for remote (Hub) callers. */
export const ALLOWED_SCHEMES_LOCAL_ONLY = new Set(["file:"]);
/** Schemes that are never navigable, for any caller. */
export const DENIED_SCHEMES = new Set([
  "javascript:",
  "vbscript:",
  "data:",
  "view-source:",
  "blob:",
  "filesystem:",
  "chrome:",
  "chrome-extension:",
  "chrome-devtools:",
  "chrome-error:",
  "devtools:",
  "chrome-search:",
  "chrome-untrusted:",
  "chrome-native:",
  "jar:",
  "mhtml:",
  "feed:",
  "intent:",
  "android-app:",
  "isolated-app:",
  "pwa:",
  "tangram:",
  "webcal:",
  "skype:",
  "geo:",
  "bitcoin:",
]);

/**
 * Schemes that are *never* host:port, even though `foo:123` also looks like a
 * port. Without this `javascript:0/…` reads as host `javascript` port 0 and
 * sails past the scheme check — `data:80/…` and `vbscript:1` are the same
 * shape. Anything here is classified as a scheme first; only tokens outside
 * this set may fall through to the host:port branch.
 */
export const KNOWN_SCHEMES = new Set<string>([
  ...DENIED_SCHEMES,
  ...ALLOWED_SCHEMES_ANY_SOURCE,
  ...ALLOWED_SCHEMES_LOCAL_ONLY,
  "about:",
  "mailto:",
  "tel:",
  "sms:",
  "ftp:",
  "ftps:",
  "ws:",
  "wss:",
  "magnet:",
  "itms-apps:",
  "market:",
]);

/**
 * Strip the characters Chrome removes anywhere in a URL before parsing (TAB,
 * LF, CR and NUL). Without this `java\tscript:alert(1)` looks scheme-less to us
 * but Chrome happily runs it.
 */
export function stripUrlIgnoredChars(value: string): string {
  let out = "";
  for (const ch of value) {
    const code = ch.charCodeAt(0);
    if (code === 0x09 || code === 0x0a || code === 0x0d || code === 0x00) continue;
    out += ch;
  }
  return out;
}

/**
 * Extract the lowercased scheme (including the trailing colon) from a URL,
 * matching what Chrome parses. Returns `null` for scheme-less input (a bare
 * host). The probe strips TAB/LF/CR/NUL and leading C0 controls first, the
 * same normalization Chrome applies.
 */
export function parseUrlScheme(url: string): string | null {
  const probe = stripUrlIgnoredChars(url);
  let start = 0;
  while (start < probe.length && probe.charCodeAt(start) <= 0x20) start++;
  const match = SCHEME_PATTERN.exec(probe.slice(start));
  return match ? `${match[1].toLowerCase()}:` : null;
}

/**
 * Normalize a navigation URL for both `open` and `goto`.
 *
 * - scheme-less input (`example.com`, `localhost`) and `host:port` tokens
 *   (`localhost:3000`, `127.0.0.1:8799/x`) get a `https://` prefix;
 * - known schemes (`http:`, `https:`, `file:`, `about:`, `javascript:`, …)
 *   are returned unchanged: the security guard decides whether they may
 *   navigate, instead of being rewritten past the scheme check.
 *
 * The returned string keeps the original casing and surrounding whitespace
 * trimmed; the scheme decision runs on the stripped probe. An empty string is
 * returned as-is for the guard to reject.
 */
export function normalizeNavigationUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return trimmed;

  const scheme = parseUrlScheme(trimmed);
  // No scheme: bare host, prefix https.
  if (!scheme) return `https://${trimmed}`;

  // Known scheme: leave as-is. Allowed schemes pass; denied/unknown schemes
  // reach the daemon's guard, which refuses them with a clear error before
  // any tab is created.
  if (KNOWN_SCHEMES.has(scheme)) return trimmed;

  // Unknown token that still looks like `host:port`: treat the colon as a
  // port separator rather than a scheme.
  const probe = stripUrlIgnoredChars(trimmed);
  let start = 0;
  while (start < probe.length && probe.charCodeAt(start) <= 0x20) start++;
  if (HOST_PORT_PATTERN.test(probe.slice(start))) return `https://${trimmed}`;

  return trimmed;
}
