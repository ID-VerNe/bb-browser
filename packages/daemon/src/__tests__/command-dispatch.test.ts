import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { COMMAND_TIMEOUT, type Request } from "@bb-browser/shared";
import {
  convertBuildDomTreeResult,
  dispatchRequest,
  parseRef,
  resolveRequestTimeoutMs,
  shiftedPrintableKey,
} from "../command-dispatch.js";
import { CdpConnection, type CdpTargetInfo } from "../cdp-connection.js";
import { TabStateManager } from "../tab-state.js";

type RecordedCommand = {
  scope: "browser" | "session";
  targetId?: string;
  method: string;
  params: Record<string, unknown>;
};

class FakeCdp {
  readonly tabManager = new TabStateManager();
  readonly target: CdpTargetInfo = {
    id: "target-background",
    type: "page",
    title: "Example",
    url: "https://example.com",
  };
  readonly commands: RecordedCommand[] = [];
  /** Timeout budgets passed to evaluateJsonSafe (eval --timeout, #183). */
  readonly evalTimeouts: Array<number | undefined> = [];
  currentTargetId: string | undefined;

  /**
   * Result returned by the arrival-probe read. `null` simulates an
   * inconclusive read (navigation destroyed the context, or the probe token no
   * longer matches).
   */
  probe: { seen: boolean; visibility: string } | null = { seen: true, visibility: "visible" };
  /** Result returned by the scroll script. */
  scrollResult: { scrolled: boolean; x: number; y: number } = { scrolled: true, x: 0, y: 200 };
  /** Result returned by the insertTextIntoNode focus script. */
  focusResult: { focused: boolean; tag?: string } = { focused: true };
  /** State model for the element targeted by check/uncheck. */
  checkModel: {
    kind: "native" | "aria" | "property" | "none";
    state: string | null;
    tag: string;
    type: string;
    role: string;
    disabled: boolean;
    /** What the page does when toggled: toggle, revert (React controlled), none, or replace the node. */
    onToggle: "toggle" | "revert" | "none" | "replace";
    /** Whether the resolved node is still in the DOM (false after a re-render replacement). */
    connected: boolean;
  } = {
    kind: "native",
    state: "false",
    tag: "input",
    type: "checkbox",
    role: "",
    disabled: false,
    onToggle: "toggle",
    connected: true,
  };
  /** How many times the page-side check apply script ran. */
  checkApplyCalls = 0;
  /** Simulates Browser.getWindowForTarget failing when set to `null`. */
  windowInfo: Record<string, unknown> | null = {
    windowId: 7,
    bounds: { left: -3200, top: -3200, width: 1920, height: 1080, windowState: "normal" },
  };
  /** Simulates Browser.setWindowBounds being rejected. */
  failRestore = false;
  /** Simulates Target.activateTarget failing (target died mid-command). */
  failActivate = false;
  /** `document.visibilityState` returned to tab_select and screenshot probes. */
  visibilityState = "visible";
  /** Simulates a Runtime.evaluate failure while reading visibilityState. */
  failVisibilityRead = false;

  /** Token of the most recently armed probe (echoed back on read). */
  lastProbeToken: string | null = null;
  /**
   * Readings for successive probe reads, consumed front to back. The first
   * click arms one probe; a hard activation arms a second one for the replay, so
   * `{seen: false}` followed by `{seen: true}` is "the press was dropped, the
   * replay landed". Falls back to `probe` once the queue is empty.
   */
  probeQueue: Array<{ seen: boolean; visibility: string } | null> = [];
  /** Every Browser.setWindowBounds call, in order. */
  readonly restoredBounds: Array<Record<string, unknown>> = [];
  /** Simulates `Emulation.setFocusEmulationEnabled` being rejected. */
  failEmulation = false;
  /** Whether the ref's node lives in the top document (see getInteractablePoint). */
  topFrame = true;
  /** Whether elementFromPoint at the click point resolves to ordinary content. */
  hitTopDocument = true;
  /**
   * Per-backend-node viewport points for drag (two refs at distinct
   * coordinates). Nodes without an override fall back to (100, 200).
   */
  pointByBackendNodeId: Record<
    number,
    { x: number; y: number; topFrame?: boolean; hitIsContent?: boolean }
  > = {};
  /** Frame id reported by `frame <selector>` (DOM.describeNode). */
  frameIdForSelector = "frame-1";
  /** Frame id -> default execution context id known to the connection double. */
  readonly frameContexts = new Map<string, number>([["frame-1", 101]]);
  /** Report an unresolvable frame offset (null) for a ref inside a frame. */
  failFrameOffset = false;
  /** Throw on the Nth `mousePressed` (simulates the target dying mid-replay). */
  failAtPress: number | null = null;
  /** Return a stale probe token (simulates a probe left over from a navigation). */
  staleProbeToken = false;
  /** Throw from the probe read (simulates a destroyed execution context). */
  probeReadThrows = false;
  /** Raw base64 returned by Page.captureScreenshot. */
  screenshotData = "Zm9v";
  /** Every Page.captureScreenshot request, in call order. */
  readonly screenshotCalls: Array<Record<string, unknown>> = [];
  /** Optional Page.captureScreenshot override, e.g. to hang the first call. */
  screenshotHandler?: (
    params: Record<string, unknown>,
    callIndex: number,
  ) => Promise<{ data: string }>;
  /** Canned getBoundingClientRect result for element-clip screenshots. */
  elementRect: { left: number; top: number; width: number; height: number } | null = {
    left: 12,
    top: 34,
    width: 200,
    height: 80,
  };
  /** Every Page.printToPDF request, in call order. */
  readonly pdfCalls: Array<Record<string, unknown>> = [];
  /** Raw base64 returned by Page.printToPDF. */
  pdfData = "PDFDATA";
  /** Optional Page.printToPDF override. */
  pdfHandler?: (params: Record<string, unknown>) => Promise<{ data: string }>;
  /** Result returned by Page.getLayoutMetrics. */
  layoutMetrics: Record<string, unknown> = {};
  /** Result returned by Page.getResourceTree. */
  resourceTree: Record<string, unknown> = { frame: { id: "main-frame" }, resources: [] };
  /** Optional handler for Page.getResourceContent. */
  resourceContentHandler?: (params: { frameId: string; url: string }) => Promise<{ content: string }>;
  /** Optional canned result returned when buildSnapshot evaluates buildDomTree. */
  buildDomTreeResult?: Record<string, unknown>;
  /** Every args object passed to buildDomTree via buildSnapshot, in call order. */
  readonly buildDomTreeArgs: Array<Record<string, unknown>> = [];
  /** Count of CLEANUP_HIGHLIGHTS_SCRIPT evaluations. */
  highlightCleanupCalls = 0;
  /**
   * Canned result for the page-side locator collector (`__bbCollect`).
   * Defaults to an empty match set; tests set `count`/`items` to simulate
   * zero/multiple/truncated matches.
   */
  locatorCollectResult?: { count: number; items: Array<Record<string, unknown>> };
  /** objectId returned for `__bbMatchAll` node selection (returnByValue:false). */
  locatorObjectId = "loc-object-1";
  /** backendNodeId returned by DOM.describeNode for the selected locator node. */
  locatorBackendId = 77;
  /** Every locator collector expression evaluated, in call order. */
  readonly locatorExpressions: string[] = [];
  private lastResolveArgs: { index?: number; warnCandidates?: boolean } = {};
  private pressCount = 0;

  constructor() {
    const tab = this.tabManager.addTab(this.target.id);
    tab.refs["1"] = {
      backendDOMNodeId: 42,
      role: "button",
      name: "Submit",
      tagName: "button",
    };
  }

  /**
   * Additional page targets, in tab order. `this.target` is always index 0, so
   * these start at index 1 — matching what `tab list` would report.
   */
  readonly extraTargets: CdpTargetInfo[] = [];

  /** Register another page target and return its short ID. */
  addTarget(id: string, url: string, title = url): string {
    const info: CdpTargetInfo = { id, type: "page", title, url };
    this.extraTargets.push(info);
    return this.tabManager.addTab(id).shortId;
  }

  async ensurePageTarget(tabRef?: string | number): Promise<CdpTargetInfo> {
    const targets = [this.target, ...this.extraTargets];
    if (tabRef !== undefined) {
      // Mirrors CdpConnection: short ID, then full target ID, then numeric index.
      const needle = String(tabRef);
      const resolved = this.tabManager.resolveShortId(needle) ?? needle;
      const hit = targets.find((t) => t.id === resolved) ?? targets[Number(needle)];
      if (!hit) throw new Error(`Tab not found: ${needle}`);
      this.currentTargetId = hit.id;
      return hit;
    }
    this.currentTargetId = this.target.id;
    return this.target;
  }

  async browserCommand<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    this.commands.push({ scope: "browser", method, params });
    if (method === "Browser.getWindowForTarget") {
      if (this.windowInfo === null) throw new Error("Browser.getWindowForTarget unavailable");
      return this.windowInfo as T;
    }
    if (method === "Browser.setWindowBounds") {
      this.restoredBounds.push(params as Record<string, unknown>);
      if (this.failRestore) throw new Error("Browser.setWindowBounds rejected");
    }
    if (method === "Target.activateTarget" && this.failActivate) {
      throw new Error("Target.activateTarget failed");
    }
    return {} as T;
  }

  async evaluate<T = unknown>(
    targetId: string,
    expression: string,
    returnByValue = true,
    contextId?: number,
  ): Promise<T> {
    this.commands.push({
      scope: "session",
      targetId,
      method: "Runtime.evaluate",
      params: { expression, returnByValue, ...(contextId !== undefined ? { contextId } : {}) },
    });
    if (expression.includes("globalThis.__bbBuildDomTree")) {
      if (expression.includes("return { hit: true")) {
        return { hit: false } as T;
      }
      const match = /return fn\((\{[\s\S]*?\})\)/.exec(expression);
      if (match) {
        this.buildDomTreeArgs.push(JSON.parse(match[1]) as Record<string, unknown>);
      }
      return (this.buildDomTreeResult ?? { rootId: "0", map: { "0": { tagName: "body" } } }) as T;
    }
    if (expression.includes("return __bbMatchAll(__args).length;")) {
      this.locatorExpressions.push(expression);
      return (this.locatorCollectResult?.count ?? 0) as T;
    }
    if (expression.includes("return __bbCollect(__args);")) {
      this.locatorExpressions.push(expression);
      return (this.locatorCollectResult ?? { count: 0, items: [] }) as T;
    }
    if (expression === "document.visibilityState") {
      if (this.failVisibilityRead) throw new Error("Execution context was destroyed");
      return this.visibilityState as T;
    }
    const token = /token: "([^"]+)"/.exec(expression)?.[1] ?? null;
    if (expression.includes("addEventListener")) {
      this.lastProbeToken = token;
      return true as T;
    }
    if (expression.includes("guard.token")) {
      if (this.probeReadThrows) throw new Error("Execution context was destroyed");
      const queued = this.probeQueue.length > 0 ? this.probeQueue.shift() : undefined;
      const reading = queued === undefined ? this.probe : queued;
      if (reading === null) {
        return { token: null, seen: false, visibility: "hidden" } as T;
      }
      const token = this.staleProbeToken ? "bb-probe-stale" : this.lastProbeToken;
      return { token, ...reading } as T;
    }
    if (expression.includes("playwright-highlight-container")) {
      this.highlightCleanupCalls += 1;
      return this.visibilityState as T;
    }
    if (expression.includes("scrollBy")) return this.scrollResult as T;
    if (expression.includes("element.clientLeft")) {
      return (this.failFrameOffset ? undefined : { x: 10, y: 20 }) as T;
    }
    if (expression.includes("elementFromPoint")) return this.hitTopDocument as T;
    return undefined as T;
  }

  async evaluateJsonSafe<T = unknown>(
    targetId: string,
    expression: string,
    contextId?: number,
    timeoutMs?: number,
  ): Promise<T> {
    this.evalTimeouts.push(timeoutMs);
    return this.evaluate(targetId, expression, true, contextId);
  }

  getFrameExecutionContextId(_targetId: string, frameId: string): number | undefined {
    return this.frameContexts.get(frameId);
  }

  /** Mirrors CdpConnection.pageCommand: forwards exact CDP params without frameId injection. */
  async pageCommand<T = unknown>(
    targetId: string,
    method: string,
    params: Record<string, unknown> = {},
  ): Promise<T> {
    return this.sessionCommand<T>(targetId, method, params);
  }

  async sessionCommand<T = unknown>(
    targetId: string,
    method: string,
    params: Record<string, unknown> = {},
  ): Promise<T> {
    this.commands.push({ scope: "session", targetId, method, params });

    if (method === "Runtime.evaluate" && String(params.expression ?? "").includes("element.clientLeft")) {
      return (this.failFrameOffset
        ? { result: { value: null } }
        : { result: { value: { x: 10, y: 20 } } }) as T;
    }
    if (
      method === "Runtime.evaluate" &&
      params.returnByValue === false &&
      String(params.expression ?? "").includes("__bbResolve(__args)")
    ) {
      const expr = String(params.expression ?? "");
      this.locatorExpressions.push(expr);
      const argsMatch = /const __args = (\{[\s\S]*?\});/.exec(expr);
      if (argsMatch) {
        try {
          this.lastResolveArgs = JSON.parse(argsMatch[1]) as {
            index?: number;
            warnCandidates?: boolean;
          };
        } catch {
          this.lastResolveArgs = {};
        }
      } else {
        this.lastResolveArgs = {};
      }
      return { result: { objectId: "loc-wrapper-1", subtype: "object" } } as T;
    }
    if (
      method === "Runtime.getProperties" &&
      params.objectId === "loc-wrapper-1"
    ) {
      const collected = this.locatorCollectResult ?? { count: 0, items: [] };
      const count = collected.count;
      const idx = typeof this.lastResolveArgs.index === "number" ? this.lastResolveArgs.index : 0;
      if (count === 0) {
        return {
          result: [
            { name: "meta", value: { type: "string", value: JSON.stringify({ count: 0 }) } },
            { name: "element", value: { type: "object", subtype: "null" } },
          ],
        } as T;
      }
      if (idx < 0 || idx >= count) {
        return {
          result: [
            {
              name: "meta",
              value: { type: "string", value: JSON.stringify({ count, outOfRange: true }) },
            },
            { name: "element", value: { type: "object", subtype: "null" } },
          ],
        } as T;
      }
      const selected = collected.items[idx] ?? collected.items[0];
      const candidates =
        count > 1 && idx === 0 && this.lastResolveArgs.warnCandidates === true
          ? collected.items.slice(0, 3)
          : undefined;
      return {
        result: [
          {
            name: "meta",
            value: {
              type: "string",
              value: JSON.stringify({ count, selected, candidates }),
            },
          },
          { name: "element", value: { type: "object", objectId: this.locatorObjectId } },
        ],
      } as T;
    }
    if (
      method === "Runtime.evaluate" &&
      params.returnByValue === false &&
      String(params.expression ?? "").includes("__bbMatchAll")
    ) {
      return { result: { objectId: this.locatorObjectId, subtype: "object" } } as T;
    }
    if (method === "Emulation.setFocusEmulationEnabled" && this.failEmulation) {
      throw new Error("Emulation.setFocusEmulationEnabled failed");
    }
    if (method === "Input.dispatchMouseEvent" && params.type === "mousePressed") {
      this.pressCount += 1;
      if (this.failAtPress !== null && this.pressCount === this.failAtPress) {
        throw new Error("Target closed");
      }
    }
    if (method === "DOM.resolveNode") {
      const backendId = params.backendNodeId as number | undefined;
      const objectId =
        backendId !== undefined && this.pointByBackendNodeId[backendId]
          ? `object-${backendId}`
          : "object-1";
      return { object: { objectId } } as T;
    }
    if (method === "Page.captureScreenshot") {
      const callIndex = this.screenshotCalls.length;
      this.screenshotCalls.push(params);
      if (this.screenshotHandler) {
        return (await this.screenshotHandler(params, callIndex)) as T;
      }
      return { data: this.screenshotData } as T;
    }
    if (method === "Page.printToPDF") {
      this.pdfCalls.push(params);
      if (this.pdfHandler) {
        return (await this.pdfHandler(params)) as T;
      }
      return { data: this.pdfData } as T;
    }
    if (method === "Page.getLayoutMetrics") {
      return this.layoutMetrics as T;
    }
    if (method === "Page.getResourceTree") {
      return { frameTree: this.resourceTree } as T;
    }
    if (method === "Page.getResourceContent") {
      if (this.resourceContentHandler) {
        return (await this.resourceContentHandler(params as { frameId: string; url: string })) as T;
      }
      return { content: "" } as T;
    }
    if (method === "Runtime.callFunctionOn") {
      const fn = String(params.functionDeclaration ?? "");
      if (fn.includes("__bb_element_clip_rect__")) {
        return { result: { value: this.elementRect } } as T;
      }
      if (fn.includes("focused:")) {
        return { result: { value: this.focusResult } } as T;
      }
      if (fn.includes("__bbCheckApply")) {
        this.checkApplyCalls += 1;
        const args = params.arguments as Array<{ value?: unknown }> | undefined;
        const desired = Boolean(args?.[0]?.value);
        const want = desired ? "true" : "false";
        const m = this.checkModel;
        const before = m.kind === "none" ? null : m.state;
        let dispatched = false;
        if (before !== null && before !== want) {
          dispatched = true;
          if (m.onToggle === "toggle") m.state = want;
          if (m.onToggle === "replace") {
            // Re-render swaps the node: the old object keeps the wanted state
            // but is detached from the DOM.
            m.state = want;
            m.connected = false;
          }
        }
        return {
          result: {
            value: {
              kind: m.kind,
              state: before,
              tag: m.tag,
              type: m.type,
              role: m.role,
              disabled: m.disabled,
              dispatched,
            },
          },
        } as T;
      }
      if (fn.includes("__bbCheckRead")) {
        return {
          result: {
            value: {
              state: this.checkModel.kind === "none" ? null : this.checkModel.state,
              connected: this.checkModel.connected,
            },
          },
        } as T;
      }
      const objectId = String(params.objectId ?? "");
      const idMatch = /^object-(\d+)$/.exec(objectId);
      const override =
        idMatch !== null
          ? this.pointByBackendNodeId[Number(idMatch[1])]
          : undefined;
      if (override) {
        return {
          result: {
            value: {
              x: override.x,
              y: override.y,
              topFrame: override.topFrame ?? this.topFrame,
              hitIsContent: override.hitIsContent ?? this.hitTopDocument,
            },
          },
        } as T;
      }
      return {
        result: {
          value: { x: 100, y: 200, topFrame: this.topFrame, hitIsContent: this.hitTopDocument },
        },
      } as T;
    }
    if (method === "DOM.getDocument") return { root: { nodeId: 1 } } as T;
    if (method === "DOM.querySelector") return { nodeId: 2 } as T;
    if (method === "DOM.describeNode") {
      if (params.objectId === this.locatorObjectId) {
        return {
          node: { backendNodeId: this.locatorBackendId, nodeName: "BUTTON" },
        } as T;
      }
      return {
        node: {
          frameId: this.frameIdForSelector,
          nodeName: "IFRAME",
          attributes: ["id", "content", "src", "https://example.com/mainpage.html"],
        },
      } as T;
    }
    return {} as T;
  }
}

function fakeConnection(): FakeCdp & CdpConnection {
  return new FakeCdp() as unknown as FakeCdp & CdpConnection;
}

/** Fake connection with a focused textbox ref ("3") and a combobox ("2"). */
function withInputRefs(): FakeCdp & CdpConnection {
  const cdp = fakeConnection();
  const tab = cdp.tabManager.getTab(cdp.target.id)!;
  tab.refs["2"] = {
    backendDOMNodeId: 43, role: "combobox", name: "Fruit", tagName: "div",
  };
  tab.refs["3"] = {
    backendDOMNodeId: 44, role: "textbox", name: "Fruit", tagName: "input",
  };
  return cdp;
}

function lastIndexOf(list: RecordedCommand[], predicate: (cmd: RecordedCommand) => boolean): number {
  for (let i = list.length - 1; i >= 0; i -= 1) {
    if (predicate(list[i])) return i;
  }
  return -1;
}

function emulationToggles(cdp: FakeCdp): RecordedCommand[] {
  return cdp.commands.filter(
    (cmd) => cmd.method === "Emulation.setFocusEmulationEnabled",
  );
}

function activateCalls(cdp: FakeCdp): RecordedCommand[] {
  return cdp.commands.filter(
    (cmd) => cmd.scope === "browser" && cmd.method === "Target.activateTarget",
  );
}

function presses(cdp: FakeCdp): RecordedCommand[] {
  return cdp.commands.filter(
    (cmd) => cmd.method === "Input.dispatchMouseEvent" && cmd.params.type === "mousePressed",
  );
}

function keyEvents(cdp: FakeCdp): RecordedCommand[] {
  return cdp.commands.filter((cmd) => cmd.method === "Input.dispatchKeyEvent");
}

