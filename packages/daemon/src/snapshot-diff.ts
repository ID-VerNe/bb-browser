/**
 * Pure-TypeScript line-level unified diff for per-tab accessibility snapshots.
 *
 * Ref numbers (`[ref=0]`, `[ref=1]`, ...) shift whenever interactive elements
 * are inserted or removed earlier in the DOM. To prevent minor index shifts
 * from turning the entire tree into a noisy diff, lines are compared after
 * normalizing `[ref=\d+]` to `[ref=*]`, while rendered output preserves the
 * actual old lines on `-` entries and actual new lines (with current, valid
 * refs) on `+` and context entries.
 */

import type { Request } from "@bb-browser/shared";
import type { SnapshotOptionsSignature } from "./tab-state.js";

/** Default context lines included around each changed hunk. */
export const DEFAULT_DIFF_CONTEXT_LINES = 3;

/**
 * Upper bound on Myers edit distance before falling back to a whole-range
 * replacement hunk so very large page rewrites remain fast and memory-bounded.
 */
export const MAX_DIFF_EDIT_DISTANCE = 2000;

/** Maximum snapshot text retained as a per-tab baseline (UTF-16 code units). */
export const MAX_CACHED_SNAPSHOT_CHARS = 512 * 1024;

export interface SnapshotDiffResult {
  changed: boolean;
  added: number;
  removed: number;
  /** Unified diff text (empty string when `changed` is false). */
  diff: string;
}

type DiffOp =
  | { type: "equal"; oldIndex: number; newIndex: number }
  | { type: "delete"; oldIndex: number }
  | { type: "insert"; newIndex: number };

/** Build a normalized option signature and deterministic cache key. */
export function normalizeSnapshotOptions(
  request: Pick<Request, "interactive" | "compact" | "maxDepth" | "selector">,
): { options: SnapshotOptionsSignature; optionsKey: string } {
  const selector = request.selector?.trim() || undefined;
  const options: SnapshotOptionsSignature = {
    interactive: Boolean(request.interactive),
    compact: Boolean(request.compact),
    ...(request.maxDepth !== undefined ? { maxDepth: request.maxDepth } : {}),
    ...(selector !== undefined ? { selector } : {}),
  };
  const optionsKey = JSON.stringify([
    options.interactive,
    options.compact,
    options.maxDepth ?? null,
    options.selector ?? null,
  ]);
  return { options, optionsKey };
}

/**
 * Normalize ref numbers so index renumbering does not create false diffs,
 * while still detecting whether a line has a ref at all.
 */
export function normalizeSnapshotLine(line: string): string {
  return line.replace(/\[ref=\d+\]/g, "[ref=*]");
}

function splitSnapshotLines(text: string): string[] {
  return text === "" ? [] : text.split("\n");
}

/**
 * Myers O((N+M)D) shortest edit script over normalized string arrays.
 * Falls back to delete-all + insert-all if edit distance exceeds `maxD`.
 */
