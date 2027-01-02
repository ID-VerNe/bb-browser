/**
 * Unified locator resolution (#298).
 *
 * Parses Playwright-style locator strings (`css=`, `text=`, `role=`,
 * `label=`, `testid=`, `ref=`) and bare CSS / snapshot refs, evaluates them
 * inside the active frame (OOPIF child session or same-origin context),
 * pierces open shadow roots, and registers a transient `tab.refs` entry so
 * the existing interaction handlers (click/fill/check/select/get/...) keep
 * working with their cached backendNodeId, coordinate probes and frame
 * routing.
 *
 * The page-side matcher is a static, parameterised function: user query
 * strings are passed as JSON arguments, never interpolated as code.
 */

import type {
  FindMatch,
  FindLocatorKind,
  Request,
  RefInfo,
} from "@bb-browser/shared";
import type { CdpConnection } from "./cdp-connection.js";
import type { TabState } from "./tab-state.js";
import {
  evaluateOnFrame,
  resolveActiveFrameTarget,
  sendOnFrameSession,
  type ActiveFrameTarget,
} from "./frame-routing.js";

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

export type LocatorKind = FindLocatorKind | "ref";

export interface ParsedLocator {
  kind: LocatorKind;
  /** Query value (CSS selector, text, role, label text, test id, or ref number). */
  value: string;
  /** Text/name exact match (normalised whitespace, case-insensitive). */
  exact: boolean;
  /** Accessible-name filter for `role` locators (from --name or [name="..."]). */
  name?: string;
  /** Original input, used for trace metadata / error messages. */
  raw: string;
}

const PREFIX_KINDS: Record<string, LocatorKind> = {
  css: "css",
  text: "text",
  role: "role",
  label: "label",
  testid: "testid",
  ref: "ref",
};

/** Snapshot ref token: `@123` or a bare numeric `123`. */
export function isSnapshotRefToken(raw: string): boolean {
  const t = raw.trim();
  return /^@?\d+$/.test(t);
}

const EXPLICIT_PREFIX_RE = /^(css|text|role|label|testid|ref)\s*=/i;

/** True when the token carries an explicit `kind=` locator prefix. */
export function hasExplicitLocatorPrefix(raw: string | undefined): boolean {
  return Boolean(raw && EXPLICIT_PREFIX_RE.test(raw.trim()));
}

function unquote(value: string): { value: string; quoted: boolean } {
  const t = value.trim();
  if (
    (t.startsWith('"') && t.endsWith('"') && t.length >= 2) ||
    (t.startsWith("'") && t.endsWith("'") && t.length >= 2)
  ) {
    return { value: t.slice(1, -1), quoted: true };
  }
  return { value: t, quoted: false };
}

/**
 * Extract an optional `[name="..."]` suffix from a role query, e.g.
 * `button[name="Submit"]`. Returns the role value and the name filter.
 */
function extractRoleName(
  value: string,
): { role: string; name?: string } {
  const m = value.match(/^(.*?)\s*\[\s*name\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\]]+?))\s*\]\s*$/);
  if (!m) return { role: value.trim() };
  const role = (m[1] ?? "").trim();
  const name = (m[2] ?? m[3] ?? m[4] ?? "").trim();
  return { role, name: name || undefined };
}

export interface ParseOptions {
  /** `--exact` forces exact text/name matching. */
  exact?: boolean;
  /** `--name` accessible-name filter (role). */
  name?: string;
}

/**
 * Parse a locator string. Bare non-prefixed tokens that are not numeric refs
 * are treated as CSS (historical behaviour for `selector`).
 */
