/**
 * Refs behind shadow / frame boundaries (upstream #181, #172).
 *
 * A path cannot cross either boundary: XPath stops at a shadow root and an
 * iframe is a separate document, and even buildDomTree's boundary-stopped xpath
 * is not a valid path *within* the shadow root, because the segment sitting
 * directly under the root is dropped before the loop breaks. So a ref carries a
 * `rootChain` instead: one segment per boundary, each complete within its own
 * root, with `kind` saying how to leave the element it resolves to.
 *
 * The chain is built in the page (buildDomTree), where `getRootNode()` answers
 * "which tree is this in"; these tests cover the daemon side (pass-through,
 * resolution, coordinate offsetting) and the shape the resolver expects. The
 * producer side is covered by root-chain.browser.test.ts, which runs a real page.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { convertBuildDomTreeResult, parseRef, resolveBackendNodeIdByRootChain } from "../command-dispatch.js";
import {
  buildFrameViewportOffsetScript,
  buildProbeScopePrelude,
  buildRootChainResolveScript,
} from "../root-chain.js";
import type { CdpConnection } from "../cdp-connection.js";
import { TabStateManager } from "../tab-state.js";

type El = {
  tagName: string;
  xpath: string | null;
  rootChain?: Array<{ kind?: "shadow" | "frame"; path: string }>;
  attributes?: Record<string, string>;
  children: string[];
  shadowRoot?: boolean;
  highlightIndex?: number;
};

function element(node: Partial<El> & { tagName: string; children?: string[] }): El {
  return {
    xpath: null,
    attributes: {},
    children: [],
    ...node,
  } as El;
}

describe("convertBuildDomTreeResult root refs", () => {
  const result = {
    rootId: "root",
    map: {
      root: element({ tagName: "body", xpath: "html/body", children: ["host", "frame", "plain"] }),
      host: element({ tagName: "div", xpath: "html/body/div[1]", shadowRoot: true, children: ["inner"] }),
      // `xpath` lost the top-level shadow child; the chain carries the full path.
      inner: element({
        tagName: "input",
        xpath: "form/input[1]",
        rootChain: [{ kind: "shadow", path: "html/body/div[1]" }, { path: "form[1]/input[1]" }],
        highlightIndex: 13,
        attributes: { type: "text" },
      }),
      frame: element({ tagName: "iframe", xpath: "html/body/iframe[1]", children: ["framed"] }),
      // Two boundaries: a frame, then a shadow root inside it.
      framed: element({
        tagName: "button",
        xpath: "button[1]",
        rootChain: [
          { kind: "frame", path: "html/body/iframe[1]" },
          { kind: "shadow", path: "html/body/x-shell" },
          { path: "button[1]" },
        ],
        highlightIndex: 21,
      }),
      plain: element({
        tagName: "button",
        xpath: "html/body/button[1]",
        highlightIndex: 8,
        attributes: {},
      }),
    },
  };

  for (const interactiveOnly of [true, false]) {
    it(`passes the chain through (${interactiveOnly ? "interactive-only" : "tree"} path)`, () => {
      const snapshot = convertBuildDomTreeResult(result as never, { interactiveOnly, compact: false });

      assert.deepEqual(snapshot.refs["13"].rootChain, [
        { kind: "shadow", path: "html/body/div[1]" },
        { path: "form[1]/input[1]" },
      ]);
      assert.deepEqual(snapshot.refs["21"].rootChain, [
        { kind: "frame", path: "html/body/iframe[1]" },
        { kind: "shadow", path: "html/body/x-shell" },
        { path: "button[1]" },
      ]);
      assert.equal(snapshot.refs["8"].rootChain, undefined);
    });
  }

  it("does not invent a chain for a light-DOM ref under a shadow host", () => {
    // A node projected through a <slot> belongs to the document tree, so the page
    // never gives it a chain. Building one from ancestry used to produce a chain
    // the resolver could not follow, breaking a ref the plain xpath resolved.
    const projected = {
      rootId: "root",
      map: {
        root: element({ tagName: "body", xpath: "html/body", children: ["host"] }),
        host: element({
          tagName: "div",
          xpath: "html/body/div[1]",
          shadowRoot: true,
          children: ["slotted", "inner"],
        }),
        slotted: element({ tagName: "span", xpath: "html/body/div[1]/span[1]", highlightIndex: 3 }),
        inner: element({
          tagName: "slot",
          xpath: "slot",
          rootChain: [{ kind: "shadow", path: "html/body/div[1]" }, { path: "slot[1]" }],
          highlightIndex: 4,
        }),
      },
    };

    const snapshot = convertBuildDomTreeResult(projected as never, { interactiveOnly: true, compact: false });

    assert.equal(snapshot.refs["3"].rootChain, undefined);
    assert.deepEqual(snapshot.refs["4"].rootChain, [
      { kind: "shadow", path: "html/body/div[1]" },
      { path: "slot[1]" },
    ]);
  });
});

/** Records CDP traffic; only the DOM/Runtime methods used by ref resolution. */
class RefCdp {
  readonly calls: Array<{ method: string; params: Record<string, unknown>; sessionId?: string }> = [];
  /** What the chain expression evaluates to. */
  chainObjectId: string | null = "chain-object-1";
  backendNodeId = 4242;
  /** Set to make the in-page expression throw (e.g. an unparsable selector). */
  exceptionDescription: string | null = null;
  /** Optional OOPIF frame session and execution context mappings for parseRef tests. */
  readonly frameSessions = new Map<string, { isOopif: boolean; sessionId: string }>();
  readonly frameContexts = new Map<string, number>();

