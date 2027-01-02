/**
 * Frame tree discovery, frame target resolution, and active-frame session routing.
 *
 * Bridges same-origin frames (living in the page CDP session with distinct
 * execution contexts) and cross-origin OOPIFs (living in child CDP sessions
 * attached via `Target.setAutoAttach`).
 */

import type { FrameListEntry } from "@bb-browser/shared";
import type { CdpConnection, ChildSessionInfo } from "./cdp-connection.js";
import type { TabState } from "./tab-state.js";

export interface ActiveFrameTarget {
  active: boolean;
  isOopif: boolean;
  frameId: string | null;
  /** Owning CDP sessionId when `isOopif` is true. */
  sessionId?: string;
  /** Default execution context id for `frameId`. */
  contextId?: number;
}

interface RawCdpFrame {
  id: string;
  parentId?: string;
  name?: string;
  url?: string;
  urlFragment?: string;
  securityOrigin?: string;
}

interface RawCdpFrameTree {
  frame: RawCdpFrame;
  childFrames?: RawCdpFrameTree[];
}

interface MergedFrameNode {
  frameId: string;
  parentFrameId?: string;
  name: string;
  url: string;
  securityOrigin?: string;
  isOopif: boolean;
  sessionId?: string;
  targetId: string;
  childIds: string[];
}

function normalizeOrigin(securityOrigin?: string, url?: string): string | null {
  if (securityOrigin && securityOrigin !== "://") {
    return securityOrigin;
  }
  if (!url) return null;
  try {
    const parsed = new URL(url);
    if (parsed.origin && parsed.origin !== "null") {
      return parsed.origin;
    }
  } catch {
    // Non-hierarchical URL (about:blank, data:, etc.)
  }
  return null;
}

function frameFullUrl(frame: RawCdpFrame): string {
  const base = frame.url ?? "";
  const frag = frame.urlFragment ?? "";
  return frag && !base.endsWith(frag) ? `${base}${frag}` : base;
}

/**
 * Send a CDP command on `sessionId` when targeting an OOPIF child session,
 * or on the page session (`targetId`) otherwise.
 */
export async function sendOnFrameSession<T = unknown>(
  cdp: CdpConnection,
  targetId: string,
  sessionId: string | undefined,
  method: string,
  params: Record<string, unknown> = {},
  timeoutMs?: number,
): Promise<T> {
  if (sessionId && typeof cdp.sendToSession === "function") {
    return cdp.sendToSession<T>(sessionId, method, params, timeoutMs);
  }
  return cdp.sessionCommand<T>(targetId, method, params, timeoutMs);
}

/**
 * Evaluate a JS expression in the resolved frame target (OOPIF session,
 * same-origin frame contextId, or top-level page).
 */
export async function evaluateOnFrame<T>(
  cdp: CdpConnection,
  targetId: string,
  frameTarget: ActiveFrameTarget,
  expression: string,
  returnByValue = true,
): Promise<T> {
  if (frameTarget.isOopif && frameTarget.sessionId && typeof cdp.evaluateInSession === "function") {
    return cdp.evaluateInSession<T>(
      frameTarget.sessionId,
      expression,
      returnByValue,
      frameTarget.contextId,
    );
  }
  if (frameTarget.active && frameTarget.contextId !== undefined) {
    return cdp.evaluate<T>(targetId, expression, returnByValue, frameTarget.contextId);
  }
  return cdp.evaluate<T>(targetId, expression, returnByValue);
}

/**
 * Resolve the active frame (or an explicit `frameId`) into its owning session
 * and execution context.
 *
 * When the active frame has detached or its execution context is gone, resets
 * `tab.activeFrameId` to `null` and throws an actionable error instead of
 * silently falling back to the main frame.
 */
