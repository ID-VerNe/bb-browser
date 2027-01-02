/**
 * Security helpers shared by the daemon's two invoke paths.
 *
 * Threat model: the Hub does not authenticate callers on behalf of a provider
 * (Pinix protocol §3.2 — the clip token is forwarded verbatim, "纯透传"), so the
 * daemon must decide for itself what a remote caller is allowed to do. Local CLI
 * traffic is trusted; anything arriving through the Hub provider stream is not.
 */

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { lookup } from "node:dns/promises";
import { createReadStream, realpathSync } from "node:fs";
import { realpath as realpathAsync } from "node:fs/promises";
import { basename, dirname, join as joinPath, resolve as resolvePath, sep } from "node:path";
import {
  ALLOWED_SCHEMES_ANY_SOURCE,
  ALLOWED_SCHEMES_LOCAL_ONLY,
  DENIED_SCHEMES,
  HOST_PORT_PATTERN,
  KNOWN_SCHEMES,
  SCHEME_PATTERN,
  parseUrlScheme,
  stripUrlIgnoredChars,
} from "@bb-browser/shared";

/** Where a command came from. `cli` = trusted local HTTP, `hub` = remote provider stream. */
export type InvokeSource = "cli" | "hub";

/** Structured error codes emitted over HubBridge / stream.status for actionable viewer recovery. */
export type DaemonErrorCode =
  | "unauthenticated"
  | "tab_not_found"
  | "domain_blocked"
  | "chrome_disconnected"
  | "streamer_opt_out"
  | "streamer_unsupported_platform"
  | "streamer_checksum_mismatch";

export const DAEMON_ERROR_CODES: ReadonlySet<string> = new Set<DaemonErrorCode>([
  "unauthenticated",
  "tab_not_found",
  "domain_blocked",
  "chrome_disconnected",
  "streamer_opt_out",
  "streamer_unsupported_platform",
  "streamer_checksum_mismatch",
]);

export class DaemonError extends Error {
  readonly code: DaemonErrorCode;

  constructor(message: string, code: DaemonErrorCode) {
    super(message);
    this.name = "DaemonError";
    this.code = code;
  }
}

/**
 * Commands a remote (Hub) caller may run. **Deny by default**: anything not on
 * this list is refused, so a command added later cannot silently become
 * reachable from the network — `security.test.ts` asserts every command in
 * COMMANDS is classified one way or the other.
 *
 * Excluded on purpose (see REMOTE_SENSITIVE_COMMANDS):
 *   eval, cookies, source, network, trace, console, upload, and anything else
 *   that reads local state or local files.
 */
export const REMOTE_ALLOWED_COMMANDS = [
  // navigation — the URL policy still applies
  "open",
  "goto",
  "back",
  "forward",
  "reload",
  "close",
  // observation that does not evaluate attacker-supplied code
  "snap",
  "screenshot",
  "get",
  "read",
  // structured locator query (#298): only fixed CSS/text/role/label/testid
  // matching, no arbitrary JS; optional action delegates to allowed methods
  "find",
  // interaction
  "click",
  "hover",
  "fill",
  "type",
  "press",
  "scroll",
  "check",
  "uncheck",
  "select",
  // tabs / frames / dialogs
  "tab_list",
  "tab_new",
  // Reads nothing, but a remote caller can repeatedly raise the host's window
  // and change its active tab. Same class as `tab_new` (which already creates
  // visible tabs on the host) and less than `open` (which navigates anywhere),
  // so it stays reachable for the Clip UI.
  "tab_select",
  "session_list",
  "session_close",
  "session_close_all",
  "frame",
  "frame_main",
  "frame_list",
  "dialog",
  // site adapters — fixed URLs, no local file access
  "site_list",
  "site_info",
  "site_search",
  "site_run",
  // remote viewing
  "stream.status",
  "stream.start",
  "stream.answer",
  "stream.close",
  "stream.switch",
] as const;

