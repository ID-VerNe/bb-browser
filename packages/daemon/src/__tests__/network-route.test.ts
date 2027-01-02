/**
 * Regression tests for `network route` / `unroute` on the CDP path (issue #5).
 *
 * The old implementation returned `{ routeCount: 0 }` without touching Chrome;
 * these tests pin the rule model, the Fetch-domain wiring, and the paused-request
 * behaviour.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { Request } from "@bb-browser/shared";
import {
  buildAbortParams,
  buildFulfillParams,
  compilePattern,
  createRoute,
  matchRoute,
  planPausedRequest,
  removeRoute,
  respondToPausedRequest,
  syncFetchInterception,
  toFetchPatterns,
  upsertRoute,
  withRouteLock,
  type NetworkRoute,
} from "../network-routes.js";
import { dispatchRequest } from "../command-dispatch.js";
import { CdpConnection, type CdpTargetInfo } from "../cdp-connection.js";
import { TabStateManager } from "../tab-state.js";

// ---------------------------------------------------------------------------
// Rule model
// ---------------------------------------------------------------------------

describe("compilePattern", () => {
  it("matches everything for *", () => {
    const match = compilePattern("*");
    assert.equal(match("https://example.com/anything"), true);
  });

  it("treats * as a glob", () => {
    const match = compilePattern("*/api/user");
    assert.equal(match("http://localhost:8000/api/user"), true);
    assert.equal(match("http://localhost:8000/api/user?id=1"), true);
    assert.equal(match("http://localhost:8000/api/users"), false);
  });

  it("falls back to substring matching", () => {
    const match = compilePattern("analytics");
    assert.equal(match("https://cdn.example.com/analytics.js"), true);
    assert.equal(match("https://cdn.example.com/app.js"), false);
  });

  it("escapes regex metacharacters instead of treating them as regex", () => {
    // The extension compiled the raw pattern with `new RegExp`, so "a.c" would
    // also match "abc". Dots must stay literal.
    const dotted = compilePattern("a.c*");
    assert.equal(dotted("http://x/a.c/1"), true);
    assert.equal(dotted("http://x/abc/1"), false);

    const parens = compilePattern("*/(v1)/*");
    assert.equal(parens("http://x/(v1)/y"), true);
    assert.equal(parens("http://x/v1/y"), false);
  });
});

describe("rule bookkeeping", () => {
  it("derives the action from the options", () => {
    assert.equal(createRoute("*/a", { abort: true }).action, "abort");
    assert.equal(createRoute("*/a", { body: "{}" }).action, "fulfill");
    assert.equal(createRoute("*/a", {}).action, "continue");
    // abort wins when both are given
    assert.equal(createRoute("*/a", { abort: true, body: "{}" }).action, "abort");
  });

  it("keeps the default status and honours an explicit one", () => {
    assert.equal(createRoute("*/a", { body: "{}" }).status, 200);
    assert.equal(createRoute("*/a", { body: "{}", status: 503 }).status, 503);
  });

  it("rejects an empty pattern", () => {
    assert.throws(() => createRoute("   "), /requires a URL pattern/);
  });

  it("upserts by pattern instead of duplicating", () => {
    let routes: NetworkRoute[] = [];
    routes = upsertRoute(routes, createRoute("*/a", { body: "1" }));
    routes = upsertRoute(routes, createRoute("*/a", { body: "2" }));
    routes = upsertRoute(routes, createRoute("*/b", { abort: true }));
    assert.equal(routes.length, 2);
    assert.equal(routes.find((r) => r.pattern === "*/a")?.body, "2");
  });

  it("removes one pattern or all of them", () => {
    const routes = [
      createRoute("*/a", { body: "1" }),
      createRoute("*/b", { abort: true }),
    ];
    assert.deepEqual(removeRoute(routes, "*/a").map((r) => r.pattern), ["*/b"]);
    assert.deepEqual(removeRoute(routes), []);
    assert.deepEqual(removeRoute(routes, ""), []);
  });
});