  resolveFrameSession(_targetId: string, frameId: string): { isOopif: boolean; sessionId: string } | null {
    return this.frameSessions.get(frameId) ?? null;
  }

  getFrameExecutionContextId(_targetId: string, frameId: string): number | undefined {
    return this.frameContexts.get(frameId);
  }

  async sendToSession<T = unknown>(
    sessionId: string,
    method: string,
    params: Record<string, unknown> = {},
  ): Promise<T> {
    this.calls.push({ method, params, sessionId });
    return this.handleCommand<T>(method);
  }

  async sessionCommand<T = unknown>(targetId: string, method: string, params: Record<string, unknown> = {}): Promise<T> {
    this.calls.push({ method, params });
    return this.handleCommand<T>(method);
  }

  private handleCommand<T>(method: string): T {
    if (method === "Runtime.evaluate") {
      if (this.exceptionDescription) {
        // Mirrors CDP: a throwing expression still returns a `result` — the
        // thrown value, with an objectId of its own.
        return {
          result: { objectId: "error-object" },
          exceptionDetails: { text: "Uncaught", exception: { description: this.exceptionDescription } },
        } as T;
      }
      return { result: { objectId: this.chainObjectId }, exceptionDetails: undefined } as T;
    }
    if (method === "DOM.describeNode") {
      return { node: { backendNodeId: this.backendNodeId } } as T;
    }
    if (method === "DOM.performSearch") {
      return { searchId: "s1", resultCount: 1 } as T;
    }
    if (method === "DOM.getSearchResults") {
      return { nodeIds: [7] } as T;
    }
    if (method === "DOM.getDocument") {
      return { root: { nodeId: 1 } } as T;
    }
    if (method === "DOM.discardSearchResults") {
      return {} as T;
    }
    return {} as T;
  }
}

function tabWith(refs: Record<string, unknown>) {
  const manager = new TabStateManager();
  const tab = manager.addTab("target-root");
  Object.assign(tab.refs, refs);
  return tab;
}

/** Run the generated page expression against a stub document to see the selectors. */
function runExpression(expression: string, doc: unknown): unknown {
  const run = new Function("document", `return ${expression}`) as (doc: unknown) => unknown;
  return run(doc);
}

