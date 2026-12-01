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

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Compile a pattern into a predicate.
 *
 * Glob patterns (`*`) are matched from anywhere in the URL but must reach its
 * end — `.../api/user` matches, `.../api/users` does not — while a query string
 * or hash is tolerated so `.../api/user?id=1` still hits. Literal regex
 * metacharacters are escaped: the extension compiles user input straight into
 * `new RegExp`, which lets a dot behave as a wildcard. That is a bug, not a
 * feature.
 */
export function compilePattern(pattern: string): (url: string) => boolean {
  if (pattern === "*") return () => true;
  if (pattern.includes("*")) {
    const source = pattern.split("*").map(escapeRegExp).join(".*");
    const regex = new RegExp(`${source}(?:[?#].*)?$`);
    return (url: string) => regex.test(url);
  }
  return (url: string) => url.includes(pattern);
}

/** First matching rule wins, mirroring `Array.prototype.find` in the extension. */
export function matchRoute(routes: NetworkRoute[], url: string): NetworkRoute | undefined {
  for (const route of routes) {
    if (compilePattern(route.pattern)(url)) return route;
  }
  return undefined;
}

/**
 * Rules → CDP `Fetch.enable` patterns.
 *
 * Only rules that actually intercept need to be registered. A `continue` rule
 * (route added without `--abort`/`--body`) installs no pattern: pausing every
 * request just to continue it would slow the page down for no benefit.
 */
export function toFetchPatterns(routes: NetworkRoute[]): FetchPattern[] {
  return routes
    .filter((route) => route.action !== "continue")
    .map((route) => ({ urlPattern: route.pattern, requestStage: "Request" as const }));
}

export interface PausedRequest {
  requestId: string;
  url: string;
}

/**
 * Decide what to do with a paused request.
 * Returns `undefined` when nothing matches (caller should continue it).
 */
export function planPausedRequest(
  routes: NetworkRoute[],
  url: string,
): { action: RouteAction; route?: NetworkRoute } {
  const route = matchRoute(routes, url);
  if (!route) return { action: "continue" };
  return { action: route.action, route };
}

/** Params for `Fetch.fulfillRequest`. CDP wants the body base64-encoded. */
export function buildFulfillParams(route: NetworkRoute, requestId: string): Record<string, unknown> {
  const body = Buffer.from(route.body ?? "", "utf8").toString("base64");
  const responseHeaders = Object.entries(route.headers).map(([name, value]) => ({ name, value }));
  const hasContentType = responseHeaders.some((h) => h.name.toLowerCase() === "content-type");
  if (!hasContentType && body) {
    responseHeaders.push({ name: "Content-Type", value: "application/json" });
  }
  return {
    requestId,
    responseCode: route.status,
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
): Promise<RouteAction> {
  const plan = planPausedRequest(routes, url);
  try {
    if (plan.action === "abort") {
      await send("Fetch.failRequest", buildAbortParams(requestId));
    } else if (plan.action === "fulfill" && plan.route) {
      await send("Fetch.fulfillRequest", buildFulfillParams(plan.route, requestId));
    } else {
      await send("Fetch.continueRequest", { requestId });
    }
    return plan.action;
  } catch {
    // The request may already be handled; a failed continue is not fatal.
    try {
      await send("Fetch.continueRequest", { requestId });
    } catch {}
    return "continue";
  }
}