describe("toFetchPatterns", () => {
  it("registers only intercepting rules", () => {
    const routes = [
      createRoute("*/mock", { body: "{}" }),
      createRoute("*/block", { abort: true }),
      createRoute("*/observe", {}),
    ];
    assert.deepEqual(toFetchPatterns(routes), [
      { urlPattern: "**/mock*", requestStage: "Request" },
      { urlPattern: "**/block*", requestStage: "Request" },
    ]);
  });

  it("widens substring patterns so Chrome can actually pause them", () => {
    // A bare `api/user` as a CDP urlPattern would never match a full URL —
    // that regression is exactly issue #5.
    assert.deepEqual(toFetchPatterns([createRoute("api/user", { abort: true })]), [
      { urlPattern: "*api/user*", requestStage: "Request" },
    ]);
  });

  it("escapes glob metacharacters that are literal in our syntax", () => {
    assert.deepEqual(toFetchPatterns([createRoute("*a?b\\c*", { abort: true })]), [
      { urlPattern: "**a\\?b\\\\c**", requestStage: "Request" },
    ]);
  });

  it("returns nothing when only pass-through rules exist", () => {
    assert.deepEqual(toFetchPatterns([createRoute("*/observe", {})]), []);
  });
});

describe("planPausedRequest", () => {
  it("picks the first matching rule", () => {
    const routes = [
      createRoute("*/api/user", { body: '{"id":1}' }),
      createRoute("*/api/user/admin", { abort: true }),
    ];
    const plan = planPausedRequest(routes, "http://localhost/api/user");
    assert.equal(plan.action, "fulfill");
    assert.equal(plan.route?.pattern, "*/api/user");
  });

  it("continues when nothing matches", () => {
    const plan = planPausedRequest([createRoute("*/api/user", { abort: true })], "http://localhost/api/other");
    assert.equal(plan.action, "continue");
    assert.equal(plan.route, undefined);
  });

  it("matchRoute returns undefined for an empty rule set", () => {
    assert.equal(matchRoute([], "http://localhost/x"), undefined);
  });

  it("lets an enforcing rule win over an earlier pass-through rule", () => {
    // `route "*/api/*"` (no options) must not shadow `route "*/api/user" --body`.
    const routes = [
      createRoute("*/api/*", {}),
      createRoute("*/api/user", { body: "{}" }),
    ];
    assert.equal(planPausedRequest(routes, "http://localhost/api/user").action, "fulfill");
  });
});

describe("Fetch params", () => {
  it("base64-encodes the mock body and adds permissive CORS", () => {
    const route = createRoute("*/api/x", { body: '{"ok":true}', status: 201 });
    const params = buildFulfillParams(route, "req-1");
    assert.equal(params.requestId, "req-1");
    assert.equal(params.responseCode, 201);
    assert.equal(params.body, Buffer.from('{"ok":true}', "utf8").toString("base64"));

    const headers = params.responseHeaders as Array<{ name: string; value: string }>;
    const byName = Object.fromEntries(headers.map((h) => [h.name.toLowerCase(), h.value]));
    assert.equal(byName["content-type"], "application/json");
    assert.equal(byName["access-control-allow-origin"], "*");
    assert.ok(byName["access-control-allow-methods"]);
  });

  it("does not duplicate headers the rule set explicitly", () => {
    const route = createRoute("*/api/x", {
      body: "hello",
      headers: { "Content-Type": "text/plain", "Access-Control-Allow-Origin": "https://app.test" },
    });
    const params = buildFulfillParams(route, "req-1");
    const headers = params.responseHeaders as Array<{ name: string; value: string }>;
    const types = headers.filter((h) => h.name.toLowerCase() === "content-type");
    const cors = headers.filter((h) => h.name.toLowerCase() === "access-control-allow-origin");
    assert.deepEqual(types, [{ name: "Content-Type", value: "text/plain" }]);
    assert.deepEqual(cors, [{ name: "Access-Control-Allow-Origin", value: "https://app.test" }]);
  });

  it("answers a preflight with 204 and no body", () => {
    const route = createRoute("*/api/x", { body: "{}" });
    const params = buildFulfillParams(route, "req-1", "OPTIONS");
    assert.equal(params.responseCode, 204);
    assert.equal(params.body, "");
  });

  it("aborts with BlockedByClient", () => {
    assert.deepEqual(buildAbortParams("req-2"), { requestId: "req-2", errorReason: "BlockedByClient" });
  });
});