describe("dispatchRequest input focus", () => {
  it("soft-focuses a background target instead of activating the window", async () => {
    const cdp = fakeConnection();

    const response = await dispatchRequest(cdp, {
      method: "click",
      ref: "1",
    } satisfies Request);

    assert.equal(response.error, undefined);
    assert.equal(response.result?.tab, "ound");
    assert.equal(typeof response.result?.seq, "number");

    // The regression this guards: activation raises the OS window (#9).
    assert.equal(activateCalls(cdp).length, 0);

    // Focus emulation is forbidden here: it flips document.visibilityState to
    // "visible" on a real background tab, which resumes rAF/timers and makes the
    // drop detection in needsHardActivation unobservable.
    assert.equal(
      cdp.commands.filter((cmd) => cmd.method === "Emulation.setFocusEmulationEnabled").length,
      0,
    );

    const lifecycle = cdp.commands.find((cmd) => cmd.method === "Page.setWebLifecycleState");
    assert.equal(lifecycle?.params.state, "active");

    // Probe must be armed before the press, otherwise a dropped press looks
    // like a landing.
    const armIndex = cdp.commands.findIndex(
      (cmd) => cmd.method === "Runtime.evaluate" && String(cmd.params.expression).includes("__bbInputProbe"),
    );
    const pressIndex = cdp.commands.findIndex(
      (cmd) => cmd.method === "Input.dispatchMouseEvent" && cmd.params.type === "mousePressed",
    );
    assert.notEqual(armIndex, -1);
    assert.notEqual(pressIndex, -1);
    assert.ok(armIndex < pressIndex, "top-frame clicks must arm the probe");
    const call = cdp.commands.find((cmd) => cmd.method === "Runtime.callFunctionOn");
    assert.match(String(call?.params.functionDeclaration ?? ""), /window\.top/);

    assert.equal(presses(cdp).length, 1);
  });

  it("replays the click under focus emulation when the press is dropped on a hidden page", async () => {
    const cdp = fakeConnection();
    // First press dropped on a hidden page, replay delivered (#36).
    cdp.probeQueue = [
      { seen: false, visibility: "hidden" },
      { seen: true, visibility: "visible" },
    ];

    const response = await dispatchRequest(cdp, {
      method: "click",
      ref: "1",
    } satisfies Request);
    assert.equal(response.error, undefined);
    assert.equal(response.result?.replay, "delivered");

    // The window is never touched: moving it on-screen does not make a covered
    // window's tab renderable, and it would show the window (#17).
    assert.equal(activateCalls(cdp).length, 0);
    assert.equal(
      cdp.commands.filter((cmd) => cmd.method.startsWith("Browser.")).length,
      0,
      "hard activation must not move, activate or restore the window",
    );

    // Exactly one enable/disable pair, with the replay strictly between them.
    const toggles = emulationToggles(cdp);
    assert.deepEqual(
      toggles.map((cmd) => cmd.params.enabled),
      [true, false],
    );
    const enableIndex = cdp.commands.indexOf(toggles[0]);
    const disableIndex = cdp.commands.indexOf(toggles[1]);
    const lastPressIndex = lastIndexOf(
      cdp.commands,
      (cmd) => cmd.method === "Input.dispatchMouseEvent" && cmd.params.type === "mousePressed",
    );
    assert.ok(enableIndex < lastPressIndex, "emulation must be on before the replay");
    assert.ok(lastPressIndex < disableIndex, "emulation must be switched off after the replay");
    assert.equal(presses(cdp).length, 2);

    // The replay is verified by a second probe, so the reading is taken between
    // the replay and the disable.
    const probeReads = cdp.commands.filter((cmd) =>
      String(cmd.params.expression ?? "").includes("guard.token"),
    );
    assert.equal(probeReads.length, 2, "one probe for the press, one for the replay");
    assert.ok(
      cdp.commands.indexOf(probeReads[1]) > lastPressIndex &&
        cdp.commands.indexOf(probeReads[1]) < disableIndex,
      "the replay is read after it is dispatched and before emulation goes off",
    );
  });

  it("does not let a concurrent click steal the probe of the one in flight", async () => {
    const cdp = fakeConnection();
    // Both presses land: the point here is the probe pairing, not the replay.
    cdp.probeQueue = [
      { seen: true, visibility: "visible" },
      { seen: true, visibility: "visible" },
    ];

    const [first, second] = await Promise.all([
      dispatchRequest(cdp, { method: "click", ref: "1" } satisfies Request),
      dispatchRequest(cdp, { method: "click", ref: "1" } satisfies Request),
    ]);

    assert.equal(first.error, undefined);
    assert.equal(second.error, undefined);
    // One page-side probe slot: arming the second click's probe removes the
    // first one's listener, and the first read then sees a stale token — which
    // resolves to "inconclusive" and silently assumes the press landed.
    const probeCalls = cdp.commands
      .filter((cmd) => String(cmd.params.expression ?? "").includes("__bbInputProbeGuard"))
      .map((cmd) =>
        String(cmd.params.expression).includes("addEventListener") ? "arm" : "read",
      );
    assert.deepEqual(probeCalls, ["arm", "read", "arm", "read"], "probes must not interleave");
  });

  it("reports dropped when the renderer still drops the replay", async () => {
    const cdp = fakeConnection();
    // Still `hidden` after the toggle: the renderer threw the replay away, so
    // the click really did not land.
    cdp.probeQueue = [
      { seen: false, visibility: "hidden" },
      { seen: false, visibility: "hidden" },
    ];

    const response = await dispatchRequest(cdp, { method: "click", ref: "1" } satisfies Request);

    assert.equal(response.error, undefined);
    assert.equal(response.result?.replay, "dropped");
    assert.equal(presses(cdp).length, 2, "the replay is still attempted");
  });

  it("reports unverified when the page hides the replay from the probe", async () => {
    const cdp = fakeConnection();
    // The toggle worked (`visible`), yet nothing reached our capture listener:
    // the page swallowed it with its own earlier listener. The click did land.
    cdp.probeQueue = [
      { seen: false, visibility: "hidden" },
      { seen: false, visibility: "visible" },
    ];

    const response = await dispatchRequest(cdp, { method: "click", ref: "1" } satisfies Request);

    assert.equal(response.error, undefined);
    assert.equal(response.result?.replay, "unverified");
  });

  it("reports unknown when the replay cannot be verified", async () => {
    const cdp = fakeConnection();
    // The second read is inconclusive: the click navigated, or the context died.
    cdp.probeQueue = [{ seen: false, visibility: "hidden" }, null];

    const response = await dispatchRequest(cdp, { method: "click", ref: "1" } satisfies Request);

    assert.equal(response.error, undefined);
    assert.equal(response.result?.replay, "unknown");
  });

  it("reports skipped when focus emulation cannot be enabled", async () => {
    const cdp = fakeConnection();
    cdp.probe = { seen: false, visibility: "hidden" };
    cdp.failEmulation = true;

    const response = await dispatchRequest(cdp, { method: "click", ref: "1" } satisfies Request);

    assert.equal(response.error, undefined);
    assert.equal(response.result?.replay, "skipped");
    assert.equal(presses(cdp).length, 1);
  });

  it("omits replay when no fallback ran", async () => {
    const cdp = fakeConnection();

    const response = await dispatchRequest(cdp, { method: "click", ref: "1" } satisfies Request);

    assert.equal(response.result?.replay, undefined);
  });

  it("does not hard-activate on a hidden page that did receive the press", async () => {
    const cdp = fakeConnection();
    // Exactly the state a warmed-up document is in (#17): still `hidden`, but
    // input lands. Activating here would fire a second click.
    cdp.probe = { seen: true, visibility: "hidden" };

    const response = await dispatchRequest(cdp, { method: "click", ref: "1" } satisfies Request);

    assert.equal(response.error, undefined);
    // The probe has to be armed for the reading to mean anything: both
    // assertions below also hold when no probe is installed at all.
    assert.equal(
      cdp.commands.filter((cmd) => String(cmd.params.expression ?? "").includes("__bbInputProbeGuard")).length,
      2,
      "the probe must be armed and read",
    );
    assert.equal(presses(cdp).length, 1, "a landed press must not be replayed");
    assert.equal(emulationToggles(cdp).length, 0, "and must not toggle emulation");
  });

  it("does not activate when the probe misses but the page is visible", async () => {
    const cdp = fakeConnection();
    // A page that swallows the press via stopImmediatePropagation produces the
    // same `seen: false`, but activating here would reintroduce the bug.
    cdp.probe = { seen: false, visibility: "visible" };

    const response = await dispatchRequest(cdp, {
      method: "click",
      ref: "1",
    } satisfies Request);

    assert.equal(response.error, undefined);
    assert.equal(activateCalls(cdp).length, 0);
    assert.equal(presses(cdp).length, 1);
  });

  it("scrolls via script without dispatching wheel events or activating", async () => {
    const cdp = fakeConnection();

    const response = await dispatchRequest(cdp, {
      method: "scroll",
      direction: "down",
      pixels: 200,
    } satisfies Request);

    assert.equal(response.error, undefined);
    assert.equal(response.result?.tab, "ound");
    assert.equal(typeof response.result?.seq, "number");
    assert.deepEqual(response.result?.scrollOffset, { scrolled: true, x: 0, y: 200 });

    assert.equal(activateCalls(cdp).length, 0);
    assert.ok(cdp.commands.some((cmd) => cmd.method === "Page.setWebLifecycleState"));
    const inputEvents = cdp.commands.filter((cmd) => cmd.method === "Input.dispatchMouseEvent");
    assert.equal(inputEvents.length, 0);

    const scrollIndex = cdp.commands.findIndex(
      (cmd) => cmd.method === "Runtime.evaluate" && String(cmd.params.expression).includes("scrollBy"),
    );
    assert.notEqual(scrollIndex, -1);
    const expression = String(cdp.commands[scrollIndex].params.expression);
    assert.ok(expression.includes("deltaY = 200"));
    assert.ok(expression.includes("behavior: \"instant\""));
  });

  it("returns ok with scrolled=false at the boundary and the script pierces shadow roots (#357)", async () => {
    const cdp = fakeConnection();
    cdp.scrollResult = { scrolled: false, x: 0, y: 0 };

    const response = await dispatchRequest(cdp, {
      method: "scroll",
      direction: "down",
      pixels: 300,
    } satisfies Request);

    assert.equal(response.error, undefined);
    assert.deepEqual(response.result?.scrollOffset, { scrolled: false, x: 0, y: 0 });

    const scrollCall = cdp.commands.find(
      (cmd) => cmd.method === "Runtime.evaluate" && String(cmd.params.expression).includes("scrollBy"),
    );
    assert.ok(scrollCall, "a scroll script must be evaluated");
    const expression = String(scrollCall!.params.expression);
    // Shadow discovery: drill elementFromPoint through the host and cross the
    // shadow boundary while climbing, plus an explicit shadow BFS fallback.
    assert.match(expression, /shadowRoot\.elementFromPoint/);
    assert.match(expression, /getRootNode/);
    assert.match(expression, /node\.shadowRoot/);
  });

  it("rejects non-numeric pixels instead of interpolating them into the scroll script", async () => {
    const cdp = fakeConnection();

    const response = await dispatchRequest(cdp, {
      method: "scroll",
      direction: "down",
      pixels: "100);window.__pwned=1//",
    } as unknown as Request);

    assert.match(response.error?.message ?? "", /Invalid pixels/);
    const scrollScripts = cdp.commands.filter(
      (cmd) => String(cmd.params.expression ?? "").includes("scrollBy"),
    );
    assert.equal(scrollScripts.length, 0);
  });

  it("treats an inconclusive probe (navigation) as landed and never activates", async () => {
    const cdp = fakeConnection();
    // The click navigated: the new document has no probe, so the token does not
    // match and the reading is `null`.
    cdp.probe = null;

    const response = await dispatchRequest(cdp, {
      method: "click",
      ref: "1",
    } satisfies Request);

    assert.equal(response.error, undefined);
    assert.equal(activateCalls(cdp).length, 0);
    assert.equal(presses(cdp).length, 1);
  });

  it("does not read or move the window when hard activating", async () => {
    const cdp = fakeConnection();
    cdp.probe = { seen: false, visibility: "hidden" };
    // A window that cannot be inspected is no longer a reason to give up: the
    // fallback never needed the window in the first place.
    cdp.windowInfo = null;

    const response = await dispatchRequest(cdp, { method: "click", ref: "1" } satisfies Request);

    assert.equal(response.error, undefined);
    assert.equal(presses(cdp).length, 2);
    assert.deepEqual(
      emulationToggles(cdp).map((cmd) => cmd.params.enabled),
      [true, false],
    );
  });

  it("disables focus emulation even when the replayed click throws", async () => {
    const cdp = fakeConnection();
    cdp.probe = { seen: false, visibility: "hidden" };
    cdp.failAtPress = 2;

    // dispatchRequest rejects (the HTTP layer turns this into an error
    // response); what matters is that the emulation was switched back off.
    await assert.rejects(
      () => dispatchRequest(cdp, { method: "click", ref: "1" } satisfies Request),
      /Target closed/,
    );
    assert.deepEqual(
      emulationToggles(cdp).map((cmd) => cmd.params.enabled),
      [true, false],
    );
  });

  it("soft-focuses hover without arming a probe or pressing", async () => {
    const cdp = fakeConnection();

    const response = await dispatchRequest(cdp, {
      method: "hover",
      ref: "1",
    } satisfies Request);

    assert.equal(response.error, undefined);
    assert.equal(activateCalls(cdp).length, 0);
    assert.equal(presses(cdp).length, 0);
    assert.ok(cdp.commands.some((cmd) => cmd.method === "Page.setWebLifecycleState"));
    assert.equal(
      cdp.commands.filter((cmd) => String(cmd.params.expression ?? "").includes("__bbInputProbeGuard")).length,
      0,
    );
    const moves = cdp.commands.filter(
      (cmd) => cmd.method === "Input.dispatchMouseEvent" && cmd.params.type === "mouseMoved",
    );
    assert.equal(moves.length, 1);
  });

  it("sends exactly one mouseMoved per click (#47)", async () => {
    const cdp = fakeConnection();
    // The press lands, so no replay runs and the only moves are the click's own.
    cdp.probe = { seen: true, visibility: "visible" };

    const response = await dispatchRequest(cdp, { method: "click", ref: "1" } satisfies Request);

    assert.equal(response.error, undefined);
    const moves = cdp.commands.filter(
      (cmd) => cmd.method === "Input.dispatchMouseEvent" && cmd.params.type === "mouseMoved",
    );
    // A single `mouseMoved` costs ~5s on a hidden renderer (#47), so the
    // duplicate move that used to precede the press was a second 5s on every
    // click. The move the click branch does after arming the probe and before
    // the press already left the pointer on the point, so `mouseClick` must not
    // move it again.
    assert.equal(moves.length, 1, "one click must move the pointer exactly once");
    const moveIndex = cdp.commands.indexOf(moves[0]);
    const firstPressIndex = cdp.commands.findIndex(
      (cmd) => cmd.method === "Input.dispatchMouseEvent" && cmd.params.type === "mousePressed",
    );
    assert.ok(moveIndex < firstPressIndex, "the move must still precede the press");
    const press = cdp.commands[firstPressIndex];
    // Guard the *point*, not just the count: a move that lands somewhere else
    // would still satisfy `moves.length === 1` while clicking nothing.
    assert.equal(moves[0].params.x, press.params.x, "the move must target the same x as the press");
    assert.equal(moves[0].params.y, press.params.y, "the move must target the same y as the press");
  });

  it("keeps its own mouseMoved for the focus-emulation replay (#36)", async () => {
    const cdp = fakeConnection();
    cdp.probeQueue = [
      { seen: false, visibility: "hidden" },
      { seen: true, visibility: "visible" },
    ];

    const response = await dispatchRequest(cdp, { method: "click", ref: "1" } satisfies Request);
    assert.equal(response.result?.replay, "delivered");

    const moves = cdp.commands.filter(
      (cmd) => cmd.method === "Input.dispatchMouseEvent" && cmd.params.type === "mouseMoved",
    );
    // One for the click, one for the replay: after the focus-emulation toggle
    // the pointer position is re-asserted on purpose. Only the duplicate in
    // front of the first press is gone.
    assert.equal(moves.length, 2);
    const enableIndex = cdp.commands.indexOf(emulationToggles(cdp)[0]);
    assert.ok(
      cdp.commands.indexOf(moves[1]) > enableIndex,
      "the replay must still move the pointer after focus emulation is enabled",
    );
  });

  it("arms the probe in the ref's iframe window and replays there when the press is dropped", async () => {
    const cdp = fakeConnection();
    // `snap` pierces same-origin iframes, so a ref can point inside a child
    // frame while tab.activeFrameId is still null. On an off-screen headed
    // Chrome the tab is hidden, so the press is dropped; the probe has to live
    // in the frame's own window or it can never observe the press/replay (#179).
    cdp.topFrame = false;
    const tab = cdp.tabManager.getTab(cdp.target.id)!;
    tab.refs["1"].rootChain = [
      { kind: "frame", path: "html/body/iframe" },
      { path: "html/body/button" },
    ];
    cdp.probeQueue = [
      { seen: false, visibility: "hidden" },
      { seen: true, visibility: "visible" },
    ];

    const response = await dispatchRequest(cdp, { method: "click", ref: "1" } satisfies Request);

    assert.equal(response.error, undefined);
    assert.equal(response.result?.replay, "delivered");
    // Top coords = frame-local (100,200) + offset (10,20).
    const press = presses(cdp)[0];
    assert.equal(press.params.x, 110);
    assert.equal(press.params.y, 220);
    const probeCalls = cdp.commands.filter((cmd) =>
      String(cmd.params.expression ?? "").includes("__bbInputProbe"),
    );
    assert.ok(probeCalls.length > 0, "the iframe ref must still be probed");
    for (const call of probeCalls) {
      assert.match(
        String(call.params.expression),
        /"kind":"frame"/,
        "the probe must be scoped to the ref's frame chain, not the top window",
      );
    }
    assert.equal(presses(cdp).length, 2);
    assert.deepEqual(
      emulationToggles(cdp).map((cmd) => cmd.params.enabled),
      [true, false],
    );
  });

  it("skips the probe when the click point lands on a frame owner", async () => {
    const cdp = fakeConnection();
    // A ref on the <iframe> element itself belongs to the top document but its
    // centre is inside the child frame, where the top-window probe never sees
    // the press.
    cdp.hitTopDocument = false;
    cdp.probe = { seen: false, visibility: "hidden" };

    const response = await dispatchRequest(cdp, { method: "click", ref: "1" } satisfies Request);

    assert.equal(response.error, undefined);
    assert.equal(
      cdp.commands.filter((cmd) => String(cmd.params.expression ?? "").includes("__bbInputProbeGuard")).length,
      0,
    );
    assert.equal(activateCalls(cdp).length, 0);
    assert.equal(presses(cdp).length, 1);
  });

  it("treats a stale probe token as inconclusive and never activates", async () => {
    const cdp = fakeConnection();
    cdp.probe = { seen: false, visibility: "hidden" };
    cdp.staleProbeToken = true;

    const response = await dispatchRequest(cdp, { method: "click", ref: "1" } satisfies Request);

    assert.equal(response.error, undefined);
    assert.equal(activateCalls(cdp).length, 0);
    assert.equal(presses(cdp).length, 1);
  });

  it("treats a throwing probe read as inconclusive and never activates", async () => {
    const cdp = fakeConnection();
    cdp.probe = { seen: false, visibility: "hidden" };
    cdp.probeReadThrows = true;

    const response = await dispatchRequest(cdp, { method: "click", ref: "1" } satisfies Request);

    assert.equal(response.error, undefined);
    assert.equal(activateCalls(cdp).length, 0);
    assert.equal(presses(cdp).length, 1);
  });

  it("does not arm a probe when the ref cannot be resolved", async () => {
    const cdp = fakeConnection();

    await assert.rejects(
      () => dispatchRequest(cdp, { method: "click", ref: "99" } satisfies Request),
      /Unknown ref/,
    );
    assert.equal(
      cdp.commands.filter((cmd) => String(cmd.params.expression ?? "").includes("__bbInputProbeGuard")).length,
      0,
    );
    assert.equal(presses(cdp).length, 0);
  });

  it("scroll script resolves the root scroller before walking up from the viewport centre", async () => {
    const cdp = fakeConnection();

    await dispatchRequest(cdp, {
      method: "scroll",
      direction: "right",
      pixels: 120,
    } satisfies Request);

    const scrollIndex = cdp.commands.findIndex(
      (cmd) => cmd.method === "Runtime.evaluate" && String(cmd.params.expression).includes("scrollBy"),
    );
    assert.notEqual(scrollIndex, -1);
    const expression = String(cdp.commands[scrollIndex].params.expression);
    assert.ok(expression.includes("scrollingElement"));
    assert.ok(expression.includes("elementFromPoint"));
    assert.ok(expression.includes("deltaX = 120"));
    assert.ok(expression.includes("deltaY = 0"));
  });
});

describe("dispatchRequest fill/type focus", () => {
  function focusScript(cdp: FakeCdp): string {
    const cmd = cdp.commands.find(
      (entry) => entry.method === "Runtime.callFunctionOn"
        && String(entry.params.functionDeclaration ?? "").includes("focused:"),
    );
    assert.ok(cmd, "insertTextIntoNode must run the focus script");
    return String(cmd?.params.functionDeclaration);
  }

  it("drills from a non-focusable combobox wrapper to its inner input", async () => {
    const cdp = withInputRefs();

    const response = await dispatchRequest(cdp, {
      method: "type", ref: "2", text: "apple",
    } satisfies Request);

    assert.equal(response.error, undefined);
    assert.equal(cdp.commands.filter((cmd) => cmd.method === "DOM.focus").length, 0);

    const script = focusScript(cdp);
    assert.match(script, /isFocusable/);
    assert.match(script, /role=combobox/);
    assert.match(script, /input:not\(\[type=hidden\]\), textarea/);
    assert.match(script, /shadowRoot/);
    assert.match(script, /focused: true/);

    const inserted = cdp.commands.filter((cmd) => cmd.method === "Input.insertText");
    assert.equal(inserted.length, 1);
    assert.deepEqual(inserted[0].params, { text: "apple" });
  });

  it("does not rely on constructors from the element's realm", async () => {
    // A node inside an iframe has different HTML*Element constructors, so
    // `instanceof` would misclassify a perfectly good frame input as
    // unfocusable — the exact trap #172 had to fix in buildDomTree.
    const cdp = withInputRefs();
    await dispatchRequest(cdp, {
      method: "type", ref: "3", text: "realm",
    } satisfies Request);
    const script = focusScript(cdp);
    assert.doesNotMatch(script, /instanceof HTML/);
    assert.match(script, /tagName\(el\) === 'input'/);
  });

  it("throws a readable error when the page reports no focused target", async () => {
    const cdp = withInputRefs();
    cdp.focusResult = { focused: false, tag: "DIV[role=combobox]" };

    await assert.rejects(
      () => dispatchRequest(cdp, { method: "type", ref: "2", text: "apple" } satisfies Request),
      /Element is not focusable; target=DIV\[role=combobox\].*Use the inner input ref or a click first/,
    );
    assert.equal(cdp.commands.filter((cmd) => cmd.method === "DOM.focus").length, 0);
    assert.equal(cdp.commands.filter((cmd) => cmd.method === "Input.insertText").length, 0);
  });

  it("still inserts text for a normal input ref", async () => {
    const cdp = withInputRefs();

    const response = await dispatchRequest(cdp, {
      method: "fill", ref: "3", text: "pear",
    } satisfies Request);

    assert.equal(response.error, undefined);
    assert.equal(cdp.commands.filter((cmd) => cmd.method === "DOM.focus").length, 0);
    const inserted = cdp.commands.filter((cmd) => cmd.method === "Input.insertText");
    assert.equal(inserted.length, 1);
    assert.deepEqual(inserted[0].params, { text: "pear" });
  });

  it("does not focus or insert text when text is empty", async () => {
    const cdp = withInputRefs();

    const response = await dispatchRequest(cdp, {
      method: "fill", ref: "3", text: "",
    } satisfies Request);

    assert.equal(response.error, undefined);
    assert.equal(cdp.commands.filter((cmd) => cmd.method === "DOM.focus").length, 0);
    assert.equal(cdp.commands.filter((cmd) => cmd.method === "Input.insertText").length, 0);
  });

  it("dispatches Enter with a code and virtual key codes", async () => {
    const cdp = withInputRefs();

    const response = await dispatchRequest(cdp, {
      method: "press", key: "Enter",
    } satisfies Request);

    assert.equal(response.error, undefined);
    const keyDown = cdp.commands.find(
      (cmd) => cmd.method === "Input.dispatchKeyEvent" && cmd.params.type === "keyDown",
    );
    assert.equal(keyDown?.params.code, "Enter");
    assert.equal(keyDown?.params.windowsVirtualKeyCode, 13);
    assert.equal(keyDown?.params.nativeVirtualKeyCode, 13);
  });

  it("dispatches Control+V as a modifier chord and never types a literal V (#201)", async () => {
    const cdp = withInputRefs();

    const response = await dispatchRequest(cdp, {
      method: "press", key: "Control+V",
    } satisfies Request);

    assert.equal(response.error, undefined);
    const events = keyEvents(cdp);
    assert.deepEqual(
      events.map((e) => e.params.type),
      ["keyDown", "keyDown", "keyUp", "keyUp"],
      "Control down, V down, V up, Control up — no char event",
    );

    const [ctrlDown, vDown, vUp, ctrlUp] = events;
    assert.equal(ctrlDown.params.key, "Control");
    assert.equal(ctrlDown.params.code, "ControlLeft");
    assert.equal(ctrlDown.params.windowsVirtualKeyCode, 17);
    assert.equal(ctrlDown.params.modifiers, 0);

    assert.equal(vDown.params.key, "V");
    assert.equal(vDown.params.code, "KeyV");
    assert.equal(vDown.params.windowsVirtualKeyCode, 86);
    assert.equal(vDown.params.modifiers, 2, "V keydown carries the Ctrl bit");
    assert.equal(vUp.params.modifiers, 2, "V keyup still reports Ctrl held");
    assert.equal(ctrlUp.params.modifiers, 0, "release reports no remaining modifiers");

    assert.equal(
      events.some((e) => e.params.type === "char"),
      false,
      "no char event for a Ctrl shortcut",
    );
    assert.equal(
      cdp.commands.some((cmd) => cmd.method === "Input.insertText"),
      false,
      "no text insertion for a paste chord",
    );

    // The daemon must surface the native-paste limitation instead of claiming
    // the clipboard was pasted.
    assert.match(String(response.result?.warning ?? ""), /粘贴/);
    assert.ok(
      typeof response.result?.tab === "string" && response.result.tab.length > 0,
    );
    assert.equal(typeof response.result?.seq, "number");
  });

  it("accepts the CLI split shape {key:'v', modifiers:['Control']} and ctrl alias", async () => {
    const cdp = withInputRefs();

    const response = await dispatchRequest(cdp, {
      method: "press", key: "v", modifiers: ["ctrl"],
    } satisfies Request);

    assert.equal(response.error, undefined);
    const events = keyEvents(cdp);
    const vDown = events.find(
      (e) => e.params.type === "keyDown" && e.params.key === "v",
    );
    assert.ok(vDown, "main V keydown present");
    assert.equal(vDown?.params.modifiers, 2);
    assert.equal(events.some((e) => e.params.type === "char"), false);
    assert.match(String(response.result?.warning ?? ""), /粘贴/);
  });

  it("maps Meta+V, Shift+Tab and Control+A with correct bits and no char", async () => {
    const meta = withInputRefs();
    const metaResp = await dispatchRequest(meta, { method: "press", key: "Meta+V" } satisfies Request);
    const metaV = keyEvents(meta).find(
      (e) => e.params.type === "keyDown" && e.params.key === "V",
    );
    assert.equal(metaV?.params.modifiers, 4);
    assert.equal(metaV?.params.code, "KeyV");
    assert.match(String(metaResp.result?.warning ?? ""), /粘贴/);

    const shiftTab = withInputRefs();
    await dispatchRequest(shiftTab, { method: "press", key: "Shift+Tab" } satisfies Request);
    const tabDown = keyEvents(shiftTab).find(
      (e) => e.params.type === "keyDown" && e.params.key === "Tab",
    );
    assert.equal(tabDown?.params.modifiers, 8);
    assert.equal(tabDown?.params.code, "Tab");
    assert.equal(tabDown?.params.windowsVirtualKeyCode, 9);

    const ctrlA = withInputRefs();
    const respA = await dispatchRequest(ctrlA, { method: "press", key: "Control+A" } satisfies Request);
    const aDown = keyEvents(ctrlA).find(
      (e) => e.params.type === "keyDown" && e.params.key === "A",
    );
    assert.equal(aDown?.params.modifiers, 2);
    assert.equal(keyEvents(ctrlA).some((e) => e.params.type === "char"), false);
    assert.equal(respA.result?.warning, undefined, "select-all is not a paste chord");
  });

  it("resolves lowercase named keys (ctrl+arrowleft) to the right vk", async () => {
    const cdp = withInputRefs();
    await dispatchRequest(cdp, { method: "press", key: "ctrl+arrowleft" } satisfies Request);
    const arrowDown = keyEvents(cdp).find(
      (e) => e.params.type === "keyDown" && e.params.key === "arrowleft",
    );
    assert.ok(arrowDown);
    assert.equal(arrowDown?.params.code, "ArrowLeft");
    assert.equal(arrowDown?.params.windowsVirtualKeyCode, 37);
    assert.equal(arrowDown?.params.modifiers, 2);
  });

  it("still sends a char event for an unmodified single key (no regression)", async () => {
    const cdp = withInputRefs();

    const response = await dispatchRequest(cdp, {
      method: "press", key: "a",
    } satisfies Request);

    assert.equal(response.error, undefined);
    const events = keyEvents(cdp);
    assert.deepEqual(
      events.map((e) => e.params.type),
      ["keyDown", "char", "keyUp"],
    );
    const char = events.find((e) => e.params.type === "char");
    assert.equal(char?.params.text, "a");
    assert.equal(char?.params.modifiers, 0);
    const down = events.find((e) => e.params.type === "keyDown");
    assert.equal(down?.params.code, "KeyA");
    assert.equal(down?.params.windowsVirtualKeyCode, 65);
  });

  it("sends an uppercase char for Shift+letter", async () => {
    const cdp = withInputRefs();
    await dispatchRequest(cdp, { method: "press", key: "Shift+V" } satisfies Request);
    const char = keyEvents(cdp).find((e) => e.params.type === "char");
    assert.equal(char?.params.text, "V");
    assert.equal(char?.params.modifiers, 8);
  });

  it("rejects a misspelled modifier instead of typing the literal main key (#201 review)", async () => {
    const cdp = withInputRefs();

    const response = await dispatchRequest(cdp, {
      method: "press", key: "Crtl+V",
    } satisfies Request);

    assert.ok(response.error, "a typo must produce an error");
    assert.match(String(response.error?.message ?? ""), /Crtl/);
    assert.match(String(response.error?.message ?? ""), /Control/);
    assert.deepEqual(keyEvents(cdp), [], "no key events are dispatched");
  });

  it("dispatches a modifier-only chord (Control+Shift) without a main key", async () => {
    const cdp = withInputRefs();

    const response = await dispatchRequest(cdp, {
      method: "press", key: "Control+Shift",
    } satisfies Request);

    assert.equal(response.error, undefined);
    const events = keyEvents(cdp);
    assert.deepEqual(
      events.map((e) => [e.params.type, e.params.key]),
      [
        ["keyDown", "Control"],
        ["keyDown", "Shift"],
        ["keyUp", "Shift"],
        ["keyUp", "Control"],
      ],
    );
    assert.equal(events.some((e) => e.params.type === "char"), false);
  });
});

