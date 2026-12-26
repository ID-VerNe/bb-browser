import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { Request } from "@bb-browser/shared";
import { dispatchRequest } from "../command-dispatch.js";
import { CdpConnection, type CdpTargetInfo } from "../cdp-connection.js";
import { TabStateManager } from "../tab-state.js";

/**
 * Lightweight mock CdpConnection that supports multi-context target creation,
 * session lookup, and disposal using the real TabStateManager + CdpConnection
 * session methods.
 */
function createSessionMockCdp(initialTargets: CdpTargetInfo[] = []) {
  const tabManager = new TabStateManager();
  const targets: CdpTargetInfo[] = [...initialTargets];
  const browserCalls: Array<{ method: string; params?: Record<string, unknown> }> = [];
  const pageCalls: Array<{ targetId: string; method: string; params?: Record<string, unknown> }> = [];
  let nextContext = 1;
  let nextTarget = 1;

  for (const t of targets) {
    tabManager.addTab(t.id);
  }

  const cdp = Object.create(CdpConnection.prototype) as CdpConnection & {
    _currentTargetId: string | null;
    _targets: CdpTargetInfo[];
    _browserCalls: typeof browserCalls;
    _pageCalls: typeof pageCalls;
  };

  Object.defineProperty(cdp, "tabManager", { value: tabManager, enumerable: true });
  Object.defineProperty(cdp, "allowedDomains", { value: [], writable: true, enumerable: true });
  Object.defineProperty(cdp, "creatingSessions", { value: new Map(), writable: true });
  Object.defineProperty(cdp, "sessions", { value: new Map(), writable: true });
  cdp._currentTargetId = targets[0]?.id ?? null;
  Object.defineProperty(cdp, "currentTargetId", {
    get() { return cdp._currentTargetId; },
    set(v: string | null) { cdp._currentTargetId = v; },
    enumerable: true,
    configurable: true,
  });

  cdp.getTargets = async () => [...targets];
  cdp.attachAndEnable = async (targetId: string) => {
    if (!tabManager.getTab(targetId)) {
      tabManager.addTab(targetId);
    }
    const t = targets.find((x) => x.id === targetId);
    const session = t ? cdp.resolveTargetSession(t) : tabManager.getSessionForTarget(targetId);
    if (session) {
      tabManager.assignTargetToSession(targetId, session);
      tabManager.setSessionCurrentTarget(session, targetId);
    } else {
      cdp._currentTargetId = targetId;
    }
    return `cdp-session-${targetId}`;
  };
  cdp.browserCommand = (async (method: string, params?: Record<string, unknown>) => {
    browserCalls.push({ method, params });
    if (method === "Target.createBrowserContext") {
      return { browserContextId: `ctx-${nextContext++}` };
    }
    if (method === "Target.disposeBrowserContext") {
      const ctxId = params?.browserContextId as string;
      for (let i = targets.length - 1; i >= 0; i--) {
        if (targets[i].browserContextId === ctxId) {
          tabManager.removeTab(targets[i].id);
          targets.splice(i, 1);
        }
      }
      return {};
    }
    if (method === "Target.createTarget") {
      const id = `target-${nextTarget++}`;
      const url = (params?.url as string) || "about:blank";
      const browserContextId = params?.browserContextId as string | undefined;
      const target: CdpTargetInfo = { id, type: "page", title: url, url, browserContextId };
      targets.push(target);
      tabManager.addTab(id);
      if (browserContextId) {
        const s = tabManager.getSessionByContextId(browserContextId);
        if (s) tabManager.assignTargetToSession(id, s.name);
      }
      return { targetId: id };
    }
    if (method === "Target.closeTarget") {
      const targetId = params?.targetId as string;
      const idx = targets.findIndex((t) => t.id === targetId);
      if (idx !== -1) targets.splice(idx, 1);
      tabManager.removeTab(targetId);
      return { success: true };
    }
    if (method === "Target.activateTarget") {
      return {};
    }
    return {};
  }) as CdpConnection["browserCommand"];
  cdp.evaluate = (async (targetId: string) => `eval@${targetId}`) as CdpConnection["evaluate"];
  cdp.evaluateJsonSafe = (async (targetId: string) => `eval@${targetId}`) as CdpConnection["evaluateJsonSafe"];
  cdp.pageCommand = (async (targetId: string, method: string, params?: Record<string, unknown>) => {
    pageCalls.push({ targetId, method, params });
    if (method === "Runtime.evaluate") {
      return { result: { type: "string", value: `eval@${targetId}` } };
    }
    if (method === "Page.navigate") {
      const t = targets.find((x) => x.id === targetId);
      if (t && typeof params?.url === "string") t.url = params.url;
      return {};
    }
    return {};
  }) as CdpConnection["pageCommand"];

  cdp._targets = targets;
  cdp._browserCalls = browserCalls;
  cdp._pageCalls = pageCalls;
  return cdp;
}

