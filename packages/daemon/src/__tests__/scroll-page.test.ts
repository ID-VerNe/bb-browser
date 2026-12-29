/**
 * #357 — page-side scroll container discovery.
 *
 * `scrollByOffset` injects a self-contained IIFE. The discovery logic lives in
 * that string, so these tests execute the *real generated expression* against
 * a minimal fake DOM (light tree + open shadow roots + geometry), rather than
 * mocking the CDP return value. This covers the shadow piercing, boundary and
 * no-container branches. Dispatch wiring (selector interpolation, notFound
 * error, frame sessions) is covered by command-dispatch.test.ts.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { scrollByOffset } from "../input-focus.js";
import type { CdpConnection } from "../cdp-connection.js";

// ---------------------------------------------------------------------------
// Minimal DOM fake
// ---------------------------------------------------------------------------

class FakeShadowRoot {
  readonly nodeType = 11;
  readonly host: FakeElement;
  readonly children: FakeElement[] = [];
  /** Value returned by ShadowRoot.elementFromPoint. */
  hit: FakeElement | null = null;

  constructor(host: FakeElement) {
    this.host = host;
  }

  append(child: FakeElement): FakeElement {
    child.parentElement = null;
    child.root = this;
    this.children.push(child);
    return child;
  }

  elementFromPoint(): FakeElement | null {
    return this.hit;
  }
}

class FakeElement {
  readonly nodeType = 1;
  readonly tagName: string;
  readonly children: FakeElement[] = [];
  parentElement: FakeElement | null = null;
  shadowRoot: FakeShadowRoot | null = null;
  root: FakeShadowRoot | FakeDocument | null = null;
  id: string;
  classes: Set<string>;
  scrollTop = 0;
  scrollLeft = 0;
  scrollHeight: number;
  clientHeight: number;
  scrollWidth: number;
  clientWidth: number;
  overflowY: string;
  overflowX: string;

  constructor(
    tag: string,
    opts: {
      id?: string;
      classes?: string[];
      scrollTop?: number;
      scrollLeft?: number;
      scrollHeight?: number;
      clientHeight?: number;
      scrollWidth?: number;
      clientWidth?: number;
      overflowY?: string;
      overflowX?: string;
    } = {},
  ) {
    this.tagName = tag.toUpperCase();
    this.id = opts.id ?? "";
    this.classes = new Set(opts.classes ?? []);
    this.scrollTop = opts.scrollTop ?? 0;
    this.scrollLeft = opts.scrollLeft ?? 0;
    this.scrollHeight = opts.scrollHeight ?? 0;
    this.clientHeight = opts.clientHeight ?? 0;
    this.scrollWidth = opts.scrollWidth ?? 0;
    this.clientWidth = opts.clientWidth ?? 0;
    this.overflowY = opts.overflowY ?? "visible";
    this.overflowX = opts.overflowX ?? "visible";
  }

  append(child: FakeElement): FakeElement {
    child.parentElement = this;
    child.root = this.root;
    this.children.push(child);
    return child;
  }

  attachShadow(): FakeShadowRoot {
    const shadow = new FakeShadowRoot(this);
    this.shadowRoot = shadow;
    return shadow;
  }

  getRootNode(): FakeShadowRoot | FakeDocument | null {
    return this.root;
  }

  scrollBy({ left = 0, top = 0 }: { left?: number; top?: number } = {}): void {
    const maxY = Math.max(0, this.scrollHeight - this.clientHeight);
    const maxX = Math.max(0, this.scrollWidth - this.clientWidth);
    this.scrollTop = Math.min(maxY, Math.max(0, this.scrollTop + top));
    this.scrollLeft = Math.min(maxX, Math.max(0, this.scrollLeft + left));
  }

  matches(selector: string): boolean {
    return simpleMatches(this, selector);
  }
}

class FakeDocument {
  readonly nodeType = 9;
  documentElement: FakeElement;
  body: FakeElement;
  scrollingElement: FakeElement;
  /** Value returned by document.elementFromPoint. */
  hit: FakeElement | null = null;

  constructor(html: FakeElement, body: FakeElement) {
    this.documentElement = html;
    this.body = body;
    this.scrollingElement = html;
  }

  elementFromPoint(): FakeElement | null {
    return this.hit;
  }