describe("dispatchRequest press shifted US characters (#210)", () => {
  // [physical main key, shifted produced char, physical code, vk]
  const SHIFTED: Array<[string, string, string, number]> = [
    ["1", "!", "Digit1", 49],
    ["2", "@", "Digit2", 50],
    ["3", "#", "Digit3", 51],
    ["4", "$", "Digit4", 52],
    ["5", "%", "Digit5", 53],
    ["6", "^", "Digit6", 54],
    ["7", "&", "Digit7", 55],
    ["8", "*", "Digit8", 56],
    ["9", "(", "Digit9", 57],
    ["0", ")", "Digit0", 48],
    ["`", "~", "Backquote", 192],
    ["-", "_", "Minus", 189],
    ["=", "+", "Equal", 187],
    ["[", "{", "BracketLeft", 219],
    ["]", "}", "BracketRight", 221],
    ["\\", "|", "Backslash", 220],
    [";", ":", "Semicolon", 186],
    ["'", '"', "Quote", 222],
    [",", "<", "Comma", 188],
    [".", ">", "Period", 190],
    ["/", "?", "Slash", 191],
  ];

  for (const [physical, shifted, code, vk] of SHIFTED) {
    it(`Shift+${physical} sends key/text "${shifted}" with physical ${code}/${vk}`, async () => {
      const cdp = withInputRefs();
      const response = await dispatchRequest(cdp, {
        method: "press",
        key: `Shift+${physical}`,
      } satisfies Request);

      assert.equal(response.error, undefined);
      const events = keyEvents(cdp);
      const char = events.find((e) => e.params.type === "char");
      assert.ok(char, `Shift+${physical} must emit a char event`);
      assert.equal(char?.params.key, shifted, "char event key is the shifted char");
      assert.equal(char?.params.text, shifted, "char text is the shifted char");
      assert.equal(char?.params.modifiers, 8, "char carries the Shift bit");

      const down = events.find(
        (e) => e.params.type === "keyDown" && e.params.key === shifted,
      );
      assert.ok(down, `main keyDown uses shifted key "${shifted}"`);
      assert.equal(down?.params.code, code, "code stays the physical key");
      assert.equal(down?.params.windowsVirtualKeyCode, vk);
      assert.equal(down?.params.nativeVirtualKeyCode, vk);
      assert.equal(down?.params.modifiers, 8);

      const up = events.find(
        (e) => e.params.type === "keyUp" && e.params.key === shifted,
      );
      assert.ok(up, "keyUp uses the shifted key");
      assert.equal(up?.params.code, code);
    });
  }

  it("Shift+a sends A in both key and char and keeps KeyA/vk65", async () => {
    const cdp = withInputRefs();
    await dispatchRequest(cdp, { method: "press", key: "Shift+a" } satisfies Request);

    const events = keyEvents(cdp);
    const char = events.find((e) => e.params.type === "char");
    assert.equal(char?.params.key, "A");
    assert.equal(char?.params.text, "A");
    const down = events.find(
      (e) => e.params.type === "keyDown" && e.params.key === "A",
    );
    assert.equal(down?.params.code, "KeyA");
    assert.equal(down?.params.windowsVirtualKeyCode, 65);
  });

  it("unshifted digits, punctuation and letters keep the original character", async () => {
    for (const key of ["1", "/", ";", "a"]) {
      const cdp = withInputRefs();
      await dispatchRequest(cdp, { method: "press", key } satisfies Request);
      const char = keyEvents(cdp).find((e) => e.params.type === "char");
      assert.equal(char?.params.text, key, `plain ${key} inserts itself`);
      assert.equal(char?.params.key, key);
      assert.equal(char?.params.modifiers, 0);
    }
  });

  it("Shift+/ without the shifted key still resolves the physical Slash code/vk", async () => {
    const cdp = withInputRefs();
    await dispatchRequest(cdp, { method: "press", key: "/" } satisfies Request);
    const down = keyEvents(cdp).find((e) => e.params.type === "keyDown");
    assert.equal(down?.params.code, "Slash");
    assert.equal(down?.params.windowsVirtualKeyCode, 191);
  });

  it("Control+Shift+1 is a shortcut chord: no char event and physical key stays 1", async () => {
    const cdp = withInputRefs();
    const response = await dispatchRequest(cdp, {
      method: "press",
      key: "Control+Shift+1",
    } satisfies Request);

    assert.equal(response.error, undefined);
    const events = keyEvents(cdp);
    assert.equal(
      events.some((e) => e.params.type === "char"),
      false,
      "Ctrl/Alt/Meta chords never emit a char event (#201)",
    );
    const mainDown = events.find(
      (e) => e.params.type === "keyDown" && e.params.key === "1",
    );
    assert.ok(mainDown, "the physical main key is reported");
    assert.equal(mainDown?.params.modifiers, 2 | 8, "Ctrl+Shift bits held");
    assert.equal(mainDown?.params.code, "Digit1");
    assert.equal(mainDown?.params.windowsVirtualKeyCode, 49);
  });

  it("Shift alone dispatches only the modifier down/up pair", async () => {
    const cdp = withInputRefs();
    await dispatchRequest(cdp, { method: "press", key: "Shift" } satisfies Request);

    const events = keyEvents(cdp);
    assert.deepEqual(
      events.map((e) => [e.params.type, e.params.key]),
      [
        ["keyDown", "Shift"],
        ["keyUp", "Shift"],
      ],
    );
    assert.equal(events.some((e) => e.params.type === "char"), false);
  });

  it("shiftedPrintableKey is a pure US-layout mapper", () => {
    assert.equal(shiftedPrintableKey("1", ["Shift"]), "!");
    assert.equal(shiftedPrintableKey("/", ["Shift"]), "?");
    assert.equal(shiftedPrintableKey(";", ["Shift"]), ":");
    assert.equal(shiftedPrintableKey("a", ["Shift"]), "A");
    assert.equal(shiftedPrintableKey("1", []), "1");
    assert.equal(shiftedPrintableKey("a", []), "a");
    // Shortcut modifiers keep the physical key (no char is sent anyway).
    assert.equal(shiftedPrintableKey("1", ["Control", "Shift"]), "1");
    assert.equal(shiftedPrintableKey("1", ["Alt", "Shift"]), "1");
    assert.equal(shiftedPrintableKey("1", ["Meta", "Shift"]), "1");
    // Named/non-printable keys pass through unchanged.
    assert.equal(shiftedPrintableKey("Tab", ["Shift"]), "Tab");
  });
});

describe("dispatchRequest tab_select", () => {
  /** A fake with two page tabs; returns the second tab's short ID. */
  function twoTabs(): { cdp: FakeCdp & CdpConnection; shortId: string; targetId: string } {
    const cdp = fakeConnection();
    const targetId = "target-selected-9876";
    const shortId = cdp.addTarget(targetId, "https://example.com/selected", "Selected");
    return { cdp, shortId, targetId };
  }

  it("activates the requested tab instead of the current one", async () => {
    const { cdp, shortId, targetId } = twoTabs();

    const response = await dispatchRequest(cdp, {
      method: "tab_select",
      tabId: shortId,
    } satisfies Request);

    assert.equal(response.error, undefined);
    assert.equal(response.result?.tab, shortId);
    assert.equal(response.result?.tabId, targetId);
    assert.equal(response.result?.url, "https://example.com/selected");
    assert.equal(response.result?.title, "Selected");
    assert.equal(response.result?.activated, true);
    assert.equal(response.result?.windowRestored, true);
    assert.equal(typeof response.result?.seq, "number");

    const activations = activateCalls(cdp);
    assert.equal(activations.length, 1);
    assert.equal(activations[0].params.targetId, targetId);

    // Follow-up calls without --tab must land on the selected target.
    assert.equal(cdp.currentTargetId, targetId);
  });

  it("reports an off-screen hidden tab instead of claiming it is interactive", async () => {
    const { cdp, shortId, targetId } = twoTabs();
    cdp.visibilityState = "hidden";

    const response = await dispatchRequest(cdp, {
      method: "tab_select",
      tabId: shortId,
    } satisfies Request);

    assert.equal(response.error, undefined);
    assert.equal(response.result?.activated, true);
    assert.equal(response.result?.tabId, targetId);
    assert.equal(response.result?.visibility, "hidden");
    assert.match(response.result?.warning ?? "", /hidden/);
    assert.match(response.result?.warning ?? "", /only switches the active tab/);

    // Neither the withdrawn "move back to 0,0 + activate" hack nor #36's
    // click-only focus emulation may be pulled into tab_select.
    assert.equal(
      cdp.commands.some((cmd) => cmd.method === "Emulation.setFocusEmulationEnabled"),
      false,
    );
    const raised = cdp.commands.some((cmd) => {
      const bounds = cmd.params.bounds as Record<string, unknown> | undefined;
      return cmd.method === "Browser.setWindowBounds" && bounds?.left === 0 && bounds?.top === 0;
    });
    assert.equal(raised, false);
  });

  it("omits the warning when activation is followed by a visible tab", async () => {
    const { cdp, shortId } = twoTabs();
    cdp.visibilityState = "visible";

    const response = await dispatchRequest(cdp, {
      method: "tab_select",
      tabId: shortId,
    } satisfies Request);

    assert.equal(response.error, undefined);
    assert.equal(response.result?.visibility, "visible");
    assert.equal(response.result?.warning, undefined);
  });

  it("reports unknown visibility with a warning when the probe cannot be read", async () => {
    const { cdp, shortId } = twoTabs();
    cdp.failVisibilityRead = true;

    const response = await dispatchRequest(cdp, {
      method: "tab_select",
      tabId: shortId,
    } satisfies Request);

    assert.equal(response.error, undefined);
    assert.equal(response.result?.activated, true);
    assert.equal(response.result?.visibility, "unknown");
    assert.match(response.result?.warning ?? "", /could not be read/);
    assert.equal(
      cdp.commands.some((cmd) => cmd.method === "Emulation.setFocusEmulationEnabled"),
      false,
    );
  });

  it("resolves the tab by numeric index", async () => {
    const { cdp, targetId } = twoTabs();

    const response = await dispatchRequest(cdp, {
      method: "tab_select",
      tabId: 1,
    } satisfies Request);

    assert.equal(response.error, undefined);
    assert.equal(activateCalls(cdp)[0]?.params.targetId, targetId);
  });

  it("snapshots the window, activates, then puts the position back", async () => {
    const { cdp, shortId } = twoTabs();

    await dispatchRequest(cdp, { method: "tab_select", tabId: shortId } satisfies Request);

    const snapshotIndex = cdp.commands.findIndex(
      (cmd) => cmd.method === "Browser.getWindowForTarget",
    );
    const activateIndex = cdp.commands.findIndex((cmd) => cmd.method === "Target.activateTarget");
    const restoreIndex = cdp.commands.findIndex((cmd) => cmd.method === "Browser.setWindowBounds");

    assert.ok(snapshotIndex !== -1 && activateIndex !== -1 && restoreIndex !== -1);
    assert.ok(snapshotIndex < activateIndex, "snapshot must come before activation");
    assert.ok(activateIndex < restoreIndex, "restore must come after activation");

    // The daemon parks Chrome off-screen; activation drags it to the primary
    // monitor, so the position has to go back.
    assert.deepEqual(cdp.restoredBounds[0], {
      windowId: 7,
      bounds: { left: -3200, top: -3200, windowState: "normal" },
    });
  });

  it("still activates when the window bounds cannot be read", async () => {
    const { cdp, shortId, targetId } = twoTabs();
    cdp.windowInfo = null;

    const response = await dispatchRequest(cdp, {
      method: "tab_select",
      tabId: shortId,
    } satisfies Request);

    // Explicit request: a missing snapshot must not silently skip the switch.
    assert.equal(response.error, undefined);
    assert.equal(response.result?.windowRestored, false);
    assert.equal(activateCalls(cdp).length, 1);
    assert.equal(activateCalls(cdp)[0].params.targetId, targetId);
    assert.equal(cdp.restoredBounds.length, 0);
  });

  it("restores a maximized window by state only", async () => {
    const { cdp, shortId } = twoTabs();
    cdp.windowInfo = {
      windowId: 7,
      bounds: { left: -8, top: -8, width: 1936, height: 1056, windowState: "maximized" },
    };

    await dispatchRequest(cdp, { method: "tab_select", tabId: shortId } satisfies Request);

    assert.deepEqual(cdp.restoredBounds[0], {
      windowId: 7,
      bounds: { windowState: "maximized" },
    });
  });

  it("reports a rejected restore instead of claiming the window went back", async () => {
    const { cdp, shortId } = twoTabs();
    cdp.failRestore = true;

    const response = await dispatchRequest(cdp, {
      method: "tab_select",
      tabId: shortId,
    } satisfies Request);

    assert.equal(response.error, undefined);
    assert.equal(response.result?.activated, true);
    // The switch happened; only the position fix did not.
    assert.equal(response.result?.windowRestored, false);
    assert.equal(cdp.restoredBounds.length, 1);
  });

  it("puts the position back even when activation fails, and surfaces the error", async () => {
    const { cdp, shortId } = twoTabs();
    cdp.failActivate = true;

    // Activation is not wrapped in a swallow: the caller must learn the switch
    // did not happen. The finally block still restores the window.
    await assert.rejects(
      dispatchRequest(cdp, { method: "tab_select", tabId: shortId } satisfies Request),
      /Target\.activateTarget failed/,
    );
    assert.equal(cdp.restoredBounds.length, 1);
    assert.equal(activateCalls(cdp).length, 1);
  });

  it("fails without activating when no tab is named", async () => {
    const { cdp } = twoTabs();

    const response = await dispatchRequest(cdp, { method: "tab_select" } satisfies Request);

    assert.match(response.error?.message ?? "", /Missing tab/);
    assert.equal(activateCalls(cdp).length, 0);
  });

  it("reports an unknown tab without activating", async () => {
    const { cdp } = twoTabs();

    // Same convention as every other command with a bad --tab: the resolution
    // error surfaces (HTTP 400 / Hub error), it is not swallowed into a result.
    await assert.rejects(
      dispatchRequest(cdp, { method: "tab_select", tabId: "zzzz" } satisfies Request),
      /Tab not found/,
    );

    assert.equal(activateCalls(cdp).length, 0);
  });
});

describe("dispatchRequest screenshot", () => {
  function withPinixHome<T>(run: (home: string) => Promise<T>): Promise<T> {
    const home = mkdtempSync(path.join(tmpdir(), "bb-shot-test-"));
    const previous = process.env.PINIX_HOME;
    process.env.PINIX_HOME = home;
    return run(home).finally(() => {
      if (previous === undefined) delete process.env.PINIX_HOME;
      else process.env.PINIX_HOME = previous;
      rmSync(home, { recursive: true, force: true });
    });
  }

  it("captures the viewport by default without asking for layout metrics", async () => {
    const cdp = fakeConnection();
    await withPinixHome(async (home) => {
      const response = await dispatchRequest(cdp, {
        method: "screenshot",
        includeBase64: true,
      } satisfies Request);

      assert.equal(response.error, undefined);
      assert.equal(response.result?.dataUrl, "data:image/png;base64,Zm9v");
      assert.equal(response.result?.fullPage, false);
      assert.ok(existsSync(path.join(home, "data", "browser", "screenshots")));

      const capture = cdp.commands.find((cmd) => cmd.method === "Page.captureScreenshot");
      assert.deepEqual(capture?.params, { format: "png", fromSurface: true });
      assert.equal(
        cdp.commands.some((cmd) => cmd.method === "Page.getLayoutMetrics"),
        false,
      );
    });
  });

  it("captures the full scrollable page when fullPage is set", async () => {
    const cdp = fakeConnection();
    cdp.layoutMetrics = {
      cssContentSize: { width: 1280.4, height: 4096.2 },
      cssLayoutViewport: { clientWidth: 1280, clientHeight: 720 },
    };

    await withPinixHome(async () => {
      const response = await dispatchRequest(cdp, {
        method: "screenshot",
        includeBase64: true,
        fullPage: true,
      } satisfies Request);

      assert.equal(response.error, undefined);
      assert.equal(response.result?.fullPage, true);
      const metrics = cdp.commands.find((cmd) => cmd.method === "Page.getLayoutMetrics");
      assert.ok(metrics, "full-page capture must read layout metrics");
      const capture = cdp.commands.find((cmd) => cmd.method === "Page.captureScreenshot");
      assert.deepEqual(capture?.params, {
        format: "png",
        fromSurface: true,
        captureBeyondViewport: true,
        clip: { x: 0, y: 0, width: 1281, height: 4097, scale: 1 },
      });
    });
  });

  it("falls back to legacy contentSize metrics and covers the viewport", async () => {
    const cdp = fakeConnection();
    cdp.layoutMetrics = {
      contentSize: { width: 400, height: 300 },
      layoutViewport: { clientWidth: 800, clientHeight: 600 },
    };

    await withPinixHome(async () => {
      const response = await dispatchRequest(cdp, {
        method: "screenshot",
        fullPage: true,
      } satisfies Request);

      assert.equal(response.error, undefined);
      const capture = cdp.commands.find((cmd) => cmd.method === "Page.captureScreenshot");
      assert.deepEqual((capture?.params as { clip?: unknown }).clip, {
        x: 0,
        y: 0,
        width: 800,
        height: 600,
        scale: 1,
      });
    });
  });

  it("sends a single capture for a visible tab", async () => {
    const cdp = fakeConnection();
    await withPinixHome(async () => {
      const response = await dispatchRequest(cdp, {
        method: "screenshot",
      } satisfies Request);

      assert.equal(response.error, undefined);
      assert.equal(cdp.screenshotCalls.length, 1);
    });
  });

  it("retries an identical capture when a hidden tab's capture hangs (#149)", async () => {
    const cdp = fakeConnection();
    cdp.visibilityState = "hidden";
    cdp.screenshotHandler = (_params, callIndex) => {
      if (callIndex === 0) return new Promise(() => {});
      return Promise.resolve({ data: "YmFy" });
    };

    await withPinixHome(async () => {
      const response = await dispatchRequest(cdp, {
        method: "screenshot",
        includeBase64: true,
      } satisfies Request);

      assert.equal(response.error, undefined);
      // The retry's result is used, not the hung first request.
      assert.equal(response.result?.dataUrl, "data:image/png;base64,YmFy");
      assert.equal(cdp.screenshotCalls.length, 2);
      assert.deepEqual(cdp.screenshotCalls[0], cdp.screenshotCalls[1]);
      assert.deepEqual(cdp.screenshotCalls[0], { format: "png", fromSurface: true });
    });
  });

  it("does not retry a hidden tab capture that completes promptly", async () => {
    const cdp = fakeConnection();
    cdp.visibilityState = "hidden";
    cdp.screenshotHandler = () => Promise.resolve({ data: "Zm9v" });

    await withPinixHome(async () => {
      const response = await dispatchRequest(cdp, {
        method: "screenshot",
      } satisfies Request);

      assert.equal(response.error, undefined);
      assert.equal(cdp.screenshotCalls.length, 1);
    });
  });

  it("repeats the full-page clip params on a hidden-tab retry", async () => {
    const cdp = fakeConnection();
    cdp.visibilityState = "hidden";
    cdp.layoutMetrics = {
      cssContentSize: { width: 1280.4, height: 4096.2 },
      cssLayoutViewport: { clientWidth: 1280, clientHeight: 720 },
    };
    cdp.screenshotHandler = (_params, callIndex) => {
      if (callIndex === 0) return new Promise(() => {});
      return Promise.resolve({ data: "YmFy" });
    };

    await withPinixHome(async () => {
      const response = await dispatchRequest(cdp, {
        method: "screenshot",
        fullPage: true,
        includeBase64: true,
      } satisfies Request);

      assert.equal(response.error, undefined);
      assert.equal(response.result?.fullPage, true);
      assert.equal(cdp.screenshotCalls.length, 2);
      assert.deepEqual(cdp.screenshotCalls[1], {
        format: "png",
        fromSurface: true,
        captureBeyondViewport: true,
        clip: { x: 0, y: 0, width: 1281, height: 4097, scale: 1 },
      });
      assert.deepEqual(cdp.screenshotCalls[0], cdp.screenshotCalls[1]);
    });
  });

  it("rejects a full-page capture taller than Chrome's 16384px limit before capturing (#157)", async () => {
    const cdp = fakeConnection();
    cdp.layoutMetrics = {
      cssContentSize: { width: 762, height: 20000 },
      cssLayoutViewport: { clientWidth: 762, clientHeight: 900 },
    };

    await withPinixHome(async () => {
      const response = await dispatchRequest(cdp, {
        method: "screenshot",
        fullPage: true,
      } satisfies Request);

      const message = response.error?.message ?? "";
      assert.equal(response.result, undefined);
      assert.match(message, /762x20000/);
      assert.match(message, /16384/);
      assert.match(message, /screenshot --full/);
      assert.match(message, /in parts/i);
      assert.equal(cdp.screenshotCalls.length, 0);
    });
  });

  it("rejects a full-page capture wider than the limit before a hidden-tab retry (#157)", async () => {
    const cdp = fakeConnection();
    cdp.visibilityState = "hidden";
    cdp.layoutMetrics = {
      cssContentSize: { width: 20000, height: 1200 },
      cssLayoutViewport: { clientWidth: 762, clientHeight: 900 },
    };

    await withPinixHome(async () => {
      const response = await dispatchRequest(cdp, {
        method: "screenshot",
        fullPage: true,
      } satisfies Request);

      const message = response.error?.message ?? "";
      assert.match(message, /20000x1200/);
      assert.match(message, /16384/);
      assert.match(message, /--full/);
      assert.equal(cdp.screenshotCalls.length, 0);
    });
  });

  it("still captures a full page within the dimension limit", async () => {
    const cdp = fakeConnection();
    cdp.layoutMetrics = {
      cssContentSize: { width: 1280, height: 3000 },
      cssLayoutViewport: { clientWidth: 1280, clientHeight: 720 },
    };

    await withPinixHome(async () => {
      const response = await dispatchRequest(cdp, {
        method: "screenshot",
        fullPage: true,
      } satisfies Request);

      assert.equal(response.error, undefined);
      assert.equal(cdp.screenshotCalls.length, 1);
      assert.deepEqual(cdp.screenshotCalls[0], {
        format: "png",
        fromSurface: true,
        captureBeyondViewport: true,
        clip: { x: 0, y: 0, width: 1280, height: 3000, scale: 1 },
      });
    });
  });

  it("maps Chrome's generic capture failure to an actionable error with clip context (#157)", async () => {
    const cdp = fakeConnection();
    cdp.layoutMetrics = {
      cssContentSize: { width: 1280, height: 3000 },
      cssLayoutViewport: { clientWidth: 1280, clientHeight: 720 },
    };
    cdp.screenshotHandler = () =>
      Promise.reject(new Error("Page.captureScreenshot: Unable to capture screenshot"));

    await withPinixHome(async () => {
      const response = await dispatchRequest(cdp, {
        method: "screenshot",
        fullPage: true,
      } satisfies Request);

      const message = response.error?.message ?? "";
      assert.match(message, /1280x3000/);
      assert.match(message, /16384/);
      assert.match(message, /Unable to capture screenshot/);
      assert.match(message, /--full/);
      assert.match(message, /in parts/i);
      assert.equal(cdp.screenshotCalls.length, 1);
    });
  });

  it("maps a hidden tab's generic Chrome capture failure without retrying (#157)", async () => {
    const cdp = fakeConnection();
    cdp.visibilityState = "hidden";
    cdp.screenshotHandler = () =>
      Promise.reject(new Error("Unable to capture screenshot"));

    await withPinixHome(async () => {
      const response = await dispatchRequest(cdp, {
        method: "screenshot",
      } satisfies Request);

      const message = response.error?.message ?? "";
      assert.match(message, /Unable to capture screenshot/);
      assert.match(message, /16384/);
      assert.equal(cdp.screenshotCalls.length, 1);
    });
  });

  it("propagates a hidden tab capture failure without retrying", async () => {
    const cdp = fakeConnection();
    cdp.visibilityState = "hidden";
    cdp.screenshotHandler = () => Promise.reject(new Error("capture failed"));

    await withPinixHome(async () => {
      await assert.rejects(
        dispatchRequest(cdp, { method: "screenshot" } satisfies Request),
        /capture failed/,
      );
      assert.equal(cdp.screenshotCalls.length, 1);
    });
  });

  it("renders overlays, caches interactive refs, and cleans up after annotate capture", async () => {
    const cdp = fakeConnection();
    cdp.buildDomTreeResult = {
      rootId: "0",
      map: {
        "0": { tagName: "body", children: ["1"] },
        "1": {
          tagName: "button",
          xpath: "html/body/button",
          highlightIndex: 0,
          attributes: { "aria-label": "Save" },
        },
      },
    };

    await withPinixHome(async () => {
      const response = await dispatchRequest(cdp, {
        method: "screenshot",
        includeBase64: true,
        annotate: true,
      } satisfies Request);

      assert.equal(response.error, undefined);
      assert.equal(response.result?.annotated, true);
      assert.equal(response.result?.snapshotData?.snapshot, 'button [ref=0] "Save"');
      assert.deepEqual(response.result?.snapshotData?.refs, {
        "0": {
          xpath: "html/body/button",
          rootChain: undefined,
          role: "button",
          name: "Save",
          tagName: "button",
        },
      });
      assert.equal(cdp.buildDomTreeArgs.length, 1);
      assert.equal(cdp.buildDomTreeArgs[0].highlightOverlays, true);
      assert.equal(cdp.buildDomTreeArgs[0].viewportExpansion, 0);

      const tab = cdp.tabManager.getTab(cdp.target.id);
      assert.ok(tab?.refs["0"], "annotated screenshot must cache interactive refs on tab");
      assert.equal(tab?.refs["0"].name, "Save");
      // Once before capture + once in finally after capture.
      assert.equal(cdp.highlightCleanupCalls, 2);
    });
  });

  it("uses viewportExpansion -1 when annotate is combined with fullPage", async () => {
    const cdp = fakeConnection();
    cdp.layoutMetrics = {
      cssContentSize: { width: 1280, height: 2400 },
      cssLayoutViewport: { clientWidth: 1280, clientHeight: 720 },
    };
    cdp.buildDomTreeResult = {
      rootId: "0",
      map: { "0": { tagName: "body" } },
    };

    await withPinixHome(async () => {
      const response = await dispatchRequest(cdp, {
        method: "screenshot",
        fullPage: true,
        annotate: true,
      } satisfies Request);

      assert.equal(response.error, undefined);
      assert.equal(response.result?.annotated, true);
      assert.equal(response.result?.fullPage, true);
      assert.equal(response.result?.snapshotData?.snapshot, "");
      assert.deepEqual(response.result?.snapshotData?.refs, {});
      assert.equal(cdp.buildDomTreeArgs.length, 1);
      assert.equal(cdp.buildDomTreeArgs[0].highlightOverlays, true);
      assert.equal(cdp.buildDomTreeArgs[0].viewportExpansion, -1);
      assert.equal(cdp.highlightCleanupCalls, 2);
    });
  });

  it("cleans up highlight overlays in finally even when Page.captureScreenshot throws", async () => {
    const cdp = fakeConnection();
    cdp.buildDomTreeResult = {
      rootId: "0",
      map: {
        "0": { tagName: "body", children: ["1"] },
        "1": {
          tagName: "button",
          xpath: "html/body/button",
          highlightIndex: 0,
          attributes: { "aria-label": "Submit" },
        },
      },
    };
    cdp.screenshotHandler = () => Promise.reject(new Error("capture boom"));

    await withPinixHome(async () => {
      await assert.rejects(
        dispatchRequest(cdp, {
          method: "screenshot",
          annotate: true,
        } satisfies Request),
        /capture boom/,
      );
      assert.equal(cdp.buildDomTreeArgs.length, 1);
      assert.equal(cdp.highlightCleanupCalls, 2, "cleanup must run in finally even when capture throws");
    });
  });

  it("reports pending network requests on network requests responses", async () => {
    const cdp = fakeConnection();
    const tab = cdp.tabManager.getTab("target-background")!;
    tab.addNetworkRequest("r1", {
      url: "https://example.com/api",
      method: "GET",
      type: "XHR",
      timestamp: Date.now(),
    });
    tab.addNetworkRequest("r2", {
      url: "wss://example.com/socket",
      method: "GET",
      type: "WebSocket",
      timestamp: Date.now(),
    });

    const response = await dispatchRequest(cdp, {
      method: "network",
      action: "requests",
    } satisfies Request);

    assert.equal(response.error, undefined);
    // WebSocket streams are excluded: they never emit loadingFinished while open.
    assert.equal(response.result?.pendingRequests, 1);

    tab.updateNetworkFailure("r1", "net::ERR_ABORTED");
    const after = await dispatchRequest(cdp, {
      method: "network",
      action: "requests",
    } satisfies Request);
    assert.equal(after.result?.pendingRequests, 0);
  });
});