// ---------------------------------------------------------------------------
// Paused request handling (what the CDP event handler does)
// ---------------------------------------------------------------------------

function recorder(failOn?: string) {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const send = async (method: string, params: Record<string, unknown>) => {
    calls.push({ method, params });
    if (failOn === method) throw new Error(`${method} failed`);
    return {};
  };
  return { calls, send };
}

describe("respondToPausedRequest", () => {
  it("fulfills a matching mock rule", async () => {
    const { calls, send } = recorder();
    const action = await respondToPausedRequest(
      send,
      [createRoute("*/api/preview", { body: '{"ok":false}' })],
      "req-1",
      "http://localhost:8000/api/preview",
    );

    assert.equal(action, "fulfill");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, "Fetch.fulfillRequest");
    assert.equal(calls[0].params.requestId, "req-1");
    assert.equal(Buffer.from(String(calls[0].params.body), "base64").toString(), '{"ok":false}');
  });

  it("aborts a matching abort rule", async () => {
    const { calls, send } = recorder();
    const action = await respondToPausedRequest(
      send,
      [createRoute("*analytics*", { abort: true })],
      "req-2",
      "https://cdn.example.com/analytics.js",
    );

    assert.equal(action, "abort");
    assert.deepEqual(calls[0], {
      method: "Fetch.failRequest",
      params: { requestId: "req-2", errorReason: "BlockedByClient" },
    });
  });

  it("continues an unmatched request", async () => {
    const { calls, send } = recorder();
    const action = await respondToPausedRequest(
      send,
      [createRoute("*/api/user", { abort: true })],
      "req-3",
      "http://localhost:8000/api/other",
    );

    assert.equal(action, "continue");
    assert.deepEqual(calls, [{ method: "Fetch.continueRequest", params: { requestId: "req-3" } }]);
  });

  it("never leaves a request hanging when fulfil fails", async () => {
    const { calls, send } = recorder("Fetch.fulfillRequest");
    const action = await respondToPausedRequest(
      send,
      [createRoute("*/api/user", { body: "{}" })],
      "req-4",
      "http://localhost:8000/api/user",
    );

    assert.equal(action, "continue");
    assert.deepEqual(calls.map((c) => c.method), ["Fetch.fulfillRequest", "Fetch.continueRequest"]);
  });
});

// ---------------------------------------------------------------------------
// Dispatch wiring
// ---------------------------------------------------------------------------

class FakeCdp {
  readonly tabManager = new TabStateManager();
  readonly targetId = "target-route";
  readonly target: CdpTargetInfo = {
    id: this.targetId,
    type: "page",
    title: "Route",
    url: "https://example.test",
  };
  currentTargetId: string | undefined = this.target.id;
  sessionCommands: Array<{ method: string; params: Record<string, unknown> }> = [];
  /** When set, the matching CDP method rejects — used to prove rollback. */
  failOn: string | null = null;
  /** Artificial latency on Fetch.enable — used to proof serialization. */
  enableDelayMs = 0;

  constructor() {
    this.tabManager.addTab(this.target.id);
  }

  async ensurePageTarget(): Promise<CdpTargetInfo> {
    return this.target;
  }

  async pageCommand<T = unknown>(): Promise<T> {
    return {} as T;
  }

  async browserCommand<T = unknown>(): Promise<T> {
    return {} as T;
  }

  async evaluate<T = unknown>(): Promise<T> {
    return undefined as T;
  }

  async attachAndEnable(targetId: string): Promise<string> {
    return `session-${targetId}`;
  }