function myersDiff(
  oldNorm: string[],
  newNorm: string[],
  oldOffset: number,
  newOffset: number,
  maxD: number,
): DiffOp[] {
  const n = oldNorm.length;
  const m = newNorm.length;

  if (n === 0 && m === 0) return [];
  if (n === 0) {
    const ops: DiffOp[] = [];
    for (let j = 0; j < m; j++) ops.push({ type: "insert", newIndex: newOffset + j });
    return ops;
  }
  if (m === 0) {
    const ops: DiffOp[] = [];
    for (let i = 0; i < n; i++) ops.push({ type: "delete", oldIndex: oldOffset + i });
    return ops;
  }

  const limit = Math.min(n + m, maxD);
  const offset = limit;
  const v = new Int32Array(2 * limit + 1);
  const trace: Int32Array[] = [];

  let foundD = -1;

  for (let d = 0; d <= limit; d++) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      let x: number;
      if (k === -d || (k !== d && v[k - 1 + offset] < v[k + 1 + offset])) {
        x = v[k + 1 + offset];
      } else {
        x = v[k - 1 + offset] + 1;
      }
      let y = x - k;
      while (x < n && y < m && oldNorm[x] === newNorm[y]) {
        x++;
        y++;
      }
      v[k + offset] = x;
      if (x >= n && y >= m) {
        foundD = d;
        break;
      }
    }
    if (foundD !== -1) break;
  }

  if (foundD === -1) {
    // Exceeded edit distance cap: emit deterministic full replace for the middle slice.
    const ops: DiffOp[] = [];
    for (let i = 0; i < n; i++) ops.push({ type: "delete", oldIndex: oldOffset + i });
    for (let j = 0; j < m; j++) ops.push({ type: "insert", newIndex: newOffset + j });
    return ops;
  }

  const reversedOps: DiffOp[] = [];
  let x = n;
  let y = m;

  for (let d = foundD; d > 0; d--) {
    const prevV = trace[d];
    const k = x - y;
    let prevK: number;
    if (k === -d || (k !== d && prevV[k - 1 + offset] < prevV[k + 1 + offset])) {
      prevK = k + 1;
    } else {
      prevK = k - 1;
    }
    const prevX = prevV[prevK + offset];
    const prevY = prevX - prevK;

    while (x > prevX && y > prevY) {
      reversedOps.push({
        type: "equal",
        oldIndex: oldOffset + x - 1,
        newIndex: newOffset + y - 1,
      });
      x--;
      y--;
    }

    if (x === prevX) {
      reversedOps.push({ type: "insert", newIndex: newOffset + y - 1 });
      y--;
    } else {
      reversedOps.push({ type: "delete", oldIndex: oldOffset + x - 1 });
      x--;
    }
  }

  while (x > 0 && y > 0) {
    reversedOps.push({
      type: "equal",
      oldIndex: oldOffset + x - 1,
      newIndex: newOffset + y - 1,
    });
    x--;
    y--;
  }

  reversedOps.reverse();
  return reversedOps;
}

/** Check whether two snapshot texts are equivalent after ref normalization. */
export function areSnapshotsEquivalent(oldText: string, newText: string): boolean {
  if (oldText === newText) return true;
  const oldLines = splitSnapshotLines(oldText);
  const newLines = splitSnapshotLines(newText);
  if (oldLines.length !== newLines.length) return false;
  for (let i = 0; i < oldLines.length; i++) {
    if (normalizeSnapshotLine(oldLines[i]) !== normalizeSnapshotLine(newLines[i])) {
      return false;
    }
  }
  return true;
}

/**
 * Compute a deterministic unified diff between two snapshot strings.
 *
 * When `changed` is false, `diff` is `""`, `added` is 0, and `removed` is 0.
 * When `changed` is true, `diff` starts with a `Snapshot changes since <baseRevision>`
 * header followed by unified `@@ ... @@` hunks.
 */
