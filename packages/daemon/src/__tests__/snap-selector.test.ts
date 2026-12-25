/**
 * `snap -s <selector>` scope (#116).
 *
 * The selector used to be substring-matched against every node's tag/role/name
 * /attributes in the daemon, and unmatched nodes still had their children
 * walked, so the output was close to the whole page. Scoping now happens in the
 * page (`buildDomTree({ rootSelector })` → `querySelectorAll`), and the daemon
 * only walks the returned `rootIds`.
 *
 * The page side of that contract is covered here through its result shape; the
 * node-building itself is exercised by the browser tests.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { Request } from "@bb-browser/shared";
import { convertBuildDomTreeResult, dispatchRequest } from "../command-dispatch.js";
import type { CdpConnection, CdpTargetInfo } from "../cdp-connection.js";
import { TabStateManager } from "../tab-state.js";

type El = {
  tagName: string;
  xpath: string | null;
  attributes?: Record<string, string>;
  children: string[];
  highlightIndex?: number;
};

type Text = { type: "TEXT_NODE"; text: string; isVisible: boolean };

function element(node: Partial<El> & { tagName: string; children?: string[] }): El {
  return { xpath: null, attributes: {}, children: [], ...node } as El;
}

function text(content: string): Text {
  return { type: "TEXT_NODE", text: content, isVisible: true };
}

/**
 * The fixture from the issue: `h1#target`, a sibling `form` with labels, and a
 * sibling `a#link`. `map` is what the page returns for a scoped build, but with
 * the siblings still present — that is what proves the daemon no longer emits
 * anything outside `rootIds`.
 */
function fixtureMap(): Record<string, El | Text> {
  return {
    target: element({ tagName: "h1", xpath: "html/body/h1[1]", children: ["targetText"] }),
    targetText: text("cert target text"),
    form: element({ tagName: "form", xpath: "html/body/form[1]", children: ["label"] }),
    label: element({ tagName: "label", xpath: "html/body/form[1]/label[1]", highlightIndex: 4 }),
    link: element({
      tagName: "a",
      xpath: "html/body/a[1]",
      highlightIndex: 2,
      attributes: { href: "/side" },
      children: ["linkText"],
    }),
    linkText: text("side link"),
  };
}

describe("convertBuildDomTreeResult scoped roots", () => {
  it("emits only the subtree under rootIds", () => {
    const snapshot = convertBuildDomTreeResult(
      { rootId: "target", rootIds: ["target"], matched: 1, map: fixtureMap() } as never,
      { interactiveOnly: false, compact: false },
    );

    const lines = snapshot.snapshot.split("\n");
    assert.equal(lines[0], '- heading "cert target text" <h1>');
    assert.equal(lines[1], '  - text "cert target text"');
    assert.equal(lines.length, 2, "siblings of the root must not leak in");
    assert.deepEqual(Object.keys(snapshot.refs), []);
  });

  it("walks every root in rootIds, in order", () => {
    const snapshot = convertBuildDomTreeResult(
      { rootId: "target", rootIds: ["target", "link"], matched: 2, map: fixtureMap() } as never,
      { interactiveOnly: false, compact: true },
    );

    const lines = snapshot.snapshot.split("\n");
    assert.equal(lines[0], '- heading "cert target text"');
    assert.equal(lines[2], '- link [ref=2] "side link"');
    assert.equal(lines.length, 4, "siblings of the roots must not leak in");
    assert.deepEqual(snapshot.refs["2"].tagName, "a");
  });

  it("falls back to rootId when the page reports no rootIds", () => {
    const snapshot = convertBuildDomTreeResult(
      { rootId: "link", map: fixtureMap() } as never,
      { interactiveOnly: false, compact: true },
    );

    const lines = snapshot.snapshot.split("\n");
    assert.equal(lines[0], '- link [ref=2] "side link"');
    assert.equal(lines.length, 2);
  });
});