/**
 * Commands refused for remote callers unless `BB_ALLOW_SENSITIVE_REMOTE=1`.
 * Kept as an explicit list so the refusal is documented and testable.
 *
 * - `eval`      arbitrary JS in the page = read any origin the browser holds
 * - `cookies`   HttpOnly cookies, unreachable from page JS on purpose
 * - `source`    raw page source, incl. inline secrets
 * - `network`   request/response bodies and headers (Set-Cookie, Authorization)
 * - `trace`     recorded network + console stream
 * - `console`   page console output, often carries tokens
 * - `errors`    page JS errors, including stack traces and captured values
 * - `upload`    reads an arbitrary local file and hands it to the page
 * - `download`  writes an arbitrary local file with bytes fetched from the browser
 * - `pdf`       exports the current page to a PDF document (page content, incl.
 *               anything rendered into it) and the CLI writes those bytes to a
 *               user-selected local path. It is a newly added file-export command,
 *               so it defaults to remote-denied like `download`. The pre-existing
 *               `screenshot` stays remote-allowed: it only writes into the
 *               daemon-managed data directory (no caller-chosen host path) and
 *               the Clip Web UI relies on live screenshots. This asymmetry is
 *               deliberate; aligning the two is a separate decision.
 * - `clipboard` reads or writes the host OS clipboard through the browser
 * - pointer input primitives (#288) — all three default to remote-denied under
 *   a uniform "new real-input synthesis is sensitive" policy, even though
 *   their ref-binding differs:
 *   - `mouse` is the lowest-level primitive: arbitrary viewport coordinates,
 *     buttons and wheel deltas with no ref, actionability check or input
 *     probe. A remote caller can synthesize clicks, drags and scrolls at any
 *     coordinate.
 *   - `drag` is a multi-step held-move gesture. Its source is ref-bound
 *     (actionability + probe), but the target is only a drop coordinate, and
 *     the interpolated move path can drive HTML5 drag-and-drop, sliders and
 *     canvas interactions.
 *   - `dblclick` is structurally the same ref-bound action as `click` (same
 *     actionability check, input probe and focus-emulation replay); it is not
 *     an unconstrained-coordinate primitive. It is listed here solely because
 *     it is a newly added real-input command. The pre-existing `click` stays in
 *     `REMOTE_ALLOWED_COMMANDS` for historical compatibility, so the remote
 *     policy currently treats the two double-click paths asymmetrically. This
 *     is deliberate; unifying the policy (moving all three here or aligning
 *     `click`) is a separate decision.
 * - device/media emulation (#289) — `resize` and `emulate` are stateful browser
 *   rendering and fingerprint overrides (viewport metrics, user agent, touch
 *   emulation, CSS media features) that persist on the shared managed browser
 *   and change the page's rendering and anti-automation surface for every
 *   later action. A remote caller can also drive mobile/UA spoofing or switch
 *   print media to alter page behavior. Local CLI is unaffected; Hub callers
 *   need `BB_ALLOW_SENSITIVE_REMOTE=1`. (The original #249 prototype listed
 *   these as remote-allowed; the classification was tightened during review
 *   to match the current default-deny policy for newly added stateful
 *   browser-override primitives.)
 * - `init_script` reads local JavaScript files and injects arbitrary JS via
 *   `Page.addScriptToEvaluateOnNewDocument` into every document before page
 *   scripts execute, with full access to all origins and page globals.
 */
export const REMOTE_SENSITIVE_COMMANDS = [
  "eval",
  "cookies",
  "source",
  "network",
  "trace",
  "console",
  "errors",
  "upload",
  "download",
  "pdf",
  "clipboard",
  "auth",
  "record",
  "storage",
  "state",
  "dblclick",
  "drag",
  "mouse",
  "resize",
  "emulate",
  "init_script",
] as const;

const REMOTE_ALLOWED = new Set<string>(REMOTE_ALLOWED_COMMANDS);
const REMOTE_SENSITIVE = new Set<string>(REMOTE_SENSITIVE_COMMANDS);

/** `BB_ALLOW_SENSITIVE_REMOTE=1` restores the full command surface for remote callers. */
export function remoteSensitiveAllowed(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.BB_ALLOW_SENSITIVE_REMOTE === "1";
}

export function assertHubCommandAllowed(
  command: string,
  env: NodeJS.ProcessEnv = process.env,
): void {
  if (remoteSensitiveAllowed(env)) return;
  if (REMOTE_ALLOWED.has(command)) return;
  const reason = REMOTE_SENSITIVE.has(command) ? "is not available to remote callers" : "is not classified as remote-safe";
  throw new Error(
    `Command "${command}" ${reason}. Local CLI keeps full access; ` +
      `start the daemon with BB_ALLOW_SENSITIVE_REMOTE=1 to opt in.`,
  );
}

// ---------------------------------------------------------------------------
// Clip token (opt-in). Hub forwards whatever the caller sent; we compare.
// ---------------------------------------------------------------------------

/** Expected clip token, if the operator configured one. */
export function expectedClipToken(env: NodeJS.ProcessEnv = process.env): string | null {
  const raw = env.BB_CLIP_TOKEN?.trim() || env.PINIX_CLIP_TOKEN?.trim() || "";
  return raw || null;
}

function digest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

