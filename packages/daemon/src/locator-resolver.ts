/**
 * Unified target resolver for snapshot refs, CSS selectors, and semantic locators
 * (role, text, label, testid, css).
 *
 * Security guardrail: untrusted locator strings are NEVER interpolated into
 * evaluated JavaScript or XPath. All queries are passed as serialized CDP
 * `Runtime.callFunctionOn` arguments to a static page-side helper.
 */

import type {
  ElementLocator,
  FindMatchInfo,
  RefInfo,
  Request,
  RootChainStep,
  SemanticLocatorKind,
} from "@bb-browser/shared";
import type { CdpConnection } from "./cdp-connection.js";
import type { TabState } from "./tab-state.js";

export const VALID_LOCATOR_KINDS: ReadonlySet<SemanticLocatorKind> = new Set([
  "role",
  "text",
  "label",
  "testid",
  "css",
]);

export interface ResolvedElementTarget {
  ok: true;
  backendNodeId: number;
  rootChain: RootChainStep[];
  /** Present when resolved from a snapshot ref. */
  ref?: number;
  refInfo?: RefInfo;
  /** Present when resolved from a CSS selector. */
  selector?: string;
  /** Present when resolved from a structured semantic/CSS locator. */
  locator?: ElementLocator;
  role?: string;
  name?: string;
  tag?: string;
  /** Total matched elements (present for non-ref targets). */
  selectorMatches?: number;
  /** Selected 0-based index (present for non-ref targets). */
  selectorIndex?: number;
  /** Multi-match warning when >1 elements matched and --nth was omitted. */
  warning?: string;
  /** Human-readable target description for error messages. */
  targetLabel: string;
}

export interface TargetResolutionError {
  ok: false;
  error: string;
}

export type TargetResolution = ResolvedElementTarget | TargetResolutionError;

export interface FindMatchesResult {
  ok: true;
  matches: FindMatchInfo[];
  matchCount: number;
  selectorIndex?: number;
}

export type FindMatchesResolution = FindMatchesResult | TargetResolutionError;

/**
 * Format a locator into a concise human-readable description for errors and warnings.
 */
export function formatLocatorDescription(locator: ElementLocator): string {
  const parts = [`${locator.kind} "${locator.value}"`];
  if (locator.name !== undefined) {
    parts.push(`name="${locator.name}"`);
  }
  if (locator.exact === true) {
    parts.push("exact=true");
  }
  return parts.join(" ");
}

/**
 * Validate and normalize an `ElementLocator` from a Request (either `request.locator`
 * or flat `by`/`query`/`name`/`exact` fields used by `find`).
 */
export function extractLocatorFromRequest(
  request: Request,
): { ok: true; locator: ElementLocator } | TargetResolutionError {
  let rawKind: unknown;
  let rawValue: unknown;
  let rawName: unknown;
  let rawExact: unknown;

  if (request.locator !== undefined) {
    if (typeof request.locator !== "object" || request.locator === null || Array.isArray(request.locator)) {
      return { ok: false, error: "Invalid locator: expected an object with { kind, value }" };
    }
    const loc = request.locator as unknown as Record<string, unknown>;
    rawKind = loc.kind;
    rawValue = loc.value;
    rawName = loc.name;
    rawExact = loc.exact;
  } else if (request.by !== undefined || request.query !== undefined) {
    rawKind = request.by;
    rawValue = request.query;
    rawName = request.name;
    rawExact = request.exact;
  } else if (request.selector !== undefined) {
    rawKind = "css";
    rawValue = request.selector;
  } else {
    return { ok: false, error: "Missing target: provide a ref, selector, or locator" };
  }

  if (typeof rawKind !== "string" || !VALID_LOCATOR_KINDS.has(rawKind as SemanticLocatorKind)) {
    return {
      ok: false,
      error: `Invalid locator kind: ${JSON.stringify(rawKind)}. Expected one of: role, text, label, testid, css`,
    };
  }
  if (typeof rawValue !== "string" || rawValue.length === 0) {
    return {
      ok: false,
      error: `Invalid locator value for ${rawKind}: expected a non-empty string`,
    };
  }
  if (rawName !== undefined && typeof rawName !== "string") {
    return {
      ok: false,
      error: `Invalid locator name: expected a string, got ${typeof rawName}`,
    };
  }
  if (rawExact !== undefined && typeof rawExact !== "boolean") {
    return {
      ok: false,
      error: `Invalid locator exact flag: expected a boolean, got ${typeof rawExact}`,
    };
  }

  return {
    ok: true,
    locator: {
      kind: rawKind as SemanticLocatorKind,
      value: rawValue,
      ...(rawName !== undefined ? { name: rawName } : {}),
      ...(rawExact !== undefined ? { exact: rawExact } : {}),
    },
  };
}