describe("dispatchRequest eval after frame", () => {
  it("runs eval in the active frame's default execution context, and back in the top context after frame main", async () => {
    const cdp = fakeConnection();

    const framed = await dispatchRequest(cdp, {
      method: "frame",
      selector: "#content",
    } satisfies Request);
    assert.equal(framed.error, undefined);
    assert.equal(framed.result?.frameInfo?.frameId, "frame-1");

    const inFrame = await dispatchRequest(cdp, {
      method: "eval",
      script: "location.pathname",
    } satisfies Request);
    assert.equal(inFrame.error, undefined);
    const frameEval = cdp.commands.find(
      (cmd) =>
        cmd.method === "Runtime.evaluate" &&
        String(cmd.params.expression) === "location.pathname",
    );
    assert.equal(frameEval?.params.contextId, 101, "eval must run in the selected frame's context");

    const back = await dispatchRequest(cdp, { method: "frame_main" } satisfies Request);
    assert.equal(back.error, undefined);

    const inTop = await dispatchRequest(cdp, {
      method: "eval",
      script: "document.title",
    } satisfies Request);
    assert.equal(inTop.error, undefined);
    const topEval = cdp.commands.find(
      (cmd) =>
        cmd.method === "Runtime.evaluate" &&
        String(cmd.params.expression) === "document.title",
    );
    assert.equal(topEval?.params.contextId, undefined, "frame main must restore the top context");
  });

  it("fails with an actionable error when the active frame's context is gone", async () => {
    const cdp = fakeConnection();
    await dispatchRequest(cdp, { method: "frame", selector: "#content" } satisfies Request);
    cdp.frameContexts.clear();

    const response = await dispatchRequest(cdp, {
      method: "eval",
      script: "document.title",
    } satisfies Request);

    assert.ok(response.error, "eval must not fall back to the main frame silently");
    assert.match(response.error.message, /no execution context/);
    assert.match(response.error.message, /frame main/);
    const leaked = cdp.commands.find(
      (cmd) =>
        cmd.method === "Runtime.evaluate" &&
        String(cmd.params.expression) === "document.title",
    );
    assert.equal(leaked, undefined, "no Runtime.evaluate may be sent when the frame context is unknown");
  });
});

describe("dispatchRequest check/uncheck verification", () => {
  it("checks a native checkbox and reports the verified state", async () => {
    const cdp = fakeConnection();
    const response = await dispatchRequest(cdp, { method: "check", ref: "1" } satisfies Request);

    assert.equal(response.error, undefined);
    assert.equal(response.result?.checked, true);
    assert.equal(cdp.checkApplyCalls, 1);
    assert.equal(cdp.checkModel.state, "true");

    const unchecked = await dispatchRequest(cdp, { method: "uncheck", ref: "1" } satisfies Request);
    assert.equal(unchecked.error, undefined);
    assert.equal(unchecked.result?.checked, false);
    assert.equal(cdp.checkModel.state, "false");
  });

  it("fails with the expected and actual state when a controlled checkbox reverts", async () => {
    const cdp = fakeConnection();
    // React-style controlled input: the click is seen, the state snaps back.
    cdp.checkModel.onToggle = "revert";

    const started = Date.now();
    const response = await dispatchRequest(cdp, { method: "check", ref: "1" } satisfies Request);

    assert.ok(response.error, "a reverted check must not be reported as success");
    assert.match(response.error.message, /expected checked=true but read back false after \d+ms/);
    assert.match(response.error.message, /input\[type=checkbox\]/);
    assert.match(response.error.message, /kind=native/);
    assert.equal(response.result, undefined);
    assert.ok(Date.now() - started >= 700, "verification must wait for the framework update window");
  });

  it("does not toggle again when the checkbox already has the desired state", async () => {
    const cdp = fakeConnection();
    cdp.checkModel.state = "true";

    const response = await dispatchRequest(cdp, { method: "check", ref: "1" } satisfies Request);

    assert.equal(response.error, undefined);
    assert.equal(response.result?.checked, true);
    assert.equal(cdp.checkModel.state, "true", "re-checking a checked box must not uncheck it");
    // Apply script runs once and returns without dispatching a click.
    assert.equal(cdp.checkApplyCalls, 1);
  });

  it("checks a custom ARIA checkbox through click and verifies aria-checked", async () => {
    const cdp = fakeConnection();
    cdp.checkModel = {
      kind: "aria",
      state: "false",
      tag: "div",
      type: "",
      role: "checkbox",
      disabled: false,
      onToggle: "toggle",
      connected: true,
    };

    const response = await dispatchRequest(cdp, { method: "check", ref: "1" } satisfies Request);

    assert.equal(response.error, undefined);
    assert.equal(response.result?.checked, true);
    assert.equal(cdp.checkModel.state, "true");
  });

  it("rejects an element that exposes no checked or aria-checked state", async () => {
    const cdp = fakeConnection();
    cdp.checkModel = {
      kind: "none",
      state: null,
      tag: "div",
      type: "",
      role: "button",
      disabled: false,
      onToggle: "none",
      connected: true,
    };

    const response = await dispatchRequest(cdp, { method: "check", ref: "1" } satisfies Request);

    assert.ok(response.error);
    assert.match(response.error.message, /not a checkable checkbox\/switch/);
    assert.match(response.error.message, /tag=div/);
    assert.match(response.error.message, /role=button/);
    assert.match(response.error.message, /snap -i/);
  });

  it("reports disabled controls in the verification failure", async () => {
    const cdp = fakeConnection();
    cdp.checkModel.disabled = true;
    cdp.checkModel.onToggle = "none";

    const response = await dispatchRequest(cdp, { method: "check", ref: "1" } satisfies Request);

    assert.ok(response.error);
    assert.match(response.error.message, /disabled/);
    assert.match(response.error.message, /read back false/);
  });
});

describe("dispatchRequest check/uncheck edge cases", () => {
  it("fails instead of reporting success when the node is replaced during verification", async () => {
    const cdp = fakeConnection();
    // A re-render swaps the element: the detached old node reads "true", but
    // the live DOM is a different, unchecked node. That must not count as success.
    cdp.checkModel.onToggle = "replace";

    const response = await dispatchRequest(cdp, { method: "check", ref: "1" } satisfies Request);

    assert.ok(response.error, "a detached node must never be accepted as verified");
    assert.match(response.error.message, /removed or replaced during verification/);
    assert.match(response.error.message, /snap/);
    assert.equal(response.result, undefined);
  });

  it("reports a non-checkbox input (text) as not checkable rather than toggling .checked", async () => {
    const cdp = fakeConnection();
    cdp.checkModel = {
      kind: "none",
      state: null,
      tag: "input",
      type: "text",
      role: "",
      disabled: false,
      onToggle: "none",
      connected: true,
    };

    const response = await dispatchRequest(cdp, { method: "check", ref: "1" } satisfies Request);

    assert.ok(response.error);
    assert.match(response.error.message, /not a checkable checkbox\/switch/);
    assert.match(response.error.message, /tag=input, type=text/);
  });

  it("unchecks a native radio and verifies the cleared state", async () => {
    const cdp = fakeConnection();
    cdp.checkModel.kind = "native";
    cdp.checkModel.tag = "input";
    cdp.checkModel.type = "radio";
    cdp.checkModel.state = "true";

    const response = await dispatchRequest(cdp, { method: "uncheck", ref: "1" } satisfies Request);

    assert.equal(response.error, undefined);
    assert.equal(response.result?.checked, false);
    assert.equal(cdp.checkModel.state, "false");
  });
});

describe("dispatchRequest eval timeout (#183)", () => {
  it("resolves the default budget for eval and ignores timeout overrides on other commands", () => {
    assert.equal(resolveRequestTimeoutMs({ method: "eval" }), COMMAND_TIMEOUT);
    assert.equal(resolveRequestTimeoutMs({ method: "eval", timeoutMs: 12000 }), 12000);
    assert.equal(resolveRequestTimeoutMs({ method: "click", timeoutMs: 12000 }), COMMAND_TIMEOUT);
  });

  it("rejects invalid timeout values with the CLI's --timeout wording", () => {
    for (const timeoutMs of [-1, 1.5, 2_147_483_648, Number.NaN, "500" as unknown as number]) {
      assert.throws(
        () => resolveRequestTimeoutMs({ method: "eval", timeoutMs }),
        /--timeout must be a safe integer between 0 and 2147483647ms/,
        `timeoutMs=${String(timeoutMs)}`,
      );
    }
  });

  it("forwards timeoutMs to evaluateJsonSafe", async () => {
    const cdp = fakeConnection();
    const response = await dispatchRequest(cdp, {
      method: "eval",
      script: "1+1",
      timeoutMs: 12000,
    } satisfies Request);

    assert.equal(response.error, undefined);
    assert.deepEqual(cdp.evalTimeouts, [12000]);
  });

  it("uses the daemon default when timeoutMs is omitted", async () => {
    const cdp = fakeConnection();
    const response = await dispatchRequest(cdp, {
      method: "eval",
      script: "1+1",
    } satisfies Request);

    assert.equal(response.error, undefined);
    assert.deepEqual(cdp.evalTimeouts, [COMMAND_TIMEOUT]);
  });

  it("fails without evaluating when timeoutMs is invalid", async () => {
    const cdp = fakeConnection();
    const response = await dispatchRequest(cdp, {
      method: "eval",
      script: "1+1",
      timeoutMs: -5,
    } satisfies Request);

    assert.match(response.error?.message ?? "", /--timeout must be a safe integer/);
    assert.equal(cdp.evalTimeouts.length, 0, "no Runtime.evaluate may be sent for an invalid budget");
  });

  it("maps the CDP eval timeout rejection to the actionable side-effect warning", async () => {
    const cdp = fakeConnection();
    cdp.evaluateJsonSafe = async () => {
      throw new Error(`Runtime.evaluate: timed out after 12000ms`);
    };
    const response = await dispatchRequest(cdp, {
      method: "eval",
      script: "1+1",
      timeoutMs: 12000,
    } satisfies Request);

    assert.match(response.error?.message ?? "", /eval timed out after 12000ms/);
    assert.match(response.error?.message ?? "", /--timeout <ms>/);
    assert.match(response.error?.message ?? "", /BB_BROWSER_TIMEOUT/);
    assert.match(response.error?.message ?? "", /inspect the page state before retrying/);
  });
});

describe("dispatchRequest eval scope (#181)", () => {
  const duplicate = "SyntaxError: Identifier 'c' has already been declared";

  it("appends an actionable hint to duplicate top-level declaration SyntaxError", async () => {
    const cdp = fakeConnection();
    cdp.evaluateJsonSafe = async () => {
      throw new Error(duplicate);
    };
    const response = await dispatchRequest(cdp, {
      method: "eval",
      script: "const c = 1; c",
    } satisfies Request);

    const message = response.error?.message ?? "";
    assert.ok(message.startsWith(`${duplicate}\nHint:`), message);
    assert.match(message, /IIFE/);
    assert.match(message, /--scoped/);
  });

  it("does not append the hint to unrelated errors", async () => {
    const cdp = fakeConnection();
    cdp.evaluateJsonSafe = async () => {
      throw new Error("ReferenceError: missingVar is not defined");
    };
    const response = await dispatchRequest(cdp, {
      method: "eval",
      script: "missingVar",
    } satisfies Request);

    assert.equal(response.error?.message, "ReferenceError: missingVar is not defined");
  });

  it("wraps scoped scripts in an isolated function-scope eval", async () => {
    const cdp = fakeConnection();
    const script = "const c = 1; c";
    const response = await dispatchRequest(cdp, {
      method: "eval",
      script,
      scoped: true,
    } satisfies Request);

    assert.equal(response.error, undefined);
    const evaluate = cdp.commands.find((command) => command.method === "Runtime.evaluate");
    assert.equal(
      evaluate?.params.expression,
      `(() => eval(${JSON.stringify(script)}))()`,
    );
  });

  it("wraps the --args IIFE as a whole and keeps the timeout budget", async () => {
    const cdp = fakeConnection();
    const response = await dispatchRequest(cdp, {
      method: "eval",
      script: "function (a) { return a.x; }",
      args: { x: 7 },
      scoped: true,
      timeoutMs: 12000,
    } satisfies Request);

    assert.equal(response.error, undefined);
    const evaluate = cdp.commands.find((command) => command.method === "Runtime.evaluate");
    const inner = `(async function(){return (function (a) { return a.x; })({"x":7});})()`;
    assert.equal(evaluate?.params.expression, `(() => eval(${JSON.stringify(inner)}))()`);
    assert.deepEqual(cdp.evalTimeouts, [12000]);
  });

  it("keeps the raw duplicate error (no hint) when --scoped is already active", async () => {
    const cdp = fakeConnection();
    cdp.evaluateJsonSafe = async () => {
      throw new Error(duplicate);
    };
    const response = await dispatchRequest(cdp, {
      method: "eval",
      script: "const a = 1; const a = 2;",
      scoped: true,
    } satisfies Request);

    assert.equal(response.error?.message, duplicate);
  });

  it("rejects non-boolean scoped before sending Runtime.evaluate", async () => {
    const cdp = fakeConnection();
    const response = await dispatchRequest(cdp, {
      method: "eval",
      script: "1+1",
      scoped: "true" as unknown as boolean,
    } satisfies Request);

    assert.match(response.error?.message ?? "", /--scoped must be a boolean, got "true"/);
    assert.equal(cdp.evalTimeouts.length, 0, "no Runtime.evaluate may be sent for invalid scoped");
  });
});

describe("dispatchRequest source grep", () => {
  it("caps concurrent Page.getResourceContent calls at 8 and preserves collectScripts order", async () => {
    const cdp = fakeConnection();
    const totalScripts = 20;
    cdp.resourceTree = {
      frame: { id: "main-frame" },
      resources: [
        { type: "Stylesheet", url: "https://example.com/app.css" },
        { type: "Script", url: "data:text/javascript,const needle = 1;" },
        ...Array.from({ length: totalScripts }, (_, i) => ({
          type: "Script",
          url: `https://example.com/js/chunk-${String(i).padStart(2, "0")}.js`,
        })),
      ],
    };

    let inFlight = 0;
    let peakInFlight = 0;
    cdp.resourceContentHandler = async ({ url }) => {
      inFlight += 1;
      peakInFlight = Math.max(peakInFlight, inFlight);
      const match = /chunk-(\d+)\.js$/.exec(url);
      const idx = match ? Number(match[1]) : 0;
      // Earlier scripts resolve slower than later scripts to force out-of-order replies.
      const delayMs = (totalScripts - idx) * 2;
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      inFlight -= 1;
      return {
        content: `const header = ${idx};\n  const hit_${idx} = "NEEDLE_${idx}";\nconst second_${idx} = "needle_again";`,
      };
    };

    const response = await dispatchRequest(cdp, {
      method: "source",
      action: "grep",
      pattern: "needle",
    } satisfies Request);

    assert.equal(response.error, undefined);
    assert.equal(peakInFlight, 8, "peak concurrency must be bounded at 8");
    const results = response.result?.sourceResults;
    assert.ok(Array.isArray(results));
    assert.equal(results.length, totalScripts);
    for (let i = 0; i < totalScripts; i += 1) {
      const padded = String(i).padStart(2, "0");
      assert.equal(results[i].url, `/js/chunk-${padded}.js`);
      assert.deepEqual(results[i].matches, [
        `const hit_${i} = "NEEDLE_${i}";`,
        `const second_${i} = "needle_again";`,
      ]);
    }
  });

  it("skips failed script fetches cleanly without aborting sibling workers", async () => {
    const cdp = fakeConnection();
    cdp.resourceTree = {
      frame: { id: "main-frame" },
      resources: [
        { type: "Script", url: "https://example.com/a.js" },
        { type: "Script", url: "https://cdn.other.test/cross-origin.js" },
        { type: "Script", url: "https://example.com/empty.js" },
      ],
      childFrames: [
        {
          frame: { id: "child-frame" },
          resources: [
            { type: "Script", url: "https://example.com/b.js" },
          ],
        },
      ],
    };

    const longLine = `  ${"x".repeat(190)}apiToken${"y".repeat(50)}  `;
    cdp.resourceContentHandler = async ({ frameId, url }) => {
      if (url.includes("cross-origin")) {
        throw new Error("No resource with given URL found");
      }
      if (url.includes("empty")) {
        return { content: "" };
      }
      if (url.endsWith("/a.js")) {
        return { content: longLine };
      }
      return { content: `// frame=${frameId}\nconst token = "apiToken";` };
    };

    const response = await dispatchRequest(cdp, {
      method: "source",
      action: "grep",
      pattern: "apiToken",
    } satisfies Request);

    assert.equal(response.error, undefined);
    assert.deepEqual(response.result?.sourceResults, [
      { url: "/a.js", matches: [longLine.trim().slice(0, 200)] },
      { url: "/b.js", matches: ['const token = "apiToken";'] },
    ]);
  });

  it("returns a clear error on invalid regex syntax before querying CDP", async () => {
    const cdp = fakeConnection();
    const response = await dispatchRequest(cdp, {
      method: "source",
      action: "grep",
      pattern: "[unclosed",
    } satisfies Request);

    assert.match(response.error?.message ?? "", /Invalid regex pattern:/);
    assert.equal(
      cdp.commands.filter((cmd) => cmd.method === "Page.getResourceTree").length,
      0,
      "must not call Page.getResourceTree when regex is invalid",
    );
  });

  it("handles zero scripts without calling Page.getResourceContent", async () => {
    const cdp = fakeConnection();
    cdp.resourceTree = { frame: { id: "main-frame" }, resources: [] };

    const response = await dispatchRequest(cdp, {
      method: "source",
      action: "grep",
      pattern: "anything",
    } satisfies Request);

    assert.equal(response.error, undefined);
    assert.deepEqual(response.result?.sourceResults, []);
    assert.equal(
      cdp.commands.filter((cmd) => cmd.method === "Page.getResourceContent").length,
      0,
    );
  });

  it("rejects overly long patterns before querying CDP", async () => {
    const cdp = fakeConnection();
    const response = await dispatchRequest(cdp, {
      method: "source",
      action: "grep",
      pattern: "a".repeat(257),
    } satisfies Request);

    assert.match(response.error?.message ?? "", /Search pattern too long/);
    assert.equal(
      cdp.commands.filter((cmd) => cmd.method === "Page.getResourceTree").length,
      0,
    );
  });

  it("rejects catastrophic-backtracking regex patterns without stalling the event loop", async () => {
    const cdp = fakeConnection();
    cdp.resourceTree = {
      frame: { id: "main-frame" },
      resources: [{ type: "Script", url: "https://example.com/app.js" }],
    };
    cdp.resourceContentHandler = async () => ({
      content: `const marker = "${"a".repeat(30)}!";\n`,
    });

    const started = Date.now();
    const response = await dispatchRequest(cdp, {
      method: "source",
      action: "grep",
      pattern: "(a+)+$",
    } satisfies Request);
    const elapsedMs = Date.now() - started;

    assert.match(response.error?.message ?? "", /Unsafe regex pattern/);
    assert.ok(elapsedMs < 250, `expected immediate rejection, took ${elapsedMs}ms`);
    assert.equal(
      cdp.commands.filter((cmd) => cmd.method === "Page.getResourceTree").length,
      0,
    );
  });

  it("executes safe regex patterns in an isolated worker and handles >100KB minified lines", async () => {
    const cdp = fakeConnection();
    cdp.resourceTree = {
      frame: { id: "main-frame" },
      resources: [
        { type: "Script", url: "https://example.com/first.js" },
        { type: "Script", url: "https://example.com/minified.js" },
      ],
    };
    const bigMinified = `${"x".repeat(120_000)}token_9876${"y".repeat(20_000)}`;
    cdp.resourceContentHandler = async ({ url }) => {
      if (url.endsWith("/first.js")) {
        return { content: "const a = 1;\nconst secret = 'token_1234';\n" };
      }
      return { content: bigMinified };
    };

    const response = await dispatchRequest(cdp, {
      method: "source",
      action: "grep",
      pattern: "token_\\d+",
    } satisfies Request);

    assert.equal(response.error, undefined, `unexpected error: ${response.error?.message}`);
    const results = response.result?.sourceResults ?? [];
    assert.equal(results.length, 2);
    assert.equal(results[0].url, "/first.js");
    assert.deepEqual(results[0].matches, ["const secret = 'token_1234';"]);
    assert.equal(results[1].url, "/minified.js");
    assert.equal(results[1].matches.length, 1);
    assert.ok(results[1].matches[0].includes("token_9876"));
    assert.ok(results[1].matches[0].length <= 200);
  });
});

describe("convertBuildDomTreeResult hoisted role mapping", () => {
  it("maps explicit roles, input types, semantic tags, and unknown tags accurately", () => {
    const map = {
      root: {
        tagName: "div",
        xpath: "html/body/div",
        attributes: {},
        children: ["explicit", "inDefault", "inSearch", "inNumber", "inRange", "inCheck", "inRadio", "inSubmit", "inUnknown", "inProto", "link", "heading", "summary", "custom", "protoTag"],
      },
      explicit: { tagName: "div", xpath: "html/body/div/div[1]", attributes: { role: "tab" }, children: [], highlightIndex: 0 },
      inDefault: { tagName: "INPUT", xpath: "html/body/div/input[1]", attributes: {}, children: [], highlightIndex: 1 },
      inSearch: { tagName: "input", xpath: "html/body/div/input[2]", attributes: { type: "SEARCH" }, children: [], highlightIndex: 2 },
      inNumber: { tagName: "input", xpath: "html/body/div/input[3]", attributes: { type: "number" }, children: [], highlightIndex: 3 },
      inRange: { tagName: "input", xpath: "html/body/div/input[4]", attributes: { type: "range" }, children: [], highlightIndex: 4 },
      inCheck: { tagName: "input", xpath: "html/body/div/input[5]", attributes: { type: "checkbox" }, children: [], highlightIndex: 5 },
      inRadio: { tagName: "input", xpath: "html/body/div/input[6]", attributes: { type: "radio" }, children: [], highlightIndex: 6 },
      inSubmit: { tagName: "input", xpath: "html/body/div/input[7]", attributes: { type: "submit" }, children: [], highlightIndex: 7 },
      inUnknown: { tagName: "input", xpath: "html/body/div/input[8]", attributes: { type: "date" }, children: [], highlightIndex: 8 },
      inProto: { tagName: "input", xpath: "html/body/div/input[9]", attributes: { type: "toString" }, children: [], highlightIndex: 9 },
      link: { tagName: "a", xpath: "html/body/div/a", attributes: { href: "/" }, children: [], highlightIndex: 10 },
      heading: { tagName: "h3", xpath: "html/body/div/h3", attributes: {}, children: [], highlightIndex: 11 },
      summary: { tagName: "summary", xpath: "html/body/div/summary", attributes: {}, children: [], highlightIndex: 12 },
      custom: { tagName: "my-widget", xpath: "html/body/div/my-widget", attributes: {}, children: [], highlightIndex: 13 },
      protoTag: { tagName: "constructor", xpath: "html/body/div/constructor", attributes: {}, children: [], highlightIndex: 14 },
    };

    const { refs } = convertBuildDomTreeResult(
      { rootId: "root", map } as never,
      { interactiveOnly: true, compact: false },
    );

    assert.equal(refs["0"].role, "tab");
    assert.equal(refs["1"].role, "textbox");
    assert.equal(refs["2"].role, "searchbox");
    assert.equal(refs["3"].role, "spinbutton");
    assert.equal(refs["4"].role, "slider");
    assert.equal(refs["5"].role, "checkbox");
    assert.equal(refs["6"].role, "radio");
    assert.equal(refs["7"].role, "button");
    assert.equal(refs["8"].role, "textbox");
    assert.equal(refs["9"].role, "textbox");
    assert.equal(refs["10"].role, "link");
    assert.equal(refs["11"].role, "heading");
    assert.equal(refs["12"].role, "button");
    assert.equal(refs["13"].role, "my-widget");
    assert.equal(refs["14"].role, "constructor");
  });
});