/**
 * Constant-time string comparison via SHA-256 digests so differing UTF-8 byte
 * lengths never short-circuit or throw a RangeError from `timingSafeEqual`.
 */
export function timingSafeStringEqual(a: string, b: string): boolean {
  return timingSafeEqual(digest(a), digest(b));
}

/**
 * Verify the token accompanying a Hub invoke. Returns silently when no token is
 * configured (policy-only mode) or when the token matches.
 */
export function verifyClipToken(
  provided: string | undefined | null,
  env: NodeJS.ProcessEnv = process.env,
): void {
  const expected = expectedClipToken(env);
  if (!expected) return;
  const candidate = (provided ?? "").trim();
  if (!candidate || !timingSafeStringEqual(candidate, expected)) {
    throw new DaemonError("Invalid clip token", "unauthenticated");
  }
}

/**
 * Gate for the clip data path (`pinix.v2.DataCommand`). The 0.2.0 protocol
 * descriptor for `DataCommand` has no `clip_token` field — only
 * `request_id / clip_name / operation / path / content / mime` — so unlike
 * `InvokeCommand` there is nothing on the wire to compare against. When no
 * token is configured this stays a no-op (policy-only mode); when one is
 * configured the data command is refused up front with a diagnosable error
 * that points at the missing protocol field, instead of the generic
 * "Invalid clip token", which would blame the caller for a wire-level gap.
 */
export function assertDataCommandTokenUnsupported(
  env: NodeJS.ProcessEnv = process.env,
): void {
  if (!expectedClipToken(env)) return;
  throw new Error(
    "Clip token is configured, but pinix.v2.DataCommand carries no " +
      "clip_token field, so the token cannot be verified on the clip data " +
      "read/write path; this data command is refused. Either unset " +
      "BB_CLIP_TOKEN/PINIX_CLIP_TOKEN to run without a token gate, or wait " +
      "for the upstream protocol to add clip_token to DataCommand.",
  );
}

// ---------------------------------------------------------------------------
// Path containment
// ---------------------------------------------------------------------------

const CLIP_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
/** Windows device names alias a device instead of a file, even with an extension. */
const WINDOWS_DEVICE_PATTERN = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i;

/**
 * Validate a clip alias before it is used as a directory name.
 * Rejects separators, drive letters, dot segments, control characters, trailing
 * dots (Windows strips them, so `clip` and `clip.` would be the same directory)
 * and reserved device names (`nul.txt` opens the null device, not a file).
 */
export function sanitizeClipName(name: unknown): string {
  const raw = typeof name === "string" ? name.trim() : "";
  if (!raw) throw new Error("clip_name is required");
  if (
    !CLIP_NAME_PATTERN.test(raw) ||
    raw === "." ||
    raw === ".." ||
    raw.endsWith(".") ||
    WINDOWS_DEVICE_PATTERN.test(raw)
  ) {
    throw new Error(`Invalid clip name: "${raw}"`);
  }
  return raw;
}

function normalizeForCompare(value: string): string {
  return process.platform === "win32" ? value.toLowerCase() : value;
}

export function isPathInside(root: string, candidate: string): boolean {
  const rootCmp = normalizeForCompare(root);
  const cand = normalizeForCompare(candidate);
  if (cand === rootCmp) return true;
  const prefix = rootCmp.endsWith(sep) ? rootCmp : rootCmp + sep;
  return cand.startsWith(prefix);
}

/**
 * Canonicalize `targetPath` by resolving the deepest existing ancestor with
 * `realpathSync` and re-joining any non-existent trailing segments onto it.
 *
 * Unlike checking `existsSync(dirname(targetPath))` once, this follows symlinks
 * anywhere in the ancestor chain even when multiple trailing directories do not
 * exist yet, and works when the target root itself resides under a symlinked
 * parent (such as `/var` -> `/private/var` on macOS) or has not been created yet.
 */
export function resolveWithExistingAncestor(targetPath: string): string {
  const resolved = resolvePath(targetPath);
  let current = resolved;
  const trailing: string[] = [];

  for (;;) {
    try {
      const realAncestor = realpathSync(current);
      return trailing.length === 0 ? realAncestor : joinPath(realAncestor, ...trailing);
    } catch {
      const parent = dirname(current);
      if (parent === current) {
        return resolved;
      }
      trailing.unshift(basename(current));
      current = parent;
    }
  }
}

/**
 * Async variant of `resolveWithExistingAncestor` using `node:fs/promises`
 * `realpath` so daemon handlers avoid blocking the event loop.
 */
