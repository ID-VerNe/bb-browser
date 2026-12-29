import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { TraceEntry } from "@bb-browser/shared";
import {
  MAX_TRACE_TIMELINE_ENTRIES,
  TabState,
  TabStateManager,
} from "../tab-state.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeManager(): TabStateManager {
  return new TabStateManager();
}

function makeTab(manager: TabStateManager, targetId = "ABCDEFGH1234"): TabState {
  return manager.addTab(targetId);
}

function addNetworkRequest(
  tab: TabState,
  overrides: Partial<{ requestId: string; url: string; method: string; type: string; status: number }> = {},
): string {
  const reqId = overrides.requestId ?? `req-${Math.random().toString(36).slice(2, 8)}`;
  tab.addNetworkRequest(reqId, {
    url: overrides.url ?? "https://example.com/api",
    method: overrides.method ?? "GET",
    type: overrides.type ?? "XHR",
    timestamp: Date.now(),
    status: overrides.status,
  });
  return reqId;
}

// ---------------------------------------------------------------------------
// TabStateManager
// ---------------------------------------------------------------------------

describe("TabStateManager", () => {
  describe("addTab short ID generation", () => {
    it("generates 4-char short ID from last 4 chars of targetId", () => {
      const mgr = makeManager();
      const tab = mgr.addTab("ABCDEFGH1234");
      assert.equal(tab.shortId, "1234");
    });

    it("lowercases the short ID", () => {
      const mgr = makeManager();
      const tab = mgr.addTab("ABCDEFGHWXYZ");
      assert.equal(tab.shortId, "wxyz");
    });

    it("extends to 5+ chars on collision", () => {
      const mgr = makeManager();
      const tab1 = mgr.addTab("AAAA_ABCD");
      const tab2 = mgr.addTab("BBBB_ABCD");
      assert.equal(tab1.shortId, "abcd");
      // tab2 must have a longer shortId since "abcd" is taken
      assert.ok(tab2.shortId.length >= 5, `expected >= 5 chars, got "${tab2.shortId}" (${tab2.shortId.length})`);
      assert.notEqual(tab1.shortId, tab2.shortId);
    });
  });

  describe("removeTab", () => {
    it("releases short ID for reuse", () => {
      const mgr = makeManager();
      const tab1 = mgr.addTab("AAAA_ABCD");
      const shortId1 = tab1.shortId;
      mgr.removeTab("AAAA_ABCD");

      const tab2 = mgr.addTab("BBBB_ABCD");
      // After removal, "abcd" should be available again
      assert.equal(tab2.shortId, shortId1);
    });
  });

  describe("resolveShortId", () => {
    it("maps short ID back to full targetId", () => {
      const mgr = makeManager();
      mgr.addTab("TARGET_XY99");
      assert.equal(mgr.resolveShortId("xy99"), "TARGET_XY99");
    });

    it("returns undefined for unknown short ID", () => {
      const mgr = makeManager();
      assert.equal(mgr.resolveShortId("nope"), undefined);
    });
  });

  describe("nextSeq", () => {
    it("is monotonically increasing", () => {
      const mgr = makeManager();
      const a = mgr.nextSeq();
      const b = mgr.nextSeq();
      const c = mgr.nextSeq();
      assert.ok(a < b);
      assert.ok(b < c);
    });
  });

  describe("addTab idempotency", () => {
    it("returns existing tab when called with same targetId twice", () => {
      const mgr = makeManager();
      const tab1 = mgr.addTab("SAME_ID");
      const tab2 = mgr.addTab("SAME_ID");
      assert.equal(tab1, tab2);
    });
  });
});

// ---------------------------------------------------------------------------
// TabState
// ---------------------------------------------------------------------------

