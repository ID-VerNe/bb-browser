import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { Request } from "@bb-browser/shared";
import { dispatchRequest } from "../command-dispatch.js";
import type { CdpConnection, CdpTargetInfo } from "../cdp-connection.js";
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
  currentTargetId: string | undefined;

  /**
   * Result returned by the arrival-probe read. `null` simulates an
   * inconclusive read (navigation destroyed the context, or the probe token no
   * longer matches).
   */
  probe: { seen: boolean; visibility: string } | null = { seen: true, visibility: "visible" };
  /** Result returned by the scroll script. */
  scrollResult: { scrolled: boolean; x: number; y: number } = { scrolled: true, x: 0, y: 200 };
  /** Simulates Browser.getWindowForTarget failing when set to `null`. */
  windowInfo: Record<string, unknown> | null = {
    windowId: 7,
    bounds: { left: -3200, top: -3200, width: 1920, height: 1080, windowState: "normal" },
  };

  /** Token of the most recently armed probe (echoed back on read). */
  lastProbeToken: string | null = null;
  /** Every Browser.setWindowBounds call, in order. */
  readonly restoredBounds: Array<Record<string, unknown>> = [];
  /** Whether the ref's node lives in the top document (see getInteractablePoint). */
  topFrame = true;
  /** Whether elementFromPoint at the click point resolves to ordinary content. */
  hitTopDocument = true;
  /** Throw on the Nth `mousePressed` (simulates the target dying mid-replay). */
  failAtPress: number | null = null;
  /** Return a stale probe token (simulates a probe left over from a navigation). */
  staleProbeToken = false;
  /** Throw from the probe read (simulates a destroyed execution context). */
  probeReadThrows = false;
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

  async ensurePageTarget(): Promise<CdpTargetInfo> {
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
    }
    return {} as T;
  }

  async evaluate<T = unknown>(
    targetId: string,
    expression: string,
    returnByValue = true,
  ): Promise<T> {
    this.commands.push({ scope: "session", targetId, method: "Runtime.evaluate", params: { expression, returnByValue } });
    const token = /token: "([^"]+)"/.exec(expression)?.[1] ?? null;
    if (expression.includes("addEventListener")) {
      this.lastProbeToken = token;
      return true as T;
    }
    if (expression.includes("guard.token")) {
      if (this.probeReadThrows) throw new Error("Execution context was destroyed");
      if (this.probe === null) {
        return { token: null, seen: false, visibility: "hidden" } as T;
      }
      const token = this.staleProbeToken ? "bb-probe-stale" : this.lastProbeToken;
      return { token, ...this.probe } as T;
    }
    if (expression.includes("scrollBy")) return this.scrollResult as T;
    if (expression.includes("elementFromPoint")) return this.hitTopDocument as T;
    return undefined as T;
  }

  /** Mirrors CdpConnection.pageCommand (frameId injection is not modelled). */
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

    if (method === "Input.dispatchMouseEvent" && params.type === "mousePressed") {
      this.pressCount += 1;
      if (this.failAtPress !== null && this.pressCount === this.failAtPress) {
        throw new Error("Target closed");
      }
    }
    if (method === "DOM.resolveNode") {
      return { object: { objectId: "object-1" } } as T;
    }
    if (method === "Runtime.callFunctionOn") {
      return { result: { value: { x: 100, y: 200, topFrame: this.topFrame } } } as T;
    }
    return {} as T;
  }
}