export async function resolveWithExistingAncestorAsync(targetPath: string): Promise<string> {
  const resolved = resolvePath(targetPath);
  let current = resolved;
  const trailing: string[] = [];

  for (;;) {
    try {
      const realAncestor = await realpathAsync(current);
      return trailing.length === 0 ? realAncestor : joinPath(realAncestor, ...trailing);
    } catch {
      const parent = dirname(current);
      if (parent === current) {
        return resolved;
      }
      trailing.unshift(basename(current));
      current = parent;
    }
  }
}

/**
 * Join `segments` onto `root` and guarantee the result stays inside it.
 *
 * Two checks: lexical (`resolve` + prefix compare) and filesystem-level
 * (`realpath` of the deepest existing ancestor) to catch symlink escapes.
 *
 * Check-then-use, so a local attacker who can write inside `root` could swap a
 * symlink between the two steps. That already requires local write access,
 * which is outside the remote-caller threat model this protects against.
 */
export function resolveWithinRoot(root: string, ...segments: string[]): string {
  const rootResolved = resolvePath(root);
  const target = resolvePath(rootResolved, ...segments);

  if (!isPathInside(rootResolved, target)) {
    throw new Error(`Path escapes root: "${segments.join("/")}"`);
  }

  // Symlink check — walk up to the nearest existing ancestor.
  let existing = target;
  for (;;) {
    try {
      const realTarget = realpathSync(existing);
      let realRoot: string | null = null;
      try {
        realRoot = realpathSync(rootResolved);
      } catch {
        realRoot = null;
      }
      if (realRoot && !isPathInside(realRoot, realTarget)) {
        throw new Error(`Path escapes root via symlink: "${segments.join("/")}"`);
      }
      break;
    } catch (err) {
      if (err instanceof Error && err.message.startsWith("Path escapes")) throw err;
      const parent = resolvePath(existing, "..");
      if (parent === existing) break;
      existing = parent;
    }
  }

  return target;
}

/**
 * Async variant of `resolveWithinRoot` using `node:fs/promises` `realpath`
 * so daemon handlers avoid blocking the event loop.
 */
export async function resolveWithinRootAsync(root: string, ...segments: string[]): Promise<string> {
  const rootResolved = resolvePath(root);
  const target = resolvePath(rootResolved, ...segments);

  if (!isPathInside(rootResolved, target)) {
    throw new Error(`Path escapes root: "${segments.join("/")}"`);
  }

  // Symlink check — walk up to the nearest existing ancestor.
  let existing = target;
  for (;;) {
    try {
      const realTarget = await realpathAsync(existing);
      let realRoot: string | null = null;
      try {
        realRoot = await realpathAsync(rootResolved);
      } catch {
        realRoot = null;
      }
      if (realRoot && !isPathInside(realRoot, realTarget)) {
        throw new Error(`Path escapes root via symlink: "${segments.join("/")}"`);
      }
      break;
    } catch (err) {
      if (err instanceof Error && err.message.startsWith("Path escapes")) throw err;
      const parent = resolvePath(existing, "..");
      if (parent === existing) break;
      existing = parent;
    }
  }

  return target;
}

// ---------------------------------------------------------------------------
// URL policy
// ---------------------------------------------------------------------------

// Scheme classification lists and the URL parse helpers live in
// `@bb-browser/shared` so the CLI and the daemon cannot drift apart.

/**
 * Validate a URL before it reaches CDP (`Target.createTarget` / `Page.navigate`).
 *
 * Scheme-less input is passed through — `goto` prefixes it with https, and a
 * bare host is not an escape vector. `host:port` is recognised as such instead
 * of being mistaken for a scheme, but only for tokens that are not a known
 * scheme: `javascript:0/x` also matches `host:port`, and treating it as a host
 * would hand raw script to the browser. `about:blank` is allowed, every other
 * `about:` URL is not.
 *
 * Literal host checks only — a hostname that resolves to a private address is
 * caught by the asynchronous `assertRemoteHostPublic()` the dispatch layer runs
 * before navigating.
 */