export function parseLocatorInput(
  input: string,
  options: ParseOptions = {},
): ParsedLocator {
  const raw = String(input ?? "").trim();
  if (!raw) {
    throw new Error("Empty locator. Expected a ref, CSS selector, or css=/text=/role=/label=/testid= prefix.");
  }

  const prefixMatch = raw.match(/^([a-zA-Z]+)\s*=\s*([\s\S]*)$/);
  if (prefixMatch) {
    const prefix = prefixMatch[1].toLowerCase();
    const kind = PREFIX_KINDS[prefix];
    if (!kind) {
      throw new Error(
        `Unknown locator prefix "${prefix}=". Supported: css=, text=, role=, label=, testid=, ref=.`,
      );
    }
    let value = prefixMatch[2].trim();
    let exact = options.exact === true;
    let name = options.name?.trim() || undefined;

    if (kind === "text") {
      const q = unquote(value);
      value = q.value;
      if (q.quoted) exact = true;
    } else if (kind === "role") {
      const extracted = extractRoleName(value);
      value = extracted.role;
      if (extracted.name) name = extracted.name;
    } else if (kind === "ref") {
      value = value.replace(/^@/, "").trim();
      if (!/^\d+$/.test(value)) {
        throw new Error(`Invalid snapshot ref "${prefixMatch[2]}". Expected a number, e.g. ref=12.`);
      }
    }

    if (!value) {
      throw new Error(`Empty ${prefix} locator value.`);
    }
    return { kind, value, exact, name, raw };
  }

  // Bare snapshot ref (@N or N).
  if (isSnapshotRefToken(raw)) {
    return {
      kind: "ref",
      value: raw.replace(/^@/, ""),
      exact: false,
      name: undefined,
      raw,
    };
  }

  // Otherwise: bare CSS selector (possibly quoted).
  const q = unquote(raw);
  return {
    kind: "css",
    value: q.value,
    exact: options.exact === true,
    name: options.name?.trim() || undefined,
    raw,
  };
}

/** Validate `--nth` against a snapshot ref (rejected, #298). */
export function assertNthAllowed(nth: number | undefined, parsed: ParsedLocator): void {
  if (nth !== undefined && parsed.kind === "ref") {
    throw new Error(
      "--nth cannot be combined with a snapshot ref (@N). Use a CSS/text/role/label/testid locator, or omit --nth.",
    );
  }
}

// ---------------------------------------------------------------------------
// Page-side matcher (static; receives JSON args)
// ---------------------------------------------------------------------------

