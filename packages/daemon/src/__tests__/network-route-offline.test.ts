import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  createRoute,
  matchRoute,
  normalizeResourceType,
  removeRoute,
  toFetchPatterns,
  upsertRoute,
  validateRouteHeaders,
} from "../network-routes.js";
import { dispatchRequest } from "../command-dispatch.js";
import { TabStateManager } from "../tab-state.js";
import type { CdpConnection } from "../cdp-connection.js";

function createFakeCdp() {
  const tabManager = new TabStateManager();
  const targetId = "target-net-1";
  tabManager.addTab(targetId);
  const calls: Array<{ targetId: string; method: string; params?: Record<string, unknown> }> = [];

  const cdp = {
    tabManager,
    ensurePageTarget: async () => ({ id: targetId, url: "https://example.com", title: "Example" }),
    sessionCommand: async (tid: string, method: string, params?: Record<string, unknown>) => {
      calls.push({ targetId: tid, method, params });
      return {};
    },
    browserCommand: async () => ({}),
    pageCommand: async () => ({}),
  } as unknown as CdpConnection;

  return { cdp, tabManager, targetId, calls };
}

describe("network-routes resourceType & headers", () => {
  it("normalizes CDP resourceType case-insensitively and rejects unknown values", () => {
    assert.equal(normalizeResourceType("fetch"), "Fetch");
    assert.equal(normalizeResourceType("xhr"), "XHR");
    assert.equal(normalizeResourceType("script"), "Script");
    assert.equal(normalizeResourceType("Image"), "Image");
    assert.throws(() => normalizeResourceType("bogus"), /Invalid resourceType/);
    assert.throws(() => normalizeResourceType(""), /Invalid resourceType/);
  });

  it("validates route headers and rejects empty names or CR/LF", () => {
    assert.deepEqual(validateRouteHeaders({ "X-Test": "123", "Content-Type": "text/plain" }), {
      "X-Test": "123",
      "Content-Type": "text/plain",
    });
    assert.throws(() => validateRouteHeaders({ "": "bad" }), /header name/i);
    assert.throws(() => validateRouteHeaders({ "X-Bad\r\nInject": "1" }), /Invalid header name/);
    assert.throws(() => validateRouteHeaders({ "X-Ok": "val\nInject" }), /CR\/LF/);
  });

  it("allows multiple rules on the same URL pattern when resourceType differs", () => {
    const rFetch = createRoute("*/api/*", { body: '{"a":1}', resourceType: "fetch" });
    const rXhr = createRoute("*/api/*", { abort: true, resourceType: "xhr" });
    let routes = upsertRoute([], rFetch);
    routes = upsertRoute(routes, rXhr);
    assert.equal(routes.length, 2);

    assert.equal(matchRoute(routes, "https://x.test/api/data", "Fetch")?.action, "fulfill");
    assert.equal(matchRoute(routes, "https://x.test/api/data", "XHR")?.action, "abort");
    assert.equal(matchRoute(routes, "https://x.test/api/data", "Image"), undefined);

    const patterns = toFetchPatterns(routes);
    assert.deepEqual(patterns, [
      { urlPattern: "**/api/**", resourceType: "Fetch", requestStage: "Request" },
      { urlPattern: "**/api/**", resourceType: "XHR", requestStage: "Request" },
    ]);

    // Removing only Fetch leaves XHR intact
    const remaining = removeRoute(routes, "*/api/*", "Fetch");
    assert.equal(remaining.length, 1);
    assert.equal(remaining[0].resourceType, "XHR");
  });
});

describe("network routes & offline dispatch", () => {
  it("lists active routes via network routes and toggles offline mode via Network.emulateNetworkConditions", async () => {
    const { cdp, tabManager, targetId, calls } = createFakeCdp();

    const r1 = await dispatchRequest(cdp, {
      method: "network",
      action: "route",
      url: "*/api/items",
      routeOptions: {
        body: '{"items":[]}',
        status: 201,
        headers: { "X-Mock": "yes", "Content-Type": "application/json" },
        resourceType: "fetch",
      },
    });
    assert.equal(r1.error, undefined);
    assert.equal(r1.result?.routeCount, 1);

    const listRes = await dispatchRequest(cdp, {
      method: "network",
      action: "routes",
    });
    assert.equal(listRes.error, undefined);
    assert.equal(listRes.result?.routeCount, 1);
    assert.equal(listRes.result?.networkRoutes?.length, 1);
    assert.equal(listRes.result?.networkRoutes?.[0].resourceType, "Fetch");
    assert.equal(listRes.result?.networkRoutes?.[0].headers["X-Mock"], "yes");

    const offOn = await dispatchRequest(cdp, {
      method: "network",
      action: "offline",
      offline: true,
    });
    assert.equal(offOn.error, undefined);
    assert.equal(offOn.result?.offline, true);
    assert.equal(tabManager.getTab(targetId)?.offline, true);

    const emulateCall = calls.find((c) => c.method === "Network.emulateNetworkConditions");
    assert.ok(emulateCall);
    assert.equal(emulateCall.params?.offline, true);

    // Turning offline off keeps active network routes intact
    const offOff = await dispatchRequest(cdp, {
      method: "network",
      action: "offline",
      offline: false,
    });
    assert.equal(offOff.error, undefined);
    assert.equal(offOff.result?.offline, false);
    assert.equal(tabManager.getTab(targetId)?.networkRoutes.length, 1);

    // Invalid offline type fails cleanly
    const badOff = await dispatchRequest(cdp, {
      method: "network",
      action: "offline",
      offline: "yes" as unknown as boolean,
    });
    assert.match(badOff.error?.message ?? "", /Invalid offline/);
  });
});