export function assertNavigableUrl(rawUrl: unknown, source: InvokeSource = "cli"): void {
  if (typeof rawUrl !== "string") throw new Error("Missing url parameter");
  const url = rawUrl.trim();
  if (!url) throw new Error("Missing url parameter");

  // Chrome drops TAB/LF/CR/NUL anywhere in the URL and trims leading C0 controls
  // and spaces, so analyse the same normalised form.
  let probe = stripUrlIgnoredChars(url);
  let start = 0;
  while (start < probe.length && probe.charCodeAt(start) <= 0x20) start++;
  probe = probe.slice(start);

  const match = SCHEME_PATTERN.exec(probe);
  if (!match) return;

  const scheme = `${match[1].toLowerCase()}:`;

  // `localhost:3000` is a host and a port, not a scheme — but only once we know
  // the token is not a scheme name at all.
  if (!KNOWN_SCHEMES.has(scheme) && HOST_PORT_PATTERN.test(probe)) return;

  if (scheme === "about:") {
    if (/^blank([?#].*)?$/i.test(probe.slice(match[0].length))) return;
    throw new Error(`Scheme not allowed: ${scheme}`);
  }
  if (DENIED_SCHEMES.has(scheme)) {
    throw new Error(`Scheme not allowed: ${scheme}`);
  }
  if (ALLOWED_SCHEMES_LOCAL_ONLY.has(scheme)) {
    if (source === "cli") return;
    throw new Error(`Scheme not allowed for remote callers: ${scheme}`);
  }
  if (!ALLOWED_SCHEMES_ANY_SOURCE.has(scheme)) {
    throw new Error(`Scheme not allowed: ${scheme}`);
  }
  if (source === "hub") assertRemoteHostAllowed(probe);
}

/**
 * Refuse host-local and private-network destinations for remote callers.
 *
 * `file://` is not the only way to read the host: `open http://127.0.0.1:8080`
 * followed by `snap` reads any loopback service, and RFC1918 addresses reach the
 * rest of the LAN. Neither is something a Hub caller should be able to do by
 * default; `BB_ALLOW_PRIVATE_NETWORK_REMOTE=1` opts back in.
 *
 * Best effort: literal IPs are checked exhaustively, hostnames are resolved and
 * re-checked. A DNS name that answers differently between our lookup and Chrome's
 * (rebinding) is not detectable here — point the daemon at a filtering resolver
 * if that matters.
 */
export function parseHostname(url: string): string | null {
  try {
    const host = new URL(url).hostname.toLowerCase().replace(/^\[|\]$/g, "");
    // `localhost.` is the FQDN spelling of `localhost`; drop the trailing root
    // dot so the private-range check sees the same name the resolver does.
    return host.replace(/\.+$/, "") || null;
  } catch {
    return null; // Unparsable — Chrome will reject it anyway
  }
}

function assertRemoteHostAllowed(url: string, env: NodeJS.ProcessEnv = process.env): void {
  if (env.BB_ALLOW_PRIVATE_NETWORK_REMOTE === "1") return;
  const hostname = parseHostname(url);
  if (!hostname) return;
  if (isPrivateHost(hostname)) throw privateHostError(hostname);
}

/** Resolves a hostname to every address it maps to. Injectable for tests. */
export type AddressResolver = (hostname: string) => Promise<string[]>;

const defaultResolver: AddressResolver = async (hostname) => {
  const records = await lookup(hostname, { all: true });
  return records.map((record) => record.address);
};

const DEFAULT_DNS_CACHE_TTL_MS = 5_000;
const MAX_DNS_CACHE_ENTRIES = 512;

/**
 * Wrap an `AddressResolver` with a short-TTL bounded in-memory cache so
 * subresource-heavy pages do not repeat DNS lookups on every paused CDP Fetch
 * request while still picking up address changes after a few seconds.
 */
export function createCachedAddressResolver(
  resolveAddresses: AddressResolver = defaultResolver,
  ttlMs: number = DEFAULT_DNS_CACHE_TTL_MS,
): AddressResolver {
  const cache = new Map<string, { addresses: string[]; expiresAt: number }>();
  return async (hostname: string): Promise<string[]> => {
    const key = hostname.toLowerCase();
    const now = Date.now();
    const cached = cache.get(key);
    if (cached && cached.expiresAt > now) {
      return cached.addresses;
    }
    const addresses = await resolveAddresses(hostname);
    if (cache.size >= MAX_DNS_CACHE_ENTRIES) {
      // Evict expired entries first, then oldest entry if still full.
      for (const [entryKey, entry] of cache) {
        if (entry.expiresAt <= now) cache.delete(entryKey);
      }
      if (cache.size >= MAX_DNS_CACHE_ENTRIES) {
        const oldestKey = cache.keys().next().value;
        if (oldestKey !== undefined) cache.delete(oldestKey);
      }
    }
    cache.set(key, { addresses, expiresAt: now + ttlMs });
    return addresses;
  };
}

/** Resolve a remote navigation target and reject host-local / private results. */
export async function assertRemoteHostPublic(
  url: string,
  env: NodeJS.ProcessEnv = process.env,
  resolveAddresses: AddressResolver = defaultResolver,
): Promise<void> {
  if (env.BB_ALLOW_PRIVATE_NETWORK_REMOTE === "1") return;
  const hostname = parseHostname(url);
  if (!hostname) return;
  if (isPrivateHost(hostname)) throw privateHostError(hostname);
  if (isIpLiteral(hostname)) return; // already fully checked

  // A resolver failure is not fatal: it usually means no DNS at all, and Chrome
  // would fail the navigation anyway. Rebinding stays out of scope (see the
  // doc comment above) — a filtering resolver is the operator's lever.
  const addresses = await resolveAddresses(hostname).catch(() => []);
  for (const address of addresses) {
    if (isPrivateHost(address)) throw privateHostError(`${hostname} (${address})`);
  }
}

/**
 * Async half of the URL policy. `assertNavigableUrl` is synchronous (it runs on
 * every dispatch and only needs the scheme); resolving a hostname needs I/O, so
 * remote navigation goes through this as well. Scheme-less input is treated as
 * `https`, matching what `goto` does before navigating.
 */
export async function assertRemoteUrlPublic(
  rawUrl: string,
  env: NodeJS.ProcessEnv = process.env,
  resolveAddresses: AddressResolver = defaultResolver,
): Promise<void> {
  if (env.BB_ALLOW_PRIVATE_NETWORK_REMOTE === "1") return;
  const trimmed = stripUrlIgnoredChars(rawUrl).trim();
  if (!trimmed) return;
  const scheme = parseUrlScheme(trimmed);
  // Same rule as the sync check: only tokens that are not a known scheme can be
  // `host:port`, everything else is parsed as-is (`javascript:0/x` must not
  // become the host `javascript`).
  const probe = scheme && KNOWN_SCHEMES.has(scheme) ? trimmed : `https://${trimmed}`;
  await assertRemoteHostPublic(probe, env, resolveAddresses);
}

function privateHostError(host: string): Error {
  return new Error(
    `Host not allowed for remote callers: ${host}. ` +
      `Start the daemon with BB_ALLOW_PRIVATE_NETWORK_REMOTE=1 to opt in.`,
  );
}

function isIpLiteral(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  return parseIpv4(host) !== null || parseIpv6(host) !== null;
}

function parseIpv4(hostname: string): [number, number, number, number] | null {
  const parts = hostname.split(".");
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const value = Number(part);
    if (value > 255) return null;
    octets.push(value);
  }
  return octets as [number, number, number, number];
}

function ipv4OctetsArePrivate(a: number, b: number, c: number, _d: number): boolean {
  if (a === 0 || a === 10 || a === 127) return true; // 0.0.0.0/8, 10.0.0.0/8, 127.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local / cloud metadata)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 (RFC 1918)
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24 (IETF protocol assignments)
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 (RFC 1918)
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 (benchmarking)
  if (a >= 224) return true; // 224.0.0.0/4 (multicast) & 240.0.0.0/4 (reserved / broadcast)
  return false;
}

function parseIpv6Part(part: string): number[] | null {
  if (!part) return [];
  const tokens = part.split(":");
  const groups: number[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (i === tokens.length - 1 && token.includes(".")) {
      const ipv4 = parseIpv4(token);
      if (!ipv4) return null;
      groups.push((ipv4[0] << 8) | ipv4[1], (ipv4[2] << 8) | ipv4[3]);
    } else {
      if (!/^[0-9a-f]{1,4}$/.test(token)) return null;
      groups.push(parseInt(token, 16));
    }
  }
  return groups;
}

function parseIpv6(hostname: string): number[] | null {
  if (!hostname.includes(":")) return null;
  // Strip optional zone identifier (e.g. `fe80::1%eth0`).
  const addr = hostname.split("%", 1)[0];
  const halves = addr.split("::");
  if (halves.length > 2) return null;

  if (halves.length === 1) {
    const groups = parseIpv6Part(halves[0]);
    return groups && groups.length === 8 ? groups : null;
  }

  // Only the trailing half may contain an embedded dotted-quad IPv4 tail.
  if (halves[0].includes(".")) return null;
  const left = parseIpv6Part(halves[0]);
  const right = parseIpv6Part(halves[1]);
  if (!left || !right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function ipv6IsPrivate(groups: number[]): boolean {
  const [g0, g1, g2, g3, g4, g5, g6, g7] = groups;

  // ::ffff:0:0/96 (IPv4-mapped IPv6): evaluate the embedded IPv4 address.
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) {
    return ipv4OctetsArePrivate(g6 >> 8, g6 & 0xff, g7 >> 8, g7 & 0xff);
  }

  // ::/96 (covers ::/128 unspecified, ::1/128 loopback, and deprecated IPv4-compatible ::/96).
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) return true;

  // ::ffff:0:0:0/96 (IPv4-translated, RFC 2765).
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0xffff && g5 === 0) return true;

  // 64:ff9b::/96 (NAT64 well-known, RFC 6052) and 64:ff9b:1::/48 (NAT64 local-use, RFC 8215).
  if (g0 === 0x0064 && g1 === 0xff9b) {
    if (g2 === 0x0001) return true;
    if (g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) return true;
  }

  // 0000::/8 (IETF reserved non-global space; also covers shorthand such as `fc::1`/`fd::1`).
  if ((g0 & 0xff00) === 0x0000) return true;

  // 2002::/16 (6to4, RFC 3056): evaluate embedded IPv4 in groups 1-2.
  if (g0 === 0x2002) {
    return ipv4OctetsArePrivate(g1 >> 8, g1 & 0xff, g2 >> 8, g2 & 0xff);
  }

  // fc00::/7 (unique-local), fe80::/10 (link-local), ff00::/8 (multicast).
  if ((g0 & 0xfe00) === 0xfc00) return true;
  if ((g0 & 0xffc0) === 0xfe80) return true;
  if ((g0 & 0xff00) === 0xff00) return true;

  return false;
}

export function isPrivateHost(hostname: string): boolean {
  // `localhost.` and `127.0.0.1.` are the FQDN spellings of the same names.
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  if (host === "localhost" || host.endsWith(".localhost")) return true;

  const ipv4 = parseIpv4(host);
  if (ipv4) return ipv4OctetsArePrivate(ipv4[0], ipv4[1], ipv4[2], ipv4[3]);

  const ipv6 = parseIpv6(host);
  if (ipv6) return ipv6IsPrivate(ipv6);

  return false;
}

// ---------------------------------------------------------------------------
// Downloaded binary integrity (SHA-256)
// ---------------------------------------------------------------------------

const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/i;

/**
 * Stream a file on disk through SHA-256 and compare against a pinned hex digest
 * using constant-time comparison. Fails closed on missing or malformed digests.
 */
export async function verifyFileSha256(filePath: string, expectedHex: string): Promise<void> {
  if (typeof expectedHex !== "string" || !SHA256_HEX_PATTERN.test(expectedHex)) {
    throw new Error(`Invalid or missing expected SHA-256 checksum for ${basename(filePath)}`);
  }

  const hash = createHash("sha256");
  await new Promise<void>((resolve, reject) => {
    const stream = createReadStream(filePath);
    stream.on("data", (chunk: Buffer | string) => {
      hash.update(chunk);
    });
    stream.on("error", reject);
    stream.on("end", resolve);
  });

  const actualDigest = hash.digest();
  const normalizedExpected = expectedHex.toLowerCase();
  const expectedDigest = Buffer.from(normalizedExpected, "hex");

  if (actualDigest.length !== expectedDigest.length || !timingSafeEqual(actualDigest, expectedDigest)) {
    throw new Error(
      `SHA-256 checksum mismatch for ${basename(filePath)}: ` +
        `expected ${normalizedExpected}, got ${actualDigest.toString("hex")}`,
    );
  }
}

// ---------------------------------------------------------------------------
// Domain allowlist (--allowed-domains / BB_ALLOWED_DOMAINS)
// ---------------------------------------------------------------------------

const ALLOWED_DOMAIN_HOST_PATTERN = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/;

/**
 * Parse a comma-separated list (or array) of domain allowlist patterns.
 *
 * Each entry must be either:
 *   - an exact hostname / IP literal (e.g. `example.com`, `127.0.0.1`, `localhost`), or
 *   - a dot-separated wildcard subdomain pattern (e.g. `*.example.com`).
 *
 * Bare `*`, substring wildcards (`*example.com`), schemes, paths, and ports are
 * rejected so misconfigurations fail loudly at startup.
 */
export function parseAllowedDomains(raw?: string | readonly string[]): string[] {
  if (!raw) return [];
  const tokens = typeof raw === "string"
    ? raw.split(",")
    : raw.flatMap((entry) => entry.split(","));
  const result: string[] = [];
  const seen = new Set<string>();

  for (const token of tokens) {
    const normalized = token.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
    if (!normalized) continue;

    if (normalized.startsWith("*.")) {
      const base = normalized.slice(2);
      if (!base || base.includes("*") || !ALLOWED_DOMAIN_HOST_PATTERN.test(base)) {
        throw new Error(
          `Invalid --allowed-domains pattern "${token.trim()}": wildcard patterns must be dot-separated subdomains like "*.example.com"`,
        );
      }
    } else if (normalized.includes("*")) {
      throw new Error(
        `Invalid --allowed-domains pattern "${token.trim()}": wildcard must be a dot-separated subdomain prefix like "*.example.com"`,
      );
    } else if (
      !ALLOWED_DOMAIN_HOST_PATTERN.test(normalized) &&
      !isIpLiteral(normalized)
    ) {
      throw new Error(
        `Invalid --allowed-domains entry "${token.trim()}": expected a bare hostname or "*.domain"`,
      );
    }

    if (!seen.has(normalized)) {
      seen.add(normalized);
      result.push(normalized);
    }
  }
  return result;
}

/**
 * Check whether `hostname` matches at least one entry in `allowedDomains`.
 *
 * - Exact entries match only `host === entry`.
 * - Wildcard entries (`*.example.com`) match only strict dot-separated
 *   subdomains (`sub.example.com`, `a.b.example.com`) — never `example.com`
 *   itself (unless also listed) and never substring suffixes (`evil-example.com`).
 */
export function isHostAllowed(
  hostname: string,
  allowedDomains: readonly string[],
): boolean {
  if (allowedDomains.length === 0) return true;
  const host = hostname.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  if (!host) return false;

  for (const pattern of allowedDomains) {
    if (pattern.startsWith("*.")) {
      const suffix = pattern.slice(1); // e.g. ".example.com"
      if (host.length > suffix.length && host.endsWith(suffix)) {
        return true;
      }
    } else if (host === pattern) {
      return true;
    }
  }
  return false;
}

/**
 * Enforce `--allowed-domains` on a navigation or network URL.
 *
 * `about:blank` is always allowed (required for blank tab creation prior to
 * `Page.navigate`). Any other URL with a network host must match the allowlist.
 * Enforced identically for both `cli` and `hub` callers.
 */
export function assertDomainAllowed(
  rawUrl: string,
  allowedDomains?: readonly string[],
): void {
  if (!allowedDomains || allowedDomains.length === 0) return;

  const trimmed = stripUrlIgnoredChars(rawUrl).trim();
  if (!trimmed) return;

  const scheme = parseUrlScheme(trimmed);
  if (scheme === "about:" && /^about:blank([?#].*)?$/i.test(trimmed)) {
    return;
  }

  const probe = scheme && KNOWN_SCHEMES.has(scheme) ? trimmed : `https://${trimmed}`;
  const hostname = parseHostname(probe);
  if (!hostname || !isHostAllowed(hostname, allowedDomains)) {
    throw new DaemonError(
      `Domain "${hostname ?? trimmed}" is blocked by --allowed-domains (${allowedDomains.join(", ")})`,
      "domain_blocked",
    );
  }
}

/**
 * Check whether a sub-resource request URL is permitted by `--allowed-domains`.
 * Inline browser schemes (`data:`, `blob:`, `about:`) are permitted; network
 * schemes (`http:`, `https:`, `ws:`, `wss:`, etc.) must match the allowlist.
 */
export function isSubresourceUrlAllowed(
  url: string,
  allowedDomains?: readonly string[],
): boolean {
  if (!allowedDomains || allowedDomains.length === 0) return true;
  const trimmed = stripUrlIgnoredChars(url).trim();
  if (!trimmed) return true;
  const scheme = parseUrlScheme(trimmed);
  if (scheme === "data:" || scheme === "blob:" || scheme === "about:") {
    return true;
  }
  const hostname = parseHostname(trimmed);
  if (!hostname) return false;
  return isHostAllowed(hostname, allowedDomains);
}

// ---------------------------------------------------------------------------
// Content boundaries (--content-boundaries / BB_CONTENT_BOUNDARIES)
// ---------------------------------------------------------------------------

/** Generate a per-process 128-bit CSPRNG hex nonce for untrusted content boundaries. */
export function generateContentBoundaryNonce(): string {
  return randomBytes(16).toString("hex");
}

/**
 * Wrap untrusted page content in per-process CSPRNG nonce markers so downstream
 * LLM consumers can distinguish page data from trusted instructions.
 */
export function wrapWithContentBoundary(
  content: string,
  nonce: string,
  meta?: { type?: string; origin?: string },
): string {
  const attrs: string[] = [`nonce="${nonce}"`];
  if (meta?.type) attrs.push(`type="${meta.type}"`);
  if (meta?.origin) attrs.push(`origin="${meta.origin}"`);
  return (
    `<<<BB_BROWSER_UNTRUSTED_CONTENT ${attrs.join(" ")}>>>\n` +
    `${content}\n` +
    `<<<END_BB_BROWSER_UNTRUSTED_CONTENT nonce="${nonce}">>>`
  );
}