const MATCHER_SOURCE = `
function __bbNorm(s) { return (s == null ? "" : String(s)).replace(/\\s+/g, " ").trim(); }

function __bbImplicitRole(el) {
  if (!el || el.nodeType !== 1) return null;
  var explicit = el.getAttribute && el.getAttribute("role");
  if (explicit) return explicit.trim().toLowerCase().split(/\\s+/)[0] || null;
  var tag = el.tagName ? el.tagName.toLowerCase() : "";
  if (tag === "a") return el.hasAttribute("href") ? "link" : null;
  if (tag === "button") return "button";
  if (tag === "input") {
    var t = (el.type || "text").toLowerCase();
    if (t === "checkbox") return "checkbox";
    if (t === "radio") return "radio";
    if (t === "submit" || t === "button" || t === "reset") return "button";
    if (t === "range") return "slider";
    if (t === "search") return "searchbox";
    if (t === "number") return "spinbutton";
    if (t === "file") return "button";
    return "textbox";
  }
  if (tag === "textarea") return "textbox";
  if (tag === "select") return el.multiple ? "listbox" : "combobox";
  if (tag === "option") return "option";
  if (tag === "optgroup") return "group";
  if (/^h[1-6]$/.test(tag)) return "heading";
  if (tag === "img") return "img";
  if (tag === "nav") return "navigation";
  if (tag === "main") return "main";
  if (tag === "form") return "form";
  if (tag === "table") return "table";
  if (tag === "ul" || tag === "ol") return "list";
  if (tag === "li") return "listitem";
  if (tag === "dialog") return "dialog";
  if (tag === "article") return "article";
  if (tag === "section") return "region";
  if (tag === "summary") return "button";
  return null;
}

function __bbAccessibleName(el) {
  if (!el) return "";
  var labelledby = el.getAttribute && el.getAttribute("aria-labelledby");
  if (labelledby) {
    var parts = labelledby.split(/\\s+/).map(function (id) {
      var n = document.getElementById(id);
      return n ? (n.textContent || "") : "";
    });
    var joined = __bbNorm(parts.join(" "));
    if (joined) return joined;
  }
  var aria = el.getAttribute && el.getAttribute("aria-label");
  if (aria && aria.trim()) return __bbNorm(aria);
  var title = el.getAttribute && el.getAttribute("title");
  if (title && title.trim()) return __bbNorm(title);
  if (el.labels && el.labels.length) {
    var labelText = Array.prototype.map.call(el.labels, function (l) {
      return l.textContent || "";
    }).join(" ");
    var fromLabel = __bbNorm(labelText);
    if (fromLabel) return fromLabel;
  }
  if (el.closest) {
    var wrapping = el.closest("label");
    if (wrapping) {
      var wrapText = __bbNorm(wrapping.textContent || "");
      if (wrapText) return wrapText;
    }
  }
  if (el.getAttribute) {
    var placeholder = el.getAttribute("placeholder");
    if (placeholder && placeholder.trim()) return __bbNorm(placeholder);
  }
  return __bbNorm(el.textContent || "");
}

function __bbIsVisible(el, rect) {
  if (!el || (!rect && !el.getBoundingClientRect)) return false;
  var cur = el;
  while (cur && cur.nodeType === 1) {
    var st = window.getComputedStyle ? window.getComputedStyle(cur) : null;
    if (
      st &&
      (st.display === "none" ||
        st.visibility === "hidden" ||
        st.visibility === "collapse" ||
        parseFloat(st.opacity) === 0)
    ) {
      return false;
    }
    if (cur.parentElement) {
      cur = cur.parentElement;
    } else if (cur.getRootNode) {
      var root = cur.getRootNode();
      cur = root && root !== cur && root.host ? root.host : null;
    } else {
      cur = null;
    }
  }
  return true;
}

function __bbTextMatches(el, q, exact) {
  var txt = __bbNorm(el.textContent || "").toLowerCase();
  var needle = String(q || "").toLowerCase();
  if (exact) return txt === needle;
  return txt.indexOf(needle) !== -1;
}

function __bbNameMatches(el, q, exact) {
  var name = __bbAccessibleName(el).toLowerCase();
  if (exact) return name === q.toLowerCase();
  return name.indexOf(q.toLowerCase()) !== -1;
}

function __bbLabelMatches(control, q, exact) {
  var needle = String(q || "").toLowerCase();
  var labels = [];
  if (control.labels) {
    for (var i = 0; i < control.labels.length; i++) labels.push(control.labels[i]);
  }
  if (control.closest) {
    var wrap = control.closest("label");
    if (wrap && labels.indexOf(wrap) === -1) labels.push(wrap);
  }
  for (var j = 0; j < labels.length; j++) {
    var t = __bbNorm(labels[j].textContent || "").toLowerCase();
    if (exact ? t === needle : t.indexOf(needle) !== -1) return true;
  }
  return false;
}

function __bbIsControl(el) {
  if (!el || el.nodeType !== 1) return false;
  var tag = el.tagName ? el.tagName.toLowerCase() : "";
  return tag === "input" || tag === "textarea" || tag === "select";
}

// DFS over light DOM and open shadow roots, document order.
function __bbWalk(root, cb) {
  var stack = [root];
  while (stack.length) {
    var node = stack.pop();
    if (!node) continue;
    if (node.nodeType === 1) cb(node);
    var children = node.children;
    if (children) {
      for (var i = children.length - 1; i >= 0; i--) stack.push(children[i]);
    }
    if (node.shadowRoot) stack.push(node.shadowRoot);
  }
}

function __bbDescribe(el, index) {
  var rect = el.getBoundingClientRect ? el.getBoundingClientRect() : { x: 0, y: 0, width: 0, height: 0 };
  var tag = el.tagName ? el.tagName.toLowerCase() : "";
  return {
    index: index,
    tag: tag,
    role: __bbImplicitRole(el) || undefined,
    name: __bbAccessibleName(el) || undefined,
    text: __bbNorm(el.textContent || "").slice(0, 200) || undefined,
    visible: __bbIsVisible(el, rect),
    box: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
    id: el.id || undefined
  };
}

// Returns an array of matched elements (deepest-text filtered for text).
function __bbMatchAll(args) {
  var kind = args.kind;
  var value = args.value;
  var exact = args.exact === true;
  var name = args.name || "";
  var all = [];
  __bbWalk(document, function (el) { all.push(el); });

  var matched = [];
  for (var i = 0; i < all.length; i++) {
    var el = all[i];
    var ok = false;
    if (kind === "css") {
      try { ok = el.matches(value); }
      catch (e) { throw new Error("Invalid CSS selector: " + value); }
    } else if (kind === "testid") {
      ok = el.getAttribute && el.getAttribute("data-testid") === value;
    } else if (kind === "label") {
      ok = __bbIsControl(el) && __bbLabelMatches(el, value, exact);
    } else if (kind === "text") {
      ok = __bbTextMatches(el, value, exact);
    } else if (kind === "role") {
      if (__bbImplicitRole(el) === value.toLowerCase()) {
        ok = !name || __bbNameMatches(el, name, exact);
      }
    }
    if (ok) matched.push(el);
  }

  if (kind === "text") {
    // Keep only the deepest elements whose own subtree still matches: drop an
    // ancestor when a descendant also matches (Playwright text-engine semantics).
    var kept = matched.filter(function (el) {
      for (var i = 0; i < matched.length; i++) {
        var other = matched[i];
        if (other !== el && el.contains(other)) return false;
      }
      return true;
    });
    matched = kept;
  }
  return matched;
}

function __bbCollect(args) {
  var els = __bbMatchAll(args);
  var limit = typeof args.limit === "number" && args.limit >= 0 ? args.limit : els.length;
  var sliced = els.slice(0, limit);
  return {
    count: els.length,
    items: sliced.map(function (el, i) { return __bbDescribe(el, i); })
  };
}

function __bbResolve(args) {
  var els = __bbMatchAll(args);
  var count = els.length;
  if (count === 0) {
    return { meta: JSON.stringify({ count: 0 }), element: null };
  }
  var idx = typeof args.index === "number" ? args.index : 0;
  if (idx < 0 || idx >= count) {
    return { meta: JSON.stringify({ count: count, outOfRange: true }), element: null };
  }
  var selected = __bbDescribe(els[idx], idx);
  var candidates = undefined;
  if (count > 1 && idx === 0 && args.warnCandidates === true) {
    candidates = [selected];
    var maxWarn = Math.min(3, count);
    for (var i = 1; i < maxWarn; i++) {
      candidates.push(__bbDescribe(els[i], i));
    }
  }
  return {
    meta: JSON.stringify({ count: count, selected: selected, candidates: candidates }),
    element: els[idx]
  };
}
`;