function fakeConnection(): FakeCdp & CdpConnection {
  return new FakeCdp() as unknown as FakeCdp & CdpConnection;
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

describe("dispatchRequest input focus", () => {
  it("soft-focuses a background target instead of activating the window", async () => {
    const cdp = fakeConnection();

    const response = await dispatchRequest(cdp, {
      id: "click-1",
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

  it("replays the click after a hard activation when the press is dropped on a hidden page", async () => {
    const cdp = fakeConnection();
    cdp.probe = { seen: false, visibility: "hidden" };

    const response = await dispatchRequest(cdp, {
      method: "click",
      ref: "1",
    } satisfies Request);
    assert.equal(response.error, undefined);

    // Exactly one activation, and the click is replayed once.
    assert.equal(activateCalls(cdp).length, 1);
    assert.equal(presses(cdp).length, 2);

    const activateIndex = cdp.commands.findIndex((cmd) => cmd.method === "Target.activateTarget");
    const snapshotIndex = cdp.commands.findIndex(
      (cmd) => cmd.method === "Browser.getWindowForTarget",
    );
    const restoreIndex = cdp.commands.findIndex((cmd) => cmd.method === "Browser.setWindowBounds");

    // Snapshot before activation, restore after the replay so the window does
    // not stay on-screen.
    assert.ok(snapshotIndex < activateIndex);
    assert.ok(activateIndex < restoreIndex);

    const restore = cdp.commands[restoreIndex];
    assert.deepEqual(restore.params, {
      windowId: 7,
      bounds: { left: -3200, top: -3200, windowState: "normal" },
    });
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
      id: "scroll-1",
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
    assert.ok(expression.includes("top: 200"));
    assert.ok(expression.includes("behavior: \"instant\""));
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

  it("fails closed when the window snapshot is unavailable", async () => {
    const cdp = fakeConnection();
    cdp.probe = { seen: false, visibility: "hidden" };
    cdp.windowInfo = null; // Browser.getWindowForTarget throws

    const response = await dispatchRequest(cdp, {
      method: "click",
      ref: "1",
    } satisfies Request);

    // Without a snapshot the window could not be restored, so the click is not
    // replayed and nothing is raised.
    assert.equal(response.error, undefined);
    assert.equal(activateCalls(cdp).length, 0);
    assert.equal(presses(cdp).length, 1);
  });

  it("restores window bounds even when the replayed click throws", async () => {
    const cdp = fakeConnection();
    cdp.probe = { seen: false, visibility: "hidden" };
    cdp.failAtPress = 2;

    // dispatchRequest rejects (the HTTP layer turns this into an error
    // response); what matters is that the window was put back.
    await assert.rejects(
      () => dispatchRequest(cdp, { method: "click", ref: "1" } satisfies Request),
      /Target closed/,
    );
    assert.equal(activateCalls(cdp).length, 1);
    const restore = cdp.commands.filter((cmd) => cmd.method === "Browser.setWindowBounds");
    assert.equal(restore.length, 1);
    assert.deepEqual(restore[0].params, {
      windowId: 7,
      bounds: { left: -3200, top: -3200, windowState: "normal" },
    });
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

  it("skips the probe and the fallback for a ref that lives in an iframe", async () => {
    const cdp = fakeConnection();
    // `snap` pierces same-origin iframes, so a ref can point inside a child
    // frame while tab.activeFrameId is still null.
    cdp.topFrame = false;
    cdp.probe = { seen: false, visibility: "hidden" };

    const response = await dispatchRequest(cdp, { method: "click", ref: "1" } satisfies Request);

    assert.equal(response.error, undefined);
    // No probe (it would always miss), no activation, no replay.
    assert.equal(
      cdp.commands.filter((cmd) => String(cmd.params.expression ?? "").includes("__bbInputProbeGuard")).length,
      0,
    );
    assert.equal(activateCalls(cdp).length, 0);
    assert.equal(presses(cdp).length, 1);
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

  it("restores a maximized window by state only", async () => {
    const cdp = fakeConnection();
    cdp.probe = { seen: false, visibility: "hidden" };
    cdp.windowInfo = {
      windowId: 7,
      bounds: { left: -8, top: -8, width: 1936, height: 1056, windowState: "maximized" },
    };

    const response = await dispatchRequest(cdp, { method: "click", ref: "1" } satisfies Request);

    assert.equal(response.error, undefined);
    assert.equal(cdp.restoredBounds.length, 1);
    // CDP rejects left/top combined with maximized/minimized/fullscreen.
    assert.deepEqual(cdp.restoredBounds[0], {
      windowId: 7,
      bounds: { windowState: "maximized" },
    });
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
    assert.ok(expression.includes("left: 120"));
    assert.ok(expression.includes("top: 0"));
  });
});