export async function resolveActiveFrameTarget(
  cdp: CdpConnection,
  targetId: string,
  tab: TabState,
  explicitFrameId?: string | null,
): Promise<ActiveFrameTarget> {
  if (explicitFrameId === undefined && tab.detachedFrameId) {
    const deadId = tab.detachedFrameId;
    tab.detachedFrameId = null;
    tab.activeFrameId = null;
    throw new Error(
      `Active frame (${deadId}) has no execution context — it detached or navigated away. ` +
        "Active frame has been reset; re-run 'frame <target>' or 'frame main'.",
    );
  }

  const frameId = explicitFrameId !== undefined ? explicitFrameId : tab.activeFrameId;
  if (!frameId) {
    return { active: false, isOopif: false, frameId: null };
  }

  const mapped =
    typeof tab.getFrameSession === "function" ? tab.getFrameSession(frameId) : undefined;
  const resolved =
    typeof cdp.resolveFrameSession === "function"
      ? cdp.resolveFrameSession(targetId, frameId)
      : null;

  if (mapped?.isOopif && !resolved) {
    if (tab.activeFrameId === frameId) tab.activeFrameId = null;
    throw new Error(
      `Active frame (${frameId}) has no execution context — the cross-origin frame detached or navigated away. ` +
        "Active frame has been reset; re-run 'frame <target>' or 'frame main'.",
    );
  }

  if (resolved?.isOopif && typeof cdp.waitForSessionReady === "function") {
    await cdp.waitForSessionReady(resolved.sessionId);
  }

  const contextId = cdp.getFrameExecutionContextId(targetId, frameId);
  if (contextId === undefined) {
    if (tab.activeFrameId === frameId) tab.activeFrameId = null;
    throw new Error(
      `Active frame (${frameId}) has no execution context — it may have navigated or been removed. ` +
        "Active frame has been reset; re-run 'frame <target>' or 'frame main'.",
    );
  }

  return {
    active: true,
    isOopif: Boolean(resolved?.isOopif),
    frameId,
    sessionId: resolved?.isOopif ? resolved.sessionId : undefined,
    contextId,
  };
}

/**
 * Collect the full frame tree across the top-level page session and all
 * attached OOPIF child sessions, returning DFS-ordered `FrameListEntry[]`.
 */