interface CollectorResult {
  count: number;
  items: FindMatch[];
}

function buildExpression(fnCall: string, args: Record<string, unknown>): string {
  return `(() => {
    ${MATCHER_SOURCE}
    const __args = ${JSON.stringify(args)};
    return ${fnCall};
  })()`;
}

// ---------------------------------------------------------------------------
// Frame-scoped execution
// ---------------------------------------------------------------------------

async function collectInFrame(
  cdp: CdpConnection,
  targetId: string,
  frameTarget: ActiveFrameTarget,
  parsed: ParsedLocator,
  limit?: number,
): Promise<CollectorResult> {
  const args: Record<string, unknown> = {
    kind: parsed.kind,
    value: parsed.value,
    exact: parsed.exact,
    name: parsed.name ?? "",
  };
  if (typeof limit === "number" && Number.isFinite(limit) && limit >= 0) {
    args.limit = Math.floor(limit);
  }
  const expression = buildExpression("__bbCollect(__args)", args);
  try {
    const result = await evaluateOnFrame<CollectorResult>(
      cdp,
      targetId,
      frameTarget,
      expression,
      true,
    );
    if (!result || !Array.isArray(result.items)) {
      return { count: 0, items: [] };
    }
    return result;
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    if (parsed.kind === "css" && /Invalid CSS selector/i.test(msg)) {
      throw new Error(`Invalid CSS selector: ${parsed.value}`);
    }
    throw error;
  }
}

