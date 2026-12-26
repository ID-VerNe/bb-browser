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

import { isSubresourceUrlAllowed } from "./security.js";

export type RouteAction = "abort" | "fulfill" | "continue";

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
}

export interface RouteOptionsInput {
  abort?: boolean;
  body?: string;
  status?: number;
  headers?: Record<string, string>;
}

/** CDP `RequestPattern` subset we use. */
export interface FetchPattern {
  urlPattern: string;
  requestStage: "Request";
}

/** Build a rule from CLI/Hub input. */
export function createRoute(pattern: string, options: RouteOptionsInput = {}): NetworkRoute {
  const trimmed = pattern?.trim() ?? "";
  if (!trimmed) throw new Error("route requires a URL pattern");

  const action: RouteAction = options.abort
    ? "abort"
    : options.body !== undefined
      ? "fulfill"
      : "continue";

  const route: NetworkRoute = {
    pattern: trimmed,
    action,
    status: typeof options.status === "number" && options.status > 0 ? options.status : 200,
    headers: options.headers ?? {},
  };
  if (action === "fulfill") route.body = options.body ?? "";
  return route;
}

/** Upsert by pattern — same as the extension, so a re-add replaces the rule. */
export function upsertRoute(routes: NetworkRoute[], route: NetworkRoute): NetworkRoute[] {
  return [...routes.filter((r) => r.pattern !== route.pattern), route];
}

/** Remove one pattern, or every rule when `pattern` is omitted/empty. */
export function removeRoute(routes: NetworkRoute[], pattern?: string): NetworkRoute[] {
  const trimmed = pattern?.trim() ?? "";
  if (!trimmed) return [];
  return routes.filter((r) => r.pattern !== trimmed);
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
export function matchRoute(routes: NetworkRoute[], url: string): NetworkRoute | undefined {
  for (const route of routes) {
    if (route.action === "continue") continue;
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
export function toFetchPatterns(
  routes: NetworkRoute[],
  allowedDomains?: readonly string[],
): FetchPattern[] {
  if (allowedDomains && allowedDomains.length > 0) {
    return [{ urlPattern: "*", requestStage: "Request" as const }];
  }
  return routes
    .filter((route) => route.action !== "continue")
    .map((route) => ({
      // `?` and `\` must be escaped for the CDP glob, `*` stays a wildcard.
      urlPattern: `*${route.pattern.replace(/[\\?]/g, (m) => `\\${m}`)}*`,
      requestStage: "Request" as const,
    }));
}

export interface PausedRequest {
  requestId: string;
  url: string;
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
  allowedDomains?: readonly string[],
): { action: RouteAction; route?: NetworkRoute; blockedByAllowlist?: boolean } {
  if (allowedDomains && allowedDomains.length > 0 && !isSubresourceUrlAllowed(url, allowedDomains)) {
    return { action: "abort", blockedByAllowlist: true };
  }
  const route = matchRoute(routes, url);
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
): Promise<{ error?: string }> {
  const patterns = toFetchPatterns(tab.networkRoutes, allowedDomains);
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

/**
 * Answer a request paused by the Fetch domain.
 *
 * A paused request that is never answered hangs the page, so every failure path
 * falls back to `Fetch.continueRequest`. Returns the action actually taken.
 */
export async function respondToPausedRequest(
  send: CdpSender,
  routes: NetworkRoute[],
  requestId: string,
  url: string,
  method?: string,
  allowedDomains?: readonly string[],
): Promise<RouteAction> {
  let action: RouteAction = "continue";
  try {
    const plan = planPausedRequest(routes, url, allowedDomains);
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
    // The request may already be handled; a failed continue is not fatal.
    try {
      await send("Fetch.continueRequest", { requestId });
    } catch {}
    return action === "abort" || action === "fulfill" ? "continue" : action;
  }
}
