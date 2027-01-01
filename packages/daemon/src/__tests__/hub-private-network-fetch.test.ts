import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { Request } from "@bb-browser/shared";
import {
  createRoute,
  respondToPausedRequest,
  syncFetchInterception,
  toFetchPatterns,
  type InterceptionState,
} from "../network-routes.js";
import { createCachedAddressResolver } from "../security.js";
import { CdpConnection } from "../cdp-connection.js";
import { TabStateManager } from "../tab-state.js";
import { dispatchRequest } from "../command-dispatch.js";

describe("Hub private-network CDP Fetch enforcement", () => {
  it("enables wildcard Fetch interception when blockPrivateNetwork is true and stays lazy when false", async () => {
    assert.deepEqual(toFetchPatterns([], undefined, { blockPrivateNetwork: true }), [
      { urlPattern: "*", requestStage: "Request" },
    ]);
    assert.deepEqual(toFetchPatterns([], undefined, { blockPrivateNetwork: false }), []);
    assert.deepEqual(toFetchPatterns([], undefined), []);

    const sent: Array<{ method: string; params: Record<string, unknown> }> = [];
    const send = async (method: string, params: Record<string, unknown>) => {
      sent.push({ method, params });
    };
    const tab: InterceptionState = { networkRoutes: [], fetchEnabled: false };

    await syncFetchInterception(send, tab, undefined, { blockPrivateNetwork: true });
    assert.equal(tab.fetchEnabled, true);
    assert.deepEqual(sent, [
      { method: "Fetch.enable", params: { patterns: [{ urlPattern: "*", requestStage: "Request" }] } },
    ]);

    // Unrouting when blockPrivateNetwork is true must keep Fetch enabled.
    sent.length = 0;
    await syncFetchInterception(send, tab, undefined, { blockPrivateNetwork: true });
    assert.equal(tab.fetchEnabled, true);
    assert.equal(sent[0]?.method, "Fetch.enable");
  });

  it("aborts loopback, metadata, RFC1918, file:, and DNS-private paused requests before user routes", async () => {
    const blockedUrls = [
      "http://127.0.0.1:9222/json/list",
      "http://169.254.169.254/latest/meta-data/",
      "http://10.0.0.1/admin",
      "file:///etc/passwd",
      "http://internal.corp.example/secret",
    ];

    // Even a matching fulfill route must not override private-network blocking.
    const routes = [createRoute("*", { body: '{"ok":true}', status: 200 })];
    const resolveAddresses = async (host: string) =>
      host === "internal.corp.example" ? ["10.0.0.5"] : ["93.184.216.34"];

    for (const url of blockedUrls) {
      const sent: Array<{ method: string; params: Record<string, unknown> }> = [];
      const action = await respondToPausedRequest(
        async (method, params) => {
          sent.push({ method, params });
        },
        routes,
        "req-1",
        url,
        "GET",
        "Document",
        undefined,
        { blockPrivateNetwork: true, resolveAddresses },
      );
      assert.equal(action, "abort", `expected abort for ${url}`);
      assert.deepEqual(sent, [
        { method: "Fetch.failRequest", params: { requestId: "req-1", errorReason: "BlockedByClient" } },
      ]);
    }
  });

  it("allows public URLs and data: URLs when blockPrivateNetwork is true", async () => {
    const sent: Array<{ method: string; params: Record<string, unknown> }> = [];
    const resolveAddresses = async () => ["93.184.216.34"];

    const actionPublic = await respondToPausedRequest(
      async (method, params) => {
        sent.push({ method, params });
      },
      [],
      "req-pub",
      "https://example.com/api",
      "GET",
      "Fetch",
      undefined,
      { blockPrivateNetwork: true, resolveAddresses },
    );
    assert.equal(actionPublic, "continue");
    assert.deepEqual(sent[0], { method: "Fetch.continueRequest", params: { requestId: "req-pub" } });

    sent.length = 0;
    const actionData = await respondToPausedRequest(
      async (method, params) => {
        sent.push({ method, params });
      },
      [],
      "req-data",
      "data:text/plain,hello",
      "GET",
      "Other",
      undefined,
      { blockPrivateNetwork: true, resolveAddresses },
    );
    assert.equal(actionData, "continue");
    assert.deepEqual(sent[0], { method: "Fetch.continueRequest", params: { requestId: "req-data" } });
  });

  it("fails closed with BlockedByClient if private-network evaluation throws unexpectedly", async () => {
    const sent: Array<{ method: string; params: Record<string, unknown> }> = [];
    const action = await respondToPausedRequest(
      async (method, params) => {
        sent.push({ method, params });
      },
      [],
      "req-err",
      "https://example.com/test",
      "GET",
      "Fetch",
      undefined,
      {
        blockPrivateNetwork: true,
        resolveAddresses: () => {
          throw new Error("sync resolver crash");
        },
      },
    );
    assert.equal(action, "abort");
    assert.deepEqual(sent, [
      { method: "Fetch.failRequest", params: { requestId: "req-err", errorReason: "BlockedByClient" } },
    ]);
  });

  it("caches DNS lookups for the configured TTL in createCachedAddressResolver", async () => {
    let calls = 0;
    const cached = createCachedAddressResolver(async () => {
      calls += 1;
      return ["93.184.216.34"];
    }, 50);

    assert.deepEqual(await cached("example.com"), ["93.184.216.34"]);
    assert.deepEqual(await cached("EXAMPLE.COM"), ["93.184.216.34"]);
    assert.equal(calls, 1, "second lookup within TTL should hit cache");

    await new Promise((r) => setTimeout(r, 70));
    assert.deepEqual(await cached("example.com"), ["93.184.216.34"]);
    assert.equal(calls, 2, "lookup after TTL expiry should re-resolve");
  });

  it("enables Fetch on OOPIF child sessions and blocks private OOPIF requests when blockPrivateNetwork is true", async () => {
    const tabManager = new TabStateManager();
    tabManager.addTab("main-target");

    const cdp = new CdpConnection("127.0.0.1", 9222, tabManager, undefined, {
      blockPrivateNetwork: true,
      resolveAddresses: async (host) =>
        host === "lan.internal" ? ["192.168.1.10"] : ["93.184.216.34"],
    });

    const sent: Array<{ sessionId: string; method: string; params: Record<string, unknown> }> = [];
    const internals = cdp as unknown as {
      attachedTargets: Map<string, string>;
      childSessions: Map<string, unknown>;
      sendSessionCommand: (sessionId: string, method: string, params: Record<string, unknown>) => Promise<unknown>;
      handleChildSessionAttached: (sessionId: string, targetInfo: Record<string, unknown>, parentSessionId?: string) => void;
      handleChildSessionEvent: (child: unknown, event: Record<string, unknown>) => Promise<void>;
    };

    internals.attachedTargets.set("main-session", "main-target");
    internals.sendSessionCommand = async (sessionId, method, params) => {
      sent.push({ sessionId, method, params });
      return {};
    };

    internals.handleChildSessionAttached(
      "oopif-session-1",
      { targetId: "oopif-target-1", url: "https://frame.example.com", title: "Child" },
      "main-session",
    );

    const fetchEnable = sent.find(
      (c) => c.sessionId === "oopif-session-1" && c.method === "Fetch.enable",
    );
    assert.ok(fetchEnable, "OOPIF child session must call Fetch.enable when blockPrivateNetwork is true");
    assert.deepEqual(fetchEnable.params, {
      patterns: [{ urlPattern: "*", requestStage: "Request" }],
    });

    sent.length = 0;
    const child = internals.childSessions.get("oopif-session-1");
    assert.ok(child);

    await internals.handleChildSessionEvent(child, {
      method: "Fetch.requestPaused",
      params: {
        requestId: "oopif-req-private",
        request: { url: "http://10.0.0.1/admin", method: "GET" },
        resourceType: "XHR",
      },
    });
    assert.deepEqual(sent, [
      {
        sessionId: "oopif-session-1",
        method: "Fetch.failRequest",
        params: { requestId: "oopif-req-private", errorReason: "BlockedByClient" },
      },
    ]);

    sent.length = 0;
    await internals.handleChildSessionEvent(child, {
      method: "Fetch.requestPaused",
      params: {
        requestId: "oopif-req-public",
        request: { url: "https://example.com/ok", method: "GET" },
        resourceType: "Fetch",
      },
    });
    assert.deepEqual(sent, [
      {
        sessionId: "oopif-session-1",
        method: "Fetch.continueRequest",
        params: { requestId: "oopif-req-public" },
      },
    ]);
  });

  it("skips OOPIF Fetch.enable when blockPrivateNetwork is false and allowedDomains is empty", () => {
    const tabManager = new TabStateManager();
    tabManager.addTab("main-target");
    const cdp = new CdpConnection("127.0.0.1", 9222, tabManager, undefined, {
      blockPrivateNetwork: false,
    });

    const sent: Array<{ sessionId: string; method: string }> = [];
    const internals = cdp as unknown as {
      attachedTargets: Map<string, string>;
      sendSessionCommand: (sessionId: string, method: string) => Promise<unknown>;
      handleChildSessionAttached: (sessionId: string, targetInfo: Record<string, unknown>, parentSessionId?: string) => void;
    };
    internals.attachedTargets.set("main-session", "main-target");
    internals.sendSessionCommand = async (sessionId, method) => {
      sent.push({ sessionId, method });
      return {};
    };

    internals.handleChildSessionAttached(
      "oopif-session-lazy",
      { targetId: "oopif-target-lazy", url: "https://frame.example.com", title: "Child" },
      "main-session",
    );

    assert.equal(
      sent.some((c) => c.method === "Fetch.enable"),
      false,
      "OOPIF session must not enable Fetch when blockPrivateNetwork is false",
    );
  });
});