describe("TabStateManager named sessions", () => {
  it("tracks session membership, current target, and cleans up on removeTab", () => {
    const mgr = new TabStateManager();
    const s = mgr.registerSession("alpha", "ctx-1");
    assert.equal(s.name, "alpha");
    assert.equal(s.browserContextId, "ctx-1");

    mgr.addTab("t1");
    mgr.addTab("t2");
    mgr.assignTargetToSession("t1", "alpha");
    mgr.assignTargetToSession("t2", "alpha");
    mgr.setSessionCurrentTarget("alpha", "t1");

    assert.equal(mgr.getSessionForTarget("t1"), "alpha");
    assert.equal(mgr.getSessionByContextId("ctx-1")?.name, "alpha");
    assert.equal(mgr.getSession("alpha")?.currentTargetId, "t1");

    mgr.removeTab("t1");
    assert.equal(mgr.getSessionForTarget("t1"), undefined);
    assert.equal(mgr.getSession("alpha")?.targetIds.has("t1"), false);
    assert.equal(mgr.getSession("alpha")?.currentTargetId, undefined);

    mgr.removeSession("alpha");
    assert.equal(mgr.getSession("alpha"), undefined);
    assert.equal(mgr.getSessionByContextId("ctx-1"), undefined);
    assert.equal(mgr.getSessionForTarget("t2"), undefined);
  });
});