/**
 * Validate `nth` parameter from a Request.
 */
export function validateNthParam(
  rawNth: unknown,
): { ok: true; nth: number | undefined } | TargetResolutionError {
  if (rawNth === undefined) {
    return { ok: true, nth: undefined };
  }
  if (typeof rawNth !== "number" || !Number.isSafeInteger(rawNth) || rawNth < 0) {
    return {
      ok: false,
      error: `--nth must be a non-negative integer, got ${JSON.stringify(rawNth)}`,
    };
  }
  return { ok: true, nth: rawNth };
}

/**
 * Static page-side locator evaluation function invoked via `Runtime.callFunctionOn`
 * with `this === document` and serialized `(locator, requestedNth, selectElement)` arguments.
 *
 * Pierces open shadow roots in document order, computes implicit/explicit ARIA roles
 * and accessible names, and builds a `rootChain` when running inside a same-origin
 * iframe or shadow root so coordinate offsets and input probes remain accurate.
 */
export const LOCATOR_RESOLVE_FN = `function(locator, requestedNth, selectElement) {
  const SKIP_TAGS = new Set(['script', 'style', 'noscript', 'template', 'head', 'meta', 'link', 'title']);
  const FORM_CONTROL_TAGS = new Set(['input', 'textarea', 'select', 'button', 'meter', 'output', 'progress']);
  const LABELABLE_ROLES = new Set(['textbox', 'combobox', 'checkbox', 'radio', 'switch', 'searchbox', 'spinbutton', 'slider', 'listbox']);

  const norm = (s) => String(s == null ? '' : s).replace(/\\s+/g, ' ').trim();

  const matchesStr = (candidate, query, exact) => {
    const c = norm(candidate);
    const q = norm(query);
    if (exact) return c === q;
    return c.toLowerCase().includes(q.toLowerCase());
  };

  const getExplicitRole = (el) => {
    const raw = el.getAttribute && el.getAttribute('role');
    if (!raw) return '';
    const first = raw.trim().split(/\\s+/)[0];
    return first ? first.toLowerCase() : '';
  };

  const getRole = (el) => {
    const explicit = getExplicitRole(el);
    if (explicit) {
      if (explicit === 'presentation' || explicit === 'none') return '';
      return explicit;
    }
    const tag = (el.tagName || '').toLowerCase();
    if (tag === 'button' || tag === 'summary') return 'button';
    if (tag === 'a' || tag === 'area') return el.hasAttribute('href') ? 'link' : '';
    if (tag === 'textarea') return 'textbox';
    if (tag === 'select') {
      const size = Number(el.getAttribute('size') || '0');
      return el.multiple || size > 1 ? 'listbox' : 'combobox';
    }
    if (tag === 'option') return 'option';
    if (tag === 'input') {
      const type = (el.getAttribute('type') || 'text').toLowerCase();
      if (type === 'hidden') return '';
      if (type === 'button' || type === 'submit' || type === 'reset' || type === 'image') return 'button';
      if (type === 'checkbox') return 'checkbox';
      if (type === 'radio') return 'radio';
      if (type === 'range') return 'slider';
      if (type === 'number') return 'spinbutton';
      if (type === 'search') return 'searchbox';
      return el.hasAttribute('list') ? 'combobox' : 'textbox';
    }
    if (/^h[1-6]$/.test(tag)) return 'heading';
    if (tag === 'img') return el.getAttribute('alt') === '' ? 'presentation' : 'img';
    if (tag === 'nav') return 'navigation';
    if (tag === 'main') return 'main';
    if (tag === 'aside') return 'complementary';
    if (tag === 'form') return 'form';
    if (tag === 'ul' || tag === 'ol') return 'list';
    if (tag === 'li') return 'listitem';
    if (tag === 'table') return 'table';
    if (tag === 'tr') return 'row';
    if (tag === 'th') return 'columnheader';
    if (tag === 'td') return 'cell';
    if (tag === 'dialog') return 'dialog';
    if (tag === 'progress') return 'progressbar';
    if (tag === 'article') return 'article';
    if (tag === 'hr') return 'separator';
    if (tag === 'header') {
      return el.closest && el.closest('article,aside,main,nav,section') ? '' : 'banner';
    }
    if (tag === 'footer') {
      return el.closest && el.closest('article,aside,main,nav,section') ? '' : 'contentinfo';
    }
    return '';
  };

  const getLabelledByText = (el) => {
    const ids = el.getAttribute && el.getAttribute('aria-labelledby');
    if (!ids) return '';
    const root = typeof el.getRootNode === 'function' ? el.getRootNode() : document;
    const parts = [];
    for (const id of ids.trim().split(/\\s+/)) {
      if (!id) continue;
      const target =
        (root && typeof root.getElementById === 'function' ? root.getElementById(id) : null) ||
        document.getElementById(id);
      if (target) {
        const t = norm(target.textContent);
        if (t) parts.push(t);
      }
    }
    return parts.join(' ');
  };

  const getAssociatedLabelText = (el) => {
    const parts = [];
    if (el.labels && el.labels.length > 0) {
      for (const lbl of el.labels) {
        const t = norm(lbl.textContent);
        if (t) parts.push(t);
      }
    }
    if (parts.length > 0) return parts.join(' ');
    const parentLabel = el.closest && el.closest('label');
    if (parentLabel) {
      const t = norm(parentLabel.textContent);
      if (t) return t;
    }
    const id = el.getAttribute && el.getAttribute('id');
    if (id) {
      const root = typeof el.getRootNode === 'function' ? el.getRootNode() : document;
      if (root && typeof root.querySelectorAll === 'function') {
        const labels = root.querySelectorAll('label[for]');
        for (const lbl of labels) {
          if (lbl.getAttribute('for') === id) {
            const t = norm(lbl.textContent);
            if (t) parts.push(t);
          }
        }
      }
    }
    return parts.join(' ');
  };

  const getOwnText = (el) => {
    const tag = (el.tagName || '').toLowerCase();
    if (tag === 'input') {
      const type = (el.getAttribute('type') || 'text').toLowerCase();
      if (type === 'button' || type === 'submit' || type === 'reset') {
        return norm(el.value || el.getAttribute('value') || '');
      }
      if (type === 'image') {
        return norm(el.getAttribute('alt') || el.value || '');
      }
      return '';
    }
    const raw = typeof el.innerText === 'string' ? el.innerText : el.textContent;
    return norm(raw);
  };

  const getAccessibleName = (el) => {
    const labelledBy = getLabelledByText(el);
    if (labelledBy) return labelledBy;
    const ariaLabel = el.getAttribute && norm(el.getAttribute('aria-label'));
    if (ariaLabel) return ariaLabel;
    const tag = (el.tagName || '').toLowerCase();
    if (FORM_CONTROL_TAGS.has(tag)) {
      const lbl = getAssociatedLabelText(el);
      if (lbl) return lbl;
    }
    if (tag === 'input') {
      const type = (el.getAttribute('type') || 'text').toLowerCase();
      if (type === 'button' || type === 'submit' || type === 'reset') {
        const v = norm(el.value || el.getAttribute('value') || '');
        if (v) return v;
      }
      if (type === 'image') {
        const alt = norm(el.getAttribute('alt') || el.value || '');
        if (alt) return alt;
      }
      const ph = norm(el.getAttribute('placeholder'));
      if (ph) return ph;
    }
    if (tag === 'textarea') {
      const ph = norm(el.getAttribute('placeholder'));
      if (ph) return ph;
    }
    if (tag === 'img' || tag === 'area') {
      const alt = norm(el.getAttribute('alt'));
      if (alt) return alt;
    }
    const ownText = getOwnText(el);
    if (ownText) return ownText;
    const title = el.getAttribute && norm(el.getAttribute('title'));
    if (title) return title;
    return '';
  };

  const isAriaHidden = (el) => {
    let cur = el;
    while (cur && cur.nodeType === 1) {
      if (cur.getAttribute && cur.getAttribute('aria-hidden') === 'true') return true;
      cur = cur.parentElement;
    }
    return false;
  };

  const collectElements = (root, out, shadowRoots) => {
    if (!root) return;
    const children = root.children || [];
    for (let i = 0; i < children.length; i += 1) {
      const el = children[i];
      out.push(el);
      if (el.shadowRoot) {
        shadowRoots.push(el.shadowRoot);
        collectElements(el.shadowRoot, out, shadowRoots);
      }
      collectElements(el, out, shadowRoots);
    }
  };

  const buildPathWithinRoot = (el, root) => {
    const segments = [];
    let cur = el;
    while (cur && cur !== root && cur.nodeType === 1) {
      const tag = cur.tagName.toLowerCase();
      const parent = cur.parentNode;
      let idx = 1;
      if (parent && parent.children) {
        let count = 0;
        for (let i = 0; i < parent.children.length; i += 1) {
          if (parent.children[i].tagName.toLowerCase() === tag) {
            count += 1;
            if (parent.children[i] === cur) {
              idx = count;
              break;
            }
          }
        }
      }
      segments.unshift(tag + '[' + idx + ']');
      cur = cur.parentElement;
    }
    return segments.join('/');
  };

  const buildRootChain = (el) => {
    const steps = [];
    let cur = el;
    let guard = 0;
    while (cur && guard < 32) {
      guard += 1;
      const root = typeof cur.getRootNode === 'function' ? cur.getRootNode() : cur.ownerDocument;
      const path = buildPathWithinRoot(cur, root);
      if (typeof ShadowRoot !== 'undefined' && root instanceof ShadowRoot) {
        steps.unshift({ path });
        cur = root.host;
        steps[0]._enteredFrom = 'shadow';
        continue;
      }
      const win = root && root.defaultView;
      if (win && win !== win.top) {
        let frameEl = null;
        try {
          frameEl = win.frameElement;
        } catch {
          frameEl = null;
        }
        steps.unshift({ path });
        if (frameEl) {
          steps[0]._enteredFrom = 'frame';
          cur = frameEl;
          continue;
        }
      } else {
        steps.unshift({ path });
      }
      break;
    }
    if (steps.length <= 1) return [];
    const chain = [];
    for (let i = 0; i < steps.length; i += 1) {
      const next = steps[i + 1];
      const step = { path: steps[i].path };
      if (next && next._enteredFrom) {
        step.kind = next._enteredFrom;
      }
      chain.push(step);
    }
    return chain;
  };

  const allElements = [];
  const shadowRoots = [];
  collectElements(this, allElements, shadowRoots);

  const kind = locator.kind;
  const query = locator.value;
  const exact = locator.exact === true;
  const nameFilter = locator.name;

  let matched = [];

  if (kind === 'css') {
    const seen = new Set();
    const roots = [this, ...shadowRoots];
    for (const root of roots) {
      let nodes;
      try {
        nodes = root.querySelectorAll(query);
      } catch (err) {
        return {
          meta: JSON.stringify({
            error: 'Invalid CSS selector "' + query + '": ' + (err && err.message ? err.message : String(err)),
          }),
          element: null,
        };
      }
      for (let i = 0; i < nodes.length; i += 1) {
        if (!seen.has(nodes[i])) {
          seen.add(nodes[i]);
          matched.push(nodes[i]);
        }
      }
    }
  } else if (kind === 'testid') {
    const testidExact = locator.exact !== false;
    for (const el of allElements) {
      const attr = el.getAttribute && el.getAttribute('data-testid');
      if (attr == null) continue;
      if (testidExact ? attr === query : attr.toLowerCase().includes(query.toLowerCase())) {
        matched.push(el);
      }
    }
  } else if (kind === 'role') {
    const wantRole = norm(query).toLowerCase();
    for (const el of allElements) {
      const tag = (el.tagName || '').toLowerCase();
      if (SKIP_TAGS.has(tag)) continue;
      if (isAriaHidden(el)) continue;
      const role = getRole(el);
      if (role !== wantRole) continue;
      if (nameFilter !== undefined) {
        const accName = getAccessibleName(el);
        if (!matchesStr(accName, nameFilter, exact)) continue;
      }
      matched.push(el);
    }
  } else if (kind === 'text') {
    const rawMatches = [];
    for (const el of allElements) {
      const tag = (el.tagName || '').toLowerCase();
      if (SKIP_TAGS.has(tag)) continue;
      const txt = getOwnText(el);
      if (!txt) continue;
      if (matchesStr(txt, query, exact)) {
        rawMatches.push(el);
      }
    }
    // Keep only the deepest matching elements (exclude ancestors of another match).
    for (const el of rawMatches) {
      let hasMatchingDescendant = false;
      for (const other of rawMatches) {
        if (other !== el && el.contains(other)) {
          hasMatchingDescendant = true;
          break;
        }
      }
      if (!hasMatchingDescendant) {
        matched.push(el);
      }
    }
  } else if (kind === 'label') {
    const seen = new Set();
    const pushControl = (ctrl) => {
      if (ctrl && !seen.has(ctrl)) {
        seen.add(ctrl);
        matched.push(ctrl);
      }
    };
    for (const el of allElements) {
      const tag = (el.tagName || '').toLowerCase();
      if (SKIP_TAGS.has(tag)) continue;
      if (tag === 'label') {
        const labelText = norm(el.textContent);
        if (labelText && matchesStr(labelText, query, exact)) {
          let ctrl = el.control || null;
          if (!ctrl && el.htmlFor) {
            const root = typeof el.getRootNode === 'function' ? el.getRootNode() : document;
            ctrl =
              (root && typeof root.getElementById === 'function' ? root.getElementById(el.htmlFor) : null) ||
              document.getElementById(el.htmlFor);
          }
          if (!ctrl) {
            ctrl = el.querySelector('input, textarea, select, [role="textbox"], [role="combobox"], [role="checkbox"], [role="radio"], [role="switch"]');
          }
          pushControl(ctrl);
        }
        continue;
      }
      const role = getRole(el);
      if (FORM_CONTROL_TAGS.has(tag) || LABELABLE_ROLES.has(role)) {
        const ariaLabel = el.getAttribute && el.getAttribute('aria-label');
        if (ariaLabel && matchesStr(ariaLabel, query, exact)) {
          pushControl(el);
          continue;
        }
        const labelledBy = getLabelledByText(el);
        if (labelledBy && matchesStr(labelledBy, query, exact)) {
          pushControl(el);
        }
      }
    }
  } else {
    return {
      meta: JSON.stringify({ error: 'Unsupported locator kind: ' + String(kind) }),
      element: null,
    };
  }

  const summaries = matched.map((el, index) => ({
    index,
    role: getRole(el) || (el.tagName || '').toLowerCase(),
    name: getAccessibleName(el).slice(0, 120),
    tag: (el.tagName || '').toLowerCase(),
  }));

  if (!selectElement) {
    return {
      meta: JSON.stringify({
        matchCount: matched.length,
        matches: summaries,
      }),
      element: null,
    };
  }

  if (matched.length === 0) {
    return {
      meta: JSON.stringify({
        matchCount: 0,
        matches: [],
      }),
      element: null,
    };
  }

  const index = requestedNth == null ? 0 : requestedNth;
  if (index < 0 || index >= matched.length) {
    return {
      meta: JSON.stringify({
        matchCount: matched.length,
        matches: summaries,
        outOfRange: true,
      }),
      element: null,
    };
  }

  const chosen = matched[index];
  const rootChain = buildRootChain(chosen);
  return {
    meta: JSON.stringify({
      matchCount: matched.length,
      selectedIndex: index,
      matches: summaries.slice(0, 5),
      selected: summaries[index],
      rootChain,
    }),
    element: chosen,
  };
}`;