  async sendToSession<T = unknown>(
    _sessionId: string,
    method: string,
    params: Record<string, unknown> = {},
  ): Promise<T> {
    if (this.enableDelayMs > 0 && method === "Fetch.enable") {
      await new Promise((resolve) => setTimeout(resolve, this.enableDelayMs));
    }
    if (this.failOn === method) throw new Error(`${method} failed`);
    this.sessionCommands.push({ method, params });
    return {} as T;
  }

  async sessionCommand<T = unknown>(_targetId: string, method: string, params: Record<string, unknown> = {}): Promise<T> {
    if (this.enableDelayMs > 0 && method === "Fetch.enable") {
      await new Promise((resolve) => setTimeout(resolve, this.enableDelayMs));
    }
    if (this.failOn === method) throw new Error(`${method} failed`);
    this.sessionCommands.push({ method, params });
    return {} as T;
  }

  fetchCalls(): Array<{ method: string; params: Record<string, unknown> }> {
    return this.sessionCommands.filter((c) => c.method.startsWith("Fetch."));
  }
}

function fakeConnection(): { cdp: CdpConnection; fake: FakeCdp } {
  const fake = new FakeCdp();
  return { cdp: fake as unknown as CdpConnection, fake };
}

const TAB = "targ";

describe("dispatchRequest network route", () => {
  it("installs a mock rule and reports a real count", async () => {
    const { cdp, fake } = fakeConnection();

    const response = await dispatchRequest(cdp, {
      method: "network",
      action: "route",
      url: "*/api/preview",
      routeOptions: { body: '{"gate":{"ok":false}}' },
      tabId: TAB,
    } as Request);

    assert.equal(response.error, undefined);
    assert.equal(response.result?.routeCount, 1);

    const [enable] = fake.fetchCalls();
    assert.equal(enable.method, "Fetch.enable");
    assert.deepEqual(enable.params.patterns, [
      { urlPattern: "**/api/preview*", requestStage: "Request" },
    ]);
  });

  it("merges patterns when a second rule is added", async () => {
    const { cdp, fake } = fakeConnection();
    const route = (url: string, routeOptions: Record<string, unknown>) =>
      dispatchRequest(cdp, { method: "network", action: "route", url, routeOptions, tabId: TAB } as Request);

    await route("*/api/a", { body: "{}" });
    const second = await route("*/api/b", { abort: true });

    assert.equal(second.result?.routeCount, 2);
    const enables = fake.fetchCalls().filter((c) => c.method === "Fetch.enable");
    assert.deepEqual(enables.at(-1)?.params.patterns, [
      { urlPattern: "**/api/a*", requestStage: "Request" },
      { urlPattern: "**/api/b*", requestStage: "Request" },
    ]);
  });

  it("unroute with a pattern keeps the remaining rule installed", async () => {
    const { cdp, fake } = fakeConnection();
    await dispatchRequest(cdp, { method: "network", action: "route", url: "*/a", routeOptions: { body: "{}" }, tabId: TAB } as Request);
    await dispatchRequest(cdp, { method: "network", action: "route", url: "*/b", routeOptions: { abort: true }, tabId: TAB } as Request);

    const response = await dispatchRequest(cdp, { method: "network", action: "unroute", url: "*/a", tabId: TAB } as Request);

    assert.equal(response.result?.routeCount, 1);
    const last = fake.fetchCalls().at(-1)!;
    assert.equal(last.method, "Fetch.enable");
    assert.deepEqual(last.params.patterns, [{ urlPattern: "**/b*", requestStage: "Request" }]);
  });

  it("disables the Fetch domain when the last rule is removed", async () => {
    const { cdp, fake } = fakeConnection();
    await dispatchRequest(cdp, { method: "network", action: "route", url: "*/a", routeOptions: { abort: true }, tabId: TAB } as Request);

    const response = await dispatchRequest(cdp, { method: "network", action: "unroute", tabId: TAB } as Request);

    assert.equal(response.result?.routeCount, 0);
    assert.equal(fake.fetchCalls().at(-1)?.method, "Fetch.disable");
  });

  it("fails instead of silently succeeding when the pattern is missing", async () => {
    const { cdp, fake } = fakeConnection();
    const response = await dispatchRequest(cdp, { method: "network", action: "route", routeOptions: { abort: true }, tabId: TAB } as Request);

    assert.match(response.error?.message ?? "", /requires a URL pattern/);
    assert.deepEqual(fake.fetchCalls(), []);
  });

  it("rolls back to the previous rule set when Fetch.enable fails", async () => {
    const { cdp, fake } = fakeConnection();
    // Install a working rule first, then replace it with one that fails.
    await dispatchRequest(cdp, { method: "network", action: "route", url: "*/a", routeOptions: { body: '{"v":1}' }, tabId: TAB } as Request);
    fake.failOn = "Fetch.enable";

    const response = await dispatchRequest(cdp, { method: "network", action: "route", url: "*/a", routeOptions: { body: '{"v":2}' }, tabId: TAB } as Request);

    assert.match(response.error?.message ?? "", /Failed to install route/);
    const tab = fake.tabManager.getTab(fake.targetId)!;
    // The original rule survives with its original body — not deleted.
    assert.equal(tab.networkRoutes.length, 1);
    assert.equal(tab.networkRoutes[0].body, '{"v":1}');
  });

  it("serializes concurrent route and unroute on the same tab", async () => {
    const { cdp, fake } = fakeConnection();
    fake.enableDelayMs = 20;

    await Promise.all([
      dispatchRequest(cdp, { method: "network", action: "route", url: "*/a", routeOptions: { abort: true }, tabId: TAB } as Request),
      dispatchRequest(cdp, { method: "network", action: "unroute", tabId: TAB } as Request),
    ]);

    const tab = fake.tabManager.getTab(fake.targetId)!;
    // Whatever the order, the in-memory state must match what Chrome got:
    // either rules exist and Fetch is on, or no rules and Fetch is off.
    assert.equal(tab.fetchEnabled, tab.networkRoutes.length > 0);
  });

  it("does not call Fetch.disable when interception was never enabled", async () => {
    const { cdp, fake } = fakeConnection();
    const response = await dispatchRequest(cdp, { method: "network", action: "unroute", tabId: TAB } as Request);

    assert.equal(response.result?.routeCount, 0);
    assert.deepEqual(fake.fetchCalls(), []);
  });
});