describe("parseRef", () => {
  it("resolves a shadow ref through shadowRoot descent, not DOM.performSearch", async () => {
    const cdp = new RefCdp();
    const tab = tabWith({
      "13": {
        xpath: "form/input[1]",
        rootChain: [{ kind: "shadow", path: "html/body/div[1]" }, { path: "form[1]/input[1]" }],
        role: "textbox",
        tagName: "input",
      },
    });

    const backendDOMNodeId = await parseRef(cdp as unknown as CdpConnection, "target-root", tab, "13");

    assert.equal(backendDOMNodeId, 4242);
    assert.deepEqual(cdp.calls.map((call) => call.method), ["Runtime.evaluate", "DOM.describeNode"]);
    // A second call must reuse the cached backend node id.
    await parseRef(cdp as unknown as CdpConnection, "target-root", tab, "13");
    assert.equal(cdp.calls.length, 2);

    const expression = String(cdp.calls[0].params.expression);
    assert.equal(cdp.calls[0].params.returnByValue, false);
    // Anchored descent, not CSS: `querySelector` would match the same shape at
    // any depth inside the root and could silently pick a decoy.
    assert.match(expression, /container\.children/);
    assert.doesNotMatch(expression, /querySelector/);
    assert.match(expression, /shadowRoot/);
    assert.match(expression, /contentDocument/);
    // No regex literal may survive in the generated code: backslashes inside a
    // template literal get eaten (a `\\d` in the source reaches the page as `d`).
    assert.doesNotMatch(expression, /exec\(segment\)/);
  });

  it("resolves light-DOM refs in 2 CDP calls via root-chain without DOM.performSearch and caches the result", async () => {
    const cdp = new RefCdp();
    const tab = tabWith({
      "8": { xpath: "html/body/button[1]", role: "button", tagName: "button" },
    });

    const backendDOMNodeId = await parseRef(cdp as unknown as CdpConnection, "target-root", tab, "8");

    assert.equal(backendDOMNodeId, 4242);
    assert.deepEqual(cdp.calls.map((call) => call.method), ["Runtime.evaluate", "DOM.describeNode"]);
    assert.ok(!cdp.calls.some((call) => call.method === "DOM.performSearch"));
    assert.ok(!cdp.calls.some((call) => call.method === "DOM.getDocument"));

    // Repeat call reuses cached backendDOMNodeId with 0 additional CDP calls.
    const cachedId = await parseRef(cdp as unknown as CdpConnection, "target-root", tab, "8");
    assert.equal(cachedId, 4242);
    assert.equal(cdp.calls.length, 2);
  });

  it("routes OOPIF light-DOM refs through child sessionId and contextId in 2 calls", async () => {
    const cdp = new RefCdp();
    cdp.frameSessions.set("frame-oopif", { isOopif: true, sessionId: "oopif-session-1" });
    cdp.frameContexts.set("frame-oopif", 77);
    const tab = tabWith({
      "19": { xpath: "html/body/button[1]", role: "button", tagName: "button", frameId: "frame-oopif" },
    });

    const backendDOMNodeId = await parseRef(cdp as unknown as CdpConnection, "target-root", tab, "19");

    assert.equal(backendDOMNodeId, 4242);
    assert.deepEqual(cdp.calls.map((call) => call.method), ["Runtime.evaluate", "DOM.describeNode"]);
    assert.equal(cdp.calls[0].sessionId, "oopif-session-1");
    assert.equal(cdp.calls[0].params.contextId, 77);
    assert.equal(cdp.calls[1].sessionId, "oopif-session-1");
    assert.deepEqual(cdp.calls[1].params, { objectId: "chain-object-1" });
  });

  it("fails fast on stale light-DOM refs without falling back to DOM.performSearch", async () => {
    const cdp = new RefCdp();
    cdp.chainObjectId = null;
    const tab = tabWith({
      "8": { xpath: "html/body/button[1]", role: "button", tagName: "button" },
    });

    await assert.rejects(
      parseRef(cdp as unknown as CdpConnection, "target-root", tab, "8"),
      /Unknown ref 8: root chain no longer resolves \(html\/body\/button\[1\]\)\. Run snapshot again\./,
    );
    assert.deepEqual(cdp.calls.map((call) => call.method), ["Runtime.evaluate"]);
    assert.ok(!cdp.calls.some((call) => call.method === "DOM.performSearch"));
  });

  it("resolves top-level SVG and MathML element paths via lowercase nodeName matching", async () => {
    const svgPath = stub("path");
    const svgG = stub("g", [svgPath]);
    const svg = stub("svg", [svgG]);
    const mathMi = stub("mi");
    const mathMrow = stub("mrow", [mathMi]);
    const math = stub("math", [mathMrow]);
    const document = stub("#document", [stub("HTML", [stub("BODY", [svg, math])])]);

    const svgScript = buildRootChainResolveScript([{ path: "html/body/svg[1]/g[1]/path[1]" }]);
    assert.equal(runExpression(svgScript, document), svgPath);

    const mathScript = buildRootChainResolveScript([{ path: "html/body/math[1]/mrow[1]/mi[1]" }]);
    assert.equal(runExpression(mathScript, document), mathMi);
  });

  it("explains a stale chain instead of resolving nothing", async () => {
    const cdp = new RefCdp();
    cdp.chainObjectId = null;
    const tab = tabWith({
      "13": {
        rootChain: [{ kind: "shadow", path: "html/body/div[1]" }, { path: "form[1]/input[1]" }],
        role: "textbox",
      },
    });

    await assert.rejects(
      parseRef(cdp as unknown as CdpConnection, "target-root", tab, "13"),
      /root chain no longer resolves.*Run snapshot again/,
    );
  });
});