describe("Isolated named sessions via CDP browser contexts", () => {
  it("creates distinct CDP browser contexts on demand with disposeOnDetach: true and scopes tab_list", async () => {
    const cdp = createSessionMockCdp([
      { id: "default-1", type: "page", title: "Default", url: "https://default.example/" },
    ]);

    const openAlpha = await dispatchRequest(cdp, {
      method: "open",
      url: "https://alpha.example/",
      session: "alpha",
    } satisfies Request);
    assert.equal(openAlpha.error, undefined);
    assert.ok(openAlpha.result?.tabId);

    const openBeta = await dispatchRequest(cdp, {
      method: "open",
      url: "https://beta.example/",
      session: "beta",
    } satisfies Request);
    assert.equal(openBeta.error, undefined);
    assert.ok(openBeta.result?.tabId);

    const createCtxCalls = cdp._browserCalls.filter((c) => c.method === "Target.createBrowserContext");
    assert.equal(createCtxCalls.length, 2);
    assert.deepEqual(createCtxCalls[0].params, { disposeOnDetach: true });
    assert.deepEqual(createCtxCalls[1].params, { disposeOnDetach: true });

    // Default unnamed session only sees default-1
    const defaultTabs = await dispatchRequest(cdp, { method: "tab_list" } satisfies Request);
    assert.deepEqual(
      defaultTabs.result?.tabs?.map((t) => t.tabId),
      ["default-1"],
    );

    // Alpha only sees alpha's tab
    const alphaTabs = await dispatchRequest(cdp, { method: "tab_list", session: "alpha" } satisfies Request);
    assert.deepEqual(
      alphaTabs.result?.tabs?.map((t) => t.tabId),
      [openAlpha.result?.tabId],
    );

    // Beta only sees beta's tab
    const betaTabs = await dispatchRequest(cdp, { method: "tab_list", session: "beta" } satisfies Request);
    assert.deepEqual(
      betaTabs.result?.tabs?.map((t) => t.tabId),
      [openBeta.result?.tabId],
    );
  });

  it("rejects cross-session --tab access in all directions", async () => {
    const cdp = createSessionMockCdp([
      { id: "default-1", type: "page", title: "Default", url: "https://default.example/" },
    ]);

    const alphaOpen = await dispatchRequest(cdp, {
      method: "open",
      url: "https://alpha.example/",
      session: "alpha",
    } satisfies Request);
    const betaOpen = await dispatchRequest(cdp, {
      method: "open",
      url: "https://beta.example/",
      session: "beta",
    } satisfies Request);

    const alphaTabId = String(alphaOpen.result?.tabId);
    const betaTabId = String(betaOpen.result?.tabId);

    // alpha trying to access beta's tab
    await assert.rejects(
      dispatchRequest(cdp, { method: "eval", script: "1+1", tabId: betaTabId, session: "alpha" } satisfies Request),
      /belongs to session "beta", not session "alpha"/,
    );

    // default (unnamed) trying to access alpha's tab
    await assert.rejects(
      dispatchRequest(cdp, { method: "eval", script: "1+1", tabId: alphaTabId } satisfies Request),
      /belongs to session "alpha", not the default session/,
    );

    // alpha trying to access default's tab
    await assert.rejects(
      dispatchRequest(cdp, { method: "eval", script: "1+1", tabId: "default-1", session: "alpha" } satisfies Request),
      /belongs to the default session, not session "alpha"/,
    );

    // alpha accessing its own tab succeeds
    const okRes = await dispatchRequest(cdp, {
      method: "eval",
      script: "1+1",
      tabId: alphaTabId,
      session: "alpha",
    } satisfies Request);
    assert.equal(okRes.error, undefined);
    assert.equal(okRes.result?.result, `eval@${alphaTabId}`);
  });

  it("supports tab_new --isolated-context, session_list, session_close, and session_close_all", async () => {
    const cdp = createSessionMockCdp();

    const newRes = await dispatchRequest(cdp, {
      method: "tab_new",
      url: "https://iso.example/",
      isolatedContext: "work",
    } satisfies Request);
    assert.equal(newRes.error, undefined);
    assert.ok(newRes.result?.tabId);

    await dispatchRequest(cdp, {
      method: "tab_new",
      url: "https://personal.example/",
      isolatedContext: "personal",
    } satisfies Request);

    const list1 = await dispatchRequest(cdp, { method: "session_list" } satisfies Request);
    assert.equal(list1.error, undefined);
    assert.deepEqual(
      list1.result?.sessions?.map((s) => ({ name: s.name, tabCount: s.tabCount })).sort((a, b) => a.name.localeCompare(b.name)),
      [
        { name: "personal", tabCount: 1 },
        { name: "work", tabCount: 1 },
      ],
    );

    // Close one session
    const closeWork = await dispatchRequest(cdp, {
      method: "session_close",
      session: "work",
    } satisfies Request);
    assert.equal(closeWork.error, undefined);
    assert.deepEqual(closeWork.result?.closedSessions, ["work"]);
    assert.equal(
      cdp._browserCalls.filter((c) => c.method === "Target.disposeBrowserContext").length,
      1,
    );

    // Closing non-existent session returns an error
    const closeMissing = await dispatchRequest(cdp, {
      method: "session_close",
      session: "work",
    } satisfies Request);
    assert.match(closeMissing.error?.message ?? "", /Session "work" not found/);

    // Close all remaining sessions
    const closeAll = await dispatchRequest(cdp, {
      method: "session_close_all",
    } satisfies Request);
    assert.equal(closeAll.error, undefined);
    assert.deepEqual(closeAll.result?.closedSessions, ["personal"]);

    const list2 = await dispatchRequest(cdp, { method: "session_list" } satisfies Request);
    assert.deepEqual(list2.result?.sessions, []);
  });

  it("scopes eval --domain to the requested session", async () => {
    const cdp = createSessionMockCdp([
      { id: "default-1", type: "page", title: "Example", url: "https://example.com/" },
    ]);

    // eval --domain in session "alpha" must NOT reuse default-1; it must create a new tab in alpha's context
    const res = await dispatchRequest(cdp, {
      method: "eval",
      domain: "example.com",
      script: "location.href",
      session: "alpha",
    } satisfies Request);
    assert.equal(res.error, undefined);
    assert.notEqual(res.result?.tabId, "default-1");

    const alphaTabs = await dispatchRequest(cdp, { method: "tab_list", session: "alpha" } satisfies Request);
    assert.equal(alphaTabs.result?.tabs?.length, 1);
    assert.equal(alphaTabs.result?.tabs?.[0].tab, res.result?.tab);
  });

  it("rejects invalid session names", async () => {
    const cdp = createSessionMockCdp();
    const res = await dispatchRequest(cdp, {
      method: "tab_list",
      session: "../escape",
    } satisfies Request);
    assert.match(res.error?.message ?? "", /Invalid session name/);
  });
});