async function countInFrame(
  cdp: CdpConnection,
  targetId: string,
  frameTarget: ActiveFrameTarget,
  parsed: ParsedLocator,
): Promise<number> {
  const args = {
    kind: parsed.kind,
    value: parsed.value,
    exact: parsed.exact,
    name: parsed.name ?? "",
  };
  const expression = buildExpression("__bbMatchAll(__args).length", args);
  try {
    const count = await evaluateOnFrame<number>(
      cdp,
      targetId,
      frameTarget,
      expression,
      true,
    );
    return typeof count === "number" && Number.isFinite(count) ? count : 0;
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    if (parsed.kind === "css" && /Invalid CSS selector/i.test(msg)) {
      throw new Error(`Invalid CSS selector: ${parsed.value}`);
    }
    throw error;
  }
}

interface SinglePassResolveMeta {
  count: number;
  outOfRange?: boolean;
  selected?: FindMatch;
  candidates?: FindMatch[];
}

interface SinglePassResolveResult {
  count: number;
  outOfRange?: boolean;
  selected?: FindMatch;
  candidates?: FindMatch[];
  backendNodeId?: number;
}

async function releaseRemoteObjectBestEffort(
  cdp: CdpConnection,
  targetId: string,
  sessionId: string | undefined,
  objectId: string | undefined,
): Promise<void> {
  if (!objectId) return;
  try {
    await sendOnFrameSession(
      cdp,
      targetId,
      sessionId,
      "Runtime.releaseObject",
      { objectId },
    );
  } catch {
    // Frame or execution context may have closed; never break resolution or mask errors.
  }
}

/**
 * Single-pass locator resolution in the active frame: runs `__bbMatchAll` once,
 * describes only the selected element (plus up to 3 candidates for ambiguity
 * warnings), resolves `backendNodeId` via `DOM.describeNode`, and releases all
 * temporary `RemoteObject` handles.
 */
async function resolveInFrame(
  cdp: CdpConnection,
  targetId: string,
  frameTarget: ActiveFrameTarget,
  parsed: ParsedLocator,
  index: number,
  warnCandidates: boolean,
): Promise<SinglePassResolveResult> {
  const args = {
    kind: parsed.kind,
    value: parsed.value,
    exact: parsed.exact,
    name: parsed.name ?? "",
    index,
    warnCandidates,
  };
  const expression = buildExpression("__bbResolve(__args)", args);
  const evalResult = await sendOnFrameSession<{
    result?: { objectId?: string; subtype?: string };
    exceptionDetails?: { text?: string; exception?: { description?: string } };
  }>(cdp, targetId, frameTarget.sessionId, "Runtime.evaluate", {
    expression,
    returnByValue: false,
    contextId: frameTarget.contextId,
  });

  if (evalResult.exceptionDetails) {
    const desc =
      evalResult.exceptionDetails.exception?.description ||
      evalResult.exceptionDetails.text ||
      "locator evaluation failed";
    if (parsed.kind === "css" && /Invalid CSS selector/i.test(desc)) {
      throw new Error(`Invalid CSS selector: ${parsed.value}`);
    }
    throw new Error(desc);
  }

  const wrapperObjectId =
    evalResult.result?.subtype === "null" ? undefined : evalResult.result?.objectId;
  if (!wrapperObjectId) {
    return { count: 0 };
  }

  let elementObjectId: string | undefined;
  try {
    const props = await sendOnFrameSession<{
      result?: Array<{
        name: string;
        value?: { value?: unknown; objectId?: string; subtype?: string };
      }>;
    }>(cdp, targetId, frameTarget.sessionId, "Runtime.getProperties", {
      objectId: wrapperObjectId,
      ownProperties: true,
    });

    const propList = Array.isArray(props?.result) ? props.result : [];
    const metaProp = propList.find((p) => p.name === "meta");
    const elementProp = propList.find((p) => p.name === "element");

    const rawMeta = metaProp?.value?.value;
    const parsedMeta: SinglePassResolveMeta =
      typeof rawMeta === "string"
        ? (JSON.parse(rawMeta) as SinglePassResolveMeta)
        : { count: 0 };

    elementObjectId =
      elementProp?.value?.subtype === "null" ? undefined : elementProp?.value?.objectId;

    if (parsedMeta.count === 0 || parsedMeta.outOfRange || !elementObjectId) {
      return {
        count: parsedMeta.count,
        outOfRange: parsedMeta.outOfRange,
        selected: parsedMeta.selected,
        candidates: parsedMeta.candidates,
      };
    }

    const described = await sendOnFrameSession<{
      node?: { backendNodeId?: number };
    }>(cdp, targetId, frameTarget.sessionId, "DOM.describeNode", {
      objectId: elementObjectId,
    });

    return {
      count: parsedMeta.count,
      selected: parsedMeta.selected,
      candidates: parsedMeta.candidates,
      backendNodeId: described?.node?.backendNodeId,
    };
  } finally {
    await releaseRemoteObjectBestEffort(cdp, targetId, frameTarget.sessionId, elementObjectId);
    await releaseRemoteObjectBestEffort(cdp, targetId, frameTarget.sessionId, wrapperObjectId);
  }
}