interface PageResolveMeta {
  error?: string;
  matchCount?: number;
  selectedIndex?: number;
  matches?: FindMatchInfo[];
  selected?: FindMatchInfo;
  outOfRange?: boolean;
  rootChain?: RootChainStep[];
}

function formatCandidateList(matches: FindMatchInfo[]): string {
  return matches
    .slice(0, 5)
    .map((m) => `[${m.index}] ${m.role}${m.name ? ` "${m.name}"` : ""} <${m.tag}>`)
    .join(", ");
}

async function getActiveFrameContextId(
  cdp: CdpConnection,
  targetId: string,
  tab: TabState,
): Promise<{ ok: true; contextId: number | undefined } | TargetResolutionError> {
  if (!tab.activeFrameId) {
    return { ok: true, contextId: undefined };
  }
  const contextId = cdp.getFrameExecutionContextId(targetId, tab.activeFrameId);
  if (contextId === undefined) {
    return {
      ok: false,
      error:
        `Active frame (${tab.activeFrameId}) has no execution context — it may have navigated or been removed ` +
        "(cross-origin iframes have no execution context in the page session). " +
        "Run 'frame <selector>' again, or 'frame main' to return to the top document.",
    };
  }
  return { ok: true, contextId };
}

async function evaluateLocatorInPage(
  cdp: CdpConnection,
  targetId: string,
  tab: TabState,
  locator: ElementLocator,
  requestedNth: number | null,
  selectElement: boolean,
): Promise<
  | { ok: true; meta: PageResolveMeta; elementObjectId?: string }
  | TargetResolutionError