describe("resolveBackendNodeIdByRootChain", () => {
  it("converts the resolved element into a backend node id", async () => {
    const cdp = new RefCdp();
    const id = await resolveBackendNodeIdByRootChain(cdp as unknown as CdpConnection, "target-root", "13", [
      { kind: "shadow", path: "html/body/div[1]" },
      { path: "form[1]/input[1]" },
    ]);

    assert.equal(id, 4242);
    // `DOM.describeNode` takes the remote object directly. `DOM.requestNode`
    // would first have to turn an objectId into a frontend node id, which is a
    // second round-trip and an extra failure mode for no gain.
    const described = cdp.calls.find((call) => call.method === "DOM.describeNode");
    assert.deepEqual(described?.params, { objectId: "chain-object-1" });
  });

  it("fails loudly when the element is not a node", async () => {
    const cdp = new RefCdp();
    cdp.backendNodeId = undefined as unknown as number;

    await assert.rejects(
      resolveBackendNodeIdByRootChain(cdp as unknown as CdpConnection, "target-root", "13", [
        { path: "html/body/div[1]" },
      ]),
      /no backend node id/,
    );
  });

  it("surfaces the page-side error instead of an opaque describeNode failure", async () => {
    const cdp = new RefCdp();
    cdp.exceptionDescription = "SyntaxError: Failed to execute 'querySelector' on 'Document': 'div[' is not a valid selector";

    await assert.rejects(
      resolveBackendNodeIdByRootChain(cdp as unknown as CdpConnection, "target-root", "13", [
        { kind: "shadow", path: "html/body/div[1]" },
        { path: "div[" },
      ]),
      /could not be evaluated.*SyntaxError.*Run snapshot again/,
    );
  });

  it("descends through both boundary kinds, in order", async () => {
    const cdp = new RefCdp();
    await resolveBackendNodeIdByRootChain(cdp as unknown as CdpConnection, "target-root", "21", [
      { kind: "frame", path: "html/body/iframe[1]" },
      { kind: "shadow", path: "html/body/x-shell" },
      { path: "button[1]" },
    ]);

    const leaf = stub("BUTTON");
    const shell = stub("X-SHELL", [], { shadow: [leaf] });
    const frameDoc = stub("#document", [stub("HTML", [stub("BODY", [shell])])]);
    const frame = stub("IFRAME", [], { frame: frameDoc });
    const document = stub("#document", [stub("HTML", [stub("BODY", [frame])])]);

    const result = runExpression(String(cdp.calls[0].params.expression), document);

    assert.equal(result, leaf, "frame -> shadow -> element must all resolve");
  });

  it("sends the sibling index through as nth-of-type so same-tag siblings stay distinct", async () => {
    const cdp = new RefCdp();
    // Two same-tag children directly under a shadow root must stay distinct:
    // without an index both segments collapse onto the first one and the click
    // lands on the wrong element with no error.
    await resolveBackendNodeIdByRootChain(cdp as unknown as CdpConnection, "target-root", "13", [
      { kind: "shadow", path: "html/body/div[1]" },
      { kind: "shadow", path: "div[2]" },
      { path: "span[1]" },
    ]);

    const span = stub("SPAN");
    const decoy = stub("DIV");
    const second = stub("DIV", [], { shadow: [span] });
    const host = stub("DIV", [], { shadow: [decoy, second] });
    const document = stub("#document", [stub("HTML", [stub("BODY", [host])])]);

    const result = runExpression(String(cdp.calls[0].params.expression), document);

    assert.equal(result, span, "div[2] must win over the first same-tag child");
  });
});