// ---------------------------------------------------------------------------
// Public resolution API
// ---------------------------------------------------------------------------

export const DEFAULT_FIND_LIMIT = 50;
export const MAX_FIND_LIMIT = 500;

/** Maximum number of `loc:` entries retained per tab in `tab.refs`. */
export const MAX_LOCATOR_REFS = 200;

/**
 * Insert or update a `loc:` cache entry in `tab.refs`, preserving recency order
 * and evicting the oldest `loc:` entries above `maxLocatorRefs`.
 * Numeric snapshot refs (`@N`) are never touched or evicted.
 */
export function setLocatorRef(
  refs: Record<string, RefInfo>,
  key: string,
  refInfo: RefInfo,
  maxLocatorRefs: number = MAX_LOCATOR_REFS,
): void {
  if (Object.prototype.hasOwnProperty.call(refs, key)) {
    delete refs[key];
  }
  refs[key] = refInfo;

  const limit = Math.max(0, Math.floor(maxLocatorRefs));
  const locatorKeys = Object.keys(refs).filter((k) => k.startsWith("loc:"));
  const overflow = locatorKeys.length - limit;
  for (let i = 0; i < overflow; i += 1) {
    delete refs[locatorKeys[i]];
  }
}

/** Canonical cache key for a resolved locator (also used as tab.refs key). */
export function locatorCacheKey(parsed: ParsedLocator, nth: number): string {
  const base =
    parsed.kind === "css"
      ? `css:${parsed.value}`
      : `${parsed.kind}:${parsed.value}`;
  const qualifiers: string[] = [];
  if (parsed.name !== undefined && parsed.name !== "") {
    qualifiers.push(`name=${JSON.stringify(parsed.name)}`);
  }
  if (parsed.exact) {
    qualifiers.push("exact=1");
  }
  const qualified = qualifiers.length > 0 ? `${base}|${qualifiers.join("|")}` : base;
  return nth > 0 ? `loc:${qualified}#${nth}` : `loc:${qualified}`;
}

function describeCandidates(items: FindMatch[], limit = 3): string {
  return items
    .slice(0, limit)
    .map((m, i) => {
      const label = m.role || m.tag || "element";
      const name = m.name ? ` "${m.name}"` : "";
      return `#${i + 1} <${label}>${name}`;
    })
    .join(", ");
}

export interface FindMatchesOptions {
  limit?: number;
  /** `--nth` (action resolution); list mode ignores it. */
  nth?: number;
  exact?: boolean;
  name?: string;
}

export interface FindMatchesResult {
  items: FindMatch[];
  matchCount: number;
  limit: number;
  truncated: boolean;
  warning?: string;
  frameTarget: ActiveFrameTarget;
  parsed: ParsedLocator;
}