export function computeSnapshotDiff(
  oldText: string,
  newText: string,
  options: {
    baseRevision: string;
    revision: string;
    contextLines?: number;
    maxEditDistance?: number;
  },
): SnapshotDiffResult {
  const oldLines = splitSnapshotLines(oldText);
  const newLines = splitSnapshotLines(newText);
  const oldNorm = oldLines.map(normalizeSnapshotLine);
  const newNorm = newLines.map(normalizeSnapshotLine);

  // Trim common prefix and suffix to speed up small edits on large pages.
  let prefix = 0;
  const minLen = Math.min(oldNorm.length, newNorm.length);
  while (prefix < minLen && oldNorm[prefix] === newNorm[prefix]) {
    prefix++;
  }

  let suffix = 0;
  while (
    suffix < oldNorm.length - prefix &&
    suffix < newNorm.length - prefix &&
    oldNorm[oldNorm.length - 1 - suffix] === newNorm[newNorm.length - 1 - suffix]
  ) {
    suffix++;
  }

  if (prefix + suffix === oldNorm.length && prefix + suffix === newNorm.length) {
    return { changed: false, added: 0, removed: 0, diff: "" };
  }

  const ops: DiffOp[] = [];
  for (let i = 0; i < prefix; i++) {
    ops.push({ type: "equal", oldIndex: i, newIndex: i });
  }

  const middleOld = oldNorm.slice(prefix, oldNorm.length - suffix);
  const middleNew = newNorm.slice(prefix, newNorm.length - suffix);
  const middleOps = myersDiff(
    middleOld,
    middleNew,
    prefix,
    prefix,
    options.maxEditDistance ?? MAX_DIFF_EDIT_DISTANCE,
  );
  for (const op of middleOps) ops.push(op);

  const oldSuffixStart = oldNorm.length - suffix;
  const newSuffixStart = newNorm.length - suffix;
  for (let i = 0; i < suffix; i++) {
    ops.push({
      type: "equal",
      oldIndex: oldSuffixStart + i,
      newIndex: newSuffixStart + i,
    });
  }

  let added = 0;
  let removed = 0;
  for (const op of ops) {
    if (op.type === "insert") added++;
    else if (op.type === "delete") removed++;
  }

  if (added === 0 && removed === 0) {
    return { changed: false, added: 0, removed: 0, diff: "" };
  }

  const contextLines = Math.max(0, options.contextLines ?? DEFAULT_DIFF_CONTEXT_LINES);
  const changeIndices: number[] = [];
  for (let i = 0; i < ops.length; i++) {
    if (ops[i].type !== "equal") changeIndices.push(i);
  }

  // Group nearby changes into unified hunks separated by > 2 * contextLines equal ops.
  const hunks: Array<{ start: number; end: number }> = [];
  let hunkStart = Math.max(0, changeIndices[0] - contextLines);
  let hunkEnd = Math.min(ops.length - 1, changeIndices[0] + contextLines);

  for (let i = 1; i < changeIndices.length; i++) {
    const nextStart = Math.max(0, changeIndices[i] - contextLines);
    const nextEnd = Math.min(ops.length - 1, changeIndices[i] + contextLines);
    if (nextStart <= hunkEnd + 1) {
      hunkEnd = Math.max(hunkEnd, nextEnd);
    } else {
      hunks.push({ start: hunkStart, end: hunkEnd });
      hunkStart = nextStart;
      hunkEnd = nextEnd;
    }
  }
  hunks.push({ start: hunkStart, end: hunkEnd });

  const out: string[] = [
    `Snapshot changes since ${options.baseRevision} (${options.baseRevision} -> ${options.revision}, +${added} -${removed})`,
  ];

  for (const hunk of hunks) {
    let oldCount = 0;
    let newCount = 0;
    let firstOldIndex: number | undefined;
    let firstNewIndex: number | undefined;

    for (let i = hunk.start; i <= hunk.end; i++) {
      const op = ops[i];
      if (op.type === "equal") {
        if (firstOldIndex === undefined) firstOldIndex = op.oldIndex;
        if (firstNewIndex === undefined) firstNewIndex = op.newIndex;
        oldCount++;
        newCount++;
      } else if (op.type === "delete") {
        if (firstOldIndex === undefined) firstOldIndex = op.oldIndex;
        oldCount++;
      } else {
        if (firstNewIndex === undefined) firstNewIndex = op.newIndex;
        newCount++;
      }
    }

    // Determine 1-based unified diff hunk start lines (0 when count is 0 and at beginning).
    const oldStart = oldCount === 0
      ? computeEmptyStart(ops, hunk.start, "old")
      : (firstOldIndex ?? 0) + 1;
    const newStart = newCount === 0
      ? computeEmptyStart(ops, hunk.start, "new")
      : (firstNewIndex ?? 0) + 1;

    out.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);

    for (let i = hunk.start; i <= hunk.end; i++) {
      const op = ops[i];
      if (op.type === "equal") {
        // Render the NEW line for context so visible refs are always current.
        out.push(` ${newLines[op.newIndex]}`);
      } else if (op.type === "delete") {
        out.push(`-${oldLines[op.oldIndex]}`);
      } else {
        out.push(`+${newLines[op.newIndex]}`);
      }
    }
  }

  return {
    changed: true,
    added,
    removed,
    diff: out.join("\n"),
  };
}

function computeEmptyStart(ops: DiffOp[], hunkStart: number, side: "old" | "new"): number {
  for (let i = hunkStart - 1; i >= 0; i--) {
    const op = ops[i];
    if (side === "old" && (op.type === "equal" || op.type === "delete")) {
      return op.oldIndex + 1;
    }
    if (side === "new" && (op.type === "equal" || op.type === "insert")) {
      return op.newIndex + 1;
    }
  }
  return 0;
}
