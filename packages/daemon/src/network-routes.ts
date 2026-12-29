/**
 * Network interception rules for the CDP path.
 *
 * Mirrors the semantics of the extension implementation
 * (`extension/background.js` → `addNetworkRoute` / `handleFetchPaused`) so that
 * `bb-browser network route` behaves the same regardless of transport:
 *
 *   pattern "*"            → matches everything
 *   pattern with "*"       → glob, matched against the whole URL
 *   anything else          → substring match
 *
 * Rules are applied through the CDP Fetch domain. Only the patterns that can
 * actually match are registered, so a tab without rules pays no interception
 * cost at all.
 */

import { parseUrlScheme } from "@bb-browser/shared";
import {
  assertRemoteUrlPublic,
  isSubresourceUrlAllowed,
  type AddressResolver,
} from "./security.js";

export type RouteAction = "abort" | "fulfill" | "continue";

/**
 * Valid CDP `Network.ResourceType` values (canonical casing).
 */
export const VALID_CDP_RESOURCE_TYPES = [
  "Document",
  "Stylesheet",
  "Image",
  "Media",
  "Font",
  "Script",
  "TextTrack",
  "XHR",
  "Fetch",
  "Prefetch",
  "EventSource",
  "WebSocket",
  "Manifest",
  "SignedExchange",
  "Ping",
  "CSPViolationReport",
  "Preflight",
  "FedCM",
  "Other",
] as const;

const RESOURCE_TYPE_BY_LOWER = new Map<string, string>(
  VALID_CDP_RESOURCE_TYPES.map((t) => [t.toLowerCase(), t]),
);

/**
 * Normalize a CLI/API resource type name (e.g. "fetch" -> "Fetch", "xhr" -> "XHR")
 * against CDP `Network.ResourceType`. Throws on unknown values.
 */
export function normalizeResourceType(raw: unknown): string {
  if (typeof raw !== "string" || raw.trim().length === 0) {
    throw new Error(`Invalid resourceType: expected a non-empty string`);
  }
  const normalized = RESOURCE_TYPE_BY_LOWER.get(raw.trim().toLowerCase());
  if (!normalized) {
    throw new Error(
      `Invalid resourceType: ${JSON.stringify(raw)}. Valid values: ${VALID_CDP_RESOURCE_TYPES.join(", ")}`,
    );
  }
  return normalized;
}

const HEADER_NAME_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

/**
 * Validate route response headers object. Rejects non-objects, non-string values,
 * empty/invalid header names, or CR/LF injection in values.
 */
export function validateRouteHeaders(raw: unknown): Record<string, string> {
  if (raw === undefined) return {};
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error("Invalid routeOptions.headers: expected a plain object of string values");
  }
  const out: Record<string, string> = {};
  for (const [rawName, rawValue] of Object.entries(raw as Record<string, unknown>)) {
    const name = rawName.trim();
    if (!name || !HEADER_NAME_PATTERN.test(name)) {
      throw new Error(`Invalid header name: ${JSON.stringify(rawName)}`);
    }
    if (typeof rawValue !== "string") {
      throw new Error(`Invalid header value for "${name}": expected a string`);
    }
    if (/[\r\n]/.test(rawValue)) {
      throw new Error(`Invalid header value for "${name}": CR/LF characters are not allowed`);
    }
    out[name] = rawValue;
  }
  return out;
}

export interface NetworkRoute {
  /** User supplied URL pattern. */
  pattern: string;
  action: RouteAction;
  /** Mock response body (fulfill only). */
  body?: string;
  /** Mock response status code (fulfill only). */
  status: number;
  /** Extra mock response headers (fulfill only). */
  headers: Record<string, string>;
  /** Optional CDP Network.ResourceType filter (e.g. "Fetch", "XHR", "Script"). */
  resourceType?: string;
}

export interface RouteOptionsInput {
  abort?: boolean;
  body?: string;
  status?: number;
  headers?: Record<string, string>;
  resourceType?: string;
}

/** CDP `RequestPattern` subset we use. */
export interface FetchPattern {
  urlPattern: string;
  resourceType?: string;
  requestStage: "Request";
}

