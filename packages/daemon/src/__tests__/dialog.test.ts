/**
 * #117 — 对话框已经弹出时 `dialog accept/dismiss` 必须直接处理它，
 * 无待处理对话框时立即返回 armed（不挂死）。
 */

import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { TabStateManager, type TabState } from "../tab-state.js";
import { dispatchRequest } from "../command-dispatch.js";
import { CdpConnection } from "../cdp-connection.js";

type RecordedCall = { method: string; params: any };

function createMockCdp(
  tabManager: TabStateManager,
  recordedCalls: RecordedCall[],
  options: { enableError?: boolean } = {},
): CdpConnection {
  return {
    tabManager,
    ensurePageTarget: async () => {
      return { id: "target-1234", type: "page", title: "Test", url: "http://example.com" };
    },
    sessionCommand: async <T = unknown>(_targetId: string, method: string, params: any = {}): Promise<T> => {
      recordedCalls.push({ method, params });
      if (method === "Page.enable" && options.enableError) {
        throw new Error("Page.enable blocked by open dialog");
      }
      return {} as T;
    },
  } as unknown as CdpConnection;
}

describe("dialog dispatch with a pending dialog", () => {
  let tabManager: TabStateManager;
  let tab: TabState;

  beforeEach(() => {
    tabManager = new TabStateManager();
    tab = tabManager.addTab("target-1234");
  });

  it("handles the open dialog directly and never calls Page.enable", async () => {
    tab.pendingDialog = { type: "alert", message: "hi" };
    const calls: RecordedCall[] = [];
    const cdp = createMockCdp(tabManager, calls);

    const res = await dispatchRequest(cdp, {
      method: "dialog",
      dialogResponse: "accept",
      tabId: "target-1234",
    });

    assert.ifError(res.error);
    const handleCalls = calls.filter((c) => c.method === "Page.handleJavaScriptDialog");
    assert.equal(handleCalls.length, 1);
    assert.deepEqual(handleCalls[0].params, { accept: true });
    assert.equal(
      calls.some((c) => c.method === "Page.enable"),
      false,
      "Page.enable must not be awaited while a dialog blocks the renderer",
    );
    assert.deepEqual(res.result?.dialogInfo, {
      type: "alert",
      message: "hi",
      handled: true,
    });
    assert.equal(tab.pendingDialog, null);
  });

  it("passes promptText through when the pending dialog is a prompt", async () => {
    tab.pendingDialog = { type: "prompt", message: "name?" };
    const calls: RecordedCall[] = [];
    const cdp = createMockCdp(tabManager, calls);

    const res = await dispatchRequest(cdp, {
      method: "dialog",
      dialogResponse: "accept",
      promptText: "typed-answer",
      tabId: "target-1234",
    });

    assert.ifError(res.error);
    const handleCall = calls.find((c) => c.method === "Page.handleJavaScriptDialog");
    assert.deepEqual(handleCall?.params, { accept: true, promptText: "typed-answer" });
    assert.deepEqual(res.result?.dialogInfo, {
      type: "prompt",
      message: "name?",
      handled: true,
    });
    assert.equal(tab.pendingDialog, null);
  });

  it("dismisses the pending confirm dialog", async () => {
    tab.pendingDialog = { type: "confirm", message: "sure?" };
    const calls: RecordedCall[] = [];
    const cdp = createMockCdp(tabManager, calls);

    const res = await dispatchRequest(cdp, {
      method: "dialog",
      dialogResponse: "dismiss",
      tabId: "target-1234",
    });

    assert.ifError(res.error);
    const handleCall = calls.find((c) => c.method === "Page.handleJavaScriptDialog");
    assert.deepEqual(handleCall?.params, { accept: false });
    assert.equal(res.result?.dialogInfo?.handled, true);
    assert.equal(tab.pendingDialog, null);
  });
});

describe("dialog dispatch without a pending dialog", () => {
  let tabManager: TabStateManager;
  let tab: TabState;

  beforeEach(() => {
    tabManager = new TabStateManager();
    tab = tabManager.addTab("target-1234");
  });

  it("returns armed and keeps the handler for the next dialog", async () => {
    const calls: RecordedCall[] = [];
    const cdp = createMockCdp(tabManager, calls);

    const res = await dispatchRequest(cdp, {
      method: "dialog",
      dialogResponse: "accept",
      promptText: "typed-answer",
      tabId: "target-1234",
    });

    assert.ifError(res.error);
    assert.deepEqual(res.result?.dialogInfo, {
      type: "armed",
      message: "Dialog handler armed: accept",
      handled: false,
    });
    assert.deepEqual(tab.dialogHandler, { accept: true, promptText: "typed-answer" });
    assert.equal(
      calls.some((c) => c.method === "Page.handleJavaScriptDialog"),
      false,
    );
    assert.equal(
      calls.some((c) => c.method === "Page.enable"),
      true,
      "arming still enables the Page domain for the opening event",
    );
  });

  it("still returns armed when Page.enable rejects", async () => {
    const calls: RecordedCall[] = [];
    const cdp = createMockCdp(tabManager, calls, { enableError: true });

    const res = await dispatchRequest(cdp, {
      method: "dialog",
      dialogResponse: "dismiss",
      tabId: "target-1234",
    });

    assert.ifError(res.error);
    assert.equal(res.result?.dialogInfo?.type, "armed");
    assert.equal(res.result?.dialogInfo?.handled, false);
    assert.deepEqual(tab.dialogHandler, { accept: false });
  });

  it("arms dismiss and enables the Page domain", async () => {
    const calls: RecordedCall[] = [];
    const cdp = createMockCdp(tabManager, calls);

    const res = await dispatchRequest(cdp, {
      method: "dialog",
      dialogResponse: "dismiss",
      tabId: "target-1234",
    });

    assert.ifError(res.error);
    assert.deepEqual(res.result?.dialogInfo, {
      type: "armed",
      message: "Dialog handler armed: dismiss",
      handled: false,
    });
    assert.deepEqual(tab.dialogHandler, { accept: false });
    assert.equal(calls.some((c) => c.method === "Page.enable"), true);
  });
});

