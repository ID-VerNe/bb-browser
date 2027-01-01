/**
 * Strict parser and re-wrapper for `--content-boundaries` untrusted content markers.
 *
 * Security invariant:
 * - Only accepts an outer envelope whose opening marker begins at index 0 and
 *   whose closing marker ends the string.
 * - Requires both markers to carry the exact same 128-bit lowercase hex nonce.
 * - Inner spoofed markers embedded inside untrusted payload text are never
 *   treated as envelope boundaries.
 */

export interface ParsedContentBoundary {
  /** Verified 128-bit lowercase hex nonce shared by opening and closing markers. */
  nonce: string;
  /** Optional `type="..."` attribute from the opening marker. */
  type?: string;
  /** Optional `origin="..."` attribute from the opening marker. */
  origin?: string;
  /** Exact opening marker line (without trailing newline). */
  header: string;
  /** Exact closing marker line (without leading newline). */
  footer: string;
  /** Inner payload between the opening and closing markers. */
  content: string;
}

const OPENING_MARKER_RE =
  /^<<<BB_BROWSER_UNTRUSTED_CONTENT nonce="([0-9a-f]{32})"(?: type="([^"\r\n]+)")?(?: origin="([^"\r\n]+)")?>>>$/;

const CLOSING_MARKER_RE =
  /^<<<END_BB_BROWSER_UNTRUSTED_CONTENT nonce="([0-9a-f]{32})">>>$/;

/**
 * Parse a verified outer content-boundary envelope.
 *
 * Returns `null` if the string does not start with a valid opening marker at
 * index 0, does not end with a matching closing marker, or if the 128-bit hex
 * nonces do not match identically.
 */
export function parseContentBoundary(text: string): ParsedContentBoundary | null {
  const firstNewline = text.indexOf("\n");
  if (firstNewline === -1) return null;

  const lastNewline = text.lastIndexOf("\n");
  if (lastNewline <= firstNewline) return null;

  const header = text.slice(0, firstNewline);
  const footer = text.slice(lastNewline + 1);

  const openMatch = OPENING_MARKER_RE.exec(header);
  if (!openMatch) return null;

  const closeMatch = CLOSING_MARKER_RE.exec(footer);
  if (!closeMatch) return null;

  const nonce = openMatch[1];
  if (closeMatch[1] !== nonce) return null;

  const type = openMatch[2];
  const origin = openMatch[3];
  const content = text.slice(firstNewline + 1, lastNewline);

  return {
    nonce,
    ...(type !== undefined ? { type } : {}),
    ...(origin !== undefined ? { origin } : {}),
    header,
    footer,
    content,
  };
}

/**
 * Re-wrap content inside an existing verified boundary's exact header and footer.
 */
export function rewrapContentBoundary(
  content: string,
  boundary: Pick<ParsedContentBoundary, "header" | "footer">,
): string {
  return `${boundary.header}\n${content}\n${boundary.footer}`;
}
