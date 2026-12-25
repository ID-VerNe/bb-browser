/**
 * Per-tab snapshot caching and `snap --diff` tests.
 *
 * Covers:
 * - Pure TypeScript diff algorithm (unchanged, insertions, deletions,
 *   modifications, ref-renumbering normalization, multiple hunks, edit cap).
 * - `dispatchRequest` snap/diff integration (baseline caching, no-op diff,
 *   DOM updates with valid new refs, fresh tab / option mismatch / URL change
 *   fallbacks, cache invalidation on close/goto/open, error safety).
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { Request } from "@bb-browser/shared";
import { dispatchRequest } from "../command-dispatch.js";
import type { CdpConnection, CdpTargetInfo } from "../cdp-connection.js";
import { TabStateManager } from "../tab-state.js";
import {
  areSnapshotsEquivalent,
  computeSnapshotDiff,
  normalizeSnapshotLine,
  normalizeSnapshotOptions,
} from "../snapshot-diff.js";

// ---------------------------------------------------------------------------
// Pure diff algorithm tests
// ---------------------------------------------------------------------------

describe("snapshot-diff pure helpers", () => {
  it("normalizes ref numbers while preserving whether a line has a ref", () => {
    assert.equal(
      normalizeSnapshotLine('- button [ref=12] "Submit" <button>'),
      '- button [ref=*] "Submit" <button>',
    );
    assert.equal(
      normalizeSnapshotLine('button [ref=0] "Submit"'),
      'button [ref=*] "Submit"',
    );
    assert.notEqual(
      normalizeSnapshotLine('- button [ref=1] "Submit"'),
      normalizeSnapshotLine('- button "Submit"'),
    );
  });

  it("normalizes snapshot option signatures deterministically", () => {
    const a = normalizeSnapshotOptions({ interactive: false, compact: undefined, selector: "  " });
    const b = normalizeSnapshotOptions({ interactive: undefined, compact: false, selector: "" });
    assert.equal(a.optionsKey, b.optionsKey);

    const c = normalizeSnapshotOptions({ selector: " #app " });
    const d = normalizeSnapshotOptions({ selector: "#app" });
    assert.equal(c.optionsKey, d.optionsKey);

    const e = normalizeSnapshotOptions({ interactive: true });
    assert.notEqual(a.optionsKey, e.optionsKey);

    const f = normalizeSnapshotOptions({ maxDepth: 2 });
    const g = normalizeSnapshotOptions({ maxDepth: 3 });
    assert.notEqual(f.optionsKey, g.optionsKey);
  });

  it("reports zero changes for identical or ref-renumbered-only snapshots", () => {
    const oldText = [
      '- heading "Dashboard" <h1>',
      '- button [ref=0] "Save" <button>',
      '- link [ref=1] "Help" <a>',
    ].join("\n");
    const shiftedText = [
      '- heading "Dashboard" <h1>',
      '- button [ref=5] "Save" <button>',
      '- link [ref=6] "Help" <a>',
    ].join("\n");

    assert.equal(areSnapshotsEquivalent(oldText, oldText), true);
    assert.equal(areSnapshotsEquivalent(oldText, shiftedText), true);

    const res = computeSnapshotDiff(oldText, shiftedText, {
      baseRevision: "r1",
      revision: "r2",
    });
    assert.equal(res.changed, false);
    assert.equal(res.added, 0);
    assert.equal(res.removed, 0);
    assert.equal(res.diff, "");
  });

  it("ignores ref renumbering noise when an element is prepended", () => {
    const oldText = [
      '- button [ref=0] "Header" <button>',
      '- button [ref=1] "Submit" <button>',
      '- link [ref=2] "Home" <a>',
      '- link [ref=3] "About" <a>',
      '- link [ref=4] "Contact" <a>',
    ].join("\n");
    const newText = [
      '- button [ref=0] "Header" <button>',
      '- button [ref=1] "Cancel" <button>',
      '- button [ref=2] "Submit" <button>',
      '- link [ref=3] "Home" <a>',
      '- link [ref=4] "About" <a>',
      '- link [ref=5] "Contact" <a>',
    ].join("\n");

    const res = computeSnapshotDiff(oldText, newText, {
      baseRevision: "r1",
      revision: "r2",
      contextLines: 2,
    });

    assert.equal(res.changed, true);
    assert.equal(res.added, 1);
    assert.equal(res.removed, 0);
    assert.ok(res.diff.startsWith("Snapshot changes since r1 (r1 -> r2, +1 -0)\n"));
    assert.ok(res.diff.includes('+- button [ref=1] "Cancel" <button>'));
    // Context lines after the insert must display the NEW valid refs.
    assert.ok(res.diff.includes(' - button [ref=2] "Submit" <button>'));
    assert.ok(res.diff.includes(' - link [ref=3] "Home" <a>'));
    // Unchanged lines outside the context window should be omitted.
    assert.ok(!res.diff.includes('"Contact"'));
  });

  it("produces separate hunks for distant changes and handles deletions/modifications", () => {
    const oldLines = Array.from({ length: 15 }, (_, i) => `- text "Line ${i}"`);
    const newLines = [...oldLines];
    newLines[1] = '- text "Line 1 updated"';
    newLines.splice(13, 1); // remove Line 13

    const res = computeSnapshotDiff(oldLines.join("\n"), newLines.join("\n"), {
      baseRevision: "r2",
      revision: "r3",
      contextLines: 1,
    });

    assert.equal(res.changed, true);
    assert.equal(res.added, 1);
    assert.equal(res.removed, 2);
    const hunkHeaders = res.diff.split("\n").filter((l) => l.startsWith("@@ "));
    assert.equal(hunkHeaders.length, 2, "distant edits should split into 2 hunks");
    assert.ok(res.diff.includes('-- text "Line 1"'));
    assert.ok(res.diff.includes('+- text "Line 1 updated"'));
    assert.ok(res.diff.includes('-- text "Line 13"'));
  });

  it("handles empty snapshots and edit-distance cap fallback cleanly", () => {
    const emptyToNonEmpty = computeSnapshotDiff("", '- button [ref=0] "Go" <button>', {
      baseRevision: "r1",
      revision: "r2",
    });
    assert.equal(emptyToNonEmpty.changed, true);
    assert.equal(emptyToNonEmpty.added, 1);
    assert.equal(emptyToNonEmpty.removed, 0);
    assert.ok(emptyToNonEmpty.diff.includes("@@ -0,0 +1,1 @@"));

    const nonEmptyToEmpty = computeSnapshotDiff('- button [ref=0] "Go" <button>', "", {
      baseRevision: "r2",
      revision: "r3",
    });
    assert.equal(nonEmptyToEmpty.changed, true);
    assert.equal(nonEmptyToEmpty.added, 0);
    assert.equal(nonEmptyToEmpty.removed, 1);
    assert.ok(nonEmptyToEmpty.diff.includes("@@ -1,1 +0,0 @@"));

    // Exceeding maxEditDistance falls back deterministically without throwing.
    const capped = computeSnapshotDiff("a\nb\nc\nd", "w\nx\ny\nz", {
      baseRevision: "r1",
      revision: "r2",
      maxEditDistance: 2,
    });
    assert.equal(capped.changed, true);
    assert.equal(capped.added, 4);
    assert.equal(capped.removed, 4);
  });
});

// ---------------------------------------------------------------------------
// dispatchRequest snap --diff integration tests
// ---------------------------------------------------------------------------

type El = {
  tagName: string;
  xpath: string | null;
  attributes?: Record<string, string>;
  children: string[];
  highlightIndex?: number;
};

type TextNode = { type: "TEXT_NODE"; text: string; isVisible: boolean };

function el(node: Partial<El> & { tagName: string }): El {
  return { xpath: null, attributes: {}, children: [], ...node };
}

function txt(content: string): TextNode {
  return { type: "TEXT_NODE", text: content, isVisible: true };
}

function pageDom(buttons: Array<{ label: string; ref: number }>): {
  rootId: string;
  rootIds: string[];
  matched: number;
  map: Record<string, El | TextNode>;
} {
  const map: Record<string, El | TextNode> = {
    root: el({
      tagName: "main",
      xpath: "html/body/main[1]",
      attributes: { "aria-label": "Demo" },
      children: ["heading", ...buttons.map((_, i) => `btn_${i}`)],
    }),
    heading: el({
      tagName: "h1",
      xpath: "html/body/main[1]/h1[1]",
      children: ["headingText"],
    }),
    headingText: txt("Demo Page"),
  };

  buttons.forEach((b, i) => {
    const textId = `btnText_${i}`;
    map[`btn_${i}`] = el({
      tagName: "button",
      xpath: `html/body/main[1]/button[${i + 1}]`,
      highlightIndex: b.ref,
      children: [textId],
    });
    map[textId] = txt(b.label);
  });

  return { rootId: "root", rootIds: ["root"], matched: 1, map };
}

class DiffSnapCdp {
  readonly tabManager = new TabStateManager();
  readonly target: CdpTargetInfo = {
    id: "target-diff",
    type: "page",
    title: "Demo",
    url: "https://example.test/app",
  };
  buildResult: unknown = pageDom([
    { label: "Save", ref: 0 },
    { label: "Delete", ref: 1 },
  ]);

  constructor() {
    this.tabManager.addTab(this.target.id);
  }

  async ensurePageTarget(): Promise<CdpTargetInfo> {
    return this.target;
  }

  async evaluate<T = unknown>(_targetId: string, expression: string): Promise<T> {
    if (expression.includes("globalThis.buildDomTree")) {
      if (this.buildResult instanceof Error) throw this.buildResult;
      return this.buildResult as T;
    }
    if (expression === "document.title") return this.target.title as T;
    if (expression === "location.href") return this.target.url as T;
    return undefined as T;
  }

  async pageCommand(_targetId: string, method: string, params?: Record<string, unknown>): Promise<unknown> {
    if (method === "Page.navigate" && typeof params?.url === "string") {
      this.target.url = params.url;
    }
    return {};
  }

  async browserCommand(): Promise<unknown> {
    return {};
  }
}

function makeCdp(): DiffSnapCdp & CdpConnection {
  return new DiffSnapCdp() as unknown as DiffSnapCdp & CdpConnection;
}

describe("dispatchRequest snap --diff", () => {
  it("keeps non-diff snap backward compatible while populating the per-tab cache", async () => {
    const cdp = makeCdp();

    const res = await dispatchRequest(cdp, { method: "snap" } satisfies Request);

    assert.equal(res.error, undefined);
    const data = res.result?.snapshotData;
    assert.ok(data);
    assert.deepEqual(Object.keys(data).sort(), ["refs", "snapshot"]);
    assert.ok(data.snapshot.includes('button [ref=0] "Save"'));

    const tab = cdp.tabManager.getTab(cdp.target.id);
    assert.ok(tab?.lastSnapshot);
    assert.equal(tab.lastSnapshot.revision, "r1");
    assert.equal(tab.lastSnapshot.url, "https://example.test/app");
  });

  it("reports zero changes and returns baseline revision when page is unchanged", async () => {
    const cdp = makeCdp();

    await dispatchRequest(cdp, { method: "snap" } satisfies Request);
    const diffRes = await dispatchRequest(cdp, { method: "snap", diff: true } satisfies Request);

    assert.equal(diffRes.error, undefined);
    const data = diffRes.result?.snapshotData;
    assert.ok(data);
    assert.equal(data.changed, false);
    assert.equal(data.baseRevision, "r1");
    assert.equal(data.revision, "r1");
    assert.equal(data.added, 0);
    assert.equal(data.removed, 0);
    assert.equal(data.diff, "");
    assert.equal(data.snapshot, "");
    assert.equal(data.fallbackReason, undefined);
  });

  it("emits unified diff on DOM update, avoids ref-shift noise, and updates tab.refs", async () => {
    const cdp = makeCdp();

    await dispatchRequest(cdp, { method: "snap" } satisfies Request);

    // Prepend a new button so existing buttons shift from ref=0,1 to ref=1,2.
    cdp.buildResult = pageDom([
      { label: "Confirm", ref: 0 },
      { label: "Save", ref: 1 },
      { label: "Delete", ref: 2 },
    ]);

    const diffRes = await dispatchRequest(cdp, { method: "snap", diff: true } satisfies Request);

    assert.equal(diffRes.error, undefined);
    const data = diffRes.result?.snapshotData;
    assert.ok(data);
    assert.equal(data.changed, true);
    assert.equal(data.baseRevision, "r1");
    assert.equal(data.revision, "r2");
    assert.equal(data.added, 2); // button line + its text child
    assert.equal(data.removed, 0);
    assert.ok(data.diff?.startsWith("Snapshot changes since r1 (r1 -> r2, +2 -0)"));
    assert.ok(data.diff?.includes('+  - button [ref=0] "Confirm" <button>'));
    assert.ok(data.diff?.includes('   - button [ref=1] "Save" <button>'));

    // tab.refs must immediately contain the newly added ref=0 and shifted refs 1, 2.
    const tab = cdp.tabManager.getTab(cdp.target.id);
    assert.equal(tab?.refs["0"]?.name, "Confirm");
    assert.equal(tab?.refs["1"]?.name, "Save");
    assert.equal(tab?.refs["2"]?.name, "Delete");
  });

  it("falls back to full snapshot on a fresh tab with no baseline", async () => {
    const cdp = makeCdp();

    const res = await dispatchRequest(cdp, { method: "snap", diff: true } satisfies Request);

    assert.equal(res.error, undefined);
    const data = res.result?.snapshotData;
    assert.ok(data);
    assert.equal(data.revision, "r1");
    assert.equal(data.baseRevision, undefined);
    assert.equal(data.diff, undefined);
    assert.equal(data.changed, true);
    assert.match(data.fallbackReason ?? "", /No previous snapshot baseline/);
    assert.ok(data.snapshot.includes('button [ref=0] "Save"'));
  });

  it("falls back to full snapshot when filter flags (-i, -c, -d, -s) change", async () => {
    const cdp = makeCdp();

    await dispatchRequest(cdp, { method: "snap", interactive: true } satisfies Request);

    const switched = await dispatchRequest(cdp, {
      method: "snap",
      interactive: false,
      diff: true,
    } satisfies Request);

    const data = switched.result?.snapshotData;
    assert.ok(data);
    assert.equal(data.revision, "r2");
    assert.equal(data.baseRevision, undefined);
    assert.match(data.fallbackReason ?? "", /Snapshot options changed since r1/);
    assert.ok(data.snapshot.includes('heading "Demo Page"'));

    // Subsequent diff with the new options now compares cleanly against r2.
    const nextDiff = await dispatchRequest(cdp, {
      method: "snap",
      interactive: false,
      diff: true,
    } satisfies Request);
    assert.equal(nextDiff.result?.snapshotData?.changed, false);
    assert.equal(nextDiff.result?.snapshotData?.baseRevision, "r2");
  });

  it("clears cached snapshot when tab closes or URL changes", async () => {
    const cdp = makeCdp();

    await dispatchRequest(cdp, { method: "snap" } satisfies Request);
    const tab = cdp.tabManager.getTab(cdp.target.id);
    assert.ok(tab?.lastSnapshot);

    // URL changes without explicit goto (e.g. click navigation) -> fallback in snap --diff
    cdp.target.url = "https://example.test/other";
    const afterNav = await dispatchRequest(cdp, { method: "snap", diff: true } satisfies Request);
    assert.match(afterNav.result?.snapshotData?.fallbackReason ?? "", /Page URL changed since r1/);
    assert.equal(afterNav.result?.snapshotData?.revision, "r2");

    // Explicit goto to a different URL clears cache immediately
    await dispatchRequest(cdp, { method: "goto", url: "https://example.test/third" } satisfies Request);
    assert.equal(tab?.lastSnapshot, null);

    // Re-populate cache, then close tab -> clears cache
    await dispatchRequest(cdp, { method: "snap" } satisfies Request);
    assert.ok(tab?.lastSnapshot);
    await dispatchRequest(cdp, { method: "close" } satisfies Request);
    assert.equal(tab?.lastSnapshot, null);
  });

  it("preserves existing baseline when a snap call fails", async () => {
    const cdp = makeCdp();

    await dispatchRequest(cdp, { method: "snap" } satisfies Request);
    const tab = cdp.tabManager.getTab(cdp.target.id);
    const before = tab?.lastSnapshot;
    assert.ok(before);

    cdp.buildResult = { rootId: null, rootIds: [], matched: 0, map: {} };
    const failed = await dispatchRequest(cdp, {
      method: "snap",
      selector: "#missing",
      diff: true,
    } satisfies Request);

    assert.ok(failed.error);
    assert.equal(tab?.lastSnapshot, before, "failed snap must not overwrite cached baseline");
  });
});