  /** Native querySelector only sees the light tree (not shadow content). */
  querySelector(selector: string): FakeElement | null {
    const queue: FakeElement[] = [this.documentElement];
    while (queue.length) {
      const node = queue.shift()!;
      if (node.matches(selector)) return node;
      queue.push(...node.children);
    }
    return null;
  }
}

/**
 * Tiny compound-selector matcher for the fake. Descendant combinators return
 * false (mirrors the fact that a selector cannot cross a shadow boundary).
 */
function simpleMatches(el: FakeElement, selector: string): boolean {
  const sel = selector.trim();
  if (/\s+/.test(sel)) return false;
  let rest = sel;
  const tagMatch = rest.match(/^[a-z0-9-]+/i);
  if (tagMatch) {
    if (el.tagName.toLowerCase() !== tagMatch[0].toLowerCase()) return false;
    rest = rest.slice(tagMatch[0].length);
  }
  const idMatch = rest.match(/#([\w-]+)/);
  if (idMatch && el.id !== idMatch[1]) return false;
  for (const classMatch of rest.matchAll(/\.([\w-]+)/g)) {
    if (!el.classes.has(classMatch[1])) return false;
  }
  return true;
}

function getComputedStyle(el: FakeElement): { overflowY: string; overflowX: string } {
  return { overflowY: el.overflowY, overflowX: el.overflowX };
}

interface FakePage {
  cdp: CdpConnection;
  doc: FakeDocument;
  win: { innerWidth: number; innerHeight: number; scrollX: number; scrollY: number };
  html: FakeElement;
  body: FakeElement;
  host: FakeElement;
  shadow: FakeShadowRoot;
  main: FakeElement;
}

/**
 * A page whose document/body do not scroll, with a tall `<main>` inside an
 * open shadow root that does.
 */
function shadowPage(opts: {
  mainScrollable?: boolean;
  mainTop?: number;
  mainScrollHeight?: number;
  mainClientHeight?: number;
  mainOverflowY?: string;
  /** What document.elementFromPoint returns (defaults to the shadow host). */
  topHit?: FakeElement | "body";
  /** What shadowRoot.elementFromPoint returns (defaults to main). */
  shadowHit?: FakeElement | null;
} = {}): FakePage {
  const mainScrollable = opts.mainScrollable !== false;
  const html = new FakeElement("html", {
    scrollHeight: 720,
    clientHeight: 720,
    overflowY: "visible",
  });
  const body = new FakeElement("body", {
    scrollHeight: 720,
    clientHeight: 720,
    overflowY: "visible",
  });
  html.append(body);
  const host = new FakeElement("div", { id: "host" });
  body.append(host);
  const shadow = host.attachShadow();
  const main = new FakeElement("main", {
    scrollHeight: opts.mainScrollHeight ?? (mainScrollable ? 2000 : 300),
    clientHeight: opts.mainClientHeight ?? 300,
    scrollTop: opts.mainTop ?? 0,
    overflowY: opts.mainOverflowY ?? (mainScrollable ? "auto" : "visible"),
  });
  shadow.append(main);

  const doc = new FakeDocument(html, body);
  doc.hit = opts.topHit === "body" ? body : host;
  shadow.hit = opts.shadowHit === undefined ? main : opts.shadowHit;

  const win = { innerWidth: 1280, innerHeight: 720, scrollX: 0, scrollY: 0 };

  const cdp = {
    async evaluate(_targetId: string, expression: string) {
      const run = new Function(
        "document",
        "window",
        "getComputedStyle",
        "ShadowRoot",
        `return ${expression}`,
      ) as (
        d: FakeDocument,
        w: typeof win,
        gcs: typeof getComputedStyle,
        SR: typeof FakeShadowRoot,
      ) => unknown;
      return run(doc, win, getComputedStyle, FakeShadowRoot);
    },
  } as unknown as CdpConnection;

  return { cdp, doc, win, html, body, host, shadow, main };
}

async function scroll(
  page: FakePage,
  deltaX: number,
  deltaY: number,
  selector?: string,
) {
  return scrollByOffset(page.cdp, "target", deltaX, deltaY, selector);
}

describe("scrollByOffset shadow discovery", () => {
  it("scrolls the root scroller when the document itself overflows", async () => {
    const html = new FakeElement("html", {
      scrollHeight: 2000,
      clientHeight: 720,
      overflowY: "auto",
    });
    const body = new FakeElement("body", { scrollHeight: 2000, clientHeight: 720 });
    html.append(body);
    const doc = new FakeDocument(html, body);
    const win = { innerWidth: 1280, innerHeight: 720, scrollX: 0, scrollY: 0 };
    const cdp = {
      async evaluate(_id: string, expression: string) {
        const run = new Function(
          "document",
          "window",
          "getComputedStyle",
          "ShadowRoot",
          `return ${expression}`,
        );
        return run(doc, win, getComputedStyle, FakeShadowRoot);
      },
    } as unknown as CdpConnection;

    const result = await scrollByOffset(cdp, "t", 0, 300);
    assert.equal(result.scrolled, true);
    assert.equal(result.y, 300);
    assert.equal(html.scrollTop, 300);
  });

  it("drills through the shadow host at the viewport hit and scrolls shadow <main>", async () => {
    const page = shadowPage({});
    const result = await scroll(page, 0, 300);
    assert.equal(result.scrolled, true);
    assert.equal(result.y, 300);
    assert.equal(page.main.scrollTop, 300);
    assert.equal(page.host.scrollTop, 0, "the host itself must not be scrolled");
  });

  it("falls back to the shadow-tree BFS when the center hit is the light body", async () => {
    const page = shadowPage({ topHit: "body" });
    const result = await scroll(page, 0, 300);
    assert.equal(result.scrolled, true);
    assert.equal(page.main.scrollTop, 300);
  });

  it("returns scrolled=false and does not throw when no container is scrollable", async () => {
    const page = shadowPage({ mainScrollable: false });
    const result = await scroll(page, 0, 300);
    assert.equal(result.scrolled, false);
    assert.equal(result.y, 0);
    assert.equal(result.x, 0);
    assert.equal(page.main.scrollTop, 0);
  });

  it("reports scrolled=false at the lower boundary even though scrollBy was called", async () => {
    // max scrollTop = 500 - 300 = 200; starting at 200, +300 clamps to 200.
    const page = shadowPage({
      mainScrollHeight: 500,
      mainClientHeight: 300,
      mainTop: 200,
    });
    const result = await scroll(page, 0, 300);
    assert.equal(result.scrolled, false);
    assert.equal(result.y, 200);
    assert.equal(page.main.scrollTop, 200);
  });

  it("supports horizontal scrolling inside a shadow container", async () => {
    const page = shadowPage({
      mainScrollable: false,
      mainOverflowY: "visible",
    });
    page.main.scrollHeight = 300;
    page.main.clientHeight = 300;
    page.main.scrollWidth = 2000;
    page.main.clientWidth = 300;
    page.main.overflowX = "auto";

    const result = await scroll(page, 300, 0);
    assert.equal(result.scrolled, true);
    assert.equal(result.x, 300);
    assert.equal(page.main.scrollLeft, 300);
  });

  it("matches a simple selector inside an open shadow root", async () => {
    const page = shadowPage({});
    const result = await scroll(page, 0, 300, "main");
    assert.equal(result.scrolled, true);
    assert.equal(page.main.scrollTop, 300);
  });

  it("throws notFound when the selector exists in neither light nor shadow tree", async () => {
    const page = shadowPage({});
    await assert.rejects(
      scroll(page, 0, 300, ".does-not-exist"),
      /Element not found for selector: \.does-not-exist/,
    );
  });

  it("scrolls a light-DOM selector container via the native querySelector path", async () => {
    const pane = new FakeElement("div", {
      classes: ["pane"],
      scrollHeight: 2000,
      clientHeight: 300,
      overflowY: "auto",
    });
    const html = new FakeElement("html", { scrollHeight: 720, clientHeight: 720 });
    const body = new FakeElement("body", { scrollHeight: 720, clientHeight: 720 });
    html.append(body);
    body.append(pane);
    const doc = new FakeDocument(html, body);
    const win = { innerWidth: 1280, innerHeight: 720, scrollX: 0, scrollY: 0 };
    const cdp = {
      async evaluate(_id: string, expression: string) {
        const run = new Function(
          "document",
          "window",
          "getComputedStyle",
          "ShadowRoot",
          `return ${expression}`,
        );
        return run(doc, win, getComputedStyle, FakeShadowRoot);
      },
    } as unknown as CdpConnection;

    const result = await scrollByOffset(cdp, "t", 0, 250, ".pane");
    assert.equal(result.scrolled, true);
    assert.equal(pane.scrollTop, 250);
  });
});