> {
  const ctxResult = await getActiveFrameContextId(cdp, targetId, tab);
  if (!ctxResult.ok) return ctxResult;

  const docEval = await cdp.sessionCommand<{
    result?: { objectId?: string };
    exceptionDetails?: { text?: string; exception?: { description?: string } };
  }>(targetId, "Runtime.evaluate", {
    expression: "document",
    returnByValue: false,
    ...(ctxResult.contextId !== undefined ? { contextId: ctxResult.contextId } : {}),
  });

  if (docEval.exceptionDetails || !docEval.result?.objectId) {
    return {
      ok: false,
      error:
        docEval.exceptionDetails?.exception?.description ||
        docEval.exceptionDetails?.text ||
        "Failed to access active document for locator resolution",
    };
  }

  const docObjectId = docEval.result.objectId;
  const call = await cdp.sessionCommand<{
    result?: { objectId?: string; value?: unknown };
    exceptionDetails?: { text?: string; exception?: { description?: string } };
  }>(targetId, "Runtime.callFunctionOn", {
    objectId: docObjectId,
    functionDeclaration: LOCATOR_RESOLVE_FN,
    arguments: [
      { value: locator },
      { value: requestedNth },
      { value: selectElement },
    ],
    returnByValue: false,
  });

  if (call.exceptionDetails || !call.result?.objectId) {
    return {
      ok: false,
      error:
        call.exceptionDetails?.exception?.description ||
        call.exceptionDetails?.text ||
        `Failed to evaluate locator ${formatLocatorDescription(locator)}`,
    };
  }

  const props = await cdp.sessionCommand<{
    result?: Array<{
      name: string;
      value?: { type?: string; value?: unknown; objectId?: string };
    }>;
  }>(targetId, "Runtime.getProperties", {
    objectId: call.result.objectId,
    ownProperties: true,
  });

  const propList = props.result ?? [];
  const metaProp = propList.find((p) => p.name === "meta");
  const elementProp = propList.find((p) => p.name === "element");

  let meta: PageResolveMeta = {};
  if (typeof metaProp?.value?.value === "string") {
    try {
      meta = JSON.parse(metaProp.value.value) as PageResolveMeta;
    } catch {
      return { ok: false, error: "Failed to parse locator resolution metadata" };
    }
  }

  if (meta.error) {
    return { ok: false, error: meta.error };
  }

  return {
    ok: true,
    meta,
    elementObjectId: elementProp?.value?.objectId,
  };
}