// ---------------------------------------------------------------------------
// Fetch sync + session re-attach
// ---------------------------------------------------------------------------

describe("syncFetchInterception", () => {
  const state = () => ({ networkRoutes: [] as NetworkRoute[], fetchEnabled: false });

  it("enables with the widened patterns", async () => {
    const { calls, send } = recorder();
    const tab = { networkRoutes: [createRoute("api/user", { abort: true })], fetchEnabled: false };

    const result = await syncFetchInterception(send, tab);

    assert.equal(result.error, undefined);
    assert.equal(tab.fetchEnabled, true);
    assert.deepEqual(calls, [
      { method: "Fetch.enable", params: { patterns: [{ urlPattern: "*api/user*", requestStage: "Request" }] } },
    ]);
  });

  it("disables once the last rule is gone, and only then", async () => {
    const { calls, send } = recorder();
    const tab = { networkRoutes: [] as NetworkRoute[], fetchEnabled: true };

    await syncFetchInterception(send, tab);
    assert.deepEqual(calls, [{ method: "Fetch.disable", params: {} }]);
    assert.equal(tab.fetchEnabled, false);

    const idle = state();
    await syncFetchInterception(send, idle);
    assert.equal(calls.length, 1, "second sync must not disable twice");
  });

  it("reports an error without flipping the flag", async () => {
    const { send } = recorder("Fetch.enable");
    const tab = { networkRoutes: [createRoute("*/a", { abort: true })], fetchEnabled: false };

    const result = await syncFetchInterception(send, tab);

    assert.match(result.error ?? "", /Fetch.enable failed/);
    assert.equal(tab.fetchEnabled, false);
  });
});

