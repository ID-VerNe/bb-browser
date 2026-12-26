/**
 * #156 — `network` command parameter validation.
 *
 * Invalid query parameters must produce a structured `fail()` response
 * (`{ error: { message } }`, no `result`) and never reach TabState, where
 * `method.toUpperCase()` used to throw a native TypeError or bad values were
 * silently echoed back as the cursor.
 */

import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import type { Request } from "@bb-browser/shared";
import { TabStateManager, type TabState } from "../tab-state.js";
import { dispatchRequest } from "../command-dispatch.js";
import { CdpConnection } from "../cdp-connection.js";

type RecordedCall = { method: string; params: any };

function createMockCdp(tabManager: TabStateManager, recordedCalls: RecordedCall[]): CdpConnection {
  return {
    tabManager,
    ensurePageTarget: async () => ({
      id: "target-1234",
      type: "page",
      title: "Test",
      url: "http://example.com",
    }),
    sessionCommand: async <T = unknown>(
      _targetId: string,
      method: string,
      params: any = {},
    ): Promise<T> => {
      recordedCalls.push({ method, params });
      return {} as T;
    },
    browserCommand: async <T = unknown>(): Promise<T> => ({} as T),
  } as unknown as CdpConnection;
}

let tabManager: TabStateManager;
let tab: TabState;
let calls: RecordedCall[];
let cdp: CdpConnection;

beforeEach(() => {
  tabManager = new TabStateManager();
  tab = tabManager.addTab("target-1234");
  calls = [];
  cdp = createMockCdp(tabManager, calls);
});

function networkRequest(overrides: Record<string, unknown> = {}): Request {
  return { method: "network", tabId: "target-1234", ...overrides } as Request;
}

function addRequest(id: string, url: string, method: string, status?: number): void {
  tab.addNetworkRequest(id, { url, method, type: "xhr", timestamp: 1 });
  if (status !== undefined) tab.updateNetworkResponse(id, { status, statusText: "" });
  tab.finishNetworkRequest(id);
}