export async function collectFrameTree(
  cdp: CdpConnection,
  targetId: string,
  tab: TabState,
): Promise<FrameListEntry[]> {
  const nodes = new Map<string, MergedFrameNode>();
  let mainFrameId: string | undefined;

  const upsertTree = (
    tree: RawCdpFrameTree | undefined,
    owner: { sessionId?: string; targetId: string; isOopif: boolean },
    isPageRoot: boolean,
  ): void => {
    if (!tree?.frame?.id) return;
    const f = tree.frame;
    const frameId = f.id;
    if (isPageRoot && !mainFrameId) {
      mainFrameId = frameId;
    }

    const existing = nodes.get(frameId);
    const url = frameFullUrl(f);
    const name = f.name ?? "";
    const parentFrameId = f.parentId ?? existing?.parentFrameId;

    if (!existing) {
      nodes.set(frameId, {
        frameId,
        parentFrameId,
        name,
        url,
        securityOrigin: f.securityOrigin,
        isOopif: owner.isOopif,
        sessionId: owner.isOopif ? owner.sessionId : undefined,
        targetId: owner.targetId,
        childIds: [],
      });
    } else {
      // Child OOPIF session owns this frame and has authoritative URL/origin/children.
      if (owner.isOopif) {
        existing.isOopif = true;
        existing.sessionId = owner.sessionId;
        existing.targetId = owner.targetId;
      }
      if (url && (!existing.url || owner.isOopif)) existing.url = url;
      if (name && (!existing.name || owner.isOopif)) existing.name = name;
      if (f.securityOrigin && (!existing.securityOrigin || owner.isOopif)) {
        existing.securityOrigin = f.securityOrigin;
      }
      if (parentFrameId && !existing.parentFrameId) {
        existing.parentFrameId = parentFrameId;
      }
    }

    const node = nodes.get(frameId)!;
    for (const child of tree.childFrames ?? []) {
      const childId = child.frame?.id;
      if (childId && !node.childIds.includes(childId)) {
        node.childIds.push(childId);
      }
      // Ensure parentId is wired even if CDP omitted it on a child frame object.
      if (child.frame && !child.frame.parentId) {
        child.frame.parentId = frameId;
      }
      upsertTree(child, owner, false);
    }
  };

  // 1. Top-level page frame tree.
  const pageTree = await cdp
    .sessionCommand<{ frameTree?: RawCdpFrameTree }>(targetId, "Page.getFrameTree", {})
    .catch(() => ({ frameTree: undefined }));
  upsertTree(pageTree.frameTree, { targetId, isOopif: false }, true);

  // 2. All attached OOPIF child sessions for this tab.
  const childSessions: ChildSessionInfo[] =
    typeof cdp.getChildSessionsForTab === "function"
      ? cdp.getChildSessionsForTab(targetId)
      : [];

  await Promise.all(
    childSessions.map(async (child) => {
      const childTree = await sendOnFrameSession<{ frameTree?: RawCdpFrameTree }>(
        cdp,
        targetId,
        child.sessionId,
        "Page.getFrameTree",
        {},
      ).catch(() => ({ frameTree: undefined }));

      if (childTree.frameTree?.frame?.id) {
        upsertTree(
          childTree.frameTree,
          { sessionId: child.sessionId, targetId: child.targetId, isOopif: true },
          false,
        );
      } else {
        // Fallback if Page.getFrameTree failed on a slow/unresponsive child session.
        const fallbackId = child.rootFrameId || child.targetId;
        if (!nodes.has(fallbackId)) {
          nodes.set(fallbackId, {
            frameId: fallbackId,
            parentFrameId: mainFrameId,
            name: "",
            url: child.url,
            isOopif: true,
            sessionId: child.sessionId,
            targetId: child.targetId,
            childIds: [],
          });
        } else {
          const existing = nodes.get(fallbackId)!;
          existing.isOopif = true;
          existing.sessionId = child.sessionId;
          existing.targetId = child.targetId;
        }
      }
    }),
  );

  // Pass 2: link any child nodes via parentFrameId that were not already in parent.childIds.
  for (const node of nodes.values()) {
    if (node.parentFrameId && nodes.has(node.parentFrameId)) {
      const parent = nodes.get(node.parentFrameId)!;
      if (!parent.childIds.includes(node.frameId)) {
        parent.childIds.push(node.frameId);
      }
    }
  }

  const mainNode = mainFrameId ? nodes.get(mainFrameId) : undefined;
  const mainOrigin = mainNode
    ? normalizeOrigin(mainNode.securityOrigin, mainNode.url)
    : null;

  const entries: FrameListEntry[] = [];
  const visited = new Set<string>();

  const visit = (frameId: string, depth: number): void => {
    if (visited.has(frameId)) return;
    visited.add(frameId);
    const node = nodes.get(frameId);
    if (!node) return;

    const isMain = frameId === mainFrameId;
    const nodeOrigin = normalizeOrigin(node.securityOrigin, node.url);
    const isCrossOrigin =
      !isMain &&
      (node.isOopif ||
        (mainOrigin !== null && nodeOrigin !== null && nodeOrigin !== mainOrigin) ||
        node.securityOrigin === "://");

    // Keep TabState.frameSessions in sync with discovered frames.
    if (typeof tab.setFrameSession === "function" && node.sessionId) {
      tab.setFrameSession({
        frameId: node.frameId,
        sessionId: node.sessionId,
        targetId: node.targetId,
        isOopif: node.isOopif,
        parentFrameId: node.parentFrameId,
        url: node.url,
        name: node.name,
      });
    }

    entries.push({
      frameId: node.frameId,
      ...(node.parentFrameId ? { parentFrameId: node.parentFrameId } : {}),
      name: node.name,
      url: node.url,
      origin: isCrossOrigin ? "cross-origin" : "same-origin",
      isMain,
      isActive: tab.activeFrameId === node.frameId || (isMain && tab.activeFrameId === null),
      depth,
      ...(node.sessionId ? { sessionId: node.sessionId } : {}),
    });

    for (const childId of node.childIds) {
      visit(childId, depth + 1);
    }
  };

  if (mainFrameId) {
    visit(mainFrameId, 0);
  }
  // Include any orphaned OOPIF nodes not reachable from mainFrameId.
  for (const frameId of nodes.keys()) {
    if (!visited.has(frameId)) {
      visit(frameId, mainFrameId ? 1 : 0);
    }
  }

  return entries;
}

/**
 * Compute cumulative top-viewport `(x, y)` offset for a frame (works for both
 * same-origin and cross-origin OOPIFs, including nested frames) by walking
 * `DOM.getFrameOwner` up the frame parent chain.
 */