describe("TabState", () => {
  describe("recordAction", () => {
    it("increments seq and sets lastActionSeq", () => {
      const mgr = makeManager();
      const tab = makeTab(mgr);
      assert.equal(tab.lastActionSeq, 0);
      const seq = tab.recordAction();
      assert.ok(seq > 0);
      assert.equal(tab.lastActionSeq, seq);
    });
  });

  describe("snapshot cache", () => {
    it("keeps one latest baseline and monotonic revisions", () => {
      const mgr = makeManager();
      const tab = makeTab(mgr);

      const r1 = tab.nextSnapshotRevision();
      assert.equal(r1, "r1");
      tab.setSnapshotCache({
        snapshot: "first",
        revision: r1,
        url: "https://example.com",
        frameScope: "main",
        options: { interactive: false, compact: false },
        optionsKey: "[]",
      });
      assert.equal(tab.lastSnapshot?.snapshot, "first");

      const r2 = tab.nextSnapshotRevision();
      assert.equal(r2, "r2");
      tab.setSnapshotCache({
        snapshot: "second",
        revision: r2,
        url: "https://example.com",
        frameScope: "main",
        options: { interactive: false, compact: false },
        optionsKey: "[]",
      });
      assert.equal(tab.lastSnapshot?.snapshot, "second");
      assert.equal(tab.lastSnapshot?.revision, "r2");
    });

    it("clears the baseline on navigation invalidation but keeps revision monotonic", () => {
      const mgr = makeManager();
      const tab = makeTab(mgr);
      tab.setSnapshotCache({
        snapshot: "first",
        revision: tab.nextSnapshotRevision(),
        url: "https://example.com",
        frameScope: "main",
        options: { interactive: false, compact: false },
        optionsKey: "[]",
      });

      tab.invalidateChallengeCache();
      assert.equal(tab.lastSnapshot, null);
      assert.equal(tab.nextSnapshotRevision(), "r2");
    });

    it("isolates baselines between tabs", () => {
      const mgr = makeManager();
      const first = makeTab(mgr, "TAB_ONE");
      const second = makeTab(mgr, "TAB_TWO");
      first.setSnapshotCache({
        snapshot: "one",
        revision: "r1",
        url: "https://example.com/one",
        frameScope: "main",
        options: { interactive: false, compact: false },
        optionsKey: "[]",
      });

      assert.equal(first.lastSnapshot?.snapshot, "one");
      assert.equal(second.lastSnapshot, null);
      mgr.removeTab(first.targetId);
      assert.equal(mgr.getTab(first.targetId), undefined);
      assert.equal(second.lastSnapshot, null);
    });
  });

  describe("network events", () => {
    it("addNetworkRequest stores entry with seq", () => {
      const mgr = makeManager();
      const tab = makeTab(mgr);
      addNetworkRequest(tab, { requestId: "r1", url: "https://example.com" });
      const { items } = tab.getNetworkRequests();
      assert.equal(items.length, 1);
      assert.equal(items[0].requestId, "r1");
      assert.ok(items[0].seq > 0);
    });

    it("updateNetworkResponse updates existing entry", () => {
      const mgr = makeManager();
      const tab = makeTab(mgr);
      addNetworkRequest(tab, { requestId: "r1" });
      tab.updateNetworkResponse("r1", { status: 200, statusText: "OK", mimeType: "application/json" });
      const { items } = tab.getNetworkRequests();
      assert.equal(items[0].status, 200);
      assert.equal(items[0].statusText, "OK");
      assert.equal(items[0].mimeType, "application/json");
    });

    it("updateNetworkResponse ignores unknown requestId", () => {
      const mgr = makeManager();
      const tab = makeTab(mgr);
      // should not throw
      tab.updateNetworkResponse("unknown", { status: 404 });
    });

    it("updateNetworkFailure marks failure", () => {
      const mgr = makeManager();
      const tab = makeTab(mgr);
      addNetworkRequest(tab, { requestId: "r1" });
      tab.updateNetworkFailure("r1", "net::ERR_CONNECTION_REFUSED");
      const { items } = tab.getNetworkRequests();
      assert.equal(items[0].failed, true);
      assert.equal(items[0].failureReason, "net::ERR_CONNECTION_REFUSED");
    });

    it("updateNetworkFailure ignores unknown requestId", () => {
      const mgr = makeManager();
      const tab = makeTab(mgr);
      tab.updateNetworkFailure("unknown", "reason");
    });

    it("tracks pending requests until loadingFinished or failure", () => {
      const mgr = makeManager();
      const tab = makeTab(mgr);
      addNetworkRequest(tab, { requestId: "r1" });
      addNetworkRequest(tab, { requestId: "r2" });
      assert.equal(tab.getPendingRequestCount(), 2);

      // Headers arriving is not completion: the body may still be streaming.
      tab.updateNetworkResponse("r1", { status: 200 });
      assert.equal(tab.getPendingRequestCount(), 2);

      tab.finishNetworkRequest("r1");
      assert.equal(tab.getPendingRequestCount(), 1);

      tab.updateNetworkFailure("r2", "net::ERR_ABORTED");
      assert.equal(tab.getPendingRequestCount(), 0);
    });

    it("excludes long-lived stream transports from the pending count", () => {
      const mgr = makeManager();
      const tab = makeTab(mgr);
      addNetworkRequest(tab, { requestId: "ws", type: "WebSocket" });
      addNetworkRequest(tab, { requestId: "es", type: "EventSource" });
      addNetworkRequest(tab, { requestId: "media", type: "Media" });
      addNetworkRequest(tab, { requestId: "xhr", type: "XHR" });
      assert.equal(tab.getPendingRequestCount(), 1);
    });

    it("clears pending state on session replacement without dropping history", () => {
      const mgr = makeManager();
      const tab = makeTab(mgr);
      addNetworkRequest(tab, { requestId: "r1" });
      addNetworkRequest(tab, { requestId: "r2" });
      assert.equal(tab.getPendingRequestCount(), 2);

      tab.clearPendingNetworkRequests();
      assert.equal(tab.getPendingRequestCount(), 0);
      assert.equal(tab.getNetworkRequests().items.length, 2);
    });

    it("clears pending state on clearNetwork and resets network bookkeeping", () => {
      const mgr = makeManager();
      const tab = makeTab(mgr);
      addNetworkRequest(tab, { requestId: "r1" });
      addNetworkRequest(tab, { requestId: "r2" });
      assert.equal(tab.getPendingRequestCount(), 2);

      tab.clearNetwork();
      assert.equal(tab.getPendingRequestCount(), 0);
      assert.equal(tab.networkRequests.size, 0);
      assert.equal((tab as any).networkByRequestId.size, 0);
      assert.equal((tab as any).pendingNetwork.size, 0);
    });
  });

  describe("pending accounting decoupled from ring eviction", () => {
    it("keeps accurate pending count when in-flight requests exceed ring capacity", () => {
      const mgr = makeManager();
      const tab = makeTab(mgr);
      const total = 510;
      for (let i = 0; i < total; i += 1) {
        addNetworkRequest(tab, { requestId: `r-${i}`, url: `https://example.com/${i}` });
      }

      // Ring stays bounded, but pending bookkeeping is not tied to it.
      assert.equal(tab.networkRequests.size, 500);
      assert.equal((tab as any).networkByRequestId.size, 500);
      assert.equal((tab as any).networkByRequestId.has("r-0"), false);
      assert.equal((tab as any).pendingNetwork.has("r-0"), true);
      assert.equal(tab.getPendingRequestCount(), total);

      // Finishing/failing already-evicted requests still decrements the count.
      tab.finishNetworkRequest("r-0");
      assert.equal(tab.getPendingRequestCount(), total - 1);
      tab.finishNetworkRequest("r-9");
      assert.equal(tab.getPendingRequestCount(), total - 2);
      tab.updateNetworkFailure("r-10", "net::ERR_ABORTED");
      assert.equal(tab.getPendingRequestCount(), total - 3);

      // Re-finishing an already finished request is idempotent.
      tab.finishNetworkRequest("r-0");
      assert.equal(tab.getPendingRequestCount(), total - 3);

      // Retained entries still accept response updates; evicted ones are a no-op.
      tab.updateNetworkResponse("r-500", { status: 200 });
      const retained = tab.getNetworkRequests({ filter: "example.com/500" }).items;
      assert.equal(retained.length, 1);
      assert.equal(retained[0].status, 200);
      tab.updateNetworkResponse("r-0", { status: 404 });
      assert.equal(tab.getNetworkRequests({ filter: "example.com/0" }).items.length, 0);
    });

    it("preserves the newest redirected hop when the old hop is evicted", () => {
      const mgr = makeManager();
      const tab = makeTab(mgr);
      addNetworkRequest(tab, { requestId: "r1", url: "https://example.com/A", type: "XHR" });
      addNetworkRequest(tab, { requestId: "r1", url: "https://example.com/B", type: "Document" });
      assert.equal(tab.getPendingRequestCount(), 1);

      // Push enough distinct requests to evict hop A from the 500-entry ring.
      for (let i = 0; i < 499; i += 1) {
        addNetworkRequest(tab, { requestId: `other-${i}`, url: `https://example.com/o/${i}` });
      }
      assert.equal(tab.networkRequests.size, 500);
      assert.equal((tab as any).networkByRequestId.get("r1")?.url, "https://example.com/B");

      tab.updateNetworkResponse("r1", { status: 201 });
      const r1Entries = tab.getNetworkRequests().items.filter((i) => i.requestId === "r1");
      assert.equal(r1Entries.length, 1);
      assert.equal(r1Entries[0].url, "https://example.com/B");
      assert.equal(r1Entries[0].status, 201);

      // r1 is counted once, plus 499 other distinct in-flight requests.
      assert.equal(tab.getPendingRequestCount(), 500);
      tab.finishNetworkRequest("r1");
      assert.equal(tab.getPendingRequestCount(), 499);
    });

    it("excludes stream transports by their latest pending type", () => {
      const mgr = makeManager();
      const tab = makeTab(mgr);
      addNetworkRequest(tab, { requestId: "ws", type: "WebSocket" });
      addNetworkRequest(tab, { requestId: "es", type: "EventSource" });
      addNetworkRequest(tab, { requestId: "media", type: "Media" });
      addNetworkRequest(tab, { requestId: "r1", type: "XHR" });
      assert.equal(tab.getPendingRequestCount(), 1);

      // A redirect reusing requestId replaces the pending type (still one entry).
      addNetworkRequest(tab, { requestId: "r1", type: "WebSocket" });
      assert.equal((tab as any).pendingNetwork.size, 4);
      assert.equal(tab.getPendingRequestCount(), 0);

      tab.finishNetworkRequest("r1");
      assert.equal((tab as any).pendingNetwork.size, 3);
    });
  });

  describe("console events", () => {
    it("addConsoleMessage stores entry with seq", () => {
      const mgr = makeManager();
      const tab = makeTab(mgr);
      tab.addConsoleMessage({ type: "log", text: "hello", timestamp: Date.now() });
      const { items } = tab.getConsoleMessages();
      assert.equal(items.length, 1);
      assert.equal(items[0].text, "hello");
      assert.ok(items[0].seq > 0);
    });
  });

  describe("JS error events", () => {
    it("addJSError stores entry with seq", () => {
      const mgr = makeManager();
      const tab = makeTab(mgr);
      tab.addJSError({ message: "ReferenceError: x is not defined", timestamp: Date.now() });
      const { items } = tab.getJSErrors();
      assert.equal(items.length, 1);
      assert.equal(items[0].message, "ReferenceError: x is not defined");
      assert.ok(items[0].seq > 0);
    });
  });

  // --------------- getNetworkRequests query options ---------------

  describe("getNetworkRequests", () => {
    it("without filter returns all", () => {
      const mgr = makeManager();
      const tab = makeTab(mgr);
      addNetworkRequest(tab, { url: "https://a.com" });
      addNetworkRequest(tab, { url: "https://b.com" });
      addNetworkRequest(tab, { url: "https://c.com" });
      const { items } = tab.getNetworkRequests();
      assert.equal(items.length, 3);
    });

    it("since: number filters by seq", () => {
      const mgr = makeManager();
      const tab = makeTab(mgr);
      addNetworkRequest(tab, { url: "https://a.com" });
      const { cursor } = tab.getNetworkRequests();
      addNetworkRequest(tab, { url: "https://b.com" });
      addNetworkRequest(tab, { url: "https://c.com" });
      const { items } = tab.getNetworkRequests({ since: cursor });
      assert.equal(items.length, 2);
      assert.ok(items.every((i) => i.seq > cursor));
    });

    it("since: 'last_action' uses lastActionSeq", () => {
      const mgr = makeManager();
      const tab = makeTab(mgr);
      addNetworkRequest(tab, { url: "https://before.com" });
      tab.recordAction();
      addNetworkRequest(tab, { url: "https://after.com" });
      const { items } = tab.getNetworkRequests({ since: "last_action" });
      assert.equal(items.length, 1);
      assert.equal(items[0].url, "https://after.com");
    });

    it("filter filters by URL substring", () => {
      const mgr = makeManager();
      const tab = makeTab(mgr);
      addNetworkRequest(tab, { url: "https://example.com/api/users" });
      addNetworkRequest(tab, { url: "https://example.com/api/posts" });
      addNetworkRequest(tab, { url: "https://cdn.example.com/image.png" });
      const { items } = tab.getNetworkRequests({ filter: "/api/" });
      assert.equal(items.length, 2);
    });

    it("method filters by HTTP method", () => {
      const mgr = makeManager();
      const tab = makeTab(mgr);
      addNetworkRequest(tab, { method: "GET" });
      addNetworkRequest(tab, { method: "POST" });
      addNetworkRequest(tab, { method: "GET" });
      const { items } = tab.getNetworkRequests({ method: "post" }); // case-insensitive input
      assert.equal(items.length, 1);
      assert.equal(items[0].method, "POST");
    });

    it("status '4xx' filters 400-499", () => {
      const mgr = makeManager();
      const tab = makeTab(mgr);
      addNetworkRequest(tab, { requestId: "r1" });
      addNetworkRequest(tab, { requestId: "r2" });
      addNetworkRequest(tab, { requestId: "r3" });
      addNetworkRequest(tab, { requestId: "r4" });
      tab.updateNetworkResponse("r1", { status: 200 });
      tab.updateNetworkResponse("r2", { status: 404 });
      tab.updateNetworkResponse("r3", { status: 403 });
      tab.updateNetworkResponse("r4", { status: 500 });
      const { items } = tab.getNetworkRequests({ status: "4xx" });
      assert.equal(items.length, 2);
      assert.ok(items.every((i) => i.status! >= 400 && i.status! < 500));
    });

    it("status '200' filters exact code", () => {
      const mgr = makeManager();
      const tab = makeTab(mgr);
      addNetworkRequest(tab, { requestId: "r1" });
      addNetworkRequest(tab, { requestId: "r2" });
      tab.updateNetworkResponse("r1", { status: 200 });
      tab.updateNetworkResponse("r2", { status: 201 });
      const { items } = tab.getNetworkRequests({ status: "200" });
      assert.equal(items.length, 1);
      assert.equal(items[0].status, 200);
    });

    it("limit returns last N items", () => {
      const mgr = makeManager();
      const tab = makeTab(mgr);
      for (let i = 0; i < 10; i++) {
        addNetworkRequest(tab, { url: `https://example.com/${i}` });
      }
      const { items } = tab.getNetworkRequests({ limit: 3 });
      assert.equal(items.length, 3);
      // Should be the last 3
      assert.equal(items[0].url, "https://example.com/7");
      assert.equal(items[1].url, "https://example.com/8");
      assert.equal(items[2].url, "https://example.com/9");
    });

    it("returns cursor as max seq in results", () => {
      const mgr = makeManager();
      const tab = makeTab(mgr);
      addNetworkRequest(tab);
      addNetworkRequest(tab);
      addNetworkRequest(tab);
      const { items, cursor } = tab.getNetworkRequests();
      const maxSeq = Math.max(...items.map((i) => i.seq));
      assert.equal(cursor, maxSeq);
    });

    it("returns cursor 0 for empty results", () => {
      const mgr = makeManager();
      const tab = makeTab(mgr);
      const { cursor } = tab.getNetworkRequests();
      assert.equal(cursor, 0);
    });
  });

  describe("clearNetwork", () => {
    it("empties the network buffer", () => {
      const mgr = makeManager();
      const tab = makeTab(mgr);
      addNetworkRequest(tab);
      addNetworkRequest(tab);
      tab.clearNetwork();
      const { items } = tab.getNetworkRequests();
      assert.equal(items.length, 0);
    });
  });

  describe("RingBuffer eviction in network requests", () => {
    it("evicts oldest when > 500 requests added", () => {
      const mgr = makeManager();
      const tab = makeTab(mgr);
      for (let i = 0; i < 510; i++) {
        addNetworkRequest(tab, { url: `https://example.com/${i}` });
      }
      const { items } = tab.getNetworkRequests();
      assert.equal(items.length, 500);
      // Oldest should be #10 (0-9 evicted)
      assert.equal(items[0].url, "https://example.com/10");
      assert.equal(items[499].url, "https://example.com/509");
    });

    it("deletes evicted request from networkByRequestId to prevent memory leaks", () => {
      const mgr = makeManager();
      const tab = makeTab(mgr);
      for (let i = 0; i < 1000; i++) {
        tab.addNetworkRequest(`req-${i}`, {
          url: `https://example.com/${i}`,
          method: "GET",
          type: "Document",
          timestamp: Date.now(),
        });
      }
      assert.equal(tab.networkRequests.size, 500);
      assert.equal((tab as any).networkByRequestId.size, 500);
      assert.equal((tab as any).networkByRequestId.has("req-0"), false);
      assert.equal((tab as any).networkByRequestId.has("req-499"), false);
      assert.equal((tab as any).networkByRequestId.has("req-500"), true);
      assert.equal((tab as any).networkByRequestId.has("req-999"), true);
    });
  });

  // --------------- getConsoleMessages query options ---------------

  describe("getConsoleMessages", () => {
    it("since filters by seq", () => {
      const mgr = makeManager();
      const tab = makeTab(mgr);
      tab.addConsoleMessage({ type: "log", text: "msg1", timestamp: 1 });
      const { cursor } = tab.getConsoleMessages();
      tab.addConsoleMessage({ type: "log", text: "msg2", timestamp: 2 });
      const { items } = tab.getConsoleMessages({ since: cursor });
      assert.equal(items.length, 1);
      assert.equal(items[0].text, "msg2");
    });

    it("since 'last_action' uses lastActionSeq", () => {
      const mgr = makeManager();
      const tab = makeTab(mgr);
      tab.addConsoleMessage({ type: "log", text: "before", timestamp: 1 });
      tab.recordAction();
      tab.addConsoleMessage({ type: "warn", text: "after", timestamp: 2 });
      const { items } = tab.getConsoleMessages({ since: "last_action" });
      assert.equal(items.length, 1);
      assert.equal(items[0].text, "after");
    });

    it("filter filters by text substring", () => {
      const mgr = makeManager();
      const tab = makeTab(mgr);
      tab.addConsoleMessage({ type: "log", text: "Loading data...", timestamp: 1 });
      tab.addConsoleMessage({ type: "error", text: "Failed to fetch", timestamp: 2 });
      tab.addConsoleMessage({ type: "log", text: "Data loaded", timestamp: 3 });
      const { items } = tab.getConsoleMessages({ filter: "data" });
      // case-sensitive: "Loading data..." contains "data", "Data loaded" does not
      assert.equal(items.length, 1);
      assert.equal(items[0].text, "Loading data...");
    });

    it("filter is case-sensitive", () => {
      const mgr = makeManager();
      const tab = makeTab(mgr);
      tab.addConsoleMessage({ type: "log", text: "Loading Data", timestamp: 1 });
      tab.addConsoleMessage({ type: "log", text: "loading data", timestamp: 2 });
      const { items } = tab.getConsoleMessages({ filter: "Data" });
      assert.equal(items.length, 1);
      assert.equal(items[0].text, "Loading Data");
    });

    it("limit returns last N items", () => {
      const mgr = makeManager();
      const tab = makeTab(mgr);
      for (let i = 0; i < 10; i++) {
        tab.addConsoleMessage({ type: "log", text: `msg-${i}`, timestamp: i });
      }
      const { items } = tab.getConsoleMessages({ limit: 2 });
      assert.equal(items.length, 2);
      assert.equal(items[0].text, "msg-8");
      assert.equal(items[1].text, "msg-9");
    });
  });

  // --------------- getJSErrors query options ---------------

  describe("getJSErrors", () => {
    it("since filters by seq", () => {
      const mgr = makeManager();
      const tab = makeTab(mgr);
      tab.addJSError({ message: "err1", timestamp: 1 });
      const { cursor } = tab.getJSErrors();
      tab.addJSError({ message: "err2", timestamp: 2 });
      const { items } = tab.getJSErrors({ since: cursor });
      assert.equal(items.length, 1);
      assert.equal(items[0].message, "err2");
    });

    it("since 'last_action' uses lastActionSeq", () => {
      const mgr = makeManager();
      const tab = makeTab(mgr);
      tab.addJSError({ message: "before", timestamp: 1 });
      tab.recordAction();
      tab.addJSError({ message: "after", timestamp: 2 });
      const { items } = tab.getJSErrors({ since: "last_action" });
      assert.equal(items.length, 1);
      assert.equal(items[0].message, "after");
    });

    it("filter matches by message substring", () => {
      const mgr = makeManager();
      const tab = makeTab(mgr);
      tab.addJSError({ message: "TypeError: null is not an object", timestamp: 1 });
      tab.addJSError({ message: "ReferenceError: x is not defined", timestamp: 2 });
      const { items } = tab.getJSErrors({ filter: "TypeError" });
      assert.equal(items.length, 1);
      assert.equal(items[0].message, "TypeError: null is not an object");
    });

    it("filter matches by url substring", () => {
      const mgr = makeManager();
      const tab = makeTab(mgr);
      tab.addJSError({ message: "err1", url: "https://example.com/app.js", timestamp: 1 });
      tab.addJSError({ message: "err2", url: "https://cdn.other.com/lib.js", timestamp: 2 });
      const { items } = tab.getJSErrors({ filter: "example.com" });
      assert.equal(items.length, 1);
      assert.equal(items[0].message, "err1");
    });

    it("limit returns last N items", () => {
      const mgr = makeManager();
      const tab = makeTab(mgr);
      for (let i = 0; i < 10; i++) {
        tab.addJSError({ message: `err-${i}`, timestamp: i });
      }
      const { items } = tab.getJSErrors({ limit: 3 });
      assert.equal(items.length, 3);
      assert.equal(items[0].message, "err-7");
      assert.equal(items[1].message, "err-8");
      assert.equal(items[2].message, "err-9");
    });
  });

  // --------------- Trace timeline bounding ---------------

  describe("trace timeline", () => {
    function makeTraceRequest(seq: number, ts: number): TraceEntry {
      return {
        seq,
        ts,
        tab: "1234",
        type: "request",
        requestId: `req-${seq}`,
        method: "GET",
        url: `https://example.com/${seq}`,
        resourceType: "XHR",
      };
    }

    function makeTraceAction(seq: number, ts: number): TraceEntry {
      return {
        seq,
        ts,
        tab: "1234",
        type: "action",
        source: "command",
        action: "click",
      };
    }

    it("traceStart creates an empty timeline and traceStop preserves data", () => {
      const mgr = makeManager();
      mgr.addTab("ABCDEFGH1234");
      const session = mgr.traceStart();
      assert.deepEqual(session.timeline, []);

      mgr.tracePush(makeTraceRequest(mgr.nextSeq(), Date.now()));
      mgr.tracePush(makeTraceRequest(mgr.nextSeq(), Date.now()));
      assert.equal(session.timeline.length, 2);

      mgr.traceStop();
      assert.equal(mgr.traceSession, session);
      assert.equal(session.active, false);
      assert.equal(session.timeline.length, 2);
    });

    it("caps tracePush timeline at MAX and retains the newest tail in order", () => {
      const mgr = makeManager();
      mgr.traceStart();
      const total = MAX_TRACE_TIMELINE_ENTRIES + 2500;
      let firstSeq = -1;
      for (let i = 1; i <= total; i++) {
        const seq = mgr.nextSeq();
        if (i === 1) firstSeq = seq;
        mgr.tracePush(makeTraceRequest(seq, 1000 + i));
      }

      const timeline = mgr.traceSession!.timeline;
      assert.ok(timeline.length > 0, "timeline should retain recent entries");
      assert.ok(
        timeline.length <= MAX_TRACE_TIMELINE_ENTRIES,
        `timeline length ${timeline.length} exceeds cap ${MAX_TRACE_TIMELINE_ENTRIES}`,
      );

      const first = timeline[0];
      const last = timeline[timeline.length - 1];
      assert.ok(first.seq > firstSeq, "oldest entries should have been dropped");
      assert.equal(last.seq, firstSeq + total - 1, "newest entry should be retained");
      assert.equal(first.seq, last.seq - timeline.length + 1);
      for (let i = 1; i < timeline.length; i++) {
        assert.equal(timeline[i].seq, timeline[i - 1].seq + 1);
      }
    });

    it("keeps exactly MAX at the boundary and never exceeds MAX past it", () => {
      const mgr = makeManager();
      mgr.traceStart();
      const timeline = mgr.traceSession!.timeline;

      for (let i = 1; i <= MAX_TRACE_TIMELINE_ENTRIES; i++) {
        mgr.tracePush(makeTraceRequest(i, i));
      }
      assert.equal(timeline.length, MAX_TRACE_TIMELINE_ENTRIES);
      assert.equal(timeline[0].seq, 1);
      assert.equal(timeline[timeline.length - 1].seq, MAX_TRACE_TIMELINE_ENTRIES);

      mgr.tracePush(makeTraceRequest(MAX_TRACE_TIMELINE_ENTRIES + 1, MAX_TRACE_TIMELINE_ENTRIES + 1));
      assert.ok(timeline.length <= MAX_TRACE_TIMELINE_ENTRIES);
      assert.ok(timeline.length > 0);
      assert.ok(timeline[0].seq > 1, "oldest entries trimmed on overflow");
      assert.equal(timeline[timeline.length - 1].seq, MAX_TRACE_TIMELINE_ENTRIES + 1);

      // Repeated pushes never grow past the cap.
      for (let i = 0; i < 5000; i++) {
        mgr.tracePush(makeTraceRequest(MAX_TRACE_TIMELINE_ENTRIES + 2 + i, i));
      }
      assert.ok(timeline.length <= MAX_TRACE_TIMELINE_ENTRIES);
      assert.equal(timeline[timeline.length - 1].seq, MAX_TRACE_TIMELINE_ENTRIES + 5001);
    });

    it("recordAction appends through the bounded timeline path", () => {
      const mgr = makeManager();
      const tab = mgr.addTab("ABCDEFGH1234");
      const session = mgr.traceStart("ABCDEFGH1234");
      const total = MAX_TRACE_TIMELINE_ENTRIES + 2500;

      let firstActionSeq = -1;
      for (let i = 0; i < total; i++) {
        const seq = tab.recordAction({ action: "click", ref: i });
        if (i === 0) firstActionSeq = seq;
      }

      const timeline = session.timeline;
      assert.ok(timeline.length > 0);
      assert.ok(timeline.length <= MAX_TRACE_TIMELINE_ENTRIES);
      const last = timeline[timeline.length - 1];
      assert.equal(last.type, "action");
      assert.equal(last.seq, firstActionSeq + total - 1);
      assert.ok(timeline[0].seq > firstActionSeq, "oldest actions dropped");
      for (let i = 1; i < timeline.length; i++) {
        assert.equal(timeline[i].seq, timeline[i - 1].seq + 1);
      }
    });

    it("recordAction keeps its active/traced/detail guard while tracePush appends whenever a session exists", () => {
      const mgr = makeManager();
      const tab = mgr.addTab("ABCDEFGH1234");
      const session = mgr.traceStart("ABCDEFGH1234");

      // No detail -> no timeline entry.
      tab.recordAction();
      assert.equal(session.timeline.length, 0);

      // Untraced tab -> no timeline entry.
      const other = mgr.addTab("ZZZZZZZZ9999");
      other.recordAction({ action: "click" });
      assert.equal(session.timeline.length, 0);

      // Active traced tab with detail -> recorded.
      tab.recordAction({ action: "click" });
      assert.equal(session.timeline.length, 1);

      // Inactive trace -> recordAction stays guarded.
      mgr.traceStop();
      tab.recordAction({ action: "click" });
      assert.equal(session.timeline.length, 1);

      // tracePush still appends whenever a session exists (including stopped).
      mgr.tracePush(makeTraceRequest(mgr.nextSeq(), Date.now()));
      assert.equal(session.timeline.length, 2);

      // No session at all -> no-op.
      const mgr2 = makeManager();
      mgr2.tracePush(makeTraceRequest(1, Date.now()));
      assert.equal(mgr2.traceSession, null);
    });

    it("inferTriggerSeq finds a recent retained action", () => {
      const mgr = makeManager();
      mgr.traceStart();
      const base = 1_000_000;
      const action = makeTraceAction(mgr.nextSeq(), base);
      mgr.tracePush(action);
      for (let i = 0; i < 5; i++) {
        mgr.tracePush(makeTraceRequest(mgr.nextSeq(), base + i + 1));
      }
      assert.equal(mgr.inferTriggerSeq(base + 100), action.seq);
      assert.equal(mgr.inferTriggerSeq(base + 5000), undefined);
    });

    it("inferTriggerSeq ignores actions trimmed out by the cap", () => {
      const mgr = makeManager();
      const session = mgr.traceStart();
      const base = 1_000_000;
      const agedOutAction = makeTraceAction(mgr.nextSeq(), base);
      mgr.tracePush(agedOutAction);
      assert.equal(mgr.inferTriggerSeq(base + 500), agedOutAction.seq);

      // Fill past the cap: the old action falls off the front.
      const total = MAX_TRACE_TIMELINE_ENTRIES + 1000;
      for (let i = 0; i < total; i++) {
        mgr.tracePush(makeTraceRequest(mgr.nextSeq(), base + 600 + i));
      }
      assert.ok(session.timeline.length <= MAX_TRACE_TIMELINE_ENTRIES);
      assert.ok(session.timeline.every((e) => e.type !== "action"));
      assert.equal(mgr.inferTriggerSeq(base + 500), undefined);

      // A newer action appended after trimming is still discoverable.
      const recentAction = makeTraceAction(mgr.nextSeq(), base + 20_000);
      mgr.tracePush(recentAction);
      assert.equal(mgr.inferTriggerSeq(base + 20_500), recentAction.seq);
    });
  });
});