/**
 * Collect matches for a locator in the active frame (no node selection).
 * Used by `find` without an action.
 */
export async function findMatches(
  cdp: CdpConnection,
  targetId: string,
  tab: TabState,
  rawLocator: string,
  options: FindMatchesOptions = {},
): Promise<FindMatchesResult> {
  const parsed = parseLocatorInput(rawLocator, {
    exact: options.exact,
    name: options.name,
  });
  if (parsed.kind === "ref") {
    throw new Error("`find` does not accept snapshot refs; use a css/text/role/label/testid locator.");
  }
  const requestedLimit =
    typeof options.limit === "number" && Number.isFinite(options.limit)
      ? Math.max(1, Math.floor(options.limit))
      : DEFAULT_FIND_LIMIT;
  const limit = Math.min(requestedLimit, MAX_FIND_LIMIT);
  const frameTarget = await resolveActiveFrameTarget(cdp, targetId, tab);
  const collected = await collectInFrame(cdp, targetId, frameTarget, parsed, limit);

  const truncated = collected.count > limit;
  const items = collected.items.slice(0, limit);

  let warning: string | undefined;
  if (truncated) {
    warning = `Matched ${collected.count} elements; showing first ${limit}. Use --limit to change the cap (max ${MAX_FIND_LIMIT}).`;
  }

  return {
    items,
    matchCount: collected.count,
    limit,
    truncated,
    warning,
    frameTarget,
    parsed,
  };
}

export interface CountMatchesOptions {
  exact?: boolean;
  name?: string;
}

export interface CountMatchesResult {
  matchCount: number;
  frameTarget: ActiveFrameTarget;
  parsed: ParsedLocator;
}

/**
 * Count matches for a locator in the active frame without describing any elements.
 * Used by structured `get count`.
 */
export async function countMatches(
  cdp: CdpConnection,
  targetId: string,
  tab: TabState,
  rawLocator: string,
  options: CountMatchesOptions = {},
): Promise<CountMatchesResult> {
  const parsed = parseLocatorInput(rawLocator, {
    exact: options.exact,
    name: options.name,
  });
  if (parsed.kind === "ref") {
    throw new Error("`find` does not accept snapshot refs; use a css/text/role/label/testid locator.");
  }
  const frameTarget = await resolveActiveFrameTarget(cdp, targetId, tab);
  const matchCount = await countInFrame(cdp, targetId, frameTarget, parsed);
  return {
    matchCount,
    frameTarget,
    parsed,
  };
}

export interface ResolveElementOptions {
  /** Snapshot ref / positional target (may itself be a locator). */
  ref?: string;
  /** Explicit CSS selector (takes precedence over positional). */
  selector?: string;
  /** Explicit structured locator (highest precedence). */
  locator?: string;
  nth?: number;
  exact?: boolean;
  name?: string;
}

export interface ResolvedElement {
  /** Key registered in tab.refs (or the numeric ref key for ref kind). */
  key: string;
  kind: LocatorKind;
  canonical: string;
  selector?: string;
  locator?: string;
  frameTarget?: ActiveFrameTarget;
  frameId?: string;
  descriptor?: FindMatch;
  matchCount: number;
  selectedIndex: number;
  warning?: string;
  /** backendNodeId for locator/css; undefined for ref (caller uses parseRef). */
  backendNodeId?: number;
  /** True when this is a snapshot ref and the caller must run parseRef. */
  isRef: boolean;
}

/**
 * Resolve an element for an interaction command.
 *
 * Precedence: explicit `locator` > explicit `selector` > positional `ref`
 * (auto-detecting @N / CSS / structured prefix).
 *
 * For structured/CSS matches it evaluates in the active frame, picks `nth`
 * (default 0), and registers a transient `tab.refs[key]` entry so the rest of
 * the dispatch pipeline behaves exactly as for a snapshot ref.
 */