/** Records page expressions and replays a canned `buildDomTree` result. */
class SnapCdp {
  readonly tabManager = new TabStateManager();
  readonly target: CdpTargetInfo = {
    id: "target-snap",
    type: "page",
    title: "Fixture",
    url: "https://example.test/",
  };
  readonly expressions: string[] = [];
  /** What the injected `buildDomTree(...)` call returns (or throws, if an Error). */
  buildResult: unknown = { rootId: "root", map: {} };
  /** Simulated `globalThis.__bbBuildDomTree.version` currently cached in the page. */
  cachedVersion: string | null = null;
  /** Number of full script injections observed. */
  injectCount = 0;
  /** Number of cached fast-path hits observed. */
  cacheHitCount = 0;

  constructor() {
    this.tabManager.addTab(this.target.id);
  }

  async ensurePageTarget(): Promise<CdpTargetInfo> {
    return this.target;
  }

  async evaluate<T = unknown>(targetId: string, expression: string): Promise<T> {
    this.expressions.push(expression);
    if (expression.includes("const cached = globalThis.__bbBuildDomTree")) {
      const versionMatch = /cached\.version === "([^"]+)"/.exec(expression);
      const expectedVersion = versionMatch?.[1] ?? null;
      if (this.cachedVersion !== null && expectedVersion === this.cachedVersion) {
        this.cacheHitCount++;
        if (this.buildResult instanceof Error) throw this.buildResult;
        return { hit: true, value: this.buildResult } as T;
      }
      return { hit: false } as T;
    }
    if (expression.includes("globalThis.buildDomTree")) {
      this.injectCount++;
      const versionMatch = /globalThis\.__bbBuildDomTree = \{ version: "([^"]+)", fn \}/.exec(expression);
      if (versionMatch?.[1]) {
        this.cachedVersion = versionMatch[1];
      }
      if (this.buildResult instanceof Error) throw this.buildResult;
      return this.buildResult as T;
    }
    if (expression === "document.title") return this.target.title as T;
    if (expression === "location.href") return this.target.url as T;
    return undefined as T;
  }

  /** Arguments the daemon passed to the page script (from either cached fast-path or full injection). */
  buildArgs(): Record<string, unknown> {
    const expression = [...this.expressions].reverse().find(
      (candidate) =>
        candidate.includes("const cached = globalThis.__bbBuildDomTree") ||
        candidate.includes("globalThis.buildDomTree"),
    );
    assert.ok(expression, "the page script was never evaluated");
    const json =
      /return fn\((\{.*\})\); \}\)\(\)$/.exec(expression)?.[1] ??
      /cached\.fn\((\{.*?\})\) \};/.exec(expression)?.[1];
    assert.ok(json, "buildDomTree arguments not found in the page expression");
    return JSON.parse(json) as Record<string, unknown>;
  }
}

function snapCdp(): SnapCdp & CdpConnection {
  return new SnapCdp() as unknown as SnapCdp & CdpConnection;
}

describe("dispatchRequest snap scope", () => {
  it("passes the request selector to the page as rootSelector", async () => {
    const cdp = snapCdp();

    const response = await dispatchRequest(cdp, { method: "snap", selector: "#target" } satisfies Request);

    assert.equal(response.error, undefined);
    assert.equal(cdp.buildArgs().rootSelector, "#target");
  });

  it("omits rootSelector for an unscoped snapshot", async () => {
    const cdp = snapCdp();

    await dispatchRequest(cdp, { method: "snap" } satisfies Request);

    assert.equal("rootSelector" in cdp.buildArgs(), false);
  });

  it("reports a selector that matched nothing instead of the whole page", async () => {
    const cdp = snapCdp();
    cdp.buildResult = { rootId: null, rootIds: [], matched: 0, map: {} };

    const response = await dispatchRequest(cdp, { method: "snap", selector: "#nope" } satisfies Request);

    assert.equal(response.result, undefined);
    assert.equal(response.error?.message, "Selector matched no elements: #nope");
  });

  it("keeps an empty snapshot when every match was filtered out", async () => {
    const cdp = snapCdp();
    // Matched, but the matched element was invisible, so no subtree was built.
    cdp.buildResult = { rootId: null, rootIds: [], matched: 1, map: {} };

    const response = await dispatchRequest(cdp, { method: "snap", selector: ".hidden" } satisfies Request);

    assert.equal(response.error, undefined);
    assert.equal(response.result?.snapshotData?.snapshot, "");
  });

  it("surfaces an unparsable selector as an error", async () => {
    const cdp = snapCdp();
    cdp.buildResult = new Error("SyntaxError: '#[' is not a valid selector");

    const response = await dispatchRequest(cdp, { method: "snap", selector: "#[" } satisfies Request);

    assert.equal(response.result, undefined);
    assert.match(response.error?.message ?? "", /not a valid selector/);
  });

  it("keeps only in-scope refs on the tab", async () => {
    const cdp = snapCdp();
    cdp.buildResult = { rootId: "target", rootIds: ["target"], matched: 1, map: fixtureMap() };

    await dispatchRequest(cdp, { method: "snap", selector: "h1" } satisfies Request);

    const tab = cdp.tabManager.getTab(cdp.target.id);
    assert.ok(tab);
    assert.deepEqual(tab.refs, {}, "a heading has no refs, and `a#link` is out of scope");
  });
});