export async function computeFrameViewportOffset(
  cdp: CdpConnection,
  targetId: string,
  tab: TabState,
  frameId: string,
): Promise<{ x: number; y: number }> {
  const frames = await collectFrameTree(cdp, targetId, tab);
  const byId = new Map(frames.map((f) => [f.frameId, f]));

  let x = 0;
  let y = 0;
  let currentId: string | undefined = frameId;
  const seen = new Set<string>();

  while (currentId && !seen.has(currentId)) {
    seen.add(currentId);
    const entry = byId.get(currentId);
    if (!entry || entry.isMain || !entry.parentFrameId) break;

    const parentEntry = byId.get(entry.parentFrameId);
    const parentSessionId = parentEntry?.sessionId;

    const owner = await sendOnFrameSession<{ backendNodeId?: number }>(
      cdp,
      targetId,
      parentSessionId,
      "DOM.getFrameOwner",
      { frameId: currentId },
    ).catch(() => ({ backendNodeId: undefined }));

    if (typeof owner?.backendNodeId === "number") {
      const resolved = await sendOnFrameSession<{ object?: { objectId?: string } }>(
        cdp,
        targetId,
        parentSessionId,
        "DOM.resolveNode",
        { backendNodeId: owner.backendNodeId },
      ).catch(() => ({ object: undefined }));

      if (resolved?.object?.objectId) {
        const rectCall = await sendOnFrameSession<{
          result?: { value?: { x?: number; y?: number } };
        }>(cdp, targetId, parentSessionId, "Runtime.callFunctionOn", {
          objectId: resolved.object.objectId,
          functionDeclaration: `function() {
            const r = this.getBoundingClientRect();
            return { x: r.left + (this.clientLeft || 0), y: r.top + (this.clientTop || 0) };
          }`,
          returnByValue: true,
        }).catch(() => ({ result: undefined }));

        const delta = rectCall?.result?.value;
        if (delta && typeof delta.x === "number" && typeof delta.y === "number") {
          x += delta.x;
          y += delta.y;
        }
      }
    }

    currentId = entry.parentFrameId;
  }

  return { x, y };
}

export interface ResolvedFrameTarget {
  frameId: string;
  name: string;
  url: string;
  origin?: "same-origin" | "cross-origin";
}

function extractAttributes(attributes?: string[]): Record<string, string> {
  const map: Record<string, string> = {};
  if (!Array.isArray(attributes)) return map;
  for (let i = 0; i < attributes.length; i += 2) {
    map[String(attributes[i])] = String(attributes[i + 1] ?? "");
  }
  return map;
}

interface DescribedDomNode {
  frameId?: string;
  nodeName?: string;
  attributes?: string[];
}

type IframeNodeValidationResult =
  | { kind: "iframe"; frame: ResolvedFrameTarget }
  | { kind: "non-iframe"; tagName: string }
  | { kind: "missing-frame-id" };

type DomCommandRunner = <T = unknown>(
  method: string,
  params?: Record<string, unknown>,
) => Promise<T>;

const URL_SCHEME_PREFIX_RE = /^[a-z][a-z0-9+.-]*:\/\//;

function isLikelyNonCssTarget(target: string): boolean {
  const lower = target.toLowerCase();
  return (
    URL_SCHEME_PREFIX_RE.test(lower) ||
    lower.startsWith("about:") ||
    lower.startsWith("data:") ||
    lower.startsWith("blob:") ||
    lower.startsWith("file:")
  );
}

function isLiteralFrameTagSelector(target: string): boolean {
  const lower = target.toLowerCase();
  return lower === "iframe" || lower === "frame";
}

function frameEntryToResolved(entry: FrameListEntry): ResolvedFrameTarget {
  return {
    frameId: entry.frameId,
    name: entry.name,
    url: entry.url,
    origin: entry.origin,
  };
}

function validateDescribedIframeNode(
  described?: { node?: DescribedDomNode },
): IframeNodeValidationResult {
  const nodeName = String(described?.node?.nodeName ?? "").toLowerCase();
  if (nodeName && nodeName !== "iframe" && nodeName !== "frame") {
    return { kind: "non-iframe", tagName: nodeName };
  }
  const frameId = described?.node?.frameId;
  if (!frameId) {
    return { kind: "missing-frame-id" };
  }
  const attrs = extractAttributes(described?.node?.attributes);
  return {
    kind: "iframe",
    frame: {
      frameId,
      name: attrs.name ?? "",
      url: attrs.src ?? "",
    },
  };
}