export async function resolveElement(
  cdp: CdpConnection,
  targetId: string,
  tab: TabState,
  options: ResolveElementOptions,
): Promise<ResolvedElement> {
  const raw =
    options.locator?.trim() ||
    options.selector?.trim() ||
    options.ref?.trim() ||
    "";

  if (!raw) {
    throw new Error("Missing element target. Provide a ref, CSS selector, or locator (css=/text=/role=/label=/testid=).");
  }

  const parsed = parseLocatorInput(raw, {
    exact: options.exact,
    name: options.name,
  });
  const nth = options.nth;
  assertNthAllowed(nth, parsed);

  // Snapshot ref: preserve the legacy parseRef path / Unknown ref error and
  // the handler's own frame-resolution ordering. Do not resolve the frame here.
  if (parsed.kind === "ref") {
    return {
      key: parsed.value,
      kind: "ref",
      canonical: parsed.value,
      matchCount: 1,
      selectedIndex: 0,
      isRef: true,
    };
  }

  const selectedIndex =
    typeof nth === "number" && Number.isFinite(nth) ? Math.floor(nth) : 0;
  const warnCandidates = selectedIndex === 0 && nth === undefined;

  const frameTarget = await resolveActiveFrameTarget(cdp, targetId, tab);
  const resolved = await resolveInFrame(
    cdp,
    targetId,
    frameTarget,
    parsed,
    selectedIndex,
    warnCandidates,
  );

  if (resolved.count === 0) {
    throw new Error(
      `No element matches ${parsed.kind}=${parsed.value}${parsed.name ? ` [name="${parsed.name}"]` : ""}.`,
    );
  }

  if (resolved.outOfRange || selectedIndex < 0 || selectedIndex >= resolved.count) {
    throw new Error(
      `--nth ${selectedIndex} is out of range: locator matched ${resolved.count} element(s) (0-based).`,
    );
  }

  let warning: string | undefined;
  if (resolved.count > 1 && selectedIndex === 0 && nth === undefined) {
    warning =
      `Locator matched ${resolved.count} elements; selected the first. ` +
      `Use --nth to choose another. Candidates: ${describeCandidates(resolved.candidates ?? (resolved.selected ? [resolved.selected] : []))}.`;
  }

  const selected = resolved.selected;
  if (typeof resolved.backendNodeId !== "number") {
    throw new Error(
      `Could not resolve a CDP node for ${parsed.kind}=${parsed.value} (index ${selectedIndex}).`,
    );
  }

  const key = locatorCacheKey(parsed, selectedIndex);
  const frameId = frameTarget.frameId ?? undefined;

  const refInfo: RefInfo = {
    backendDOMNodeId: resolved.backendNodeId,
    role: selected?.role ?? "",
    name: selected?.name,
    tagName: selected?.tag,
    frameId,
    rootChain: [],
  };
  setLocatorRef(tab.refs, key, refInfo);

  const traceSelector =
    parsed.kind === "css" ? parsed.value : undefined;
  const traceLocator =
    parsed.kind === "css"
      ? `css=${parsed.value}`
      : `${parsed.kind}=${parsed.value}` +
        (parsed.name ? `[name="${parsed.name}"]` : "");

  return {
    key,
    kind: parsed.kind,
    canonical: traceLocator,
    selector: traceSelector,
    locator: traceLocator,
    frameTarget,
    frameId,
    descriptor: selected,
    matchCount: resolved.count,
    selectedIndex,
    warning,
    backendNodeId: resolved.backendNodeId,
    isRef: false,
  };
}

// ---------------------------------------------------------------------------
// Per-request warning relay (consumed by the central dispatch wrapper)
// ---------------------------------------------------------------------------

const requestWarnings = new WeakMap<Request, string>();

export function rememberLocatorWarning(request: Request, warning: string): void {
  const existing = requestWarnings.get(request);
  requestWarnings.set(request, existing ? `${existing}\n${warning}` : warning);
}

export function takeLocatorWarning(request: Request): string | undefined {
  const w = requestWarnings.get(request);
  if (w) requestWarnings.delete(request);
  return w;
}