describe("network valid input", () => {
  it("defaults to the requests subcommand", async () => {
    addRequest("req-1", "https://example.com/api/a", "GET", 200);

    const res = await dispatchRequest(cdp, networkRequest());

    assert.equal(res.error, undefined);
    assert.equal(res.result?.networkRequests?.length, 1);
    assert.equal(res.result?.tab, tab.shortId);
  });

  it("accepts valid query parameters on requests", async () => {
    addRequest("req-1", "https://example.com/api/a", "GET", 200);
    addRequest("req-2", "https://example.com/api/b", "POST", 404);

    const filtered = await dispatchRequest(
      cdp,
      networkRequest({
        action: "requests",
        filter: "api/a",
        since: 0,
        httpMethod: "get",
        status: "200",
        limit: 5,
      }),
    );
    assert.equal(filtered.error, undefined);
    assert.deepEqual(
      filtered.result?.networkRequests?.map((r) => r.requestId),
      ["req-1"],
    );

    const sinceAction = await dispatchRequest(
      cdp,
      networkRequest({ action: "requests", since: "last_action", limit: 500 }),
    );
    assert.equal(sinceAction.error, undefined);

    const byStatus = await dispatchRequest(
      cdp,
      networkRequest({ action: "requests", status: "4xx" }),
    );
    assert.equal(byStatus.error, undefined);
    assert.deepEqual(
      byStatus.result?.networkRequests?.map((r) => r.requestId),
      ["req-2"],
    );
  });

  it("supports route, unroute, and clear subcommands", async () => {
    const route = await dispatchRequest(
      cdp,
      networkRequest({ action: "route", url: "*/api/*", routeOptions: { abort: true } }),
    );
    assert.equal(route.error, undefined);
    assert.equal(route.result?.routeCount, 1);

    const unroute = await dispatchRequest(
      cdp,
      networkRequest({ action: "unroute", url: "*/api/*" }),
    );
    assert.equal(unroute.error, undefined);
    assert.equal(unroute.result?.routeCount, 0);

    addRequest("req-1", "https://example.com/api/a", "GET", 200);
    const clear = await dispatchRequest(cdp, networkRequest({ action: "clear" }));
    assert.equal(clear.error, undefined);
    assert.equal(tab.networkRequests.size, 0);
  });

  it("accepts a limit above ring capacity and clamps it before querying TabState", async () => {
    const seenLimits: Array<number | undefined> = [];
    const original = tab.getNetworkRequests.bind(tab);
    tab.getNetworkRequests = (options) => {
      seenLimits.push(options?.limit);
      return original(options);
    };
    addRequest("req-1", "https://example.com/api/a", "GET", 200);
    addRequest("req-2", "https://example.com/api/b", "GET", 200);
    addRequest("req-3", "https://example.com/api/c", "GET", 200);

    const res = await dispatchRequest(cdp, networkRequest({ action: "requests", limit: 100_000 }));

    assert.equal(res.error, undefined);
    assert.equal(tab.networkRequests.capacity, 500);
    assert.deepEqual(seenLimits, [500]);
    assert.equal(res.result?.networkRequests?.length, 3);
  });

  it("clones network request items when withBody is true without mutating TabState", async () => {
    addRequest("req-ok", "https://example.com/api/ok", "GET", 200);
    addRequest("req-err", "https://example.com/api/err", "GET", 200);
    tab.addNetworkRequest("req-fail", {
      url: "https://example.com/api/fail",
      method: "GET",
      type: "xhr",
      timestamp: 1,
    });
    tab.updateNetworkFailure("req-fail", "net::ERR_FAILED");

    const bodyCalls: string[] = [];
    const bodyCdp = {
      tabManager,
      ensurePageTarget: async () => ({
        id: "target-1234",
        type: "page",
        title: "Test",
        url: "http://example.com",
      }),
      sessionCommand: async <T = unknown>(
        _targetId: string,
        method: string,
        params: any = {},
      ): Promise<T> => {
        if (method === "Network.getResponseBody") {
          bodyCalls.push(params.requestId);
          if (params.requestId === "req-ok") {
            return { body: "{\"ok\":true}", base64Encoded: false } as T;
          }
          if (params.requestId === "req-err") {
            throw new Error("No resource with given identifier found");
          }
        }
        return {} as T;
      },
      browserCommand: async <T = unknown>(): Promise<T> => ({} as T),
    } as unknown as CdpConnection;

    const withBodyRes = await dispatchRequest(
      bodyCdp,
      networkRequest({ action: "requests", withBody: true }),
    );
    assert.equal(withBodyRes.error, undefined);
    assert.deepEqual(bodyCalls, ["req-ok", "req-err"], "failed requests must skip Network.getResponseBody");

    const returned = withBodyRes.result?.networkRequests ?? [];
    const okItem = returned.find((r) => r.requestId === "req-ok");
    const errItem = returned.find((r) => r.requestId === "req-err");
    const failItem = returned.find((r) => r.requestId === "req-fail");
    assert.equal(okItem?.responseBody, "{\"ok\":true}");
    assert.equal(okItem?.responseBodyBase64, false);
    assert.equal(errItem?.bodyError, "No resource with given identifier found");
    assert.equal(failItem?.responseBody, undefined);
    assert.equal(failItem?.bodyError, undefined);

    // Live TabState ring buffer entries must remain unmutated.
    for (const stored of tab.networkRequests.toArray()) {
      assert.equal(stored.responseBody, undefined, `TabState entry ${stored.requestId} must not retain responseBody`);
      assert.equal(stored.responseBodyBase64, undefined, `TabState entry ${stored.requestId} must not retain responseBodyBase64`);
      assert.equal(stored.bodyError, undefined, `TabState entry ${stored.requestId} must not retain bodyError`);
    }

    // Subsequent non-body query and limit: 1 poll must omit body fields.
    const nonBodyRes = await dispatchRequest(
      bodyCdp,
      networkRequest({ action: "requests", withBody: false }),
    );
    assert.equal(nonBodyRes.error, undefined);
    for (const item of nonBodyRes.result?.networkRequests ?? []) {
      assert.equal(item.responseBody, undefined);
      assert.equal(item.responseBodyBase64, undefined);
      assert.equal(item.bodyError, undefined);
    }

    const pollRes = await dispatchRequest(
      bodyCdp,
      networkRequest({ action: "requests", limit: 1 }),
    );
    assert.equal(pollRes.error, undefined);
    assert.equal(pollRes.result?.networkRequests?.length, 1);
    assert.equal(pollRes.result?.networkRequests?.[0]?.responseBody, undefined);
    assert.equal(pollRes.result?.networkRequests?.[0]?.bodyError, undefined);
  });
});