describe("clipboard, get attr/count/box, and scroll targeting dispatch", () => {
  function createFeatureCdp(overrides: {
    originInfo?: { origin: string; href: string; isSecureContext: boolean };
    grantError?: string;
    clipboardText?: string;
    queryCount?: number;
    selectorNodeIds?: number[];
    boxResult?: { x: number; y: number; width: number; height: number } | null;
    attrValue?: string;
    scrollNotFound?: boolean;
  } = {}) {
    const tabManager = new TabStateManager();
    const tab = tabManager.addTab("target-feat");
    tab.refs["1"] = {
      backendDOMNodeId: 101,
      role: "button",
      name: "Action",
      tagName: "button",
    };
    const calls: Array<{ scope: string; method: string; params: Record<string, unknown> }> = [];
    let writtenClipboard: string | undefined;

    const cdp = {
      tabManager,
      autoDialog: true,
      ensurePageTarget: async () => ({
        id: "target-feat",
        type: "page",
        title: "Feature Page",
        url: overrides.originInfo?.href ?? "https://example.com/app",
      }),
      browserCommand: async <T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> => {
        calls.push({ scope: "browser", method, params });
        if (method === "Browser.grantPermissions" && overrides.grantError) {
          throw new Error(overrides.grantError);
        }
        return {} as T;
      },
      pageCommand: async <T = unknown>(_targetId: string, method: string, params: Record<string, unknown> = {}): Promise<T> => {
        calls.push({ scope: "page", method, params });
        if (method === "DOM.getDocument") return { root: { nodeId: 1 } } as T;
        if (method === "DOM.querySelectorAll") {
          return { nodeIds: overrides.selectorNodeIds ?? [55] } as T;
        }
        if (method === "DOM.describeNode") {
          return { node: { backendNodeId: 202 } } as T;
        }
        return {} as T;
      },
      sessionCommand: async <T = unknown>(_targetId: string, method: string, params: Record<string, unknown> = {}): Promise<T> => {
        calls.push({ scope: "session", method, params });
        if (method === "DOM.resolveNode") {
          return { object: { objectId: `obj-${params.backendNodeId}` } } as T;
        }
        if (method === "Runtime.callFunctionOn") {
          const decl = String(params.functionDeclaration ?? "");
          if (decl.includes("getBoundingClientRect")) {
            return {
              result: {
                value: overrides.boxResult !== undefined
                  ? overrides.boxResult
                  : { x: 10, y: 20, width: 120, height: 40 },
              },
            } as T;
          }
          if (decl.includes("scrollIntoView")) {
            return { result: { value: { ok: true, x: 0, y: 450 } } } as T;
          }
          if (decl.includes("getAttribute")) {
            return { result: { value: overrides.attrValue ?? "https://example.com/docs" } } as T;
          }
        }
        return {} as T;
      },
      evaluate: async <T = unknown>(_targetId: string, expression: string): Promise<T> => {
        calls.push({ scope: "eval", method: "Runtime.evaluate", params: { expression } });
        if (expression.includes("isSecureContext")) {
          return (overrides.originInfo ?? {
            origin: "https://example.com",
            href: "https://example.com/app",
            isSecureContext: true,
          }) as T;
        }
        if (expression.includes("navigator.clipboard.readText")) {
          return (overrides.clipboardText ?? "copied-value") as T;
        }
        if (expression.includes("navigator.clipboard.writeText")) {
          const match = /writeText\((.*)\);/.exec(expression);
          writtenClipboard = match ? JSON.parse(match[1]) : undefined;
          return true as T;
        }
        if (expression.includes("target.scrollBy")) {
          if (overrides.scrollNotFound) {
            return { notFound: true, scrolled: false, x: 0, y: 0 } as T;
          }
          return { notFound: false, scrolled: true, x: 0, y: 300 } as T;
        }
        if (expression.includes("document.querySelectorAll")) {
          return (overrides.queryCount ?? 3) as T;
        }
        return undefined as T;
      },
    } as unknown as CdpConnection;

    return { cdp, tab, calls, getWrittenClipboard: () => writtenClipboard };
  }

  it("reads clipboard after granting clipboardReadWrite and soft-focusing", async () => {
    const { cdp, tab, calls } = createFeatureCdp({ clipboardText: "secret-clip" });
    const res = await dispatchRequest(cdp, {
      method: "clipboard",
      action: "read",
      tabId: tab.shortId,
    });
    assert.ifError(res.error);
    assert.equal(res.result?.value, "secret-clip");
    const grant = calls.find((c) => c.method === "Browser.grantPermissions");
    assert.deepEqual(grant?.params, {
      origin: "https://example.com",
      permissions: ["clipboardReadWrite"],
    });
    assert.ok(calls.some((c) => c.method === "Page.setWebLifecycleState"));
  });

  it("writes clipboard after granting clipboardSanitizedWrite", async () => {
    const { cdp, tab, calls, getWrittenClipboard } = createFeatureCdp();
    const res = await dispatchRequest(cdp, {
      method: "clipboard",
      action: "write",
      text: "Hello, world",
      tabId: tab.shortId,
    });
    assert.ifError(res.error);
    assert.equal(getWrittenClipboard(), "Hello, world");
    const grant = calls.find((c) => c.method === "Browser.grantPermissions");
    assert.deepEqual(grant?.params, {
      origin: "https://example.com",
      permissions: ["clipboardSanitizedWrite"],
    });
  });

  it("rejects clipboard on insecure origins without calling Browser.grantPermissions", async () => {
    const { cdp, tab, calls } = createFeatureCdp({
      originInfo: { origin: "http://example.com", href: "http://example.com/page", isSecureContext: false },
    });
    const res = await dispatchRequest(cdp, {
      method: "clipboard",
      action: "read",
      tabId: tab.shortId,
    });
    assert.ok(res.error);
    assert.match(res.error!.message, /secure origin/i);
    assert.equal(calls.some((c) => c.method === "Browser.grantPermissions"), false);
  });

  it("surfaces Browser.grantPermissions errors cleanly", async () => {
    const { cdp, tab } = createFeatureCdp({ grantError: "Permission denied by policy" });
    const res = await dispatchRequest(cdp, {
      method: "clipboard",
      action: "write",
      text: "x",
      tabId: tab.shortId,
    });
    assert.ok(res.error);
    assert.match(res.error!.message, /Failed to grant clipboard permission/);
    assert.match(res.error!.message, /Permission denied by policy/);
  });

  it("supports get attr <name> <ref>, get count <selector> (including 0), and get box <ref|selector>", async () => {
    const { cdp, tab } = createFeatureCdp({ attrValue: "https://example.com/docs", queryCount: 0 });

    const attrRes = await dispatchRequest(cdp, {
      method: "get",
      attribute: "href",
      ref: "1",
      tabId: tab.shortId,
    });
    assert.ifError(attrRes.error);
    assert.equal(attrRes.result?.value, "https://example.com/docs");

    const countRes = await dispatchRequest(cdp, {
      method: "get",
      attribute: "count",
      selector: ".missing-item",
      tabId: tab.shortId,
    });
    assert.ifError(countRes.error);
    assert.equal(countRes.result?.count, 0);

    const boxByRef = await dispatchRequest(cdp, {
      method: "get",
      attribute: "box",
      ref: "1",
      tabId: tab.shortId,
    });
    assert.ifError(boxByRef.error);
    assert.deepEqual(boxByRef.result?.box, { x: 10, y: 20, width: 120, height: 40 });

    const boxBySelector = await dispatchRequest(cdp, {
      method: "get",
      attribute: "box",
      selector: "#hero",
      tabId: tab.shortId,
    });
    assert.ifError(boxBySelector.error);
    assert.deepEqual(boxBySelector.result?.box, { x: 10, y: 20, width: 120, height: 40 });
  });

  it("errors when get box or scroll into-view matches zero elements", async () => {
    const { cdp, tab } = createFeatureCdp({ selectorNodeIds: [] });

    const boxRes = await dispatchRequest(cdp, {
      method: "get",
      attribute: "box",
      selector: ".does-not-exist",
      tabId: tab.shortId,
    });
    assert.ok(boxRes.error);
    assert.match(boxRes.error!.message, /Element not found for selector: \.does-not-exist/);

    const intoViewRes = await dispatchRequest(cdp, {
      method: "scroll",
      direction: "into-view",
      selector: ".does-not-exist",
      tabId: tab.shortId,
    });
    assert.ok(intoViewRes.error);
    assert.match(intoViewRes.error!.message, /Element not found for selector: \.does-not-exist/);
  });

  it("supports scroll into-view by ref/selector and directional scroll --selector", async () => {
    const { cdp, tab, calls } = createFeatureCdp();

    const intoView = await dispatchRequest(cdp, {
      method: "scroll",
      direction: "into-view",
      ref: "1",
      tabId: tab.shortId,
    });
    assert.ifError(intoView.error);
    assert.deepEqual(intoView.result?.scrollOffset, { scrolled: true, x: 0, y: 450 });

    const containerScroll = await dispatchRequest(cdp, {
      method: "scroll",
      direction: "down",
      pixels: 250,
      selector: ".scroll-pane",
      tabId: tab.shortId,
    });
    assert.ifError(containerScroll.error);
    assert.deepEqual(containerScroll.result?.scrollOffset, { scrolled: true, x: 0, y: 300 });
    const evalCall = calls.find(
      (c) => c.method === "Runtime.evaluate" && String(c.params.expression).includes(".scroll-pane"),
    );
    assert.ok(evalCall, "scrollByOffset should embed target selector");

    const missing = createFeatureCdp({ scrollNotFound: true });
    const missingRes = await dispatchRequest(missing.cdp, {
      method: "scroll",
      direction: "down",
      pixels: 100,
      selector: ".missing-pane",
      tabId: missing.tab.shortId,
    });
    assert.ok(missingRes.error);
    assert.match(missingRes.error!.message, /Element not found for selector: \.missing-pane/);
  });

  it("populates role and name from refInfo on click and hover responses", async () => {
    const fake = new FakeCdp();
    const tab = fake.tabManager.getTab(fake.target.id)!;
    tab.refs["1"] = { backendDOMNodeId: 101, role: "button", name: "Sign In" };
    tab.refs["2"] = { backendDOMNodeId: 102, role: "link", name: "Pricing" };

    const hoverRes = await dispatchRequest(fake as unknown as CdpConnection, {
      method: "hover",
      ref: "2",
      tabId: tab.shortId,
    });
    assert.ifError(hoverRes.error);
    assert.equal(hoverRes.result?.role, "link");
    assert.equal(hoverRes.result?.name, "Pricing");

    const clickRes = await dispatchRequest(fake as unknown as CdpConnection, {
      method: "click",
      ref: "1",
      tabId: tab.shortId,
    });
    assert.ifError(clickRes.error);
    assert.equal(clickRes.result?.role, "button");
    assert.equal(clickRes.result?.name, "Sign In");
  });

  it("exposes startPath, source, and filePath on daemon site_info responses", async () => {
    const tmpHome = mkdtempSync(path.join(tmpdir(), "bb-site-info-"));
    const prevHome = process.env.BB_BROWSER_HOME;
    process.env.BB_BROWSER_HOME = tmpHome;
    try {
      const { mkdirSync, writeFileSync } = await import("node:fs");
      const siteDir = path.join(tmpHome, "sites", "demo");
      mkdirSync(siteDir, { recursive: true });
      const filePath = path.join(siteDir, "info.js");
      writeFileSync(
        filePath,
        `/* @meta\n{\n  "name": "demo/info",\n  "description": "Demo info",\n  "domain": "demo.example.com",\n  "startPath": "/start"\n}\n*/\nasync function() { return {}; }\n`,
        "utf8",
      );

      const fake = new FakeCdp();
      const res = await dispatchRequest(fake as unknown as CdpConnection, {
        method: "site_info",
        siteName: "demo/info",
      });
      assert.ifError(res.error);
      const info = res.result as Record<string, unknown> | undefined;
      assert.ok(info, "site_info result should be present");
      assert.equal(info.name, "demo/info");
      assert.equal(info.startPath, "/start");
      assert.equal(info.source, "local");
      assert.equal(info.filePath, filePath);
    } finally {
      if (prevHome === undefined) delete process.env.BB_BROWSER_HOME;
      else process.env.BB_BROWSER_HOME = prevHome;
      rmSync(tmpHome, { recursive: true, force: true });
    }
  });
});