async function queryIframeViaDomSession(
  runCommand: DomCommandRunner,
  selector: string,
): Promise<IframeNodeValidationResult | null> {
  const doc = await runCommand<{ root?: { nodeId?: number } }>("DOM.getDocument", {});
  if (!doc?.root?.nodeId) return null;
  const match = await runCommand<{ nodeId?: number }>("DOM.querySelector", {
    nodeId: doc.root.nodeId,
    selector,
  });
  if (!match?.nodeId) return null;
  const described = await runCommand<{ node?: DescribedDomNode }>("DOM.describeNode", {
    nodeId: match.nodeId,
  });
  return validateDescribedIframeNode(described);
}

async function queryIframeViaExecutionContext(
  cdp: CdpConnection,
  targetId: string,
  contextId: number,
  selector: string,
  safeIife: boolean,
): Promise<IframeNodeValidationResult | null> {
  const queryExpr = `document.querySelector(${JSON.stringify(selector)})`;
  const expression = safeIife
    ? `(() => { try { return ${queryExpr}; } catch { return null; } })()`
    : queryExpr;
  const evaluated = await cdp.sessionCommand<{
    result?: { objectId?: string; subtype?: string };
    exceptionDetails?: unknown;
  }>(targetId, "Runtime.evaluate", {
    expression,
    contextId,
    returnByValue: false,
  });
  const objectId =
    evaluated?.result?.subtype === "null" ? undefined : evaluated?.result?.objectId;
  if (!objectId) return null;
  const described = await cdp.sessionCommand<{ node?: DescribedDomNode }>(
    targetId,
    "DOM.describeNode",
    { objectId },
  );
  return validateDescribedIframeNode(described);
}

/**
 * Resolve a `frame <target>` argument into a `frameId` and metadata.
 *
 * Supports:
 *   1. Element ref (`@3` or a key present in `tab.refs`)
 *   2. CSS selector (in active/main frame, then nested same-origin & OOPIF frames)
 *   3. Frame `name` (exact match in the full frame tree)
 *   4. Frame URL (exact match, exact frameId, or URL substring match)
 */