/**
 * Find all elements matching a locator (used by `find` without an action).
 */
export async function findLocatorMatches(
  cdp: CdpConnection,
  targetId: string,
  tab: TabState,
  locator: ElementLocator,
  nth?: number,
): Promise<FindMatchesResolution> {
  const nthCheck = validateNthParam(nth);
  if (!nthCheck.ok) return nthCheck;

  const evalResult = await evaluateLocatorInPage(cdp, targetId, tab, locator, null, false);
  if (!evalResult.ok) return evalResult;

  const matches = evalResult.meta.matches ?? [];
  const matchCount = evalResult.meta.matchCount ?? matches.length;
  const desc = formatLocatorDescription(locator);

  if (matchCount === 0) {
    return {
      ok: false,
      error: `No element matched ${desc} (0 matches)`,
    };
  }

  if (nthCheck.nth !== undefined) {
    if (nthCheck.nth >= matchCount) {
      return {
        ok: false,
        error:
          `--nth ${nthCheck.nth} is out of range: ${desc} matched ${matchCount} element(s) ` +
          `(valid: 0-${matchCount - 1})`,
      };
    }
    return {
      ok: true,
      matchCount,
      selectorIndex: nthCheck.nth,
      matches: [matches[nthCheck.nth]],
    };
  }

  return {
    ok: true,
    matchCount,
    matches,
  };
}