describe("dialog dispatch rejects invalid dialog actions (#159)", () => {
  let tabManager: TabStateManager;
  let tab: TabState;

  beforeEach(() => {
    tabManager = new TabStateManager();
    tab = tabManager.addTab("target-1234");
  });

  const invalidValues: Array<[string, unknown]> = [
    ["unknown word", "weird"],
    ["empty string", ""],
    ["wrong case", "Accept"],
    ["padded string", " dismiss "],
    ["non-string number", 123],
    ["missing value", undefined],
  ];

  for (const [label, value] of invalidValues) {
    it(`rejects ${label} without side effects`, async () => {
      const calls: RecordedCall[] = [];
      const cdp = createMockCdp(tabManager, calls);
      const seqBefore = tab.lastActionSeq;

      const res = await dispatchRequest(cdp, {
        method: "dialog",
        dialogResponse: value as never,
        tabId: "target-1234",
      });

      assert.ok(res.error, "invalid dialog action must return an error");
      assert.match(res.error?.message ?? "", /Invalid dialog action: .*Use "accept" or "dismiss"\./);
      assert.equal(res.result, undefined);
      assert.equal(tab.dialogHandler, null);
      assert.equal(tab.lastActionSeq, seqBefore);
      assert.equal(calls.length, 0, "no CDP calls may be made for invalid input");
    });
  }

  it("leaves a pending dialog untouched and makes no CDP calls", async () => {
    tab.pendingDialog = { type: "confirm", message: "sure?" };
    const calls: RecordedCall[] = [];
    const cdp = createMockCdp(tabManager, calls);
    const seqBefore = tab.lastActionSeq;

    const res = await dispatchRequest(cdp, {
      method: "dialog",
      dialogResponse: "dismiss-all" as never,
      tabId: "target-1234",
    });

    assert.ok(res.error);
    assert.equal(res.result, undefined);
    assert.deepEqual(tab.pendingDialog, { type: "confirm", message: "sure?" });
    assert.equal(tab.dialogHandler, null);
    assert.equal(tab.lastActionSeq, seqBefore);
    assert.equal(calls.length, 0);
  });
});

describe("Page dialog events update pendingDialog", () => {
  let tabManager: TabStateManager;
  let tab: TabState;
  let calls: RecordedCall[];
  let conn: CdpConnection;

  beforeEach(() => {
    tabManager = new TabStateManager();
    tab = tabManager.addTab("target-1234");
    calls = [];
    conn = new CdpConnection("127.0.0.1", 9222, tabManager, undefined, { autoReconnect: false });
    conn.sessionCommand = async <T = unknown>(_targetId: string, method: string, params: any = {}): Promise<T> => {
      calls.push({ method, params });
      return {} as T;
    };
  });

  /** handleSessionEvent 是私有方法，测试里按运行时形态直接调用。 */
  function fireSessionEvent(event: Record<string, unknown>): Promise<void> {
    return (conn as any).handleSessionEvent("target-1234", event);
  }

  it("records an opening dialog even when no handler is armed", async () => {
    await fireSessionEvent({
      method: "Page.javascriptDialogOpening",
      params: { type: "confirm", message: "sure?" },
    });

    assert.deepEqual(tab.pendingDialog, { type: "confirm", message: "sure?" });
    assert.equal(calls.length, 0, "unarmed dialogs are left open for the next command");
  });

  it("defaults to alert with an empty message when params are missing", async () => {
    await fireSessionEvent({ method: "Page.javascriptDialogOpening", params: {} });

    assert.deepEqual(tab.pendingDialog, { type: "alert", message: "" });
  });

  it("clears pendingDialog after an armed handler answers the dialog", async () => {
    tab.dialogHandler = { accept: true, promptText: "typed-answer" };

    await fireSessionEvent({
      method: "Page.javascriptDialogOpening",
      params: { type: "prompt", message: "name?" },
    });

    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, "Page.handleJavaScriptDialog");
    assert.deepEqual(calls[0].params, { accept: true, promptText: "typed-answer" });
    assert.equal(tab.pendingDialog, null);
  });

  it("clears pendingDialog when Chrome reports the dialog as closed", async () => {
    tab.pendingDialog = { type: "alert", message: "hi" };

    await fireSessionEvent({ method: "Page.javascriptDialogClosed", params: { result: false } });

    assert.equal(tab.pendingDialog, null);
  });

  it("lets a later dialog command handle a recorded opening dialog", async () => {
    await fireSessionEvent({
      method: "Page.javascriptDialogOpening",
      params: { type: "alert", message: "cert alert" },
    });

    const res = await dispatchRequest(createMockCdp(tabManager, calls), {
      method: "dialog",
      dialogResponse: "accept",
      tabId: "target-1234",
    });

    assert.ifError(res.error);
    assert.deepEqual(res.result?.dialogInfo, {
      type: "alert",
      message: "cert alert",
      handled: true,
    });
    assert.equal(tab.pendingDialog, null);
  });
});