export async function resolveFrameTarget(
  cdp: CdpConnection,
  targetId: string,
  tab: TabState,
  rawTarget: string,
  parseRefFn: (cdp: CdpConnection, targetId: string, tab: TabState, ref: string) => Promise<number>,
): Promise<ResolvedFrameTarget> {
  const target = rawTarget.trim();

  // 1. Element ref (e.g. "@3" or a ref key currently in tab.refs)
  const cleanRef = target.startsWith("@") ? target.slice(1) : target;
  const isExplicitRef = target.startsWith("@") && /^\d+$/.test(cleanRef);
  if (isExplicitRef || tab.refs[cleanRef]) {
    const refInfo = tab.refs[cleanRef];
    const refFrameId = refInfo?.frameId;
    const refSession =
      refFrameId && typeof cdp.resolveFrameSession === "function"
        ? cdp.resolveFrameSession(targetId, refFrameId)
        : null;
    const refSessionId = refSession?.isOopif ? refSession.sessionId : undefined;

    const backendNodeId = await parseRefFn(cdp, targetId, tab, cleanRef);
    const described = await sendOnFrameSession<{ node?: DescribedDomNode }>(
      cdp,
      targetId,
      refSessionId,
      "DOM.describeNode",
      { backendNodeId },
    );

    const validation = validateDescribedIframeNode(described);
    if (validation.kind === "non-iframe") {
      throw new Error(`Element is not an iframe: ${validation.tagName}`);
    }
    if (validation.kind === "missing-frame-id") {
      throw new Error(`Cannot get iframe frameId: ${rawTarget}`);
    }
    return enrichFrameResult(cdp, targetId, tab, validation.frame);
  }

  let nonIframeTag: string | undefined;
  const skipCssProbes = isLikelyNonCssTarget(target);

  if (!skipCssProbes) {
    // 2a-0. If a frame is currently active, check CSS selector inside the active frame first
    // so nested `frame <selector>` resolves relative to the active iframe.
    if (tab.activeFrameId) {
      try {
        const activeTarget = await resolveActiveFrameTarget(cdp, targetId, tab);
        if (activeTarget.active) {
          let result: IframeNodeValidationResult | null = null;
          if (activeTarget.isOopif && activeTarget.sessionId) {
            const activeSessionId = activeTarget.sessionId;
            result = await queryIframeViaDomSession(
              (method, params) => sendOnFrameSession(cdp, targetId, activeSessionId, method, params),
              target,
            );
          } else if (activeTarget.contextId !== undefined) {
            result = await queryIframeViaExecutionContext(
              cdp,
              targetId,
              activeTarget.contextId,
              target,
              false,
            );
          }
          if (result?.kind === "non-iframe") {
            nonIframeTag = result.tagName;
          } else if (result?.kind === "iframe") {
            return enrichFrameResult(cdp, targetId, tab, result.frame);
          }
        }
      } catch {
        // Fall through to top-level / frame-tree search if active frame query fails.
      }
    }

    // 2a. Fast path: CSS selector in the top-level document (preserves existing behavior & mocks).
    try {
      const result = await queryIframeViaDomSession(
        (method, params) => cdp.pageCommand(targetId, method, params),
        target,
      );
      if (result?.kind === "non-iframe") {
        nonIframeTag = result.tagName;
      } else if (result?.kind === "iframe") {
        return enrichFrameResult(cdp, targetId, tab, result.frame);
      } else if (result?.kind === "missing-frame-id") {
        throw new Error(`Cannot get iframe frameId: ${rawTarget}`);
      }
    } catch (err) {
      // Re-throw explicit iframe-missing-frameId errors; swallow CSS syntax / query errors
      // so frame names and URLs fall through to frame-tree matching below.
      if (err instanceof Error && err.message.startsWith("Cannot get iframe frameId:")) {
        throw err;
      }
    }
  }

  // 2b. Collect full frame tree for in-memory fast-path and nested CSS selector search.
  const frames = await collectFrameTree(cdp, targetId, tab);
  const childFrames = frames.filter((f) => !f.isMain);

  // 3. In-memory fast-path: exact frame name (guarded against literal tag selectors),
  // exact URL, and exact frameId before probing child frame DOMs over CDP.
  const isLiteralTag = isLiteralFrameTagSelector(target);
  if (!isLiteralTag) {
    const byName = childFrames.find((f) => f.name && f.name === target);
    if (byName) return frameEntryToResolved(byName);
  }

  const byExactUrl = childFrames.find((f) => f.url && f.url === target);
  if (byExactUrl) return frameEntryToResolved(byExactUrl);

  const byFrameId = childFrames.find((f) => f.frameId === target);
  if (byFrameId) return frameEntryToResolved(byFrameId);

  // 4. Search nested frames by CSS selector (same-origin frames via contextId, OOPIFs via child session).
  if (!skipCssProbes && !nonIframeTag) {
    for (const frame of childFrames) {
      try {
        let result: IframeNodeValidationResult | null = null;
        if (frame.sessionId) {
          const childSessionId = frame.sessionId;
          result = await queryIframeViaDomSession(
            (method, params) => sendOnFrameSession(cdp, targetId, childSessionId, method, params),
            target,
          );
        } else {
          const ctxId = cdp.getFrameExecutionContextId(targetId, frame.frameId);
          if (ctxId === undefined) continue;
          result = await queryIframeViaExecutionContext(cdp, targetId, ctxId, target, true);
        }
        if (result?.kind === "non-iframe") {
          nonIframeTag = result.tagName;
          continue;
        }
        if (result?.kind === "iframe") {
          return enrichFrameResult(cdp, targetId, tab, result.frame, frames);
        }
      } catch {
        // Ignore per-frame selector query errors and keep searching.
      }
    }
  }

  // 5. Fallback in-memory matches: literal tag name fallback and URL substring match.
  if (isLiteralTag) {
    const byName = childFrames.find((f) => f.name && f.name === target);
    if (byName) return frameEntryToResolved(byName);
  }

  const byUrlSubstring = childFrames.find((f) => f.url && f.url.includes(target));
  if (byUrlSubstring) return frameEntryToResolved(byUrlSubstring);

  if (nonIframeTag) {
    throw new Error(`Element is not an iframe: ${nonIframeTag}`);
  }
  throw new Error(`iframe not found: ${rawTarget}`);
}

async function enrichFrameResult(
  cdp: CdpConnection,
  targetId: string,
  tab: TabState,
  base: ResolvedFrameTarget,
  existingFrames?: FrameListEntry[],
): Promise<ResolvedFrameTarget> {
  const frames = existingFrames ?? (await collectFrameTree(cdp, targetId, tab).catch(() => []));
  const match = frames.find((f) => f.frameId === base.frameId);
  if (!match) return base;
  return {
    frameId: base.frameId,
    name: base.name || match.name,
    url: match.url || base.url,
    origin: match.origin,
  };
}