/** Build a rule from CLI/Hub input. */
export function createRoute(pattern: string, options: RouteOptionsInput = {}): NetworkRoute {
  const trimmed = pattern?.trim() ?? "";
  if (!trimmed) throw new Error("route requires a URL pattern");

  const headers = validateRouteHeaders(options.headers);
  const resourceType =
    options.resourceType !== undefined ? normalizeResourceType(options.resourceType) : undefined;

  const action: RouteAction = options.abort
    ? "abort"
    : options.body !== undefined
      ? "fulfill"
      : "continue";

  const route: NetworkRoute = {
    pattern: trimmed,
    action,
    status: typeof options.status === "number" && options.status > 0 ? options.status : 200,
    headers,
    ...(resourceType ? { resourceType } : {}),
  };
  if (action === "fulfill") route.body = options.body ?? "";
  return route;
}

/**
 * Upsert by `(pattern, resourceType)` so multiple rules can coexist on the same
 * URL pattern when their `resourceType` differs, while re-adding the exact same
 * `(pattern, resourceType)` replaces the previous rule.
 */
export function upsertRoute(routes: NetworkRoute[], route: NetworkRoute): NetworkRoute[] {
  const key = route.resourceType ?? "";
  return [
    ...routes.filter((r) => !(r.pattern === route.pattern && (r.resourceType ?? "") === key)),
    route,
  ];
}

/**
 * Remove one pattern (optionally narrowed by `resourceType`), or every rule
 * when `pattern` is omitted/empty.
 */
export function removeRoute(
  routes: NetworkRoute[],
  pattern?: string,
  resourceType?: string,
): NetworkRoute[] {
  const trimmed = pattern?.trim() ?? "";
  if (!trimmed) return [];
  const normalizedType =
    resourceType !== undefined ? normalizeResourceType(resourceType) : undefined;
  return routes.filter((r) => {
    if (r.pattern !== trimmed) return true;
    if (normalizedType !== undefined) {
      return r.resourceType !== normalizedType;
    }
    return false;
  });
}