describe("CdpConnection.reapplyNetworkRoutes", () => {
  function makeConnection() {
    const tabManager = new TabStateManager();
    const conn = new CdpConnection("127.0.0.1", 9333, tabManager);
    const calls: Array<{ sessionId: string; method: string; params: Record<string, unknown> }> = [];
    // Replace the session-scoped CDP transport — reapplyNetworkRoutes must never
    // fall back to sessionCommand (which can re-enter attachAndEnable inside withRouteLock).
    (conn as unknown as { sendSessionCommand: unknown }).sendSessionCommand = async (
      sessionId: string,
      method: string,
      params: Record<string, unknown> = {},
    ) => {
      calls.push({ sessionId, method, params });
      return {};
    };
    (conn as unknown as { sessionCommand: unknown }).sessionCommand = async () => {
      throw new Error("reapplyNetworkRoutes must not call sessionCommand");
    };
    return { conn, tabManager, calls };
  }

  it("re-enables interception on the explicit session after Chrome creates a new session", async () => {
    const { conn, tabManager, calls } = makeConnection();
    const tab = tabManager.addTab("target-1");
    tab.networkRoutes = [createRoute("*/api/preview", { body: "{}" })];
    tab.fetchEnabled = true; // stale: the old session is gone

    (conn as unknown as { reapplyNetworkRoutes: (id: string, sid?: string) => Promise<void> }).reapplyNetworkRoutes(
      "target-1",
      "session-new-1",
    );
    // Queue behind the per-tab lock so the async reapply has finished.
    await withRouteLock(tab, async () => {});

    assert.deepEqual(calls, [
      {
        sessionId: "session-new-1",
        method: "Fetch.enable",
        params: { patterns: [{ urlPattern: "**/api/preview*", requestStage: "Request" }] },
      },
    ]);
    assert.equal(tab.fetchEnabled, true);
  });

  it("falls back to sessions.get(targetId) when sessionId is omitted and skips when detached", async () => {
    const { conn, tabManager, calls } = makeConnection();
    const tab = tabManager.addTab("target-detached");
    tab.networkRoutes = [createRoute("*/api/preview", { body: "{}" })];

    // No session in map -> returns early without calling sessionCommand or sendSessionCommand
    await (conn as unknown as { reapplyNetworkRoutes: (id: string) => Promise<void> }).reapplyNetworkRoutes(
      "target-detached",
    );
    assert.equal(calls.length, 0);
    assert.equal(tab.fetchEnabled, false);

    // Populating sessions map allows session-scoped reapply
    (conn as unknown as { sessions: Map<string, string> }).sessions.set("target-detached", "session-mapped");
    await (conn as unknown as { reapplyNetworkRoutes: (id: string) => Promise<void> }).reapplyNetworkRoutes(
      "target-detached",
    );
    assert.equal(calls.length, 1);
    assert.equal(calls[0].sessionId, "session-mapped");
    assert.equal(calls[0].method, "Fetch.enable");
    assert.equal(tab.fetchEnabled, true);
  });

  it("does nothing for a tab without rules", async () => {
    const { conn, tabManager, calls } = makeConnection();
    const tab = tabManager.addTab("target-2");

    await (conn as unknown as { reapplyNetworkRoutes: (id: string, sid?: string) => Promise<void> }).reapplyNetworkRoutes(
      "target-2",
      "session-2",
    );

    assert.deepEqual(calls, []);
    assert.equal(tab.fetchEnabled, false);
  });

  it("ignores an unknown target", async () => {
    const { conn, calls } = makeConnection();
    await (conn as unknown as { reapplyNetworkRoutes: (id: string, sid?: string) => Promise<void> }).reapplyNetworkRoutes(
      "nope",
      "session-nope",
    );
    assert.deepEqual(calls, []);
  });
});