describe("root-chain shared script builders", () => {
  it("buildRootChainResolveScript returns null when a shadow root or frame document is closed/missing", () => {
    const host = stub("DIV"); // no shadowRoot
    const doc = stub("#document", [stub("HTML", [stub("BODY", [host])])]);

    const shadowScript = buildRootChainResolveScript([
      { kind: "shadow", path: "html/body/div[1]" },
      { path: "button[1]" },
    ]);
    assert.equal(runExpression(shadowScript, doc), null);

    const frame = stub("IFRAME"); // no contentDocument (cross-origin)
    const frameDoc = stub("#document", [stub("HTML", [stub("BODY", [frame])])]);
    const frameScript = buildRootChainResolveScript([
      { kind: "frame", path: "html/body/iframe[1]" },
      { path: "html/body/button[1]" },
    ]);
    assert.equal(runExpression(frameScript, frameDoc), null);
  });

  it("buildFrameViewportOffsetScript accumulates rect and border offsets across shadow and nested frames", () => {
    const button = stub("BUTTON");
    const innerDoc = stub("#document", [stub("HTML", [stub("BODY", [button])])]);
    const innerFrame = stub("IFRAME", [], {
      frame: innerDoc,
      rect: { left: 12, top: 8 },
      clientLeft: 2,
      clientTop: 3,
    });
    const outerDoc = stub("#document", [stub("HTML", [stub("BODY", [innerFrame])])]);
    const outerFrame = stub("IFRAME", [], {
      frame: outerDoc,
      rect: { left: 100, top: 50 },
      clientLeft: 4,
      clientTop: 5,
    });
    const host = stub("X-HOST", [], { shadow: [outerFrame] });
    const topDoc = stub("#document", [stub("HTML", [stub("BODY", [host])])]);

    const script = buildFrameViewportOffsetScript([
      { kind: "shadow", path: "html/body/x-host" },
      { kind: "frame", path: "iframe[1]" },
      { kind: "frame", path: "html/body/iframe[1]" },
      { path: "html/body/button[1]" },
    ]);

    assert.deepEqual(runExpression(script, topDoc), {
      x: 100 + 4 + 12 + 2,
      y: 50 + 5 + 8 + 3,
    });
  });

  it("buildFrameViewportOffsetScript returns null when a frame is inaccessible or leaf is missing", () => {
    const crossOriginFrame = stub("IFRAME", [], { rect: { left: 10, top: 20 } });
    const topDoc = stub("#document", [stub("HTML", [stub("BODY", [crossOriginFrame])])]);

    const script = buildFrameViewportOffsetScript([
      { kind: "frame", path: "html/body/iframe[1]" },
      { path: "html/body/button[1]" },
    ]);
    assert.equal(runExpression(script, topDoc), null);
  });

  it("buildProbeScopePrelude resolves top window for empty scope and frame window for framed refs", () => {
    const topWindow = { name: "top" };
    const frameWindow = { name: "child-frame" };
    const button = stub("BUTTON", [], { ownerDocument: { defaultView: frameWindow } });
    const shell = stub("X-SHELL", [], { shadow: [button] });
    const frameDoc = stub("#document", [stub("HTML", [stub("BODY", [shell])])]);
    const frame = stub("IFRAME", [], { frame: frameDoc });
    const topDoc = stub("#document", [stub("HTML", [stub("BODY", [frame])])]);

    const evalPrelude = (prelude: string, doc: unknown, win: unknown) => {
      const fn = new Function("document", "window", `${prelude}\nreturn scopeWindow;`) as (
        d: unknown,
        w: unknown,
      ) => unknown;
      return fn(doc, win);
    };

    assert.equal(evalPrelude(buildProbeScopePrelude([]), topDoc, topWindow), topWindow);

    const scopedPrelude = buildProbeScopePrelude([
      { kind: "frame", path: "html/body/iframe[1]" },
      { kind: "shadow", path: "html/body/x-shell" },
      { path: "button[1]" },
    ]);
    assert.match(scopedPrelude, /"kind":"frame"/);
    assert.equal(evalPrelude(scopedPrelude, topDoc, topWindow), frameWindow);

    const stalePrelude = buildProbeScopePrelude([
      { kind: "frame", path: "html/body/iframe[1]" },
      { path: "html/body/missing[1]" },
    ]);
    assert.equal(evalPrelude(stalePrelude, topDoc, topWindow), null);
  });
});

type Stub = {
  nodeName: string;
  children: Stub[];
  shadowRoot?: { children: Stub[] };
  contentDocument?: Stub;
  ownerDocument?: { defaultView: unknown };
  clientLeft?: number;
  clientTop?: number;
  getBoundingClientRect?: () => { left: number; top: number };
};

/**
 * Minimal stand-in for an element with its `shadowRoot` and `contentDocument`:
 * those fields are the only ones the generated root-chain scripts read.
 */
function stub(
  nodeName: string,
  children: Stub[] = [],
  hops: {
    shadow?: Stub[];
    frame?: Stub;
    ownerDocument?: { defaultView: unknown };
    rect?: { left: number; top: number };
    clientLeft?: number;
    clientTop?: number;
  } = {},
): Stub {
  const node: Stub = { nodeName, children };
  if (hops.shadow) node.shadowRoot = { children: hops.shadow };
  if (hops.frame) node.contentDocument = hops.frame;
  if (hops.ownerDocument) node.ownerDocument = hops.ownerDocument;
  if (hops.rect) node.getBoundingClientRect = () => hops.rect!;
  if (hops.clientLeft !== undefined) node.clientLeft = hops.clientLeft;
  if (hops.clientTop !== undefined) node.clientTop = hops.clientTop;
  return node;
}