/** Drop a `?query` / `#hash` suffix so `.../api/user?id=1` still matches `.../api/user`. */
function stripQueryAndHash(url: string): string {
  const index = url.search(/[?#]/);
  return index < 0 ? url : url.slice(0, index);
}

/**
 * Linear glob match — no regex, so a pathological pattern cannot trigger
 * exponential backtracking on the daemon's main thread (which would block
 * answering `Fetch.requestPaused`).
 *
 * Unanchored at the start, anchored at the end: `a.c*` matches anywhere,
 * `.../api/user` does not match `.../api/users`.
 */
function globMatch(pattern: string, text: string): boolean {
  const parts = pattern.split("*");
  let pos = 0;
  const tailIndex = parts.length - 1;

  for (let i = 0; i < tailIndex; i++) {
    const segment = parts[i];
    if (!segment) continue;
    const found = text.indexOf(segment, pos);
    if (found < 0) return false;
    pos = found + segment.length;
  }

  const tail = parts[tailIndex];
  if (!tail) return true;
  const found = text.lastIndexOf(tail);
  return found >= pos && found + tail.length === text.length;
}

/**
 * Compile a pattern into a predicate.
 *
 * Glob patterns (`*`) are matched from anywhere in the URL but must reach its
 * end — `.../api/user` matches, `.../api/users` does not — while a query string
 * or hash is tolerated so `.../api/user?id=1` still hits. Everything except `*`
 * is literal: the extension compiles user input straight into `new RegExp`,
 * which lets a dot behave as a wildcard. That is a bug, not a feature.
 */
export function compilePattern(pattern: string): (url: string) => boolean {
  if (pattern === "*") return () => true;
  if (pattern.includes("*")) {
    return (url: string) => globMatch(pattern, url) || globMatch(pattern, stripQueryAndHash(url));
  }
  return (url: string) => url.includes(pattern);
}

/**
 * First matching rule wins, mirroring `Array.prototype.find` in the extension.
 *
 * `continue` rules are skipped: they exist only to be listed, are never
 * registered with Chrome, and would otherwise shadow a later enforcing rule for
 * the same URL.
 */
export function matchRoute(
  routes: NetworkRoute[],
  url: string,
  resourceType?: string,
): NetworkRoute | undefined {
  const incomingType = resourceType?.toLowerCase();
  for (const route of routes) {
    if (route.action === "continue") continue;
    if (route.resourceType) {
      if (!incomingType || route.resourceType.toLowerCase() !== incomingType) continue;
    }
    if (compilePattern(route.pattern)(url)) return route;
  }
  return undefined;
}

/**
 * Rules → CDP `Fetch.enable` patterns.
 *
 * CDP `urlPattern` is a whole-URL glob (`*` = any chars, `?` = exactly one,
 * backslash escapes), so the user's pattern is registered as a **superset**
 * (`*` + pattern + `*`) — a bare `api/user` would otherwise never pause
 * anything, silently reproducing the bug this PR fixes. Precision is the
 * matcher's job: anything the superset catches that does not really match is
 * continued untouched.
 *
 * `continue` rules are not registered at all: pausing every request just to
 * continue it would slow the page down for no benefit.
 */
export interface FetchInterceptionOptions {
  browserFetchActive?: boolean;
  blockPrivateNetwork?: boolean;
}

export function toFetchPatterns(
  routes: NetworkRoute[],
  allowedDomains?: readonly string[],
  options?: FetchInterceptionOptions,
): FetchPattern[] {
  if (options?.blockPrivateNetwork) {
    return [{ urlPattern: "*", requestStage: "Request" as const }];
  }
  if (!options?.browserFetchActive && allowedDomains && allowedDomains.length > 0) {
    return [{ urlPattern: "*", requestStage: "Request" as const }];
  }
  return routes
    .filter((route) => route.action !== "continue")
    .map((route) => ({
      // `?` and `\` must be escaped for the CDP glob, `*` stays a wildcard.
      urlPattern: `*${route.pattern.replace(/[\\?]/g, (m) => `\\${m}`)}*`,
      ...(route.resourceType ? { resourceType: route.resourceType } : {}),
      requestStage: "Request" as const,
    }));
}

export interface PausedRequest {
  requestId: string;
  url: string;
  resourceType?: string;
}

/**
 * Decide what to do with a paused request.
 * Domain allowlist blocks take priority over user route rules so a mock/continue
 * route cannot bypass `--allowed-domains`.
 * Returns `{ action: "continue" }` when nothing matches.
 */
export function planPausedRequest(
  routes: NetworkRoute[],
  url: string,
  resourceType?: string,
  allowedDomains?: readonly string[],
): { action: RouteAction; route?: NetworkRoute; blockedByAllowlist?: boolean } {
  if (allowedDomains && allowedDomains.length > 0 && !isSubresourceUrlAllowed(url, allowedDomains)) {
    return { action: "abort", blockedByAllowlist: true };
  }
  const route = matchRoute(routes, url, resourceType);
  if (!route) return { action: "continue" };
  return { action: route.action, route };
}

const CORS_HEADERS: Array<{ name: string; value: string }> = [
  { name: "Access-Control-Allow-Origin", value: "*" },
  { name: "Access-Control-Allow-Methods", value: "GET, POST, PUT, PATCH, DELETE, OPTIONS" },
  { name: "Access-Control-Allow-Headers", value: "*" },
];

/**
 * Params for `Fetch.fulfillRequest`. CDP wants the body base64-encoded.
 *
 * Mocks are routinely consumed by cross-origin `fetch` from the page, so the
 * response carries permissive CORS headers unless the rule overrides them —
 * without them the browser rejects the mocked response and the mock looks
 * broken. Preflight (`OPTIONS`) is answered with 204 and no body.
 */
export function buildFulfillParams(
  route: NetworkRoute,
  requestId: string,
  method?: string,
): Record<string, unknown> {
  const responseHeaders = Object.entries(route.headers).map(([name, value]) => ({ name, value }));
  const hasHeader = (name: string) =>
    responseHeaders.some((h) => h.name.toLowerCase() === name.toLowerCase());

  for (const header of CORS_HEADERS) {
    if (!hasHeader(header.name)) responseHeaders.push({ ...header });
  }

  const isPreflight = (method ?? "").toUpperCase() === "OPTIONS";
  const body = isPreflight ? "" : Buffer.from(route.body ?? "", "utf8").toString("base64");
  if (!isPreflight && body && !hasHeader("content-type")) {
    responseHeaders.push({ name: "Content-Type", value: "application/json" });
  }

  return {
    requestId,
    responseCode: isPreflight ? 204 : route.status,
    responseHeaders,
    body,
  };
}

/** Params for `Fetch.failRequest`. `BlockedByClient` reads as a network error. */
export function buildAbortParams(requestId: string): Record<string, unknown> {
  return { requestId, errorReason: "BlockedByClient" };
}

/** Sends one CDP session command (bound to a target). */
export type CdpSender = (method: string, params: Record<string, unknown>) => Promise<unknown>;

/** The slice of `TabState` interception cares about. */
export interface InterceptionState {
  networkRoutes: NetworkRoute[];
  fetchEnabled: boolean;
}

/**
 * Serialize rule mutation per tab.
 *
 * Without this, a concurrent `route` and `unroute` can interleave: unroute sees
 * `fetchEnabled === false`, returns without disabling, then route enables the
 * domain — leaving Fetch on with zero rules, i.e. every request paused forever.
 * Session re-attach uses the same lock for the same reason.
 */
const routeLocks = new WeakMap<object, Promise<unknown>>();

export function withRouteLock<T>(owner: object, fn: () => Promise<T>): Promise<T> {
  const previous = routeLocks.get(owner) ?? Promise.resolve();
  const next = previous.then(fn, fn);
  routeLocks.set(owner, next.catch(() => {}));
  return next;
}

/**
 * Push the current rule set to Chrome`s Fetch domain.
 *
 * Lazy on purpose: `Fetch.enable` only receives the patterns that can match, so
 * a tab without rules is never paused and pays no interception cost. The last
 * rule removal disables the domain again. Must be called under `withRouteLock`.
 */
export async function syncFetchInterception(
  send: CdpSender,
  tab: InterceptionState,
  allowedDomains?: readonly string[],
  options?: FetchInterceptionOptions,
): Promise<{ error?: string }> {
  const patterns = toFetchPatterns(tab.networkRoutes, allowedDomains, options);
  try {
    if (patterns.length === 0) {
      if (!tab.fetchEnabled) return {};
      await send("Fetch.disable", {});
      tab.fetchEnabled = false;
      return {};
    }
    await send("Fetch.enable", { patterns });
    tab.fetchEnabled = true;
    return {};
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

export interface PausedRequestOptions {
  blockPrivateNetwork?: boolean;
  resolveAddresses?: AddressResolver;
}

/**
 * Evaluate whether a paused request URL violates the Hub private-network
 * boundary. Throws when the URL targets a private/loopback/link-local host or
 * local file scheme.
 */
async function assertFetchUrlPublic(
  url: string,
  resolveAddresses?: AddressResolver,
): Promise<void> {
  const scheme = parseUrlScheme(url.trim());
  if (scheme === "file:") {
    throw new Error(`Scheme not allowed for remote callers: ${scheme}`);
  }
  // Pass an empty env so explicit `blockPrivateNetwork: true` is always
  // enforced deterministically regardless of process.env mutations.
  await assertRemoteUrlPublic(url, {}, resolveAddresses);
}

/**
 * Answer a request paused by the Fetch domain.
 *
 * A paused request that is never answered hangs the page. When
 * `blockPrivateNetwork` is active, private-network evaluation runs before user
 * routes and fails closed with `Fetch.failRequest` (`BlockedByClient`) on any
 * blocked URL or evaluation error. Otherwise, failure paths fall back to
 * `Fetch.continueRequest`. Returns the action actually taken.
 */
export async function respondToPausedRequest(
  send: CdpSender,
  routes: NetworkRoute[],
  requestId: string,
  url: string,
  method?: string,
  resourceType?: string,
  allowedDomains?: readonly string[],
  options?: PausedRequestOptions,
): Promise<RouteAction> {
  const blockPrivate = options?.blockPrivateNetwork === true;
  let privateCheckPassed = !blockPrivate;
  let action: RouteAction = blockPrivate ? "abort" : "continue";
  try {
    if (blockPrivate) {
      await assertFetchUrlPublic(url, options?.resolveAddresses);
      privateCheckPassed = true;
    }
    const plan = planPausedRequest(routes, url, resourceType, allowedDomains);
    action = plan.action;
    if (plan.action === "abort") {
      await send("Fetch.failRequest", buildAbortParams(requestId));
    } else if (plan.action === "fulfill" && plan.route) {
      await send("Fetch.fulfillRequest", buildFulfillParams(plan.route, requestId, method));
    } else {
      await send("Fetch.continueRequest", { requestId });
    }
    return plan.action;
  } catch {
    // Fail closed whenever private-network validation has not succeeded.
    if (blockPrivate && !privateCheckPassed) {
      try {
        await send("Fetch.failRequest", buildAbortParams(requestId));
      } catch {}
      return "abort";
    }
    // The request may already be handled; a failed continue is not fatal.
    try {
      await send("Fetch.continueRequest", { requestId });
    } catch {}
    return action === "abort" || action === "fulfill" ? "continue" : action;
  }
}