describe("network invalid input (#156)", () => {
  const invalidCases: Array<[label: string, overrides: Record<string, unknown>, pattern: RegExp]> = [
    ["httpMethod array", { httpMethod: [] }, /Invalid httpMethod: expected a string, got \[\]/],
    ["httpMethod number", { httpMethod: 123 }, /Invalid httpMethod: expected a string, got 123/],
    ["httpMethod empty string", { httpMethod: "" }, /Invalid httpMethod: expected a non-empty string/],
    ["httpMethod whitespace", { httpMethod: "   " }, /Invalid httpMethod: expected a non-empty string/],
    ["since object", { since: {} }, /Invalid since: expected a finite number or "last_action", got \{\}/],
    ["since numeric string", { since: "not-a-number" }, /Invalid since: expected a finite number/],
    ["since NaN", { since: Number.NaN }, /Invalid since: expected a finite number or "last_action", got NaN/],
    ["since Infinity", { since: Number.POSITIVE_INFINITY }, /Invalid since: expected a finite number or "last_action", got Infinity/],
    ["filter object", { filter: {} }, /Invalid filter: expected a string, got \{\}/],
    ["filter number", { filter: 5 }, /Invalid filter: expected a string, got 5/],
    ["status number", { status: 404 }, /Invalid status: expected a string, got 404/],
    ["limit negative", { limit: -5 }, /Invalid limit: expected a positive integer, got -5/],
    ["limit zero", { limit: 0 }, /Invalid limit: expected a positive integer, got 0/],
    ["limit string", { limit: "abc" }, /Invalid limit: expected a positive integer, got "abc"/],
    ["limit fraction", { limit: 1.5 }, /Invalid limit: expected a positive integer, got 1\.5/],
    ["limit NaN", { limit: Number.NaN }, /Invalid limit: expected a positive integer, got NaN/],
    ["limit Infinity", { limit: Number.POSITIVE_INFINITY }, /Invalid limit: expected a positive integer, got Infinity/],
    ["unknown action", { action: "weird" }, /Unknown network subcommand: weird/],
    ["non-string action", { action: 123 }, /Invalid network subcommand: expected a non-empty string, got 123/],
    ["empty action", { action: "" }, /Invalid network subcommand: expected a non-empty string, got ""/],
  ];

  for (const [label, overrides, pattern] of invalidCases) {
    it(`rejects ${label} with a structured error and no TypeError`, async () => {
      let queried = 0;
      const original = tab.getNetworkRequests.bind(tab);
      tab.getNetworkRequests = (options) => {
        queried++;
        return original(options);
      };

      const res = await dispatchRequest(cdp, networkRequest({ action: "requests", ...overrides }));

      assert.ok(res.error, `expected an error for ${label}`);
      assert.match(res.error.message, pattern);
      assert.equal(res.result, undefined);
      assert.deepEqual(Object.keys(res), ["error"]);
      assert.deepEqual(Object.keys(res.error), ["message"]);
      assert.equal(queried, 0, "invalid input must not reach TabState");
      assert.equal(calls.length, 0, "invalid input must not issue CDP calls");
    });
  }

  it("validates common query parameters even on non-requests subcommands", async () => {
    const res = await dispatchRequest(
      cdp,
      networkRequest({ action: "route", url: "*/a", routeOptions: { abort: true }, limit: -5 }),
    );

    assert.match(res.error?.message ?? "", /Invalid limit: expected a positive integer, got -5/);
    assert.equal(res.result, undefined);
    assert.equal(tab.networkRoutes.length, 0);
    assert.equal(calls.length, 0);
  });

  it("rejects an unknown deprecated networkCommand", async () => {
    const res = await dispatchRequest(cdp, {
      method: "network",
      tabId: "target-1234",
      networkCommand: "bogus",
    } as Request);

    assert.match(res.error?.message ?? "", /Unknown network subcommand: bogus/);
    assert.equal(res.result, undefined);
  });

  it("rejects a deprecated networkCommand array instead of defaulting", async () => {
    const res = await dispatchRequest(
      cdp,
      networkRequest({ action: undefined, networkCommand: [] }),
    );

    assert.match(
      res.error?.message ?? "",
      /Invalid network subcommand: expected a non-empty string, got \[\]/,
    );
    assert.equal(res.result, undefined);
  });
});
