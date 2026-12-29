/**
 * Regression tests for buildDomTree.js hot-loop optimizations:
 *  - zero per-node Set allocations during traversal (tables hoisted to IIFE scope);
 *  - isInExpandedViewport reuses getCachedClientRects (no duplicate getClientRects reads);
 *  - isHeuristicallyInteractive skips redundant isInteractiveElement when caller already confirmed interactivity;
 *  - distinct tag and role sets preserve exact membership semantics.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { CONSUMED_DOM_ATTRIBUTES, convertBuildDomTreeResult } from "../command-dispatch.js";

const BUILD_SCRIPT = readFileSync(new URL("../../../shared/buildDomTree.js", import.meta.url), "utf8");

interface FakeRect {
  top: number;
  left: number;
  bottom: number;
  right: number;
  width: number;
  height: number;
}

function createHarness() {
  let setAllocations = 0;
  let lastHitElement: FakeElement | null = null;
  const OriginalSet = globalThis.Set;
  const domEvents: Array<{ kind: "read" | "write"; detail: string }> = [];
  const windowListeners: Array<{ type: string; fn: unknown; capture?: boolean }> = [];
  let detachedOffsetReads = 0;

  class CountingSet<T> extends OriginalSet<T> {
    constructor(iterable?: Iterable<T> | null) {
      super(iterable);
      setAllocations++;
    }
  }

  class FakeNode {
    nodeType: number;
    parentNode: FakeNode | null = null;
    parentElement: FakeElement | null = null;
    childNodes: FakeNode[] = [];
    ownerDocument: FakeDocument;

    constructor(nodeType: number, ownerDocument: FakeDocument) {
      this.nodeType = nodeType;
      this.ownerDocument = ownerDocument;
    }

    getRootNode(): FakeNode {
      return this.ownerDocument;
    }

    isSameNode(other: FakeNode | null): boolean {
      return this === other;
    }
  }

  class FakeText extends FakeNode {
    textContent: string;
    constructor(text: string, ownerDocument: FakeDocument) {
      super(3, ownerDocument);
      this.textContent = text;
    }
  }

  class FakeClassList {
    private classes: Set<string>;
    constructor(className: string) {
      this.classes = new OriginalSet(className ? className.split(/\s+/).filter(Boolean) : []);
    }
    contains(cls: string): boolean {
      return this.classes.has(cls);
    }
  }

  function recordLastHitElement(el: FakeElement): void {
    lastHitElement = el;
  }

  function findClosest(start: FakeElement, selector: string): FakeElement | null {
    let cur: FakeElement | null = start;
    while (cur) {
      if (
        (selector.includes("button") && cur.tagName === "BUTTON") ||
        (selector.includes("a") && cur.tagName === "A")
      ) {
        return cur;
      }
      cur = cur.parentElement;
    }
    return null;
  }

  class FakeElement extends FakeNode {
    tagName: string;
    nodeName: string;
    id: string;
    className: string;
    classList: FakeClassList;
    attrs: Map<string, string>;
    children: FakeElement[] = [];
    style: Record<string, string> = {};
    textContent = "";
    private _offsetWidth = 100;
    private _offsetHeight = 24;
    shadowRoot = null;
    isContentEditable = false;
    disabled = false;
    readOnly = false;
    inert = false;
    cursor: string;
    rect: FakeRect;
    clientRectsCalls = 0;
    ariaRoleReads = 0;

    get offsetWidth(): number {
      if (!this.parentNode) detachedOffsetReads++;
      return this._offsetWidth;
    }

    set offsetWidth(v: number) {
      this._offsetWidth = v;
    }

    get offsetHeight(): number {
      if (!this.parentNode) detachedOffsetReads++;
      return this._offsetHeight;
    }

    set offsetHeight(v: number) {
      this._offsetHeight = v;
    }

    constructor(
      tagName: string,
      ownerDocument: FakeDocument,
      opts: {
        id?: string;
        className?: string;
        attrs?: Record<string, string>;
        cursor?: string;
        rect?: FakeRect;
      } = {},
    ) {
      super(1, ownerDocument);
      this.tagName = tagName.toUpperCase();
      this.nodeName = this.tagName;
      this.id = opts.id ?? "";
      this.className = opts.className ?? "";
      this.classList = new FakeClassList(this.className);
      this.attrs = new Map(Object.entries(opts.attrs ?? {}));
      this.cursor = opts.cursor ?? "auto";
      this.rect = opts.rect ?? { top: 10, left: 10, bottom: 34, right: 110, width: 100, height: 24 };
    }

    appendChild(child: FakeNode): FakeNode {
      if (this === this.ownerDocument.body) {
        domEvents.push({
          kind: "write",
          detail: child instanceof FakeElement ? `body.appendChild(${child.id || child.tagName})` : "body.appendChild(node)",
        });
      }
      if (child instanceof FakeDocumentFragment) {
        const moved = child.childNodes.slice();
        child.childNodes = [];
        for (const item of moved) {
          this.appendChild(item);
        }
        return child;
      }
      child.parentNode = this;
      child.parentElement = this;
      this.childNodes.push(child);
      if (child instanceof FakeElement) {
        this.children.push(child);
      }
      return child;
    }

    remove(): void {
      if (!this.parentElement) return;
      const p = this.parentElement;
      p.childNodes = p.childNodes.filter((n) => n !== this);
      p.children = p.children.filter((n) => n !== this);
      this.parentNode = null;
      this.parentElement = null;
    }

    getAttribute(name: string): string | null {
      if (name === "aria-role") this.ariaRoleReads++;
      return this.attrs.has(name) ? (this.attrs.get(name) as string) : null;
    }

    hasAttribute(name: string): boolean {
      return this.attrs.has(name);
    }

    getAttributeNames(): string[] {
      return Array.from(this.attrs.keys());
    }

    getBoundingClientRect(): FakeRect {
      domEvents.push({ kind: "read", detail: `getBoundingClientRect(${this.tagName})` });
      return this.rect;
    }

    getClientRects(): FakeRect[] {
      domEvents.push({ kind: "read", detail: `getClientRects(${this.tagName})` });
      this.clientRectsCalls++;
      recordLastHitElement(this);
      return [this.rect];
    }

    checkVisibility(): boolean {
      return true;
    }

    closest(selector: string): FakeElement | null {
      return findClosest(this, selector);
    }
  }

  class FakeDocumentFragment extends FakeNode {
    constructor(ownerDocument: FakeDocument) {
      super(11, ownerDocument);
    }

    appendChild(child: FakeNode): FakeNode {
      this.childNodes.push(child);
      return child;
    }
  }

  class FakeDocument extends FakeNode {
    body: FakeElement;
    documentElement: FakeElement;

    constructor() {
      super(9, null as unknown as FakeDocument);
      this.ownerDocument = this;
      this.documentElement = new FakeElement("html", this);
      this.body = new FakeElement("body", this);
      this.documentElement.appendChild(this.body);
    }

    createElement(tagName: string): FakeElement {
      return new FakeElement(tagName, this);
    }

    createDocumentFragment(): FakeDocumentFragment {
      return new FakeDocumentFragment(this);
    }

    getElementById(id: string): FakeElement | null {
      const find = (el: FakeElement): FakeElement | null => {
        if (el.id === id) return el;
        for (const child of el.children) {
          const hit = find(child);
          if (hit) return hit;
        }
        return null;
      };
      return find(this.documentElement);
    }

    createRange() {
      return {
        selectNodeContents() {},
        getClientRects() {
          return [{ top: 10, left: 10, bottom: 34, right: 110, width: 100, height: 24 }];
        },
      };
    }

    elementFromPoint(): FakeElement | null {
      return lastHitElement;
    }

    querySelectorAll(): FakeElement[] {
      return [];
    }
  }

  class FakeShadowRoot {}
  class FakeHTMLIFrameElement {}

  const doc = new FakeDocument();
  const sandboxWindow: Record<string, unknown> = {
    document: doc,
    innerWidth: 1280,
    innerHeight: 800,
    scrollX: 0,
    scrollY: 0,
    addEventListener(type: string, fn: unknown, capture?: boolean) {
      windowListeners.push({ type, fn, capture });
    },
    removeEventListener(type: string, fn: unknown, capture?: boolean) {
      const idx = windowListeners.findIndex(
        (l) => l.type === type && l.fn === fn && l.capture === capture,
      );
      if (idx >= 0) windowListeners.splice(idx, 1);
    },
    getComputedStyle(el: FakeElement) {
      return {
        visibility: "visible",
        display: "block",
        opacity: "1",
        position: "static",
        cursor: el.cursor,
      };
    },
  };

  const context = vm.createContext({
    window: sandboxWindow,
    globalThis: sandboxWindow,
    document: doc,
    Node: { ELEMENT_NODE: 1, TEXT_NODE: 3 },
    ShadowRoot: FakeShadowRoot,
    HTMLIFrameElement: FakeHTMLIFrameElement,
    Set: CountingSet,
    Map,
    WeakMap,
    WeakSet,
    Array,
    Object,
    String,
    Number,
    Boolean,
    Math,
    JSON,
    RegExp,
    Error,
    console,
    performance,
  });

  vm.runInContext(BUILD_SCRIPT, context);
  const buildDomTree = sandboxWindow.buildDomTree as (args: Record<string, unknown>) => {
    rootId: string;
    map: Record<string, Record<string, unknown>>;
  };

  return {
    doc,
    sandboxWindow,
    FakeElement,
    FakeText,
    buildDomTree,
    resetSetCount() {
      setAllocations = 0;
    },
    getSetCount() {
      return setAllocations;
    },
    resetDomEvents() {
      domEvents.length = 0;
      detachedOffsetReads = 0;
    },
    getDomEvents() {
      return domEvents.slice();
    },
    getDetachedOffsetReads() {
      return detachedOffsetReads;
    },
    getWindowListeners() {
      return windowListeners.slice();
    },
  };
}

describe("buildDomTree hot-loop perf regressions", () => {
  it("allocates zero Sets during traversal and reuses getCachedClientRects in isInExpandedViewport", () => {
    const h = createHarness();
    const elements: InstanceType<typeof h.FakeElement>[] = [];

    for (let i = 0; i < 20; i++) {
      const card = new h.FakeElement("div", h.doc);
      const btn = new h.FakeElement("button", h.doc, { attrs: { type: "button" } });
      const nestedSpan = new h.FakeElement("span", h.doc, { cursor: "pointer" });
      nestedSpan.appendChild(new h.FakeText(`btn ${i}`, h.doc));
      btn.appendChild(nestedSpan);
      card.appendChild(btn);
      h.doc.body.appendChild(card);
      elements.push(card, btn, nestedSpan);
    }

    h.resetSetCount();
    const resNeg1 = h.buildDomTree({
      showHighlightElements: true,
      focusHighlightIndex: -1,
      viewportExpansion: -1,
      debugMode: false,
      startId: 0,
      startHighlightIndex: 0,
      highlightOverlays: false,
    });
    assert.equal(h.getSetCount(), 0, "viewportExpansion=-1 traversal must allocate zero Sets");
    assert.ok(Object.keys(resNeg1.map).length > 20);

    for (const el of elements) el.clientRectsCalls = 0;
    h.resetSetCount();
    const resZero = h.buildDomTree({
      showHighlightElements: true,
      focusHighlightIndex: -1,
      viewportExpansion: 0,
      debugMode: false,
      startId: 0,
      startHighlightIndex: 0,
      highlightOverlays: false,
    });
    assert.equal(h.getSetCount(), 0, "viewportExpansion=0 traversal must allocate zero Sets");
    assert.ok(Object.keys(resZero.map).length > 20);

    for (const el of elements) {
      assert.ok(
        el.clientRectsCalls <= 1,
        `expected at most 1 getClientRects() call per element via cache, got ${el.clientRectsCalls} for ${el.tagName}`,
      );
    }
  });

  it("does not re-invoke isInteractiveElement inside isHeuristicallyInteractive when already interactive", () => {
    const h = createHarness();
    // Outer <button> is highlighted. Inner <div role="menu"> is interactive via
    // ELEMENT_INTERACTIVE_ROLES (which reads aria-role), NOT in DISTINCT_INTERACTIVE_TAGS
    // or INTERACTIVE_ROLES, so handleHighlighting -> isElementDistinctInteraction falls
    // through to isHeuristicallyInteractive. With isKnownInteractive=true, isInteractiveElement
    // must NOT be called a second time.
    const btn = new h.FakeElement("button", h.doc);
    const innerMenu = new h.FakeElement("div", h.doc, { attrs: { role: "menu" } });
    const child = new h.FakeElement("span", h.doc);
    child.appendChild(new h.FakeText("item", h.doc));
    innerMenu.appendChild(child);
    btn.appendChild(innerMenu);
    h.doc.body.appendChild(btn);

    const res = h.buildDomTree({
      showHighlightElements: true,
      focusHighlightIndex: -1,
      viewportExpansion: -1,
      debugMode: false,
      startId: 0,
      startHighlightIndex: 0,
      highlightOverlays: false,
    });

    assert.equal(
      innerMenu.ariaRoleReads,
      1,
      "isInteractiveElement must run only once (not re-invoked by isHeuristicallyInteractive)",
    );
    const highlighted = Object.values(res.map).filter((n) => n.highlightIndex !== undefined);
    assert.equal(highlighted.length, 2, "innerMenu with visible child inside button is heuristically distinct");
  });

  it("preserves distinct role membership between ELEMENT_INTERACTIVE_ROLES and INTERACTIVE_ROLES", () => {
    const h = createHarness();
    // role="link" is NOT in ELEMENT_INTERACTIVE_ROLES (so a bare <div role="link">
    // with auto cursor is not interactive), whereas role="menu" IS in ELEMENT_INTERACTIVE_ROLES.
    const divLink = new h.FakeElement("div", h.doc, { attrs: { role: "link" } });
    divLink.appendChild(new h.FakeText("fake link", h.doc));
    const divMenu = new h.FakeElement("div", h.doc, { attrs: { role: "menu" } });
    divMenu.appendChild(new h.FakeText("menu", h.doc));
    // Inside a highlighted button, a cursor:pointer <span role="link"> IS interactive
    // (via cursor) AND distinct (because 'link' IS in INTERACTIVE_ROLES).
    const btn = new h.FakeElement("button", h.doc);
    const nestedLinkRole = new h.FakeElement("span", h.doc, {
      attrs: { role: "link" },
      cursor: "pointer",
    });
    nestedLinkRole.appendChild(new h.FakeText("nested link", h.doc));
    btn.appendChild(nestedLinkRole);

    h.doc.body.appendChild(divLink);
    h.doc.body.appendChild(divMenu);
    h.doc.body.appendChild(btn);

    const res = h.buildDomTree({
      showHighlightElements: true,
      focusHighlightIndex: -1,
      viewportExpansion: -1,
      debugMode: true,
      startId: 0,
      startHighlightIndex: 0,
      highlightOverlays: false,
    });

    const nodes = Object.values(res.map);
    const linkNode = nodes.find(
      (n) => n.tagName === "div" && (n.attributes as Record<string, string> | undefined)?.role === "link",
    );
    const menuNode = nodes.find(
      (n) => n.tagName === "div" && (n.attributes as Record<string, string> | undefined)?.role === "menu",
    );
    const nestedLinkNode = nodes.find(
      (n) => n.tagName === "span" && (n.attributes as Record<string, string> | undefined)?.role === "link",
    );

    assert.equal(linkNode?.isInteractive, false, "role=link is not in ELEMENT_INTERACTIVE_ROLES");
    assert.equal(menuNode?.isInteractive, true, "role=menu is in ELEMENT_INTERACTIVE_ROLES");
    assert.ok(
      nestedLinkNode?.highlightIndex !== undefined,
      "nested interactive role=link is distinct via INTERACTIVE_ROLES",
    );
  });

  it("omits unread flags, non-highlighted paths, and non-allowlisted attributes by default", () => {
    const h = createHarness();
    const wrapper = new h.FakeElement("div", h.doc, {
      className: "flex items-center gap-2 p-4 bg-white",
      attrs: {
        class: "flex items-center gap-2 p-4 bg-white",
        "data-testid": "card-wrapper",
        style: "display:flex",
      },
    });
    const heading = new h.FakeElement("h2", h.doc, {
      attrs: { class: "text-lg font-bold", "data-track": "heading" },
    });
    heading.appendChild(new h.FakeText("Sign in", h.doc));
    wrapper.appendChild(heading);

    const input = new h.FakeElement("input", h.doc, {
      attrs: {
        type: "email",
        name: "email",
        id: "email-input",
        placeholder: "you@example.com",
        "aria-label": "Email address",
        autocomplete: "email",
        value: "default@example.com",
        title: "Work email",
        class: "input-primary",
        "data-testid": "email",
      },
    }) as unknown as { value?: string } & InstanceType<typeof h.FakeElement>;
    input.value = "typed@example.com";
    wrapper.appendChild(input);

    const link = new h.FakeElement("a", h.doc, {
      attrs: {
        href: "https://example.com/docs",
        class: "nav-link",
        rel: "noopener",
      },
    });
    link.appendChild(new h.FakeText("Docs", h.doc));
    wrapper.appendChild(link);

    const emptyAnchorNoHref = new h.FakeElement("a", h.doc, {
      rect: { top: 0, left: 0, bottom: 0, right: 0, width: 0, height: 0 },
    });
    emptyAnchorNoHref.offsetWidth = 0;
    emptyAnchorNoHref.offsetHeight = 0;
    wrapper.appendChild(emptyAnchorNoHref);

    const emptyAnchorWithHref = new h.FakeElement("a", h.doc, {
      attrs: { href: "/keep" },
      rect: { top: 0, left: 0, bottom: 0, right: 0, width: 0, height: 0 },
    });
    emptyAnchorWithHref.offsetWidth = 0;
    emptyAnchorWithHref.offsetHeight = 0;
    wrapper.appendChild(emptyAnchorWithHref);

    h.doc.body.appendChild(wrapper);

    const compactRes = h.buildDomTree({
      showHighlightElements: true,
      focusHighlightIndex: -1,
      viewportExpansion: -1,
      debugMode: false,
      startId: 0,
      startHighlightIndex: 0,
      highlightOverlays: false,
    });
    const debugRes = h.buildDomTree({
      showHighlightElements: true,
      focusHighlightIndex: -1,
      viewportExpansion: -1,
      debugMode: true,
      startId: 0,
      startHighlightIndex: 0,
      highlightOverlays: false,
    });

    const allowlist = new Set<string>(CONSUMED_DOM_ATTRIBUTES);
    const compactNodes = Object.values(compactRes.map);

    for (const node of compactNodes) {
      assert.equal("isVisible" in node, false, "default mode must omit isVisible");
      assert.equal("isTopElement" in node, false, "default mode must omit isTopElement");
      assert.equal("isInteractive" in node, false, "default mode must omit isInteractive");
      assert.equal("isInViewport" in node, false, "default mode must omit isInViewport");
      assert.equal("shadowRoot" in node, false, "default mode must omit shadowRoot");

      if (node.type === "TEXT_NODE") continue;

      if (node.highlightIndex === undefined) {
        assert.equal("xpath" in node, false, "non-highlighted node must omit xpath");
        assert.equal("rootChain" in node, false, "non-highlighted node must omit rootChain");
      } else {
        assert.equal(typeof node.xpath, "string", "highlighted node must retain xpath");
      }

      if (node.attributes !== undefined) {
        const attrKeys = Object.keys(node.attributes as Record<string, string>);
        assert.ok(attrKeys.length > 0, "empty attributes object must be omitted");
        for (const key of attrKeys) {
          assert.ok(allowlist.has(key), `unexpected non-allowlisted attribute serialized: ${key}`);
        }
      }

      if (node.children !== undefined) {
        assert.ok((node.children as string[]).length > 0, "empty children array must be omitted");
      }
    }

    // Input retains liveValue and allowlisted attributes, but drops class/data-testid.
    const inputNode = compactNodes.find((n) => n.tagName === "input");
    assert.ok(inputNode, "input node must exist");
    assert.equal(inputNode.liveValue, "typed@example.com");
    const inputAttrs = inputNode.attributes as Record<string, string>;
    assert.equal(inputAttrs.type, "email");
    assert.equal(inputAttrs["aria-label"], "Email address");
    assert.equal(inputAttrs.class, undefined);
    assert.equal(inputAttrs["data-testid"], undefined);

    // Anchor pruning via node.getAttribute('href'): empty anchor without href is dropped,
    // empty anchor with href is preserved (even though href itself is not serialized).
    const compactAnchors = compactNodes.filter((n) => n.tagName === "a");
    const debugAnchors = Object.values(debugRes.map).filter((n) => n.tagName === "a");
    assert.equal(compactAnchors.length, 2, "empty anchor without href must be pruned, with href kept");
    assert.equal(debugAnchors.length, 2);

    // Byte-for-byte identical snapshot output between compact (debugMode: false) and debugMode: true.
    for (const opts of [
      { interactiveOnly: false, compact: false },
      { interactiveOnly: true, compact: false },
      { interactiveOnly: false, compact: true },
    ]) {
      assert.deepEqual(
        convertBuildDomTreeResult(compactRes as never, opts),
        convertBuildDomTreeResult(debugRes as never, opts),
        `snapshot output must match for ${JSON.stringify(opts)}`,
      );
    }
  });

  it("batches overlay DOM writes after all layout reads and attaches 0 window listeners in staticHighlightOverlays mode", () => {
    const h = createHarness();
    const buttons: InstanceType<typeof h.FakeElement>[] = [];
    for (let i = 0; i < 30; i++) {
      const btn = new h.FakeElement("button", h.doc, {
        attrs: { type: "button" },
        rect: { top: i * 30, left: 10, bottom: i * 30 + 24, right: 110, width: 100, height: 24 },
      });
      btn.appendChild(new h.FakeText(`Btn ${i}`, h.doc));
      h.doc.body.appendChild(btn);
      buttons.push(btn);
    }

    // Baseline snapshot without overlays
    const noOverlayRes = h.buildDomTree({
      showHighlightElements: true,
      focusHighlightIndex: -1,
      viewportExpansion: -1,
      debugMode: false,
      startId: 0,
      startHighlightIndex: 0,
      highlightOverlays: false,
    });

    h.resetDomEvents();
    const staticOverlayRes = h.buildDomTree({
      showHighlightElements: true,
      focusHighlightIndex: -1,
      viewportExpansion: -1,
      debugMode: false,
      startId: 0,
      startHighlightIndex: 0,
      highlightOverlays: true,
      staticHighlightOverlays: true,
    });

    // 1. Exact snapshot & highlightIndex parity
    assert.deepEqual(
      convertBuildDomTreeResult(staticOverlayRes as never, { interactiveOnly: true, compact: false }),
      convertBuildDomTreeResult(noOverlayRes as never, { interactiveOnly: true, compact: false }),
    );

    // 2. Zero detached offsetWidth/offsetHeight reads
    assert.equal(h.getDetachedOffsetReads(), 0, "must not read offsetWidth/offsetHeight on detached label nodes");

    // 3. No read/write interleaving: all layout reads finish before the single body.appendChild
    const events = h.getDomEvents();
    const writes = events.filter((e) => e.kind === "write");
    assert.equal(writes.length, 1, `expected exactly 1 batched body.appendChild, got ${writes.length}`);
    assert.equal(writes[0].detail, "body.appendChild(playwright-highlight-container)");
    const firstWriteIdx = events.findIndex((e) => e.kind === "write");
    const readsAfterWrite = events.slice(firstWriteIdx + 1).filter((e) => e.kind === "read");
    assert.equal(readsAfterWrite.length, 0, "no layout reads may occur after overlay container insertion");

    // 4. Single container with all 30 overlay boxes + 30 labels
    const container = h.doc.getElementById("playwright-highlight-container");
    assert.ok(container, "#playwright-highlight-container must be appended to document.body");
    assert.equal(container.children.length, 60, "30 overlays + 30 labels expected");

    // 5. Zero window scroll/resize listeners in static mode
    assert.equal(h.getWindowListeners().length, 0, "staticHighlightOverlays must attach 0 window listeners");

    // 6. CLEANUP_HIGHLIGHTS_SCRIPT removes the container cleanly
    container.remove();
    assert.equal(h.doc.getElementById("playwright-highlight-container"), null);

    // 7. Live mode (staticHighlightOverlays: false) consolidates listeners to 2 (1 scroll + 1 resize) and cleans up
    h.buildDomTree({
      showHighlightElements: true,
      focusHighlightIndex: -1,
      viewportExpansion: -1,
      debugMode: false,
      startId: 0,
      startHighlightIndex: 0,
      highlightOverlays: true,
      staticHighlightOverlays: false,
    });
    assert.equal(h.getWindowListeners().length, 2, "live mode should register a single consolidated scroll+resize pair");
    const cleanups = h.sandboxWindow._highlightCleanupFunctions as Array<() => void>;
    assert.equal(cleanups.length, 1);
    cleanups.forEach((fn) => fn());
    assert.equal(h.getWindowListeners().length, 0, "cleanup must remove consolidated window listeners");
    assert.equal(h.doc.getElementById("playwright-highlight-container"), null);
  });
});