describe("Remote history and observation private-network guards", () => {
  function createMockCdpForHistory(options: {
    currentUrl: string;
    historyEntries: Array<{ id: number; url: string }>;
    currentIndex: number;
  }) {
    const tabManager = new TabStateManager();
    const tab = tabManager.addTab("target-1");
    const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
    const cdp = {
      tabManager,
      allowedDomains: [],
      blockPrivateNetwork: true,
      ensurePageTarget: async () => ({
        id: "target-1",
        type: "page",
        title: "Test",
        url: options.currentUrl,
      }),
      sessionCommand: async (_targetId: string, method: string, params: Record<string, unknown> = {}) => {
        calls.push({ method, params });
        if (method === "Page.getNavigationHistory") {
          return {
            currentIndex: options.currentIndex,
            entries: options.historyEntries,
          };
        }
        return {};
      },
      evaluate: async (_targetId: string, expression: string) => {
        calls.push({ method: "Runtime.evaluate", params: { expression } });
        return "";
      },
    } as unknown as CdpConnection;
    return { cdp, tab, calls };
  }

  it("blocks remote back and forward when destination history entry is a private host", async () => {
    const { cdp, tab, calls } = createMockCdpForHistory({
      currentUrl: "https://example.com/public",
      currentIndex: 1,
      historyEntries: [
        { id: 1, url: "http://127.0.0.1:9222/json/list" },
        { id: 2, url: "https://example.com/public" },
        { id: 3, url: "http://169.254.169.254/latest/meta-data/" },
      ],
    });

    const backRes = await dispatchRequest(
      cdp,
      { method: "back", tabId: tab.shortId } as Request,
      { source: "hub", resolveAddresses: async () => ["93.184.216.34"] },
    );
    assert.ok(backRes.error);
    assert.match(backRes.error.message, /Host not allowed for remote callers/);
    assert.equal(calls.some((c) => c.method === "Runtime.evaluate"), false);

    const forwardRes = await dispatchRequest(
      cdp,
      { method: "forward", tabId: tab.shortId } as Request,
      { source: "hub", resolveAddresses: async () => ["93.184.216.34"] },
    );
    assert.ok(forwardRes.error);
    assert.match(forwardRes.error.message, /Host not allowed for remote callers/);
    assert.equal(calls.some((c) => c.method === "Runtime.evaluate"), false);
  });

  it("blocks remote reload, snap, get, and screenshot when current page URL is private", async () => {
    const { cdp, tab, calls } = createMockCdpForHistory({
      currentUrl: "http://10.0.0.1/admin",
      currentIndex: 0,
      historyEntries: [{ id: 1, url: "http://10.0.0.1/admin" }],
    });

    const requests: Request[] = [
      { method: "reload", tabId: tab.shortId } as Request,
      { method: "snap", tabId: tab.shortId } as Request,
      { method: "get", tabId: tab.shortId, attribute: "url" } as Request,
      { method: "screenshot", tabId: tab.shortId } as Request,
    ];

    for (const req of requests) {
      calls.length = 0;
      const res = await dispatchRequest(cdp, req, {
        source: "hub",
        resolveAddresses: async () => ["93.184.216.34"],
      });
      assert.ok(res.error, `expected error for remote ${req.method}`);
      assert.match(res.error.message, /Host not allowed for remote callers/);
      assert.equal(calls.length, 0, `blocked remote ${req.method} must not execute CDP commands`);
    }
  });

  it("blocks all 14 previously unguarded remote tab handlers on private and disallowed-domain tabs with zero CDP calls", async () => {
    const scenarios = [
      {
        label: "private loopback tab",
        currentUrl: "http://127.0.0.1:8080/admin",
        allowedDomains: undefined as string[] | undefined,
        errorPattern: /Host not allowed for remote callers/,
      },
      {
        label: "disallowed-domain tab",
        currentUrl: "https://internal.other.example/secret",
        allowedDomains: ["example.com"],
        errorPattern: /blocked by --allowed-domains/,
      },
    ];

    for (const scenario of scenarios) {
      const { cdp, tab, calls } = createMockCdpForHistory({
        currentUrl: scenario.currentUrl,
        currentIndex: 0,
        historyEntries: [{ id: 1, url: scenario.currentUrl }],
      });
      // Also track pageCommand / browserCommand calls to guarantee zero CDP side effects.
      (cdp as any).pageCommand = async (_targetId: string, method: string, params: Record<string, unknown> = {}) => {
        calls.push({ method, params });
        return {};
      };
      (cdp as any).browserCommand = async (method: string, params: Record<string, unknown> = {}) => {
        calls.push({ method, params });
        return {};
      };

      const requests: Array<{ name: string; req: Request }> = [
        { name: "find (read-only)", req: { method: "find", tabId: tab.shortId, findKind: "css", findQuery: "h1" } as Request },
        { name: "find (delegated click)", req: { method: "find", tabId: tab.shortId, findKind: "css", findQuery: "#act", findAction: "click" } as Request },
        { name: "frame_list", req: { method: "frame_list", tabId: tab.shortId } as Request },
        { name: "frame", req: { method: "frame", tabId: tab.shortId, selector: "iframe" } as Request },
        { name: "dialog", req: { method: "dialog", tabId: tab.shortId, dialogResponse: "status" } as Request },
        { name: "tab_select", req: { method: "tab_select", tabId: tab.shortId } as Request },
        { name: "click", req: { method: "click", tabId: tab.shortId, ref: "0" } as Request },
        { name: "hover", req: { method: "hover", tabId: tab.shortId, ref: "0" } as Request },
        { name: "fill", req: { method: "fill", tabId: tab.shortId, ref: "0", text: "abc" } as Request },
        { name: "type", req: { method: "type", tabId: tab.shortId, text: "abc" } as Request },
        { name: "check", req: { method: "check", tabId: tab.shortId, ref: "0" } as Request },
        { name: "uncheck", req: { method: "uncheck", tabId: tab.shortId, ref: "0" } as Request },
        { name: "select", req: { method: "select", tabId: tab.shortId, ref: "0", value: "v1" } as Request },
        { name: "press", req: { method: "press", tabId: tab.shortId, key: "Enter" } as Request },
        { name: "scroll", req: { method: "scroll", tabId: tab.shortId, direction: "down", pixels: 100 } as Request },
      ];

      for (const { name, req } of requests) {
        calls.length = 0;
        const res = await dispatchRequest(cdp, req, {
          source: "hub",
          resolveAddresses: async () => ["93.184.216.34"],
          ...(scenario.allowedDomains ? { allowedDomains: scenario.allowedDomains } : {}),
        });
        assert.ok(res.error, `expected error for remote ${name} on ${scenario.label}`);
        assert.match(res.error.message, scenario.errorPattern, `unexpected error for ${name} on ${scenario.label}`);
        assert.equal(calls.length, 0, `blocked remote ${name} on ${scenario.label} must execute zero CDP commands`);
      }
    }
  });

  it("blocks remote frame switch when resolved iframe URL is private or disallowed", async () => {
    const tabManager = new TabStateManager();
    const tab = tabManager.addTab("target-frame-guard");
    tab.lastUrl = "https://example.com/outer";
    const cdp = {
      tabManager,
      ensurePageTarget: async () => ({
        id: "target-frame-guard",
        type: "page",
        title: "Outer",
        url: "https://example.com/outer",
      }),
      sessionCommand: async (_targetId: string, method: string) => {
        if (method === "Page.getFrameTree") {
          return {
            frameTree: {
              frame: { id: "main-frame", url: "https://example.com/outer", name: "" },
              childFrames: [
                {
                  frame: { id: "private-frame", url: "http://127.0.0.1:9222/secret", name: "priv" },
                },
                {
                  frame: { id: "disallowed-frame", url: "https://evil.other/embed", name: "evil" },
                },
              ],
            },
          };
        }
        return {};
      },
      getFrameExecutionContextId: () => 42,
    } as unknown as CdpConnection;

    const privRes = await dispatchRequest(
      cdp,
      { method: "frame", tabId: tab.shortId, selector: "priv" } as Request,
      { source: "hub", resolveAddresses: async () => ["93.184.216.34"] },
    );
    assert.ok(privRes.error);
    assert.match(privRes.error.message, /Host not allowed for remote callers/);
    assert.equal(tab.activeFrameId, null, "activeFrameId must not change when iframe URL is private");

    const disallowedRes = await dispatchRequest(
      cdp,
      { method: "frame", tabId: tab.shortId, selector: "evil" } as Request,
      { source: "hub", allowedDomains: ["example.com"], resolveAddresses: async () => ["93.184.216.34"] },
    );
    assert.ok(disallowedRes.error);
    assert.match(disallowedRes.error.message, /blocked by --allowed-domains/);
    assert.equal(tab.activeFrameId, null, "activeFrameId must not change when iframe URL is disallowed");
  });

  it("filters private and disallowed tabs from tab_list for hub callers while preserving CLI behavior", async () => {
    const tabManager = new TabStateManager();
    const pubTab = tabManager.addTab("target-pub");
    tabManager.addTab("target-priv");
    tabManager.addTab("target-other");
    const allTargets = [
      { id: "target-pub", type: "page", title: "Public", url: "https://example.com/" },
      { id: "target-priv", type: "page", title: "Admin", url: "http://127.0.0.1:8080/admin" },
      { id: "target-other", type: "page", title: "Other", url: "https://other.example/page" },
    ];
    const cdp = {
      tabManager,
      currentTargetId: "target-pub",
      getTargets: async () => allTargets,
    } as unknown as CdpConnection;

    const hubRes = await dispatchRequest(
      cdp,
      { method: "tab_list" } as Request,
      { source: "hub", allowedDomains: ["example.com"], resolveAddresses: async () => ["93.184.216.34"] },
    );
    assert.equal(hubRes.error, undefined);
    const hubTabs = (hubRes.result as any).tabs as Array<{ tab: string; url: string; index: number }>;
    assert.equal(hubTabs.length, 1);
    assert.equal(hubTabs[0].tab, pubTab.shortId);
    assert.equal(hubTabs[0].url, "https://example.com/");
    assert.equal(hubTabs[0].index, 0);

    const cliRes = await dispatchRequest(
      cdp,
      { method: "tab_list" } as Request,
      { source: "cli" },
    );
    assert.equal(cliRes.error, undefined);
    assert.equal(((cliRes.result as any).tabs as unknown[]).length, 3);
  });

  it("keeps open, goto, and close exempt from current-tab guard and honors BB_ALLOW_PRIVATE_NETWORK_REMOTE=1", async () => {
    const { cdp, tab, calls } = createMockCdpForHistory({
      currentUrl: "http://127.0.0.1:8080/admin",
      currentIndex: 0,
      historyEntries: [{ id: 1, url: "http://127.0.0.1:8080/admin" }],
    });
    (cdp as any).pageCommand = async (_targetId: string, method: string, params: Record<string, unknown> = {}) => {
      calls.push({ method, params });
      return {};
    };
    (cdp as any).browserCommand = async (method: string, params: Record<string, unknown> = {}) => {
      calls.push({ method, params });
      return {};
    };

    const openRes = await dispatchRequest(
      cdp,
      { method: "open", tabId: tab.shortId, url: "https://example.com/" } as Request,
      { source: "hub", resolveAddresses: async () => ["93.184.216.34"] },
    );
    assert.equal(openRes.error, undefined);
    assert.ok(calls.some((c) => c.method === "Page.navigate" && c.params.url === "https://example.com/"));

    calls.length = 0;
    const closeRes = await dispatchRequest(
      cdp,
      { method: "close", tabId: tab.shortId } as Request,
      { source: "hub", resolveAddresses: async () => ["93.184.216.34"] },
    );
    assert.equal(closeRes.error, undefined);
    assert.ok(calls.some((c) => c.method === "Target.closeTarget"));

    const prevAllow = process.env.BB_ALLOW_PRIVATE_NETWORK_REMOTE;
    process.env.BB_ALLOW_PRIVATE_NETWORK_REMOTE = "1";
    try {
      const dialogRes = await dispatchRequest(
        cdp,
        { method: "dialog", tabId: tab.shortId, dialogResponse: "status" } as Request,
        { source: "hub" },
      );
      assert.equal(dialogRes.error, undefined);
    } finally {
      if (prevAllow === undefined) delete process.env.BB_ALLOW_PRIVATE_NETWORK_REMOTE;
      else process.env.BB_ALLOW_PRIVATE_NETWORK_REMOTE = prevAllow;
    }
  });
});