describe("dispatchRequest snap script caching", () => {
  it("injects buildDomTree once and reuses globalThis.__bbBuildDomTree on subsequent snaps", async () => {
    const cdp = snapCdp();
    cdp.buildResult = { rootId: "target", rootIds: ["target"], matched: 1, map: fixtureMap() };

    const first = await dispatchRequest(cdp, { method: "snap" } satisfies Request);
    assert.equal(first.error, undefined);
    assert.equal(cdp.injectCount, 1);
    assert.equal(cdp.cacheHitCount, 0);
    assert.ok(cdp.cachedVersion, "version tag must be stored on globalThis.__bbBuildDomTree");

    const second = await dispatchRequest(cdp, { method: "snap", selector: "h1" } satisfies Request);
    assert.equal(second.error, undefined);
    assert.equal(cdp.injectCount, 1, "subsequent snap must not re-inject the full script");
    assert.equal(cdp.cacheHitCount, 1, "subsequent snap must use the cached fast-path");
    assert.equal(cdp.buildArgs().rootSelector, "h1");
    const cachedFastPath = cdp.expressions
      .filter((expr) => expr.includes("const cached = globalThis.__bbBuildDomTree"))
      .at(-1);
    assert.ok(cachedFastPath, "expected a cached fast-path expression");
    assert.ok(
      cachedFastPath.length < 1000,
      "cached fast-path expression must be small rather than resending 62 KB script",
    );
  });

  it("falls back to full injection after navigation clears cache or when version is stale", async () => {
    const cdp = snapCdp();
    cdp.buildResult = { rootId: "target", rootIds: ["target"], matched: 1, map: fixtureMap() };

    await dispatchRequest(cdp, { method: "snap" } satisfies Request);
    assert.equal(cdp.injectCount, 1);

    // Simulate page navigation / reload clearing globalThis.__bbBuildDomTree
    cdp.cachedVersion = null;
    await dispatchRequest(cdp, { method: "snap" } satisfies Request);
    assert.equal(cdp.injectCount, 2, "must re-inject when cache is cleared by navigation");

    // Simulate stale version tag from an older daemon script
    cdp.cachedVersion = "stale-version-tag";
    await dispatchRequest(cdp, { method: "snap" } satisfies Request);
    assert.equal(cdp.injectCount, 3, "must re-inject when cached version is stale");
    assert.notEqual(cdp.cachedVersion, "stale-version-tag");
  });

  it("propagates errors from cached fast-path without falling back to re-injection", async () => {
    const cdp = snapCdp();
    cdp.buildResult = { rootId: "target", rootIds: ["target"], matched: 1, map: fixtureMap() };

    await dispatchRequest(cdp, { method: "snap" } satisfies Request);
    assert.equal(cdp.injectCount, 1);

    cdp.buildResult = new Error("SyntaxError: '#[' is not a valid selector");
    const response = await dispatchRequest(cdp, { method: "snap", selector: "#[" } satisfies Request);
    assert.equal(response.result, undefined);
    assert.match(response.error?.message ?? "", /not a valid selector/);
    assert.equal(cdp.injectCount, 1, "cached execution error must not trigger re-injection");
    assert.equal(cdp.cacheHitCount, 1);
  });
});