describe("frame lifecycle resets and same-origin context routing", () => {
  it("resets activeFrameId and refs on open, goto, back, forward, and reload without injecting frameId", async () => {
    const navRequests: Array<{ label: string; request: Request }> = [
      { label: "open", request: { method: "open", url: "https://example.com/next" } },
      { label: "goto", request: { method: "goto", url: "https://example.com/next" } },
      { label: "back", request: { method: "back" } },
      { label: "forward", request: { method: "forward" } },
      { label: "reload", request: { method: "reload" } },
    ];

    for (const { label, request } of navRequests) {
      const cdp = fakeConnection();
      const tab = cdp.tabManager.getTab(cdp.target.id)!;
      const framed = await dispatchRequest(cdp, { method: "frame", selector: "#content" } satisfies Request);
      assert.equal(framed.error, undefined, `${label}: setup frame switch should succeed`);
      assert.equal(tab.activeFrameId, "frame-1");
      tab.refs["9"] = { backendDOMNodeId: 99, role: "button", name: "Inside", tagName: "button" };

      const res = await dispatchRequest(cdp, { ...request, tabId: tab.shortId } satisfies Request);
      assert.equal(res.error, undefined, `${label}: navigation should succeed`);
      assert.equal(tab.activeFrameId, null, `${label}: must reset activeFrameId`);
      assert.deepEqual(tab.refs, {}, `${label}: must clear stale refs`);

      if (label === "open" || label === "goto") {
        const navCmd = cdp.commands.find((c) => c.method === "Page.navigate");
        assert.deepEqual(
          navCmd?.params,
          { url: "https://example.com/next" },
          `${label}: Page.navigate must receive exact params without frameId`,
        );
      }
    }
  });

  it("rejects cross-origin iframes (no execution context) without mutating activeFrameId or refs", async () => {
    // Top-level cross-origin iframe
    const cdp = fakeConnection();
    const tab = cdp.tabManager.getTab(cdp.target.id)!;
    cdp.frameIdForSelector = "frame-cross-origin";
    // Do NOT register frame-cross-origin in frameContexts
    tab.refs["5"] = { backendDOMNodeId: 55, role: "link", name: "Keep", tagName: "a" };

    const topRes = await dispatchRequest(cdp, {
      method: "frame",
      selector: "#oopif",
      tabId: tab.shortId,
    } satisfies Request);

    assert.ok(topRes.error, "top-level cross-origin frame switch must fail");
    assert.match(topRes.error!.message, /no execution context/);
    assert.match(topRes.error!.message, /frame main/);
    assert.equal(tab.activeFrameId, null, "activeFrameId must remain null on failed switch");
    assert.ok(tab.refs["5"], "refs must remain unchanged on failed switch");

    // Nested cross-origin iframe while already inside frame-1
    const origSession = cdp.sessionCommand.bind(cdp);
    cdp.sessionCommand = async <T = unknown>(
      targetId: string,
      method: string,
      params: Record<string, unknown> = {},
    ): Promise<T> => {
      if (method === "Runtime.evaluate" && params.returnByValue === false) {
        cdp.commands.push({ scope: "session", targetId, method, params });
        return { result: { objectId: "oopif-obj" } } as T;
      }
      return origSession(targetId, method, params);
    };
    tab.activeFrameId = "frame-1";
    const nestedRes = await dispatchRequest(cdp, {
      method: "frame",
      selector: "#nested-oopif",
      tabId: tab.shortId,
    } satisfies Request);

    assert.ok(nestedRes.error, "nested cross-origin frame switch must fail");
    assert.match(nestedRes.error!.message, /no execution context/);
    assert.match(nestedRes.error!.message, /frame main/);
    assert.equal(tab.activeFrameId, "frame-1", "activeFrameId must remain unchanged on failed nested switch");
    assert.ok(tab.refs["5"], "refs must remain unchanged on failed nested switch");
  });

  it("clears refs on successful frame and frame_main transitions", async () => {
    const cdp = fakeConnection();
    const tab = cdp.tabManager.getTab(cdp.target.id)!;
    assert.ok(tab.refs["1"]);

    const framed = await dispatchRequest(cdp, { method: "frame", selector: "#content" } satisfies Request);
    assert.equal(framed.error, undefined);
    assert.equal(tab.activeFrameId, "frame-1");
    assert.deepEqual(tab.refs, {}, "frame switch must clear prior document refs");

    tab.refs["2"] = { backendDOMNodeId: 22, role: "button", name: "In frame", tagName: "button" };
    const main = await dispatchRequest(cdp, { method: "frame_main" } satisfies Request);
    assert.equal(main.error, undefined);
    assert.equal(tab.activeFrameId, null);
    assert.deepEqual(tab.refs, {}, "frame_main must clear iframe refs");
  });

  it("routes snap, get url/title, scroll, upload selector, nested frame, and parseRef through active frame contextId", async () => {
    const tmpDir = mkdtempSync(path.join(tmpdir(), "bb-frame-upload-"));
    const filePath = path.join(tmpDir, "doc.txt");
    writeFileSync(filePath, "hello");
    try {
      const cdp = fakeConnection();
      const tab = cdp.tabManager.getTab(cdp.target.id)!;
      cdp.frameContexts.set("frame-nested", 202);

      // Switch into outer same-origin iframe (contextId = 101)
      const switched = await dispatchRequest(cdp, { method: "frame", selector: "#outer" } satisfies Request);
      assert.equal(switched.error, undefined);

      // 1. snap (buildSnapshot) passes contextId = 101
      const snapRes = await dispatchRequest(cdp, { method: "snap", tabId: tab.shortId } satisfies Request);
      assert.equal(snapRes.error, undefined);
      const snapEval = cdp.commands.find(
        (c) => c.method === "Runtime.evaluate" && String(c.params.expression).includes("__bbBuildDomTree"),
      );
      assert.equal(snapEval?.params.contextId, 101, "buildSnapshot must run in active frame contextId");

      // 2. get url & get title pass contextId = 101
      await dispatchRequest(cdp, { method: "get", attribute: "url", tabId: tab.shortId } satisfies Request);
      await dispatchRequest(cdp, { method: "get", attribute: "title", tabId: tab.shortId } satisfies Request);
      const urlEval = cdp.commands.find(
        (c) => c.method === "Runtime.evaluate" && c.params.expression === "location.href",
      );
      const titleEval = cdp.commands.find(
        (c) => c.method === "Runtime.evaluate" && c.params.expression === "document.title",
      );
      assert.equal(urlEval?.params.contextId, 101, "get url must run in active frame contextId");
      assert.equal(titleEval?.params.contextId, 101, "get title must run in active frame contextId");

      // 3. scroll passes contextId = 101
      const scrollRes = await dispatchRequest(cdp, {
        method: "scroll",
        direction: "down",
        pixels: 120,
        tabId: tab.shortId,
      } satisfies Request);
      assert.equal(scrollRes.error, undefined);
      const scrollEval = cdp.commands.find(
        (c) => c.method === "Runtime.evaluate" && String(c.params.expression).includes("scrollBy"),
      );
      assert.equal(scrollEval?.params.contextId, 101, "scroll must run in active frame contextId");

      // 4. parseRef resolves plain xpath ref inside active frame via contextId = 101 (never DOM.performSearch)
      const origSessionCommand = cdp.sessionCommand.bind(cdp);
      const origEvaluate = cdp.evaluate.bind(cdp);
      cdp.evaluate = async <T = unknown>(
        targetId: string,
        expression: string,
        returnByValue = true,
        contextId?: number,
      ): Promise<T> => {
        if (expression.includes("querySelectorAll") && expression.endsWith(".length")) {
          cdp.commands.push({
            scope: "session",
            targetId,
            method: "Runtime.evaluate",
            params: { expression, returnByValue, ...(contextId !== undefined ? { contextId } : {}) },
          });
          return 1 as T;
        }
        return origEvaluate(targetId, expression, returnByValue, contextId);
      };
      cdp.sessionCommand = async <T = unknown>(
        targetId: string,
        method: string,
        params: Record<string, unknown> = {},
      ): Promise<T> => {
        if (method === "Runtime.evaluate" && params.returnByValue === false) {
          cdp.commands.push({ scope: "session", targetId, method, params });
          return { result: { objectId: "frame-obj-1" } } as T;
        }
        if (method === "DOM.describeNode" && params.objectId === "frame-obj-1") {
          cdp.commands.push({ scope: "session", targetId, method, params });
          return {
            node: {
              backendNodeId: 777,
              frameId: "frame-nested",
              nodeName: "IFRAME",
              attributes: ["id", "inner", "src", "https://example.com/inner.html"],
            },
          } as T;
        }
        return origSessionCommand(targetId, method, params);
      };

      tab.refs["8"] = { xpath: "html/body/button[1]", role: "button", tagName: "button" };
      const resolvedBackendId = await parseRef(cdp, cdp.target.id, tab, "8");
      assert.equal(resolvedBackendId, 777);
      const refEval = cdp.commands.find(
        (c) =>
          c.method === "Runtime.evaluate" &&
          c.params.returnByValue === false &&
          String(c.params.expression).includes("html/body/button[1]"),
      );
      assert.equal(refEval?.params.contextId, 101, "parseRef must evaluate in active frame contextId");
      assert.equal(
        cdp.commands.filter((c) => c.method === "DOM.performSearch").length,
        0,
        "parseRef in active frame must not fall back to top-document DOM.performSearch",
      );

      // 5. upload <selector> resolves in active frame contextId = 101 instead of top-level DOM.getDocument
      const docCallsBeforeUpload = cdp.commands.filter((c) => c.method === "DOM.getDocument").length;
      const uploadRes = await dispatchRequest(cdp, {
        method: "upload",
        selector: 'input[type="file"]',
        files: [filePath],
        tabId: tab.shortId,
      } satisfies Request);
      assert.equal(uploadRes.error, undefined);
      assert.equal(
        cdp.commands.filter((c) => c.method === "DOM.getDocument").length,
        docCallsBeforeUpload,
        "upload selector inside active frame must not query top-level DOM.getDocument",
      );
      const uploadEval = cdp.commands.find(
        (c) =>
          c.method === "Runtime.evaluate" &&
          String(c.params.expression).includes('input[type=\\"file\\"]') &&
          c.params.contextId === 101,
      );
      assert.ok(uploadEval, "upload selector must evaluate in active frame contextId");

      // 6. nested frame <selector> resolves in active frame contextId = 101
      const nestedRes = await dispatchRequest(cdp, {
        method: "frame",
        selector: "#inner",
        tabId: tab.shortId,
      } satisfies Request);
      assert.equal(nestedRes.error, undefined);
      assert.equal(nestedRes.result?.frameInfo?.frameId, "frame-nested");
      assert.equal(tab.activeFrameId, "frame-nested");
      const nestedEval = cdp.commands.find(
        (c) =>
          c.method === "Runtime.evaluate" &&
          c.params.expression === 'document.querySelector("#inner")' &&
          c.params.contextId === 101,
      );
      assert.ok(nestedEval, "nested frame selector must query inside active frame contextId");
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("CdpConnection clears activeFrameId/refs on navigation, context clear, and matching frameDetached, and never injects frameId in pageCommand", async () => {
    const tabManager = new TabStateManager();
    const tab = tabManager.addTab("target-frame-lifecycle");
    const conn = new CdpConnection("127.0.0.1", 9222, tabManager, undefined, { autoReconnect: false });
    const fire = (event: Record<string, unknown>): Promise<void> =>
      (conn as unknown as { handleSessionEvent(t: string, e: Record<string, unknown>): Promise<void> })
        .handleSessionEvent("target-frame-lifecycle", event);

    // Register frame-1 context and verify pageCommand does NOT inject frameId
    await fire({
      method: "Runtime.executionContextCreated",
      params: { context: { id: 501, auxData: { isDefault: true, frameId: "frame-1" } } },
    });
    tab.activeFrameId = "frame-1";
    const sent: Array<{ method: string; params: Record<string, unknown> }> = [];
    (conn as unknown as { sessionCommand: (t: string, m: string, p?: Record<string, unknown>) => Promise<unknown> }).sessionCommand =
      async (_t, method, params = {}) => {
        sent.push({ method, params });
        return { result: { value: "ok" } };
      };

    await conn.pageCommand("target-frame-lifecycle", "Page.navigate", { url: "https://example.com" });
    assert.deepEqual(sent[0], {
      method: "Page.navigate",
      params: { url: "https://example.com" },
    });

    await conn.evaluate("target-frame-lifecycle", "location.href", true, 501);
    assert.equal(sent[1].method, "Runtime.evaluate");
    assert.equal(sent[1].params.contextId, 501);

    // Subframe navigation does NOT clear activeFrameId
    tab.refs["1"] = { backendDOMNodeId: 1, role: "button", tagName: "button" };
    await fire({
      method: "Page.frameNavigated",
      params: { frame: { id: "other-frame", parentId: "main-frame" } },
    });
    assert.equal(tab.activeFrameId, "frame-1");
    assert.ok(tab.refs["1"]);

    // Main-frame navigation clears activeFrameId and refs
    await fire({
      method: "Page.frameNavigated",
      params: { frame: { id: "main-frame" } },
    });
    assert.equal(tab.activeFrameId, null);
    assert.deepEqual(tab.refs, {});

    // Runtime.executionContextsCleared clears activeFrameId and refs
    tab.activeFrameId = "frame-1";
    tab.refs["2"] = { backendDOMNodeId: 2, role: "button", tagName: "button" };
    await fire({ method: "Runtime.executionContextsCleared", params: {} });
    assert.equal(tab.activeFrameId, null);
    assert.deepEqual(tab.refs, {});

    // Non-matching Page.frameDetached preserves activeFrameId; matching Page.frameDetached clears it
    await fire({
      method: "Runtime.executionContextCreated",
      params: { context: { id: 502, auxData: { isDefault: true, frameId: "frame-2" } } },
    });
    tab.activeFrameId = "frame-2";
    tab.refs["3"] = { backendDOMNodeId: 3, role: "button", tagName: "button" };
    await fire({ method: "Page.frameDetached", params: { frameId: "unrelated-frame" } });
    assert.equal(tab.activeFrameId, "frame-2");
    assert.ok(tab.refs["3"]);

    await fire({ method: "Page.frameDetached", params: { frameId: "frame-2" } });
    assert.equal(tab.activeFrameId, null);
    assert.deepEqual(tab.refs, {});
    assert.equal(conn.getFrameExecutionContextId("target-frame-lifecycle", "frame-2"), undefined);
  });
});

describe("hardened fill, type, and select controls", () => {
  function createRealFunctionCdp(hostObject: unknown, opts?: { exceptionText?: string }) {
    const tabManager = new TabStateManager();
    const target: CdpTargetInfo = {
      id: "target-forms",
      type: "page",
      title: "Forms",
      url: "https://example.com/forms",
    };
    const tab = tabManager.addTab(target.id);
    tab.refs["1"] = { backendDOMNodeId: 100, role: "textbox", tagName: "input" };
    const commands: Array<{ method: string; params: Record<string, unknown> }> = [];

    const cdp = {
      tabManager,
      ensurePageTarget: async () => target,
      sessionCommand: async <T = unknown>(
        _targetId: string,
        method: string,
        params: Record<string, unknown> = {},
      ): Promise<T> => {
        commands.push({ method, params });
        if (method === "DOM.resolveNode") {
          return { object: { objectId: "obj-form" } } as T;
        }
        if (method === "Runtime.callFunctionOn") {
          if (opts?.exceptionText) {
            return {
              exceptionDetails: {
                text: "Uncaught",
                exception: { description: opts.exceptionText },
              },
            } as T;
          }
          const fn = new Function(`return (${String(params.functionDeclaration)});`)() as (
            this: unknown,
            ...args: unknown[]
          ) => unknown;
          const args = Array.isArray(params.arguments)
            ? (params.arguments as Array<{ value?: unknown }>).map((a) => a.value)
            : [];
          return { result: { value: fn.apply(hostObject, args) } } as T;
        }
        return {} as T;
      },
      evaluate: async () => undefined,
    } as unknown as CdpConnection;

    return { cdp, tab, commands };
  }

  it("surfaces focusCall exceptionDetails instead of throwing a misleading unfocusable error", async () => {
    const { cdp, tab } = createRealFunctionCdp({}, { exceptionText: "TypeError: Boom in page" });

    await assert.rejects(
      () => dispatchRequest(cdp, { method: "fill", ref: "1", text: "abc", tabId: tab.shortId }),
      /TypeError: Boom in page/,
    );
  });

  it("handles email and number inputs whose setSelectionRange throws InvalidStateError", async () => {
    for (const inputType of ["email", "number"]) {
      const dispatchedEvents: string[] = [];
      const fakeInput: Record<string, unknown> = {
        tagName: "INPUT",
        type: inputType,
        value: "old",
        focus() {
          fakeRoot.activeElement = fakeInput;
        },
        getRootNode() {
          return fakeRoot;
        },
        dispatchEvent(ev: Event) {
          dispatchedEvents.push(`${ev.type}:${ev.bubbles}`);
        },
        setSelectionRange() {
          const err = new Error("Failed to execute 'setSelectionRange' on 'HTMLInputElement'");
          err.name = "InvalidStateError";
          throw err;
        },
      };
      const fakeRoot: { activeElement: unknown } = { activeElement: null };
      const { cdp, tab, commands } = createRealFunctionCdp(fakeInput);

      const res = await dispatchRequest(cdp, {
        method: "fill",
        ref: "1",
        text: inputType === "email" ? "user@example.com" : "42",
        tabId: tab.shortId,
      });

      assert.equal(res.error, undefined, `fill on input[type=${inputType}] should succeed`);
      const insertCalls = commands.filter((c) => c.method === "Input.insertText");
      assert.equal(insertCalls.length, 1);
      assert.deepEqual(insertCalls[0].params, {
        text: inputType === "email" ? "user@example.com" : "42",
      });
      assert.ok(dispatchedEvents.includes("input:true"));
    }
  });

  it("assigns structured HTML5 input types via native value setter and dispatches input/change without Input.insertText", async () => {
    const cases: Array<[string, string]> = [
      ["date", "2026-12-26"],
      ["time", "14:30"],
      ["month", "2026-12"],
      ["week", "2026-W52"],
      ["datetime-local", "2026-12-26T14:30"],
      ["range", "75"],
      ["color", "#ff00aa"],
    ];

    for (const [inputType, nextVal] of cases) {
      let protoSetterCalled = false;
      class FakeHTMLInputElement {
        _value = "";
        get value() {
          return this._value;
        }
        set value(v: string) {
          protoSetterCalled = true;
          this._value = v;
        }
      }
      const events: string[] = [];
      const fakeRoot: { activeElement: unknown } = { activeElement: null };
      const el = Object.assign(new FakeHTMLInputElement(), {
        tagName: "INPUT",
        type: inputType,
        ownerDocument: { defaultView: { HTMLInputElement: FakeHTMLInputElement } },
        focus() {
          fakeRoot.activeElement = el;
        },
        getRootNode() {
          return fakeRoot;
        },
        dispatchEvent(ev: Event) {
          events.push(`${ev.type}:${ev.bubbles}`);
        },
      });

      const { cdp, tab, commands } = createRealFunctionCdp(el);
      const res = await dispatchRequest(cdp, {
        method: "fill",
        ref: "1",
        text: nextVal,
        tabId: tab.shortId,
      });

      assert.equal(res.error, undefined, `fill on input[type=${inputType}] should succeed`);
      assert.equal(protoSetterCalled, true, `input[type=${inputType}] should use HTMLInputElement.prototype setter`);
      assert.equal(el.value, nextVal);
      assert.deepEqual(events, ["input:true", "change:true"]);
      assert.equal(
        commands.filter((c) => c.method === "Input.insertText").length,
        0,
        `input[type=${inputType}] must not call Input.insertText`,
      );
    }
  });

  it("select validates target tag, disabled state, options, and value readback", async () => {
    // 1. Valid <select>
    const events: string[] = [];
    const validSelect = {
      tagName: "SELECT",
      disabled: false,
      value: "us",
      options: [
        { value: "us", disabled: false },
        { value: "ca", disabled: false },
      ],
      dispatchEvent(ev: Event) {
        events.push(`${ev.type}:${ev.bubbles}`);
      },
    };
    const validHarness = createRealFunctionCdp(validSelect);
    const validRes = await dispatchRequest(validHarness.cdp, {
      method: "select",
      ref: "1",
      value: "ca",
      tabId: validHarness.tab.shortId,
    });
    assert.equal(validRes.error, undefined);
    assert.equal(validRes.result?.value, "ca");
    assert.equal(validSelect.value, "ca");
    assert.deepEqual(events, ["input:true", "change:true"]);

    // 2. Non-<select> element
    const nonSelect = createRealFunctionCdp({ tagName: "DIV" });
    const nonSelectRes = await dispatchRequest(nonSelect.cdp, {
      method: "select",
      ref: "1",
      value: "ca",
      tabId: nonSelect.tab.shortId,
    });
    assert.ok(nonSelectRes.error);
    assert.match(nonSelectRes.error!.message, /not a <select>.*tag=div/i);
    assert.match(nonSelectRes.error!.message, /click/);

    // 3. Disabled <select>
    const disabledSelect = createRealFunctionCdp({
      tagName: "SELECT",
      disabled: true,
      options: [{ value: "ca", disabled: false }],
    });
    const disabledRes = await dispatchRequest(disabledSelect.cdp, {
      method: "select",
      ref: "1",
      value: "ca",
      tabId: disabledSelect.tab.shortId,
    });
    assert.ok(disabledRes.error);
    assert.match(disabledRes.error!.message, /disabled/i);

    // 4. Disabled <option> (including disabled parent <optgroup>)
    const disabledOpt = createRealFunctionCdp({
      tagName: "SELECT",
      disabled: false,
      options: [
        { value: "ca", disabled: false, parentElement: { tagName: "OPTGROUP", disabled: true } },
      ],
    });
    const disabledOptRes = await dispatchRequest(disabledOpt.cdp, {
      method: "select",
      ref: "1",
      value: "ca",
      tabId: disabledOpt.tab.shortId,
    });
    assert.ok(disabledOptRes.error);
    assert.match(disabledOptRes.error!.message, /<option> is disabled/);

    // 5. Missing option returns bounded list of available option values
    const missingOpt = createRealFunctionCdp({
      tagName: "SELECT",
      disabled: false,
      options: Array.from({ length: 12 }, (_, i) => ({ value: `opt-${i}`, disabled: false })),
    });
    const missingOptRes = await dispatchRequest(missingOpt.cdp, {
      method: "select",
      ref: "1",
      value: "nope",
      tabId: missingOpt.tab.shortId,
    });
    assert.ok(missingOptRes.error);
    assert.match(missingOptRes.error!.message, /Option value "nope" not found/);
    assert.match(missingOptRes.error!.message, /"opt-0"/);
    assert.match(missingOptRes.error!.message, /\+2 more/);

    // 6. Readback mismatch (e.g. page rejected change)
    const stuckSelect = {
      tagName: "SELECT",
      disabled: false,
      get value() {
        return "us";
      },
      set value(_v: string) {
        // controlled component reverts immediately
      },
      options: [
        { value: "us", disabled: false },
        { value: "ca", disabled: false },
      ],
      dispatchEvent() {},
    };
    const stuckHarness = createRealFunctionCdp(stuckSelect);
    const stuckRes = await dispatchRequest(stuckHarness.cdp, {
      method: "select",
      ref: "1",
      value: "ca",
      tabId: stuckHarness.tab.shortId,
    });
    assert.ok(stuckRes.error);
    assert.match(stuckRes.error!.message, /read back "us"/);

    // 7. exceptionDetails surfaced cleanly
    const throwingSelect = createRealFunctionCdp({}, { exceptionText: "Error: select crashed" });
    const throwingRes = await dispatchRequest(throwingSelect.cdp, {
      method: "select",
      ref: "1",
      value: "ca",
      tabId: throwingSelect.tab.shortId,
    });
    assert.ok(throwingRes.error);
    assert.match(throwingRes.error!.message, /select crashed/);
  });
});

describe("pre-dispatch actionability checks and --force bypass", () => {
  interface MockElementOptions {
    tagName?: string;
    id?: string;
    className?: string;
    type?: string;
    role?: string;
    value?: string;
    disabled?: boolean;
    readOnly?: boolean;
    inert?: boolean;
    isContentEditable?: boolean;
    attrs?: Record<string, string>;
    style?: Partial<{
      display: string;
      visibility: string;
      opacity: string;
      pointerEvents: string;
    }>;
    rect?: { left: number; top: number; right: number; bottom: number; width: number; height: number };
    viewport?: { width: number; height: number };
    hitTarget?: unknown | "self";
    labels?: unknown[];
    containsFn?: (node: unknown) => boolean;
    closestFn?: (selector: string) => unknown;
    parentElement?: unknown;
    shadowRoot?: unknown;
    onFocus?: () => void;
    onClick?: () => void;
    checked?: boolean;
  }

  function makeMockElement(opts: MockElementOptions = {}) {
    const attrs = new Map<string, string>(Object.entries(opts.attrs ?? {}));
    if (opts.role) attrs.set("role", opts.role);
    const rect = opts.rect ?? { left: 10, top: 20, right: 110, bottom: 60, width: 100, height: 40 };
    const viewport = opts.viewport ?? { width: 1280, height: 720 };
    const computedStyle = {
      display: "block",
      visibility: "visible",
      opacity: "1",
      pointerEvents: "auto",
      ...opts.style,
    };

    const doc: Record<string, unknown> = {
      activeElement: null,
      documentElement: { clientWidth: viewport.width, clientHeight: viewport.height },
      defaultView: null as unknown,
      elementFromPoint: (_x: number, _y: number) =>
        opts.hitTarget === undefined || opts.hitTarget === "self" ? el : opts.hitTarget,
    };
    const win: Record<string, unknown> = {
      innerWidth: viewport.width,
      innerHeight: viewport.height,
      getComputedStyle: () => computedStyle,
    };
    win.top = win;
    doc.defaultView = win;

    let currentValue = opts.value ?? "initial";
    let focusCalled = false;
    let clickCalled = false;

    const el: Record<string, unknown> = {
      nodeType: 1,
      tagName: (opts.tagName ?? "BUTTON").toUpperCase(),
      id: opts.id ?? "",
      className: opts.className ?? "",
      type: opts.type ?? "",
      disabled: opts.disabled ?? false,
      readOnly: opts.readOnly ?? false,
      inert: opts.inert ?? false,
      checked: opts.checked ?? false,
      isContentEditable: opts.isContentEditable ?? false,
      labels: opts.labels ?? [],
      parentElement: opts.parentElement ?? null,
      parentNode: opts.parentElement ?? null,
      shadowRoot: opts.shadowRoot ?? null,
      ownerDocument: doc,
      get value() {
        return currentValue;
      },
      set value(v: string) {
        currentValue = v;
      },
      scrollIntoView() {},
      getBoundingClientRect: () => rect,
      getAttribute: (name: string) => (attrs.has(name) ? attrs.get(name)! : null),
      hasAttribute: (name: string) => attrs.has(name),
      contains: (node: unknown) => (opts.containsFn ? opts.containsFn(node) : node === el),
      closest: (selector: string) => (opts.closestFn ? opts.closestFn(selector) : null),
      getRootNode: () => doc,
      focus() {
        focusCalled = true;
        doc.activeElement = el;
        opts.onFocus?.();
      },
      click() {
        clickCalled = true;
        opts.onClick?.();
      },
      dispatchEvent() {},
      setSelectionRange() {},
    };

    return {
      el,
      doc,
      get value() {
        return currentValue;
      },
      get focusCalled() {
        return focusCalled;
      },
      get clickCalled() {
        return clickCalled;
      },
    };
  }

  function createActionabilityCdp(hostObject: unknown, role = "button", tagName = "button") {
    const tabManager = new TabStateManager();
    const target: CdpTargetInfo = {
      id: "target-actionability",
      type: "page",
      title: "Actionability",
      url: "https://example.com/actionability",
    };
    const tab = tabManager.addTab(target.id);
    tab.refs["1"] = { backendDOMNodeId: 200, role, tagName };
    const commands: Array<{ method: string; params: Record<string, unknown> }> = [];
    let lastProbeToken: string | null = null;

    const cdp = {
      tabManager,
      ensurePageTarget: async () => target,
      sessionCommand: async <T = unknown>(
        _targetId: string,
        method: string,
        params: Record<string, unknown> = {},
      ): Promise<T> => {
        commands.push({ method, params });
        if (method === "DOM.resolveNode") {
          return { object: { objectId: "obj-action" } } as T;
        }
        if (method === "Runtime.callFunctionOn") {
          const fn = new Function(`return (${String(params.functionDeclaration)});`)() as (
            this: unknown,
            ...args: unknown[]
          ) => unknown;
          const args = Array.isArray(params.arguments)
            ? (params.arguments as Array<{ value?: unknown }>).map((a) => a.value)
            : [];
          return { result: { value: fn.apply(hostObject, args) } } as T;
        }
        return {} as T;
      },
      evaluate: async <T = unknown>(_targetId: string, expression: string): Promise<T> => {
        const token = /token: "([^"]+)"/.exec(expression)?.[1] ?? null;
        if (expression.includes("addEventListener")) {
          lastProbeToken = token;
          return true as T;
        }
        if (expression.includes("guard.token")) {
          return { token: lastProbeToken, seen: true, visibility: "visible" } as T;
        }
        return undefined as T;
      },
    } as unknown as CdpConnection;

    return { cdp, tab, commands };
  }

  it("blocks click on hidden, zero-opacity, pointer-events:none, and off-viewport elements before mouse dispatch", async () => {
    const cases: Array<{ name: string; opts: MockElementOptions; expectedCode: string; expectedMsg: RegExp }> = [
      {
        name: "display: none",
        opts: { style: { display: "none" }, rect: { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 } },
        expectedCode: "hidden",
        expectedMsg: /display: none/,
      },
      {
        name: "visibility: hidden",
        opts: { style: { visibility: "hidden" } },
        expectedCode: "hidden",
        expectedMsg: /visibility: hidden/,
      },
      {
        name: "zero-size rect",
        opts: { rect: { left: 10, top: 10, right: 10, bottom: 10, width: 0, height: 0 } },
        expectedCode: "hidden",
        expectedMsg: /zero size/,
      },
      {
        name: "opacity: 0",
        opts: { style: { opacity: "0" } },
        expectedCode: "hidden",
        expectedMsg: /opacity: 0/,
      },
      {
        name: "pointer-events: none",
        opts: { style: { pointerEvents: "none" } },
        expectedCode: "pointer_events_none",
        expectedMsg: /pointer-events: none/,
      },
      {
        name: "outside viewport",
        opts: { rect: { left: 1500, top: 20, right: 1600, bottom: 60, width: 100, height: 40 } },
        expectedCode: "outside_viewport",
        expectedMsg: /outside the viewport/,
      },
    ];

    for (const tc of cases) {
      const mock = makeMockElement(tc.opts);
      const { cdp, tab, commands } = createActionabilityCdp(mock.el);
      const res = await dispatchRequest(cdp, { method: "click", ref: "1", tabId: tab.shortId });
      assert.ok(res.error, `${tc.name} must fail`);
      assert.equal(res.error!.code, tc.expectedCode, `${tc.name} error code`);
      assert.match(res.error!.message, tc.expectedMsg, `${tc.name} error message`);
      assert.equal(
        commands.filter((c) => c.method === "Input.dispatchMouseEvent").length,
        0,
        `${tc.name} must not dispatch mouse events`,
      );
    }
  });

  it("blocks click on disabled, aria-disabled, inert, and disabled-fieldset elements", async () => {
    const disabledFieldset = {
      querySelector: () => null,
    };
    const cases: Array<{ name: string; opts: MockElementOptions }> = [
      { name: "disabled property", opts: { disabled: true } },
      { name: "aria-disabled=true", opts: { attrs: { "aria-disabled": "true" } } },
      { name: "inert ancestor", opts: { parentElement: { inert: true, parentElement: null } } },
      {
        name: "disabled fieldset",
        opts: { closestFn: (sel) => (sel === "fieldset[disabled]" ? disabledFieldset : null) },
      },
    ];

    for (const tc of cases) {
      const mock = makeMockElement(tc.opts);
      const { cdp, tab, commands } = createActionabilityCdp(mock.el);
      const res = await dispatchRequest(cdp, { method: "click", ref: "1", tabId: tab.shortId });
      assert.ok(res.error, `${tc.name} must fail`);
      assert.equal(res.error!.code, "disabled", `${tc.name} error code`);
      assert.equal(commands.filter((c) => c.method === "Input.dispatchMouseEvent").length, 0);
    }
  });

  it("blocks click when covered by another element and names the covering element", async () => {
    const consentBanner = { nodeType: 1, tagName: "DIV", id: "consent-banner", className: "modal" };
    const mock = makeMockElement({ hitTarget: consentBanner });
    const { cdp, tab, commands } = createActionabilityCdp(mock.el);

    const res = await dispatchRequest(cdp, { method: "click", ref: "1", tabId: tab.shortId });
    assert.ok(res.error);
    assert.equal(res.error!.code, "covered");
    assert.match(res.error!.message, /covered by <div#consent-banner>/);
    assert.equal(commands.filter((c) => c.method === "Input.dispatchMouseEvent").length, 0);
  });

  it("allows click when hit target is a descendant, open shadow-DOM descendant, or associated label", async () => {
    // 1. Light-DOM descendant (e.g. <svg> inside <button>)
    const childIcon = { nodeType: 1, tagName: "SVG", id: "", className: "" };
    const descendantMock = makeMockElement({
      hitTarget: childIcon,
      containsFn: (node) => node === childIcon,
    });
    const d1 = createActionabilityCdp(descendantMock.el);
    const r1 = await dispatchRequest(d1.cdp, { method: "click", ref: "1", tabId: d1.tab.shortId });
    assert.equal(r1.error, undefined);
    assert.equal(d1.commands.filter((c) => c.method === "Input.dispatchMouseEvent" && c.params.type === "mousePressed").length, 1);

    // 2. Shadow-DOM descendant hit: elementFromPoint returns shadow host -> shadowRoot.elementFromPoint returns inner target
    const innerSpan: Record<string, unknown> = { nodeType: 1, tagName: "SPAN", parentNode: null };
    const shadowRootObj: Record<string, unknown> = {
      host: null,
      elementFromPoint: () => innerSpan,
    };
    innerSpan.parentNode = shadowRootObj;
    const shadowHostMock = makeMockElement({ shadowRoot: shadowRootObj });
    shadowRootObj.host = shadowHostMock.el;
    const d2 = createActionabilityCdp(shadowHostMock.el);
    const r2 = await dispatchRequest(d2.cdp, { method: "click", ref: "1", tabId: d2.tab.shortId });
    assert.equal(r2.error, undefined);
    assert.equal(d2.commands.filter((c) => c.method === "Input.dispatchMouseEvent" && c.params.type === "mousePressed").length, 1);

    // 3. Associated <label> hit
    const labelEl = {
      nodeType: 1,
      tagName: "LABEL",
      contains: (node: unknown) => node === labelEl,
    };
    const labelMock = makeMockElement({
      tagName: "INPUT",
      type: "checkbox",
      hitTarget: labelEl,
      labels: [labelEl],
    });
    const d3 = createActionabilityCdp(labelMock.el, "checkbox", "input");
    const r3 = await dispatchRequest(d3.cdp, { method: "click", ref: "1", tabId: d3.tab.shortId });
    assert.equal(r3.error, undefined);
    assert.equal(d3.commands.filter((c) => c.method === "Input.dispatchMouseEvent" && c.params.type === "mousePressed").length, 1);
  });

  it("bypasses click actionability checks when force: true is passed and keeps hover unchanged", async () => {
    const consentBanner = { nodeType: 1, tagName: "DIV", id: "consent-banner", className: "" };
    const mock = makeMockElement({
      disabled: true,
      style: { opacity: "0", pointerEvents: "none" },
      hitTarget: consentBanner,
    });
    const { cdp, tab, commands } = createActionabilityCdp(mock.el);

    const clickRes = await dispatchRequest(cdp, {
      method: "click",
      ref: "1",
      force: true,
      tabId: tab.shortId,
    });
    assert.equal(clickRes.error, undefined);
    assert.equal(
      commands.filter((c) => c.method === "Input.dispatchMouseEvent" && c.params.type === "mousePressed").length,
      1,
    );

    // Hover does not run actionability checks even without force
    const hoverMock = makeMockElement({ disabled: true, hitTarget: consentBanner });
    const h = createActionabilityCdp(hoverMock.el);
    const hoverRes = await dispatchRequest(h.cdp, {
      method: "hover",
      ref: "1",
      tabId: h.tab.shortId,
    });
    assert.equal(hoverRes.error, undefined);
    assert.equal(
      h.commands.filter((c) => c.method === "Input.dispatchMouseEvent" && c.params.type === "mouseMoved").length,
      1,
    );
  });

  it("blocks fill and type on hidden, disabled, read_only, and not_editable elements before focus or value mutation", async () => {
    const cases: Array<{
      name: string;
      method: "fill" | "type";
      opts: MockElementOptions;
      expectedCode: string;
    }> = [
      {
        name: "hidden input (display: none)",
        method: "fill",
        opts: { tagName: "INPUT", type: "text", style: { display: "none" } },
        expectedCode: "hidden",
      },
      {
        name: "zero-opacity input",
        method: "type",
        opts: { tagName: "INPUT", type: "text", style: { opacity: "0" } },
        expectedCode: "hidden",
      },
      {
        name: "disabled input",
        method: "fill",
        opts: { tagName: "INPUT", type: "text", disabled: true },
        expectedCode: "disabled",
      },
      {
        name: "aria-disabled input",
        method: "type",
        opts: { tagName: "INPUT", type: "text", attrs: { "aria-disabled": "true" } },
        expectedCode: "disabled",
      },
      {
        name: "readOnly input",
        method: "fill",
        opts: { tagName: "INPUT", type: "text", readOnly: true, value: "keep-me" },
        expectedCode: "read_only",
      },
      {
        name: "aria-readonly textarea",
        method: "type",
        opts: { tagName: "TEXTAREA", attrs: { "aria-readonly": "true" }, value: "keep-me" },
        expectedCode: "read_only",
      },
      {
        name: "non-editable button",
        method: "fill",
        opts: { tagName: "BUTTON" },
        expectedCode: "not_editable",
      },
      {
        name: "non-editable checkbox input",
        method: "type",
        opts: { tagName: "INPUT", type: "checkbox" },
        expectedCode: "not_editable",
      },
    ];

    for (const tc of cases) {
      const mock = makeMockElement(tc.opts);
      const { cdp, tab, commands } = createActionabilityCdp(mock.el, "textbox", "input");
      const res = await dispatchRequest(cdp, {
        method: tc.method,
        ref: "1",
        text: "hello",
        tabId: tab.shortId,
      });
      assert.ok(res.error, `${tc.name} must fail`);
      assert.equal(res.error!.code, tc.expectedCode, `${tc.name} error code`);
      assert.equal(mock.focusCalled, false, `${tc.name} must not call focus()`);
      if (tc.opts.value !== undefined) {
        assert.equal(mock.value, tc.opts.value, `${tc.name} must not mutate value`);
      }
      assert.equal(commands.filter((c) => c.method === "Input.insertText").length, 0);
    }
  });

  it("bypasses fill and type actionability checks when force: true is passed", async () => {
    for (const method of ["fill", "type"] as const) {
      const mock = makeMockElement({
        tagName: "INPUT",
        type: "text",
        readOnly: true,
        style: { opacity: "0" },
        value: "old",
      });
      const { cdp, tab, commands } = createActionabilityCdp(mock.el, "textbox", "input");
      const res = await dispatchRequest(cdp, {
        method,
        ref: "1",
        text: "forced",
        force: true,
        tabId: tab.shortId,
      });
      assert.equal(res.error, undefined, `${method} --force must succeed`);
      assert.equal(mock.focusCalled, true);
      assert.equal(commands.filter((c) => c.method === "Input.insertText").length, 1);
    }
  });

  it("short-circuits disabled controls in CHECK_APPLY_SCRIPT before dispatching click()", async () => {
    const mock = makeMockElement({
      tagName: "INPUT",
      type: "checkbox",
      attrs: { type: "checkbox" },
      disabled: true,
      checked: false,
    });
    const { cdp, tab } = createActionabilityCdp(mock.el, "checkbox", "input");

    const res = await dispatchRequest(cdp, { method: "check", ref: "1", tabId: tab.shortId });
    assert.ok(res.error);
    assert.equal(res.error!.code, "disabled");
    assert.match(res.error!.message, /disabled/);
    assert.equal(mock.clickCalled, false, "disabled checkbox must not invoke click()");
  });
});

// ---------------------------------------------------------------------------
// #288: dblclick / drag / raw mouse
// ---------------------------------------------------------------------------

describe("dispatchRequest dblclick", () => {
  it("emits two press/release pairs with clickCount 1 then 2", async () => {
    const cdp = fakeConnection();
    const response = await dispatchRequest(cdp, {
      method: "dblclick",
      ref: "1",
    } satisfies Request);

    assert.equal(response.error, undefined);
    assert.equal(response.result?.tab, "ound");

    const mouse = cdp.commands.filter((c) => c.method === "Input.dispatchMouseEvent");
    const moves = mouse.filter((c) => c.params.type === "mouseMoved");
    const pressed = mouse.filter((c) => c.params.type === "mousePressed");
    const released = mouse.filter((c) => c.params.type === "mouseReleased");

    // One initial move, then two press/release pairs (the per-click move is
    // skipped because the pointer is already on the point).
    assert.equal(moves.length, 1);
    assert.equal(pressed.length, 2);
    assert.equal(released.length, 2);

    assert.deepEqual(pressed[0].params, {
      type: "mousePressed", x: 100, y: 200, button: "left", clickCount: 1,
    });
    assert.deepEqual(pressed[1].params, {
      type: "mousePressed", x: 100, y: 200, button: "left", clickCount: 2,
    });
    assert.equal(released[0].params.clickCount, 1);
    assert.equal(released[1].params.clickCount, 2);
  });

  it("honours --button right for both pairs", async () => {
    const cdp = fakeConnection();
    const response = await dispatchRequest(cdp, {
      method: "dblclick",
      ref: "1",
      button: "right",
    } satisfies Request);

    assert.equal(response.error, undefined);
    const pressed = presses(cdp);
    assert.equal(pressed.length, 2);
    assert.equal(pressed[0].params.button, "right");
    assert.equal(pressed[1].params.button, "right");
    assert.equal(pressed[1].params.clickCount, 2);
  });

  it("rejects an invalid button before any input is sent", async () => {
    const cdp = fakeConnection();
    const response = await dispatchRequest(cdp, {
      method: "dblclick",
      ref: "1",
      button: "lefty" as "left",
    } satisfies Request);

    assert.ok(response.error);
    assert.match(response.error!.message, /Invalid mouse button/);
    assert.equal(
      cdp.commands.filter((c) => c.method === "Input.dispatchMouseEvent").length,
      0,
    );
  });

  it("replays both clicks under focus emulation when the first press is dropped", async () => {
    const cdp = fakeConnection();
    cdp.probeQueue = [
      { seen: false, visibility: "hidden" },
      { seen: true, visibility: "visible" },
    ];

    const response = await dispatchRequest(cdp, {
      method: "dblclick",
      ref: "1",
    } satisfies Request);

    assert.equal(response.error, undefined);
    assert.equal(response.result?.replay, "delivered");
    // Initial two presses plus two replayed presses.
    assert.equal(presses(cdp).length, 4);
    const toggles = emulationToggles(cdp);
    assert.equal(toggles.length, 2);
    assert.equal(toggles[0].params.enabled, true);
    assert.equal(toggles[1].params.enabled, false);
    assert.equal(activateCalls(cdp).length, 0);
  });
});

describe("dispatchRequest drag", () => {
  function dragCdp(): FakeCdp & CdpConnection {
    const cdp = fakeConnection();
    const tab = cdp.tabManager.getTab(cdp.target.id)!;
    tab.refs["2"] = {
      backendDOMNodeId: 99,
      role: "button",
      name: "Drop Target",
      tagName: "div",
    };
    cdp.pointByBackendNodeId[42] = { x: 10, y: 20 };
    cdp.pointByBackendNodeId[99] = { x: 300, y: 400 };
    return cdp;
  }

  it("presses at the source, interpolates 10 held moves, and releases at target", async () => {
    const cdp = dragCdp();
    const response = await dispatchRequest(cdp, {
      method: "drag",
      ref: "1",
      targetRef: "2",
    } satisfies Request);

    assert.equal(response.error, undefined);
    assert.equal(response.result?.tab, "ound");

    const mouse = cdp.commands.filter((c) => c.method === "Input.dispatchMouseEvent");
    const pressed = mouse.filter((c) => c.params.type === "mousePressed");
    const moved = mouse.filter((c) => c.params.type === "mouseMoved");
    const released = mouse.filter((c) => c.params.type === "mouseReleased");

    assert.equal(pressed.length, 1);
    assert.equal(released.length, 1);
    // One initial pointer move plus ten interpolated moves.
    assert.equal(moved.length, 11);

    assert.deepEqual(pressed[0].params, {
      type: "mousePressed", x: 10, y: 20, button: "left", buttons: 1, clickCount: 1,
    });
    // The initial move is buttonless; the interpolated moves stay held.
    assert.equal(moved[0].params.x, 10);
    assert.equal(moved[0].params.y, 20);
    assert.equal(moved[0].params.button, "none");
    const heldMoves = moved.slice(1);
    assert.equal(heldMoves.length, 10);
    assert.equal(heldMoves[9].params.x, 300);
    assert.equal(heldMoves[9].params.y, 400);
    assert.equal(heldMoves[0].params.buttons, 1);
    assert.deepEqual(released[0].params, {
      type: "mouseReleased", x: 300, y: 400, button: "left", buttons: 0, clickCount: 1,
    });
  });

  it("uses the right-button bitmask (2)", async () => {
    const cdp = dragCdp();
    const response = await dispatchRequest(cdp, {
      method: "drag",
      ref: "1",
      targetRef: "2",
      button: "right",
    } satisfies Request);

    assert.equal(response.error, undefined);
    const pressed = presses(cdp);
    assert.equal(pressed[0].params.button, "right");
    assert.equal(pressed[0].params.buttons, 2);
    const lastMove = cdp.commands
      .filter((c) => c.method === "Input.dispatchMouseEvent" && c.params.type === "mouseMoved")
      .at(-1);
    assert.equal(lastMove?.params.buttons, 2);
  });

  it("rejects a missing target ref without input", async () => {
    const cdp = dragCdp();
    const response = await dispatchRequest(cdp, {
      method: "drag",
      ref: "1",
    } satisfies Request);

    assert.ok(response.error);
    assert.match(response.error!.message, /target ref/);
    assert.equal(
      cdp.commands.filter((c) => c.method === "Input.dispatchMouseEvent").length,
      0,
    );
  });

  it("replays the full drag under focus emulation when the source press is dropped", async () => {
    const cdp = dragCdp();
    cdp.probeQueue = [
      { seen: false, visibility: "hidden" },
      { seen: true, visibility: "visible" },
    ];

    const response = await dispatchRequest(cdp, {
      method: "drag",
      ref: "1",
      targetRef: "2",
    } satisfies Request);

    assert.equal(response.error, undefined);
    assert.equal(response.result?.replay, "delivered");
    // Initial drag and replayed drag each have one press.
    assert.equal(presses(cdp).length, 2);
    assert.equal(emulationToggles(cdp).length, 2);
    assert.equal(activateCalls(cdp).length, 0);
  });
});

describe("dispatchRequest raw mouse", () => {
  function mouseEvents(cdp: FakeCdp): RecordedCommand[] {
    return cdp.commands.filter((c) => c.method === "Input.dispatchMouseEvent");
  }

  it("moves to explicit coordinates and records the pointer", async () => {
    const cdp = fakeConnection();
    const response = await dispatchRequest(cdp, {
      method: "mouse", action: "move", x: 10, y: 20,
    } satisfies Request);

    assert.equal(response.error, undefined);
    const events = mouseEvents(cdp);
    assert.equal(events.length, 1);
    assert.deepEqual(events[0].params, {
      type: "mouseMoved", x: 10, y: 20, button: "none",
    });
  });

  it("reuses the last pointer for a button-down without coordinates", async () => {
    const cdp = fakeConnection();
    await dispatchRequest(cdp, { method: "mouse", action: "move", x: 10, y: 20 } satisfies Request);

    const down = await dispatchRequest(cdp, {
      method: "mouse", action: "down",
    } satisfies Request);
    assert.equal(down.error, undefined);

    const pressed = mouseEvents(cdp).filter((e) => e.params.type === "mousePressed");
    assert.equal(pressed.length, 1);
    assert.deepEqual(pressed[0].params, {
      type: "mousePressed", x: 10, y: 20, button: "left", buttons: 1, clickCount: 1,
    });
  });

  it("sends mouseWheel deltas", async () => {
    const cdp = fakeConnection();
    const response = await dispatchRequest(cdp, {
      method: "mouse", action: "wheel", x: 50, y: 60, deltaX: 1, deltaY: -2,
    } satisfies Request);

    assert.equal(response.error, undefined);
    const wheel = mouseEvents(cdp).find((e) => e.params.type === "mouseWheel");
    assert.ok(wheel);
    assert.deepEqual(wheel!.params, {
      type: "mouseWheel", x: 50, y: 60, deltaX: 1, deltaY: -2, button: "none",
    });
  });

  it("defaults to (0,0) when no pointer position is known", async () => {
    const cdp = fakeConnection();
    const response = await dispatchRequest(cdp, {
      method: "mouse", action: "down",
    } satisfies Request);

    assert.equal(response.error, undefined);
    const pressed = mouseEvents(cdp).find((e) => e.params.type === "mousePressed");
    assert.equal(pressed?.params.x, 0);
    assert.equal(pressed?.params.y, 0);
  });

  it("rejects an unknown sub-action, an unpaired coordinate, and non-finite values without input", async () => {
    const cases: Array<Record<string, unknown>> = [
      { method: "mouse", action: "bogus" },
      { method: "mouse", action: "move", x: 10 },
      { method: "mouse", action: "move", x: Number.NaN, y: 20 },
      { method: "mouse", action: "move", x: 10, y: Number.POSITIVE_INFINITY },
      { method: "mouse", action: "down", button: "middle-ish" },
    ];
    for (const request of cases) {
      const cdp = fakeConnection();
      const response = await dispatchRequest(cdp, request as unknown as Request);
      assert.ok(response.error, `expected error for ${JSON.stringify(request)}`);
      assert.equal(
        mouseEvents(cdp).length,
        0,
        `no CDP input may be sent for ${JSON.stringify(request)}`,
      );
    }
  });

  it("never arms a probe or toggles focus emulation for raw coordinates", async () => {
    const cdp = fakeConnection();
    cdp.visibilityState = "hidden";
    const response = await dispatchRequest(cdp, {
      method: "mouse", action: "down", x: 5, y: 5,
    } satisfies Request);

    assert.equal(response.error, undefined);
    assert.equal(emulationToggles(cdp).length, 0);
    assert.equal(activateCalls(cdp).length, 0);
    // The input lock is still taken, but no page-side probe is installed.
    assert.equal(
      cdp.commands.some(
        (c) => c.method === "Runtime.evaluate" && String(c.params.expression).includes("__bbInputProbe"),
      ),
      false,
    );
  });
});

// ---------------------------------------------------------------------------
// #289 resize / emulate CDP Emulation commands
// ---------------------------------------------------------------------------

describe("dispatchRequest resize/emulate", () => {
  const EMULATION_METHODS = [
    "Emulation.setDeviceMetricsOverride",
    "Emulation.clearDeviceMetricsOverride",
    "Emulation.setUserAgentOverride",
    "Emulation.setTouchEmulationEnabled",
    "Emulation.setEmulatedMedia",
  ];

  function emulationCalls(cdp: FakeCdp): RecordedCommand[] {
    return cdp.commands.filter((c) => EMULATION_METHODS.includes(c.method));
  }

  it("resize sends device metrics with defaults and persists viewport state", async () => {
    const cdp = fakeConnection();
    const response = await dispatchRequest(cdp, {
      method: "resize",
      width: 390,
      height: 844,
    } satisfies Request);

    assert.equal(response.error, undefined);
    assert.deepEqual(response.result?.viewport, {
      width: 390,
      height: 844,
      deviceScaleFactor: 1,
      mobile: false,
    });

    const metrics = cdp.commands.filter(
      (c) => c.method === "Emulation.setDeviceMetricsOverride",
    );
    assert.equal(metrics.length, 1);
    assert.deepEqual(metrics[0].params, {
      width: 390,
      height: 844,
      deviceScaleFactor: 1,
      mobile: false,
    });

    const tab = cdp.tabManager.getTab(cdp.target.id)!;
    assert.ok(tab.emulation);
    assert.deepEqual(tab.emulation?.viewport, {
      width: 390,
      height: 844,
      deviceScaleFactor: 1,
      mobile: false,
    });
  });

  it("resize honors scale and mobile flags", async () => {
    const cdp = fakeConnection();
    const response = await dispatchRequest(cdp, {
      method: "resize",
      width: 412,
      height: 915,
      deviceScaleFactor: 2.625,
      mobile: true,
    } satisfies Request);

    assert.equal(response.error, undefined);
    const metrics = cdp.commands.filter(
      (c) => c.method === "Emulation.setDeviceMetricsOverride",
    );
    assert.deepEqual(metrics[0].params, {
      width: 412,
      height: 915,
      deviceScaleFactor: 2.625,
      mobile: true,
    });
  });

  it("rejects invalid resize dimensions before any CDP call", async () => {
    for (const request of [
      { method: "resize", width: 0, height: 800 },
      { method: "resize", width: 390, height: -1 },
      { method: "resize", width: 1.5, height: 800 },
      { method: "resize", width: "390", height: 800 },
      { method: "resize", width: 390, height: 800, deviceScaleFactor: 0 },
    ] as unknown as Request[]) {
      const cdp = fakeConnection();
      const response = await dispatchRequest(cdp, request);
      assert.ok(response.error, `expected error for ${JSON.stringify(request)}`);
      assert.equal(
        emulationCalls(cdp).length,
        0,
        `no Emulation call for invalid resize ${JSON.stringify(request)}`,
      );
    }
  });

  it("emulate applies a named device preset (metrics + UA + touch)", async () => {
    const cdp = fakeConnection();
    const response = await dispatchRequest(cdp, {
      method: "emulate",
      device: "iphone 15",
    } satisfies Request);

    assert.equal(response.error, undefined);
    assert.equal(response.result?.emulation?.device, "iPhone 15");

    const metrics = cdp.commands.find(
      (c) => c.method === "Emulation.setDeviceMetricsOverride",
    )!;
    assert.deepEqual(metrics.params, {
      width: 393,
      height: 852,
      deviceScaleFactor: 3,
      mobile: true,
    });

    const ua = cdp.commands.find(
      (c) => c.method === "Emulation.setUserAgentOverride",
    )!;
    assert.match(String(ua.params.userAgent), /iPhone/);

    const touch = cdp.commands.find(
      (c) => c.method === "Emulation.setTouchEmulationEnabled",
    )!;
    assert.deepEqual(touch.params, { enabled: true });

    const tab = cdp.tabManager.getTab(cdp.target.id)!;
    assert.equal(tab.emulation?.device, "iPhone 15");
    assert.equal(tab.emulation?.hasTouch, true);
  });

  it("rejects an unknown device without CDP calls", async () => {
    const cdp = fakeConnection();
    const response = await dispatchRequest(cdp, {
      method: "emulate",
      device: "Nokia 3310",
    } satisfies Request);

    assert.ok(response.error);
    assert.match(response.error!.message, /Unknown device/);
    assert.equal(emulationCalls(cdp).length, 0);
  });

  it("merges CSS media features across emulate calls and does not emit metrics for media-only", async () => {
    const cdp = fakeConnection();

    const first = await dispatchRequest(cdp, {
      method: "emulate",
      colorScheme: "dark",
    } satisfies Request);
    assert.equal(first.error, undefined);

    const second = await dispatchRequest(cdp, {
      method: "emulate",
      reducedMotion: "reduce",
      media: "print",
    } satisfies Request);
    assert.equal(second.error, undefined);

    // Media-only calls must not touch device metrics.
    assert.equal(
      cdp.commands.filter((c) => c.method === "Emulation.setDeviceMetricsOverride").length,
      0,
    );

    const mediaCalls = cdp.commands.filter(
      (c) => c.method === "Emulation.setEmulatedMedia",
    );
    assert.equal(mediaCalls.length, 2);
    assert.deepEqual(mediaCalls[0].params, {
      media: "",
      features: [{ name: "prefers-color-scheme", value: "dark" }],
    });
    assert.deepEqual(mediaCalls[1].params, {
      media: "print",
      features: [
        { name: "prefers-color-scheme", value: "dark" },
        { name: "prefers-reduced-motion", value: "reduce" },
      ],
    });

    const tab = cdp.tabManager.getTab(cdp.target.id)!;
    assert.equal(tab.emulation?.colorScheme, "dark");
    assert.equal(tab.emulation?.reducedMotion, "reduce");
    assert.equal(tab.emulation?.media, "print");
  });

  it("emulate --mobile without a preset uses the default mobile viewport", async () => {
    const cdp = fakeConnection();
    const response = await dispatchRequest(cdp, {
      method: "emulate",
      mobile: true,
    } satisfies Request);

    assert.equal(response.error, undefined);
    const metrics = cdp.commands.find(
      (c) => c.method === "Emulation.setDeviceMetricsOverride",
    )!;
    assert.deepEqual(metrics.params, {
      width: 390,
      height: 844,
      deviceScaleFactor: 2,
      mobile: true,
    });
    const touch = cdp.commands.find(
      (c) => c.method === "Emulation.setTouchEmulationEnabled",
    )!;
    assert.deepEqual(touch.params, { enabled: true });
  });

  it("rejects --scale without a viewport source in emulate", async () => {
    const cdp = fakeConnection();
    const response = await dispatchRequest(cdp, {
      method: "emulate",
      deviceScaleFactor: 2,
    } satisfies Request);

    assert.ok(response.error);
    assert.match(response.error!.message, /--scale/);
    assert.equal(emulationCalls(cdp).length, 0);
  });

  it("reset clears every override and nulls tab.emulation", async () => {
    const cdp = fakeConnection();
    await dispatchRequest(cdp, {
      method: "emulate",
      device: "Pixel 7",
      colorScheme: "dark",
    } satisfies Request);

    const before = emulationCalls(cdp).length;
    assert.ok(before >= 3);

    const response = await dispatchRequest(cdp, {
      method: "emulate",
      reset: true,
    } satisfies Request);
    assert.equal(response.error, undefined);
    assert.deepEqual(response.result?.emulation, { reset: true });

    const resetMethods = cdp.commands
      .filter((c) =>
        [
          "Emulation.clearDeviceMetricsOverride",
          "Emulation.setUserAgentOverride",
          "Emulation.setTouchEmulationEnabled",
          "Emulation.setEmulatedMedia",
        ].includes(c.method),
      )
      .slice(-4);
    assert.equal(resetMethods.length, 4);
    assert.deepEqual(
      resetMethods.map((c) => c.method),
      [
        "Emulation.clearDeviceMetricsOverride",
        "Emulation.setUserAgentOverride",
        "Emulation.setTouchEmulationEnabled",
        "Emulation.setEmulatedMedia",
      ],
    );
    assert.deepEqual(resetMethods[1].params, { userAgent: "" });
    assert.deepEqual(resetMethods[2].params, { enabled: false });
    assert.deepEqual(resetMethods[3].params, { media: "", features: [] });

    const tab = cdp.tabManager.getTab(cdp.target.id)!;
    assert.equal(tab.emulation, null);
  });

  it("rejects --reset combined with other options and empty emulate", async () => {
    for (const request of [
      { method: "emulate", reset: true, mobile: true },
      { method: "emulate" },
      { method: "emulate", colorScheme: "neon" },
      { method: "emulate", reducedMotion: "fast" },
      { method: "emulate", media: "braille" },
    ] as unknown as Request[]) {
      const cdp = fakeConnection();
      const response = await dispatchRequest(cdp, request);
      assert.ok(response.error, `expected error for ${JSON.stringify(request)}`);
      assert.equal(
        emulationCalls(cdp).length,
        0,
        `no Emulation call for invalid emulate ${JSON.stringify(request)}`,
      );
    }
  });

  it("emits zero Emulation.* calls on a fresh tab during an ordinary scroll", async () => {
    const cdp = fakeConnection();
    const tab = cdp.tabManager.getTab(cdp.target.id)!;
    assert.equal(tab.emulation, null);

    const response = await dispatchRequest(cdp, {
      method: "scroll",
      direction: "down",
      pixels: 300,
    } satisfies Request);
    assert.equal(response.error, undefined);
    assert.equal(emulationCalls(cdp).length, 0);
  });

  it("reapplies persisted emulation only when tab.emulation is set (attach guard)", async () => {
    const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
    const tab = { emulation: null } as unknown as {
      emulation: Record<string, unknown> | null;
    };
    const conn = Object.create(CdpConnection.prototype) as unknown as {
      tabManager: { getTab: (id: string) => typeof tab };
      sessionCommand: (
        id: string,
        method: string,
        params: Record<string, unknown>,
      ) => Promise<unknown>;
      reapplyEmulation: (id: string) => void;
    };
    conn.tabManager = { getTab: () => tab };
    conn.sessionCommand = async (_id, method, params) => {
      calls.push({ method, params });
      return {};
    };

    // Null state: attach/re-attach must not touch Emulation.
    conn.reapplyEmulation("t1");
    await new Promise((r) => setImmediate(r));
    assert.equal(calls.length, 0);

    // Non-null state: metrics/UA/touch/media are replayed.
    tab.emulation = {
      viewport: { width: 390, height: 844, deviceScaleFactor: 2, mobile: true },
      userAgent: "ua",
      hasTouch: true,
      colorScheme: "dark",
      media: "print",
    };
    conn.reapplyEmulation("t1");
    await new Promise((r) => setImmediate(r));
    assert.ok(calls.some((c) => c.method === "Emulation.setDeviceMetricsOverride"));
    assert.ok(calls.some((c) => c.method === "Emulation.setUserAgentOverride"));
    assert.ok(calls.some((c) => c.method === "Emulation.setTouchEmulationEnabled"));
    const media = calls.find((c) => c.method === "Emulation.setEmulatedMedia")!;
    assert.equal(media.params.media, "print");
    assert.deepEqual(media.params.features, [
      { name: "prefers-color-scheme", value: "dark" },
    ]);
  });
});

describe("dispatchRequest screenshot element clip and format", () => {
  function withPinixHome<T>(run: (home: string) => Promise<T>): Promise<T> {
    const home = mkdtempSync(path.join(tmpdir(), "bb-clip-test-"));
    const previous = process.env.PINIX_HOME;
    process.env.PINIX_HOME = home;
    return run(home).finally(() => {
      if (previous === undefined) delete process.env.PINIX_HOME;
      else process.env.PINIX_HOME = previous;
      rmSync(home, { recursive: true, force: true });
    });
  }

  it("clips to the resolved element ref and forwards format/quality", async () => {
    const cdp = fakeConnection();
    cdp.elementRect = { left: 12, top: 34, width: 200, height: 80 };
    await withPinixHome(async () => {
      const response = await dispatchRequest(cdp, {
        method: "screenshot",
        includeBase64: true,
        ref: "1",
        format: "jpeg",
        quality: 80,
      } satisfies Request);

      assert.equal(response.error, undefined);
      assert.equal(response.result?.format, "jpeg");
      assert.match(response.result?.dataUrl ?? "", /^data:image\/jpeg;base64,/);

      const capture = cdp.commands.find((cmd) => cmd.method === "Page.captureScreenshot");
      assert.deepEqual(capture?.params, {
        format: "jpeg",
        fromSurface: true,
        quality: 80,
        captureBeyondViewport: true,
        clip: { x: 12, y: 34, width: 200, height: 80, scale: 1 },
      });
      // Element clip must not go through the full-page layout-metrics path.
      assert.equal(
        cdp.commands.some((cmd) => cmd.method === "Page.getLayoutMetrics"),
        false,
      );
    });
  });

  it("strips a leading @ from the ref before resolving", async () => {
    const cdp = fakeConnection();
    cdp.elementRect = { left: 0, top: 0, width: 10, height: 10 };
    await withPinixHome(async () => {
      const response = await dispatchRequest(cdp, {
        method: "screenshot",
        ref: "@1",
      } satisfies Request);
      assert.equal(response.error, undefined);
      const capture = cdp.commands.find((cmd) => cmd.method === "Page.captureScreenshot");
      assert.ok((capture?.params as { clip?: unknown }).clip);
    });
  });

  it("rejects --full together with --ref without capturing", async () => {
    const cdp = fakeConnection();
    const response = await dispatchRequest(cdp, {
      method: "screenshot",
      fullPage: true,
      ref: "1",
    } satisfies Request);

    assert.ok(response.error);
    assert.match(response.error?.message ?? "", /mutually exclusive/);
    assert.equal(cdp.screenshotCalls.length, 0);
  });

  it("rejects png quality, out-of-range quality, and unsupported format", async () => {
    const cases: Array<Record<string, unknown>> = [
      { method: "screenshot", format: "png", quality: 50 },
      { method: "screenshot", format: "jpeg", quality: 120 },
      { method: "screenshot", format: "webp", quality: -1 },
      { method: "screenshot", format: "gif" },
    ];
    for (const request of cases) {
      const cdp = fakeConnection();
      const response = await dispatchRequest(cdp, request as unknown as Request);
      assert.ok(response.error, `expected rejection for ${JSON.stringify(request)}`);
      assert.equal(cdp.screenshotCalls.length, 0);
    }
  });

  it("rejects a zero-size element box", async () => {
    const cdp = fakeConnection();
    cdp.elementRect = { left: 0, top: 0, width: 0, height: 0 };
    const response = await dispatchRequest(cdp, {
      method: "screenshot",
      ref: "1",
    } satisfies Request);
    assert.ok(response.error);
    assert.match(response.error?.message ?? "", /no visible bounding box/);
    assert.equal(cdp.screenshotCalls.length, 0);
  });
});

describe("dispatchRequest pdf", () => {
  function withPinixHome<T>(run: (home: string) => Promise<T>): Promise<T> {
    const home = mkdtempSync(path.join(tmpdir(), "bb-pdf-test-"));
    const previous = process.env.PINIX_HOME;
    process.env.PINIX_HOME = home;
    return run(home).finally(() => {
      if (previous === undefined) delete process.env.PINIX_HOME;
      else process.env.PINIX_HOME = previous;
      rmSync(home, { recursive: true, force: true });
    });
  }

  it("forwards print options to Page.printToPDF and returns a data URL", async () => {
    const cdp = fakeConnection();
    await withPinixHome(async (home) => {
      const response = await dispatchRequest(cdp, {
        method: "pdf",
        includeBase64: true,
        landscape: true,
        printBackground: true,
        displayHeaderFooter: true,
        preferCSSPageSize: true,
        scale: 1.5,
        paperWidth: 8.27,
        paperHeight: 11.69,
        marginTop: 0.5,
        marginBottom: 0.5,
        marginLeft: 0.4,
        marginRight: 0.4,
        pageRanges: "1-2",
      } satisfies Request);

      assert.equal(response.error, undefined);
      assert.equal(response.result?.format, "pdf");
      assert.match(response.result?.dataUrl ?? "", /^data:application\/pdf;base64,/);
      assert.ok(existsSync(path.join(home, "data", "browser", "pdfs")));

      assert.deepEqual(cdp.pdfCalls, [
        {
          landscape: true,
          printBackground: true,
          displayHeaderFooter: true,
          preferCSSPageSize: true,
          scale: 1.5,
          paperWidth: 8.27,
          paperHeight: 11.69,
          marginTop: 0.5,
          marginBottom: 0.5,
          marginLeft: 0.4,
          marginRight: 0.4,
          pageRanges: "1-2",
        },
      ]);
    });
  });

  it("omits unset options and does not send booleans that are false", async () => {
    const cdp = fakeConnection();
    await withPinixHome(async () => {
      const response = await dispatchRequest(cdp, {
        method: "pdf",
        includeBase64: true,
        landscape: false,
        pageRanges: "  ",
      } satisfies Request);
      assert.equal(response.error, undefined);
      assert.deepEqual(cdp.pdfCalls, [{}]);
    });
  });

  it("validates numeric print options before calling CDP", async () => {
    const cases: Array<Record<string, unknown>> = [
      { method: "pdf", scale: 0 },
      { method: "pdf", paperWidth: -1 },
      { method: "pdf", paperHeight: NaN },
      { method: "pdf", marginTop: -0.1 },
    ];
    for (const request of cases) {
      const cdp = fakeConnection();
      const response = await dispatchRequest(cdp, request as unknown as Request);
      assert.ok(response.error, `expected rejection for ${JSON.stringify(request)}`);
      assert.equal(cdp.pdfCalls.length, 0);
    }
  });

  it("is refused for remote Hub callers by the sensitive-command policy", async () => {
    const cdp = fakeConnection();
    const response = await dispatchRequest(
      cdp,
      { method: "pdf", includeBase64: true } satisfies Request,
      { source: "hub" },
    );
    assert.ok(response.error);
    assert.match(response.error?.message ?? "", /not available to remote callers/);
    assert.equal(cdp.pdfCalls.length, 0);
  });
});

describe("dispatchRequest snap snapshot cache and diff", () => {
  function withPinixHome<T>(run: (home: string) => Promise<T>): Promise<T> {
    const home = mkdtempSync(path.join(tmpdir(), "bb-snap-diff-test-"));
    const previous = process.env.PINIX_HOME;
    process.env.PINIX_HOME = home;
    return run(home).finally(() => {
      if (previous === undefined) delete process.env.PINIX_HOME;
      else process.env.PINIX_HOME = previous;
      rmSync(home, { recursive: true, force: true });
    });
  }

  function textTree(text: string): Record<string, unknown> {
    return {
      rootId: "0",
      map: {
        "0": { tagName: "body", children: ["1"] },
        "1": { type: "TEXT_NODE", text },
      },
    };
  }

  function buttonTree(label: string): Record<string, unknown> {
    return {
      rootId: "0",
      map: {
        "0": { tagName: "body", children: ["1"] },
        "1": {
          tagName: "button",
          xpath: "/html/body/button",
          highlightIndex: 0,
          attributes: { "aria-label": label },
        },
      },
    };
  }

  it("returns a baseline on first diff, no change on repeat, and a diff after DOM changes", async () => {
    const cdp = fakeConnection();
    cdp.buildDomTreeResult = textTree("Before");

    await withPinixHome(async () => {
      const first = await dispatchRequest(cdp, {
        method: "snap",
        diff: true,
      } satisfies Request);
      assert.equal(first.error, undefined);
      const firstData = first.result?.snapshotData;
      assert.equal(firstData?.revision, "r1");
      assert.equal(firstData?.changed, true);
      assert.match(firstData?.fallbackReason ?? "", /No previous snapshot baseline/);
      assert.match(firstData?.snapshot ?? "", /Before/);
      assert.equal(firstData?.diff, undefined);
      assert.equal(cdp.buildDomTreeArgs.length, 1);

      const second = await dispatchRequest(cdp, {
        method: "snap",
        diff: true,
      } satisfies Request);
      assert.equal(second.error, undefined);
      const secondData = second.result?.snapshotData;
      assert.equal(secondData?.revision, "r1");
      assert.equal(secondData?.baseRevision, "r1");
      assert.equal(secondData?.changed, false);
      assert.equal(secondData?.added, 0);
      assert.equal(secondData?.removed, 0);
      assert.equal(secondData?.diff, "");
      assert.equal(secondData?.snapshot, "");
      assert.equal(cdp.buildDomTreeArgs.length, 2);

      cdp.buildDomTreeResult = textTree("After");
      const changed = await dispatchRequest(cdp, {
        method: "snap",
        diff: true,
      } satisfies Request);
      assert.equal(changed.error, undefined);
      const changedData = changed.result?.snapshotData;
      assert.equal(changedData?.revision, "r2");
      assert.equal(changedData?.baseRevision, "r1");
      assert.equal(changedData?.changed, true);
      assert.equal(changedData?.added, 2);
      assert.equal(changedData?.removed, 2);
      assert.match(changedData?.diff ?? "", /Snapshot changes since r1/);
      assert.match(changedData?.diff ?? "", /-\s*- text "Before"/);
      assert.match(changedData?.diff ?? "", /\+\s*- text "After"/);
      assert.equal(changedData?.snapshot, "");
      assert.equal(cdp.buildDomTreeArgs.length, 3);
    });
  });

  it("falls back when URL or snapshot options change and clears on close", async () => {
    const cdp = fakeConnection();
    cdp.buildDomTreeResult = textTree("Before");
    const tab = cdp.tabManager.getTab(cdp.target.id)!;

    await withPinixHome(async () => {
      await dispatchRequest(cdp, { method: "snap", diff: true } satisfies Request);

      tab.lastUrl = "https://example.com/other";
      const urlChanged = await dispatchRequest(cdp, {
        method: "snap",
        diff: true,
      } satisfies Request);
      assert.equal(urlChanged.error, undefined);
      const urlData = urlChanged.result?.snapshotData;
      assert.equal(urlData?.revision, "r2");
      assert.equal(urlData?.changed, true);
      assert.match(urlData?.fallbackReason ?? "", /Page URL changed since r1/);
      assert.match(urlData?.snapshot ?? "", /Before/);

      cdp.buildDomTreeResult = buttonTree("Save");
      const optionsChanged = await dispatchRequest(cdp, {
        method: "snap",
        diff: true,
        interactive: true,
      } satisfies Request);
      assert.equal(optionsChanged.error, undefined);
      const optionsData = optionsChanged.result?.snapshotData;
      assert.equal(optionsData?.revision, "r3");
      assert.match(optionsData?.fallbackReason ?? "", /Snapshot options changed since r2/);
      assert.match(optionsData?.snapshot ?? "", /button \[ref=0\] "Save"/);
      assert.ok(optionsData?.refs["0"]);

      const closed = await dispatchRequest(cdp, {
        method: "close",
      } satisfies Request);
      assert.equal(closed.error, undefined);
      assert.equal(tab.lastSnapshot, null);
    });
  });

  it("isolates snapshot baselines by tab", async () => {
    const cdp = fakeConnection();
    cdp.buildDomTreeResult = textTree("Before");
    const secondShortId = cdp.addTarget("target-second", "https://second.example");

    await withPinixHome(async () => {
      const first = await dispatchRequest(cdp, {
        method: "snap",
        diff: true,
      } satisfies Request);
      assert.equal(first.result?.snapshotData?.revision, "r1");

      const second = await dispatchRequest(cdp, {
        method: "snap",
        diff: true,
        tabId: secondShortId,
      } satisfies Request);
      assert.equal(second.error, undefined);
      assert.equal(second.result?.snapshotData?.revision, "r1");
      assert.match(
        second.result?.snapshotData?.fallbackReason ?? "",
        /No previous snapshot baseline/,
      );
    });
  });

  it("wraps diff content with the per-process content boundary", async () => {
    const cdp = fakeConnection();
    cdp.buildDomTreeResult = textTree("Before");

    await withPinixHome(async () => {
      await dispatchRequest(cdp, { method: "snap", diff: true } satisfies Request);
      cdp.buildDomTreeResult = textTree("After");
      const response = await dispatchRequest(
        cdp,
        { method: "snap", diff: true } satisfies Request,
        { contentBoundaryNonce: "test-nonce-292" },
      );
      assert.equal(response.error, undefined);
      const diff = response.result?.snapshotData?.diff ?? "";
      assert.match(diff, /test-nonce-292/);
      assert.match(diff, /\+\s*- text "After"/);
    });
  });

  it("does not cache oversized snapshots and preserves the baseline when snapshot building fails", async () => {
    const cdp = fakeConnection();
    cdp.buildDomTreeResult = textTree("Before");
    const tab = cdp.tabManager.getTab(cdp.target.id)!;

    await withPinixHome(async () => {
      await dispatchRequest(cdp, { method: "snap", diff: true } satisfies Request);
      assert.equal(tab.lastSnapshot?.revision, "r1");

      cdp.buildDomTreeResult = { rootId: null, map: {}, matched: 0 };
      const failed = await dispatchRequest(cdp, {
        method: "snap",
        diff: true,
        selector: ".does-not-exist",
      } satisfies Request);
      assert.ok(failed.error);
      assert.equal(tab.lastSnapshot?.revision, "r1");

      const manyChildren: string[] = [];
      const manyMap: Record<string, unknown> = {
        "0": { tagName: "body", children: manyChildren },
      };
      for (let i = 0; i < 20_000; i++) {
        const id = String(i + 1);
        manyChildren.push(id);
        manyMap[id] = { type: "TEXT_NODE", text: `line ${i} ${ "x".repeat(20) }` };
      }
      cdp.buildDomTreeResult = { rootId: "0", map: manyMap };
      const oversized = await dispatchRequest(cdp, {
        method: "snap",
        diff: true,
      } satisfies Request);
      assert.equal(oversized.error, undefined);
      const oversizedData = oversized.result?.snapshotData;
      assert.equal(oversizedData?.changed, true);
      assert.match(oversizedData?.fallbackReason ?? "", /cache limit/);
      assert.ok((oversizedData?.snapshot ?? "").length > 512 * 1024);
      assert.equal(tab.lastSnapshot, null);
    });
  });

  it("normalizes an empty document snapshot when title and URL are unavailable", async () => {
    const cdp = fakeConnection();
    cdp.buildDomTreeResult = { rootId: null, map: {} };
    const tab = cdp.tabManager.getTab(cdp.target.id)!;
    const originalEvaluate = cdp.evaluate.bind(cdp);
    cdp.evaluate = (async (targetId: string, expression: string, ...rest: unknown[]) => {
      if (expression === "document.title" || expression === "location.href") return undefined;
      return originalEvaluate(targetId, expression, ...rest as never[]);
    }) as typeof cdp.evaluate;

    await withPinixHome(async () => {
      const first = await dispatchRequest(cdp, { method: "snap", diff: true } satisfies Request);
      assert.equal(first.error, undefined);
      assert.equal(first.result?.snapshotData?.snapshot, "");
      assert.equal(first.result?.snapshotData?.revision, "r1");
      assert.equal(tab.lastSnapshot?.snapshot, "");
      assert.equal(tab.lastSnapshot?.frameScope, "main");

      const second = await dispatchRequest(cdp, { method: "snap", diff: true } satisfies Request);
      assert.equal(second.error, undefined);
      assert.equal(second.result?.snapshotData?.changed, false);
      assert.equal(second.result?.snapshotData?.revision, "r1");
    });
  });

  it("does not compare a main-frame baseline with an iframe and restores scope after frame_main", async () => {
    const cdp = fakeConnection();
    const tab = cdp.tabManager.getTab(cdp.target.id)!;
    cdp.buildDomTreeResult = textTree("Main document");

    await withPinixHome(async () => {
      const mainFirst = await dispatchRequest(cdp, { method: "snap", diff: true } satisfies Request);
      assert.equal(mainFirst.result?.snapshotData?.revision, "r1");
      assert.equal(tab.lastSnapshot?.frameScope, "main");

      const switched = await dispatchRequest(cdp, {
        method: "frame",
        selector: "#content",
      } satisfies Request);
      assert.equal(switched.error, undefined);
      assert.equal(tab.activeFrameId, "frame-1");

      cdp.buildDomTreeResult = textTree("Iframe document");
      const iframeSnap = await dispatchRequest(cdp, { method: "snap", diff: true } satisfies Request);
      assert.equal(iframeSnap.error, undefined);
      const iframeData = iframeSnap.result?.snapshotData;
      assert.equal(iframeData?.changed, true);
      assert.match(iframeData?.fallbackReason ?? "", /frame scope changed since r1/);
      assert.equal(iframeData?.baseRevision, "r1");
      assert.match(iframeData?.snapshot ?? "", /Iframe document/);
      assert.equal(tab.lastSnapshot?.revision, "r2");
      assert.equal(tab.lastSnapshot?.frameScope, "frame-1");

      const backToMain = await dispatchRequest(cdp, { method: "frame_main" } satisfies Request);
      assert.equal(backToMain.error, undefined);
      assert.equal(tab.activeFrameId, null);

      cdp.buildDomTreeResult = textTree("Main document");
      const mainAgain = await dispatchRequest(cdp, { method: "snap", diff: true } satisfies Request);
      assert.equal(mainAgain.error, undefined);
      const mainAgainData = mainAgain.result?.snapshotData;
      assert.equal(mainAgainData?.changed, true);
      assert.match(mainAgainData?.fallbackReason ?? "", /frame scope changed since r2/);
      assert.equal(mainAgainData?.revision, "r3");
      assert.equal(tab.lastSnapshot?.frameScope, "main");
    });
  });

  it("resets a detached active OOPIF scope before the next main-frame snapshot", async () => {
    const cdp = fakeConnection();
    const tab = cdp.tabManager.getTab(cdp.target.id)!;
    cdp.buildDomTreeResult = textTree("Main document");

    await withPinixHome(async () => {
      await dispatchRequest(cdp, { method: "snap", diff: true } satisfies Request);
      const switched = await dispatchRequest(cdp, {
        method: "frame",
        selector: "#content",
      } satisfies Request);
      assert.equal(switched.error, undefined);
      assert.equal(tab.activeFrameId, "frame-1");

      cdp.buildDomTreeResult = textTree("Iframe document");
      await dispatchRequest(cdp, { method: "snap", diff: true } satisfies Request);
      assert.equal(tab.lastSnapshot?.frameScope, "frame-1");

      tab.setFrameSession({
        frameId: "frame-1",
        sessionId: "oopif-session",
        targetId: cdp.target.id,
        isOopif: true,
      });
      assert.deepEqual(tab.removeSessionsBySessionId("oopif-session"), ["frame-1"]);
      assert.equal(tab.activeFrameId, null);
      assert.equal(tab.detachedFrameId, "frame-1");

      const reset = await dispatchRequest(cdp, { method: "frame_main" } satisfies Request);
      assert.equal(reset.error, undefined);
      assert.equal(tab.detachedFrameId, null);

      cdp.buildDomTreeResult = textTree("Main document");
      const afterDetach = await dispatchRequest(cdp, { method: "snap", diff: true } satisfies Request);
      assert.equal(afterDetach.error, undefined);
      assert.match(afterDetach.result?.snapshotData?.fallbackReason ?? "", /frame scope changed/);
      assert.equal(tab.lastSnapshot?.frameScope, "main");
    });
  });

  it("keeps non-diff snapshot responses limited to snapshot and refs", async () => {
    const cdp = fakeConnection();
    cdp.buildDomTreeResult = textTree("Before");

    const response = await dispatchRequest(cdp, { method: "snap" } satisfies Request);
    assert.equal(response.error, undefined);
    assert.deepEqual(Object.keys(response.result?.snapshotData ?? {}).sort(), ["refs", "snapshot"]);
  });
});

// ---------------------------------------------------------------------------
// #298 find command — mock-CDP behavior (B3 review blocker)
// ---------------------------------------------------------------------------

describe("dispatchRequest find (#298)", () => {
  const textLocator = {
    method: "find",
    findKind: "text",
    findQuery: "Submit",
  } satisfies Request;

  function items(count: number): Array<Record<string, unknown>> {
    return Array.from({ length: count }, (_, i) => ({
      tag: "button",
      role: "button",
      name: `Submit ${i + 1}`,
      text: `Submit ${i + 1}`,
    }));
  }

  it("returns an empty match list when the collector finds nothing", async () => {
    const cdp = fakeConnection();
    cdp.locatorCollectResult = { count: 0, items: [] };

    const response = await dispatchRequest(cdp, textLocator);

    assert.equal(response.error, undefined);
    assert.deepEqual(response.result?.matches, []);
    assert.equal(response.result?.matchCount, 0);
    assert.equal(response.result?.truncated, false);
    assert.equal(response.result?.warning, undefined);
    assert.equal(typeof response.result?.tab, "string");
  });

  it("caps the list at --limit and warns on truncation", async () => {
    const cdp = fakeConnection();
    cdp.locatorCollectResult = { count: 3, items: items(3) };

    const response = await dispatchRequest(cdp, {
      ...textLocator,
      findLimit: 2,
    } satisfies Request);

    assert.equal(response.error, undefined);
    assert.equal(response.result?.matches?.length, 2);
    assert.equal(response.result?.matchCount, 3);
    assert.equal(response.result?.findLimit, 2);
    assert.equal(response.result?.truncated, true);
    assert.match(response.result?.warning ?? "", /showing first 2/);
  });

  it("clamps an oversized limit to MAX_FIND_LIMIT (500)", async () => {
    const cdp = fakeConnection();
    cdp.locatorCollectResult = { count: 600, items: items(600) };

    const response = await dispatchRequest(cdp, {
      ...textLocator,
      findLimit: 99999,
    } satisfies Request);

    assert.equal(response.error, undefined);
    assert.equal(response.result?.findLimit, 500);
    assert.equal(response.result?.matches?.length, 500);
    assert.equal(response.result?.truncated, true);
  });

  it("rejects an action when no element matches", async () => {
    const cdp = fakeConnection();
    cdp.locatorCollectResult = { count: 0, items: [] };

    const response = await dispatchRequest(cdp, {
      ...textLocator,
      findAction: "click",
    } satisfies Request);

    assert.ok(response.error);
    assert.match(response.error?.message ?? "", /No element matches/);
    // Single-pass resolution evaluates once and never calls DOM.describeNode on zero matches.
    assert.equal(
      cdp.commands.some((c) => c.method === "DOM.describeNode"),
      false,
    );
  });

  it("rejects an out-of-range --nth before node selection", async () => {
    const cdp = fakeConnection();
    cdp.locatorCollectResult = { count: 1, items: items(1) };

    const response = await dispatchRequest(cdp, {
      ...textLocator,
      findAction: "click",
      nth: 3,
    } satisfies Request);

    assert.ok(response.error);
    assert.match(response.error?.message ?? "", /out of range/);
  });

  it("warns on a multi-match action, resolves once, and strips the attr keyword (B2)", async () => {
    const cdp = fakeConnection();
    cdp.locatorCollectResult = { count: 2, items: items(2) };

    const response = await dispatchRequest(cdp, {
      ...textLocator,
      findAction: "get",
      findActionArgs: ["attr", "href"],
    } satisfies Request);

    assert.equal(response.error, undefined, response.error?.message);
    assert.match(response.result?.warning ?? "", /matched 2 elements/);

    // Exactly one page-side node selection (returnByValue:false; the inner
    // get must not re-resolve). The collect expression embeds the matcher
    // source and is excluded by the returnByValue filter.
    const selections = cdp.commands.filter(
      (c) =>
        c.method === "Runtime.evaluate" &&
        c.params.returnByValue === false &&
        String(c.params.expression).includes("__bbMatchAll"),
    );
    assert.equal(selections.length, 1);

    // The registered transient ref points at the selected backend node.
    const tab = cdp.tabManager.getTab(cdp.target.id)!;
    const locKey = Object.keys(tab.refs).find((k) => k.startsWith("loc:text:"));
    assert.ok(
      locKey,
      `a loc: ref must be registered; keys=${JSON.stringify(Object.keys(tab.refs))}`,
    );
    assert.equal(tab.refs[locKey!].backendDOMNodeId, 77);

    // get attr href must evaluate getAttribute("href"), never the literal "attr".
    const attrCall = cdp.commands.find(
      (c) =>
        c.method === "Runtime.callFunctionOn" &&
        String(c.params.functionDeclaration ?? "").includes("getAttribute"),
    );
    assert.ok(attrCall, "getAttribute call should be recorded");
    const fn = String(attrCall!.params.functionDeclaration);
    assert.match(fn, /getAttribute\("href"\)/);
    assert.doesNotMatch(fn, /getAttribute\("attr"\)/);
  });

  it("routes the collector through the active same-origin frame context", async () => {
    const cdp = fakeConnection();
    cdp.locatorCollectResult = { count: 0, items: [] };
    const tab = cdp.tabManager.getTab(cdp.target.id)!;
    tab.activeFrameId = "frame-1";

    await dispatchRequest(cdp, textLocator);

    const collect = cdp.commands.find(
      (c) =>
        c.method === "Runtime.evaluate" &&
        String(c.params.expression).includes("__bbCollect"),
    );
    assert.ok(collect);
    assert.equal(collect!.params.contextId, 101);
  });

  it("routes the collector through an OOPIF child session", async () => {
    const cdp = fakeConnection();
    cdp.locatorCollectResult = { count: 0, items: [] };
    const tab = cdp.tabManager.getTab(cdp.target.id)!;
    tab.activeFrameId = "oopif-frame";
    (tab as unknown as { getFrameSession: (id: string) => unknown }).getFrameSession = () => ({
      isOopif: true,
      sessionId: "oopif-session",
    });
    const evaluateInSession = async (
      sessionId: string,
      _expression: string,
      _returnByValue: boolean,
      contextId?: number,
    ) => {
      cdp.commands.push({
        scope: "session",
        targetId: cdp.target.id,
        method: "Runtime.evaluate",
        params: { sessionId, contextId },
      });
      return { count: 0, items: [] };
    };
    Object.assign(cdp, {
      resolveFrameSession: () => ({ isOopif: true, sessionId: "oopif-session" }),
      waitForSessionReady: async () => undefined,
      getFrameExecutionContextId: () => 202,
      evaluateInSession,
    });

    await dispatchRequest(cdp, textLocator);

    const oopif = cdp.commands.find(
      (c) =>
        c.method === "Runtime.evaluate" &&
        c.params.sessionId === "oopif-session" &&
        c.params.contextId === 202,
    );
    assert.ok(oopif, "collector must run on the OOPIF session/context");
  });

  it("errors when the active frame has no execution context instead of falling back", async () => {
    const cdp = fakeConnection();
    cdp.locatorCollectResult = { count: 0, items: [] };
    const tab = cdp.tabManager.getTab(cdp.target.id)!;
    tab.activeFrameId = "detached-frame";
    // frameContexts only knows frame-1; no getFrameSession OOPIF mapping.

    const response = await dispatchRequest(cdp, textLocator);

    assert.ok(response.error);
    assert.match(response.error?.message ?? "", /execution context|detached|navigated/);
  });

  it("rejects a remote Hub find action that is a sensitive command via the inner gate", async () => {
    const cdp = fakeConnection();
    cdp.locatorCollectResult = { count: 1, items: items(1) };
    const previous = process.env.BB_ALLOW_SENSITIVE_REMOTE;
    delete process.env.BB_ALLOW_SENSITIVE_REMOTE;
    try {
      const response = await dispatchRequest(
        cdp,
        {
          ...textLocator,
          findAction: "dblclick",
        } satisfies Request,
        { source: "hub" },
      );

      assert.ok(response.error);
      assert.match(response.error?.message ?? "", /not available to remote callers/);
      assert.equal(
        cdp.commands.some((c) => c.method === "Input.dispatchMouseEvent"),
        false,
        "the sensitive inner action must be denied before any input is dispatched",
      );
    } finally {
      if (previous !== undefined) process.env.BB_ALLOW_SENSITIVE_REMOTE = previous;
    }
  });

  it("accepts the published short field names directly on the daemon (B1 fallback)", async () => {
    const cdp = fakeConnection();
    cdp.locatorCollectResult = { count: 1, items: items(1) };

    // No find* fields — exactly the Hub clip schema shape.
    const response = await dispatchRequest(cdp, {
      method: "find",
      kind: "text",
      query: "Submit",
      exact: false,
      limit: 1,
    } as unknown as Request);

    assert.equal(response.error, undefined, response.error?.message);
    assert.equal(response.result?.matchCount, 1);
  });

  it("passes role name/exact args into the page matcher expression", async () => {
    const cdp = fakeConnection();
    cdp.locatorCollectResult = { count: 0, items: [] };

    await dispatchRequest(cdp, {
      method: "find",
      findKind: "role",
      findQuery: "button",
      findName: "Submit",
      findExact: true,
    } satisfies Request);

    const expr = cdp.locatorExpressions[0] ?? "";
    assert.match(expr, /"kind":"role"/);
    assert.match(expr, /"value":"button"/);
    assert.match(expr, /"name":"Submit"/);
    assert.match(expr, /"exact":true/);
  });

  it("caps loc: refs written by normalizeElementTarget while preserving numeric snapshot refs", async () => {
    const cdp = fakeConnection();
    const origPageCommand = cdp.pageCommand.bind(cdp);
    cdp.pageCommand = async <T = unknown>(
      targetId: string,
      method: string,
      params: Record<string, unknown> = {},
    ): Promise<T> => {
      if (method === "DOM.querySelectorAll") {
        return { nodeIds: [2] } as T;
      }
      if (method === "DOM.describeNode" && params.nodeId === 2) {
        return { node: { backendNodeId: 505, nodeName: "DIV" } } as T;
      }
      return origPageCommand(targetId, method, params);
    };
    const tab = cdp.tabManager.getTab(cdp.target.id)!;
    tab.refs["0"] = { backendDOMNodeId: 999, role: "button", rootChain: [] };
    tab.refs["1"] = { backendDOMNodeId: 1000, role: "link", rootChain: [] };

    // Pre-populate 200 loc: entries, then resolve one more CSS selector via get text.
    for (let i = 0; i < 200; i += 1) {
      tab.refs[`loc:css:.pre-${i}`] = { backendDOMNodeId: i + 1, role: "", rootChain: [] };
    }

    const res = await dispatchRequest(cdp, {
      method: "get",
      attribute: "text",
      ref: ".fresh-selector",
    } satisfies Request);

    assert.equal(res.error, undefined, res.error?.message);
    const locKeys = Object.keys(tab.refs).filter((k) => k.startsWith("loc:"));
    assert.equal(locKeys.length, 200);
    assert.equal(tab.refs["loc:css:.pre-0"], undefined, "oldest loc: ref must be evicted");
    assert.ok(tab.refs["loc:css:.fresh-selector"], "newest loc: ref must be kept");
    assert.equal(tab.refs["0"]?.backendDOMNodeId, 999, "numeric snapshot ref 0 must stay intact");
    assert.equal(tab.refs["1"]?.backendDOMNodeId, 1000, "numeric snapshot ref 1 must stay intact");
  });

  it("routes structured get count through countMatches (__bbMatchAll.length) without __bbCollect", async () => {
    const cdp = fakeConnection();
    cdp.locatorCollectResult = { count: 42, items: items(42) };

    const res = await dispatchRequest(cdp, {
      method: "get",
      attribute: "count",
      locator: "testid=row",
    } satisfies Request);

    assert.equal(res.error, undefined, res.error?.message);
    assert.equal(res.result?.count, 42);
    assert.equal(cdp.locatorExpressions.length, 1);
    assert.ok(
      cdp.locatorExpressions[0].includes("return __bbMatchAll(__args).length;"),
      "structured get count should evaluate __bbMatchAll(__args).length",
    );
    assert.equal(
      cdp.locatorExpressions[0].includes("return __bbCollect(__args);"),
      false,
      "structured get count must not call __bbCollect",
    );
  });
});
