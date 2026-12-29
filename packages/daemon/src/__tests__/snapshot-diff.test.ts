import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  areSnapshotsEquivalent,
  computeSnapshotDiff,
  normalizeSnapshotLine,
  normalizeSnapshotOptions,
} from "../snapshot-diff.js";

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
    const a = normalizeSnapshotOptions({
      interactive: false,
      compact: undefined,
      selector: "  ",
    });
    const b = normalizeSnapshotOptions({
      interactive: undefined,
      compact: false,
      selector: "",
    });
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