/**
 * Resolve an element target from a Request (`ref`, `selector`, or `locator` + optional `nth`).
 *
 * Snapshot refs are resolved via the provided `parseRefFn` so existing `Unknown ref`
 * throw semantics and backward compatibility are preserved verbatim.
 */
export async function resolveElementTarget(
  cdp: CdpConnection,
  targetId: string,
  tab: TabState,
  request: Request,
  parseRefFn: (cdp: CdpConnection, targetId: string, tab: TabState, ref: string) => Promise<number>,
): Promise<TargetResolution> {
  const nthCheck = validateNthParam(request.nth);
  if (!nthCheck.ok) return nthCheck;
  const nth = nthCheck.nth;

  // 1. Snapshot ref path — preserve exact parseRef resolution and throw behavior.
  if (request.ref !== undefined && request.ref !== "") {
    if (nth !== undefined) {
      return {
        ok: false,
        error: "--nth can only be used with a selector or locator, not a snapshot ref",
      };
    }
    const cleanRef = request.ref.startsWith("@") ? request.ref.slice(1) : request.ref;
    const refInfo = tab.refs[cleanRef];
    const backendNodeId = await parseRefFn(cdp, targetId, tab, cleanRef);
    const numericRef = /^\d+$/.test(cleanRef) ? Number(cleanRef) : undefined;
    return {
      ok: true,
      backendNodeId,
      rootChain: refInfo?.rootChain ?? [],
      ref: numericRef,
      refInfo,
      role: refInfo?.role,
      name: refInfo?.name,
      tag: refInfo?.tagName,
      targetLabel: `ref @${cleanRef}`,
    };
  }

  // 2. CSS selector or structured semantic locator path.
  const locResult = extractLocatorFromRequest(request);
  if (!locResult.ok) return locResult;
  const locator = locResult.locator;
  const desc = formatLocatorDescription(locator);

  const evalResult = await evaluateLocatorInPage(
    cdp,
    targetId,
    tab,
    locator,
    nth ?? null,
    true,
  );
  if (!evalResult.ok) return evalResult;

  const { meta, elementObjectId } = evalResult;
  const matchCount = meta.matchCount ?? 0;

  if (matchCount === 0) {
    return {
      ok: false,
      error: `No element matched ${desc} (0 matches)`,
    };
  }

  if (meta.outOfRange) {
    const idx = nth ?? 0;
    return {
      ok: false,
      error:
        `--nth ${idx} is out of range: ${desc} matched ${matchCount} element(s) ` +
        `(valid: 0-${matchCount - 1})`,
    };
  }

  if (!elementObjectId) {
    return {
      ok: false,
      error: `Failed to resolve DOM node for ${desc}`,
    };
  }

  const described = await cdp.sessionCommand<{ node?: { backendNodeId?: number } }>(
    targetId,
    "DOM.describeNode",
    { objectId: elementObjectId },
  );
  const backendNodeId = described.node?.backendNodeId;
  if (typeof backendNodeId !== "number") {
    return {
      ok: false,
      error: `Resolved element for ${desc} has no backend node id`,
    };
  }

  const selectedIndex = meta.selectedIndex ?? (nth ?? 0);
  const selected = meta.selected;
  let warning: string | undefined;
  if (matchCount > 1 && nth === undefined) {
    const candidates = formatCandidateList(meta.matches ?? []);
    warning =
      `Matched ${matchCount} elements for ${desc}; using index 0 (pass --nth <index> to select another)` +
      (candidates ? `: ${candidates}` : "");
  }

  return {
    ok: true,
    backendNodeId,
    rootChain: meta.rootChain ?? [],
    ...(locator.kind === "css" ? { selector: locator.value } : { locator }),
    role: selected?.role,
    name: selected?.name,
    tag: selected?.tag,
    selectorMatches: matchCount,
    selectorIndex: selectedIndex,
    ...(warning ? { warning } : {}),
    targetLabel: desc,
  };
}
