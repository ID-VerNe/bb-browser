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
    offsetWidth = 100;
    offsetHeight = 24;
    shadowRoot = null;
    isContentEditable = false;
    disabled = false;
    readOnly = false;
    inert = false;
    cursor: string;
    rect: FakeRect;
    clientRectsCalls = 0;
    ariaRoleReads = 0;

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
      child.parentNode = this;
      child.parentElement = this;
      this.childNodes.push(child);
      if (child instanceof FakeElement) {
        this.children.push(child);
      }
      return child;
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
      return this.rect;
    }

    getClientRects(): FakeRect[] {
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

    getElementById(): null {
      return null;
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
    map: Record<string, { tagName?: string; highlightIndex?: number; isInteractive?: boolean; attributes?: Record<string, string> }>;
  };

  return {
    doc,
    FakeElement,
    FakeText,
    buildDomTree,
    resetSetCount() {
      setAllocations = 0;
    },
    getSetCount() {
      return setAllocations;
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
      debugMode: false,
      startId: 0,
      startHighlightIndex: 0,
      highlightOverlays: false,
    });

    const nodes = Object.values(res.map);
    const linkNode = nodes.find((n) => n.tagName === "div" && n.attributes?.role === "link");
    const menuNode = nodes.find((n) => n.tagName === "div" && n.attributes?.role === "menu");
    const nestedLinkNode = nodes.find((n) => n.tagName === "span" && n.attributes?.role === "link");

    assert.equal(linkNode?.isInteractive, false, "role=link is not in ELEMENT_INTERACTIVE_ROLES");
    assert.equal(menuNode?.isInteractive, true, "role=menu is in ELEMENT_INTERACTIVE_ROLES");
    assert.ok(
      nestedLinkNode?.highlightIndex !== undefined,
      "nested interactive role=link is distinct via INTERACTIVE_ROLES",
    );
  });
});
