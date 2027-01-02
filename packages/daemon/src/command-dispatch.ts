/**
 * Command dispatch — handles all browser commands via CDP.
 *
 * Ported from cli/cdp-client.ts dispatchRequest, adapted to use
 * CdpConnection + TabStateManager for per-tab state and seq tracking.
 */

import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { access, copyFile, mkdir, readFile, realpath, rename, rmdir, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import {
  COMMAND_TIMEOUT,
  MAX_REGEX_PATTERN_LENGTH,
  MAX_TIMEOUT_MS,
  MODIFIER_BITS,
  formatEvalTimeoutMessage,
  formatModifierTypoError,
  hasUnsafeRegex,
  isLiteralRegexPattern,
  parseKeyCombo,
  validateSafeRegexPattern,
  type ActionType,
  type ModifierName,
  type MouseButton,
  type Request,
  type Response,
  type ResponseData,
  type RefInfo,
  type RootChainStep,
  type SnapshotData,
  type TraceEntry,
  type TraceStatus,
  type VaultOptions,
  deleteVaultProfileAsync,
  extractReadableMarkdown,
  fetchReadableUrl,
  getVaultProfileAsync,
  listVaultProfilesAsync,
  normalizeNavigationUrl,
  postProcessReadContent,
  saveVaultProfileAsync,
  validateSessionName,
} from "@bb-browser/shared";
import { CdpConnection } from "./cdp-connection.js";
import { buildFrameViewportOffsetScript, buildRootChainResolveScript } from "./root-chain.js";
import { createAttachedBlankTarget } from "./target-creation.js";
import type { TabState } from "./tab-state.js";
import {
  collectFrameTree,
  computeFrameViewportOffset,
  evaluateOnFrame,
  resolveActiveFrameTarget,
  resolveFrameTarget,
  sendOnFrameSession,
  type ActiveFrameTarget,
} from "./frame-routing.js";
import {
  countMatches,
  findMatches,
  hasExplicitLocatorPrefix,
  locatorCacheKey,
  parseLocatorInput,
  rememberLocatorWarning,
  resolveElement,
  setLocatorRef,
  takeLocatorWarning,
} from "./locator-resolver.js";
import {
  findSite,
  getAllSites,
  executeSiteAdapter,
  matchSiteSearch,
} from "./site-adapter.js";
import {
  createRoute,
  normalizeResourceType,
  removeRoute,
  syncFetchInterception,
  upsertRoute,
  withRouteLock,
} from "./network-routes.js";
import {
  defaultArtifactDir,
  exportTraceBundle,
  resolveSafeArtifactPath,
  spillTraceAsset,
} from "./trace-export.js";
import {
  areSnapshotsEquivalent,
  computeSnapshotDiff,
  MAX_CACHED_SNAPSHOT_CHARS,
  normalizeSnapshotOptions,
} from "./snapshot-diff.js";
import {
  diffPngBuffers,
  isPngBuffer,
  MAX_DIFF_BASELINE_BYTES,
  normalizeScreenshotOptions,
  validateDiffThreshold,
} from "./screenshot-diff.js";
import {
  assertDomainAllowed,
  assertHubCommandAllowed,
  assertNavigableUrl,
  assertRemoteUrlPublic,
  isPathInside,
  resolveWithExistingAncestorAsync,
  resolveWithinRootAsync,
  wrapWithContentBoundary,
  type AddressResolver,
  type InvokeSource,
} from "./security.js";
import {
  buildStateSnapshot,
  cookieDomainMatchesHost,
  cookieMatchesScope,
  getStateSnapshotDir,
  isCookieDomainAllowed,
  isMissingStorageAreaError,
  normalizeCookieExpires,
  readStateSnapshotFile,
  resolveCookieScope,
  resolveStateSnapshotPath,
  resolveStorageTarget,
  validateCookieWrite,
  validateStorageKey,
  validateStorageValue,
  writeStateSnapshot,
} from "./browser-state.js";
import {
  COOKIE_BATCH_SIZE,
  DEFAULT_CDP_CONCURRENCY,
  clearDomStorage,
  deleteSingleCookie,
  enableDomStorage,
  getDomStorageItems,
  removeDomStorageItem,
  runWithBoundedConcurrency,
  setCookiesBatch,
  setDomStorageItem,
  setSingleCookie,
  toDomStorageId,
} from "./cdp-browser-state.js";
import { detectChallengeWarning } from "./challenge-detection.js";
import {
  DEFAULT_MOBILE_VIEWPORT,
  DEVICE_PRESET_NAMES,
  buildEmulatedMediaParams,
  resetEmulationState,
  resolveDevicePreset,
  validateColorScheme,
  validateMediaType,
  validatePositiveInteger,
  validatePositiveScale,
  validateReducedMotion,
  type TabEmulationState,
} from "./emulation.js";
import {
  armInputProbe,
  captureWindowBounds,
  ensureSoftFocus,
  needsHardActivation,
  readDocumentVisibility,
  readInputProbe,
  replayWithFocusEmulation,
  restoreWindowBounds,
  scrollByOffset,
  type ObservedVisibility,
  withTargetInputLock,
} from "./input-focus.js";

// ---------------------------------------------------------------------------
// Network interception plumbing
// ---------------------------------------------------------------------------

/**
 * CDP sender bound to one tab. Rule mutation and the Fetch sync always happen
 * under the same per-tab lock (see `withRouteLock`), otherwise a concurrent
 * `route` / `unroute` could leave the domain enabled with no rules.
 */
function tabSender(cdp: CdpConnection, tab: TabState, sessionId?: string) {
  if (sessionId && typeof cdp.sendToSession === "function") {
    return (method: string, params: Record<string, unknown>) =>
      cdp.sendToSession(sessionId, method, params);
  }
  return (method: string, params: Record<string, unknown>) =>
    cdp.sessionCommand(tab.targetId, method, params);
}

async function syncTabRoutes(
  cdp: CdpConnection,
  tab: TabState,
  sessionId: string | undefined,
  allowedDomains?: readonly string[],
): Promise<{ error?: string }> {
  if (typeof cdp.syncTabFetchInterception === "function") {
    return cdp.syncTabFetchInterception(tab.targetId, {
      sessionId,
      allowedDomains,
      locked: true,
    });
  }
  return syncFetchInterception(tabSender(cdp, tab, sessionId), tab, allowedDomains, {
    browserFetchActive: Boolean(cdp.browserFetchEnabled),
    blockPrivateNetwork: Boolean(cdp.blockPrivateNetwork),
  });
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface DispatchOptions {
  /** Origin of the request: local CLI (trusted) or Hub provider stream. */
  source?: InvokeSource;
  /** Optional DNS resolver override for remote host checks (tests). */
  resolveAddresses?: AddressResolver;
  /** Optional domain allowlist enforced on navigation and sub-resource requests. */
  allowedDomains?: readonly string[];
  /** Per-process CSPRNG nonce for wrapping untrusted page output (`--content-boundaries`). */
  contentBoundaryNonce?: string;
  /** Optional vault directory/env override (primarily for tests). */
  vaultOptions?: VaultOptions;
}

interface RawDomTextNode {
  type: "TEXT_NODE";
  text: string;
  isVisible?: boolean;
}

interface RawDomElementNode {
  tagName: string;
  xpath?: string | null;
  /**
   * Root chain, outermost boundary first, each segment complete within its own
   * root. Only emitted by buildDomTree for nodes behind a shadow or frame
   * boundary, where `xpath` is a path missing its head segment(s). Built in the
   * page from `getRootNode()` — the daemon cannot reconstruct it from this map.
   */
  rootChain?: RootChainStep[];
  attributes?: Record<string, string>;
  /**
   * Current DOM `value` property for input/textarea, captured by
   * buildDomTree. The `value` attribute is only the default value and is
   * stale for React-controlled fields; this is the live typed value.
   */
  liveValue?: string;
  children?: string[];
  isVisible?: boolean;
  isInteractive?: boolean;
  isTopElement?: boolean;
  isInViewport?: boolean;
  highlightIndex?: number;
  shadowRoot?: boolean;
}

/**
 * The exact set of HTML attributes read by `convertBuildDomTreeResult` and its
 * helpers (`isSensitiveControl`, `resolveControlValue`, `getRole`, `getName`).
 * Keep in sync with `CONSUMED_ATTRIBUTES` in `packages/shared/buildDomTree.js`.
 */
export const CONSUMED_DOM_ATTRIBUTES = [
  "role",
  "type",
  "data-1p-ignore",
  "name",
  "id",
  "aria-label",
  "placeholder",
  "autocomplete",
  "value",
  "title",
  "alt",
] as const;

type RawDomTreeNode = RawDomTextNode | RawDomElementNode;

interface BuildDomTreeResult {
  /** Unscoped tree root, or the first scoped root; null/absent when nothing matched. */
  rootId?: string | null;
  /**
   * Roots of the subtrees built for a scoped snapshot (`snap -s`), in page order.
   * Only the page can know them: scoping is done there with `querySelectorAll`.
   */
  rootIds?: string[];
  /** How many elements the scoped CSS selector matched, before visibility filters. */
  matched?: number;
  map: Record<string, RawDomTreeNode>;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function buildRequestError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

/**
 * Extended response data with daemon-specific fields.
 * Relaxes frameInfo.frameId to accept string (CDP uses string frame IDs).
 */
type ExtResponseData = Omit<ResponseData, "tabs" | "frameInfo"> & {
  tabs?: Array<Record<string, unknown>>;
  frameInfo?: {
    selector?: string;
    name?: string;
    url?: string;
    frameId?: string | number;
  };
};

export type ActionabilityErrorCode =
  | "hidden"
  | "disabled"
  | "read_only"
  | "not_editable"
  | "covered"
  | "outside_viewport"
  | "pointer_events_none";

class ActionabilityError extends Error {
  readonly code: ActionabilityErrorCode;

  constructor(code: ActionabilityErrorCode, message: string) {
    super(message);
    this.name = "ActionabilityError";
    this.code = code;
  }
}

function ok(data?: ExtResponseData): Response {
  return { result: data as ResponseData };
}

function fail(error: unknown, code?: string): Response {
  const err = buildRequestError(error);
  const resolvedCode = code ?? (error instanceof ActionabilityError ? error.code : undefined);
  return {
    error: {
      message: err.message,
      ...(resolvedCode ? { code: resolvedCode } : {}),
    },
  };
}

/**
 * Commands that remain safe to execute while a JavaScript dialog is open and
 * blocking the tab's renderer thread.
 */
const NON_BLOCKING_DIALOG_METHODS = new Set<ActionType>([
  "dialog",
  "tab_list",
  "tab_new",
  "tab_select",
  "close",
  "network",
  "console",
  "errors",
  "trace",
  "site_list",
  "site_info",
  "site_search",
]);

function buildPendingDialogError(tab: TabState): Response {
  const pending = tab.pendingDialog!;
  const tabFlag = `--tab ${tab.shortId}`;
  return {
    error: {
      message: `Tab ${tab.shortId} is blocked by an open ${pending.type} dialog: "${pending.message}"`,
      hint: `Handle the open ${pending.type} dialog before running renderer-blocking commands.`,
      action: `bb-browser dialog accept ${tabFlag}  # or: bb-browser dialog dismiss ${tabFlag}`,
    },
  };
}

function attachAutoDialogWarning(tab: TabState, response: Response, skip = false): Response {
  if (skip || response.error || !response.result) return response;
  const warning = tab.consumeAutoHandledDialogWarning();
  if (!warning) return response;
  const existing = response.result.warning;
  return {
    ...response,
    result: {
      ...response.result,
      warning: existing ? `${warning}\n${existing}` : warning,
    },
  };
}

async function resolveSelectorInContext(
  cdp: CdpConnection,
  targetId: string,
  contextId: number,
  selector: string,
  index = 0,
): Promise<{ objectId: string; matchCount: number }> {
  const count = await cdp.evaluate<number>(
    targetId,
    `document.querySelectorAll(${JSON.stringify(selector)}).length`,
    true,
    contextId,
  );
  const matchCount = Number(count) || 0;
  if (matchCount === 0) {
    throw new Error(`Element not found for selector: ${selector}`);
  }
  if (index >= matchCount) {
    throw new Error(
      `--nth ${index} is out of range: selector "${selector}" matched ` +
        `${matchCount} element(s) (valid: 0-${matchCount - 1})`,
    );
  }
  const evaluated = await cdp.sessionCommand<{
    result?: { objectId?: string; subtype?: string };
    exceptionDetails?: { text?: string; exception?: { description?: string } };
  }>(targetId, "Runtime.evaluate", {
    expression: `document.querySelectorAll(${JSON.stringify(selector)})[${index}] ?? null`,
    returnByValue: false,
    contextId,
  });
  if (evaluated.exceptionDetails) {
    throw new Error(
      evaluated.exceptionDetails.exception?.description ||
        evaluated.exceptionDetails.text ||
        `Failed to query selector: ${selector}`,
    );
  }
  const objectId = evaluated.result?.objectId;
  if (!objectId || evaluated.result?.subtype === "null") {
    throw new Error(`Element not found for selector: ${selector}`);
  }
  return { objectId, matchCount };
}

async function resolveRefOrSelector(
  cdp: CdpConnection,
  targetId: string,
  tab: TabState,
  rawRef?: string,
  rawSelector?: string,
  frameTarget?: ActiveFrameTarget,
): Promise<number> {
  let selector = rawSelector;
  if (rawRef) {
    const cleanRef = rawRef.startsWith("@") ? rawRef.slice(1) : rawRef;
    if (tab.refs[cleanRef] || /^\d+$/.test(cleanRef)) {
      return parseRef(cdp, targetId, tab, cleanRef);
    }
    if (!selector) {
      selector = rawRef;
    }
  }
  if (!selector) {
    throw new Error("Missing ref or selector parameter");
  }
  const activeTarget = frameTarget ?? (await resolveActiveFrameTarget(cdp, targetId, tab));
  if (activeTarget.active && !activeTarget.isOopif && activeTarget.contextId !== undefined) {
    const { objectId } = await resolveSelectorInContext(
      cdp,
      targetId,
      activeTarget.contextId,
      selector,
      0,
    );
    const described = await cdp.sessionCommand<{
      node?: { backendNodeId?: number };
    }>(targetId, "DOM.describeNode", { objectId });
    if (!described?.node?.backendNodeId) {
      throw new Error(`Element not found for selector: ${selector}`);
    }
    return described.node.backendNodeId;
  }

  const sessionId = activeTarget.isOopif ? activeTarget.sessionId : undefined;
  const send = sessionId
    ? <T>(method: string, params: Record<string, unknown>) =>
        sendOnFrameSession<T>(cdp, targetId, sessionId, method, params)
    : <T>(method: string, params: Record<string, unknown>) =>
        cdp.pageCommand<T>(targetId, method, params);

  const document = await send<{ root: { nodeId: number } }>("DOM.getDocument", {});
  const { nodeIds } = await send<{ nodeIds: number[] }>("DOM.querySelectorAll", {
    nodeId: document.root.nodeId,
    selector,
  });
  const matches = Array.isArray(nodeIds) ? nodeIds : [];
  if (matches.length === 0) {
    throw new Error(`Element not found for selector: ${selector}`);
  }
  const described = await send<{
    node: { backendNodeId?: number };
  }>("DOM.describeNode", { nodeId: matches[0] });
  if (!described?.node?.backendNodeId) {
    throw new Error(`Element not found for selector: ${selector}`);
  }
  return described.node.backendNodeId;
}

/** Coerce a snapshot-ref string to a finite number, or undefined for locators. */
function numericRef(ref: string | undefined): number | undefined {
  if (ref === undefined) return undefined;
  const n = Number(ref);
  return Number.isFinite(n) ? n : undefined;
}

/**
 * Normalize an element target for interaction commands (#298).
 *
 * Numeric / `@N` snapshot refs are left untouched so the legacy parseRef
 * path (and its exact "Unknown ref" error) is preserved. Direct CSS and
 * structured locators (`css=`, `text=`, `role=`, `label=`, `testid=`) are
 * resolved in the active frame, registered as a transient `tab.refs` entry,
 * and `request.ref` is rewritten to that key. The resolved selector/locator
 * are recorded on the request for trace metadata.
 */
async function normalizeElementTarget(
  cdp: CdpConnection,
  targetId: string,
  tab: TabState,
  request: Request,
  field: "ref" | "targetRef" = "ref",
): Promise<void> {
  const current = request[field];

  // Already resolved by `find <locator> <action>` delegation (or a previous
  // normalize pass): the canonical `loc:` cache key is registered in tab.refs.
  // Do not re-parse it as CSS.
  if (
    typeof current === "string" &&
    current.startsWith("loc:") &&
    tab.refs[current]
  ) {
    return;
  }

  const isPrimary = field === "ref";
  const explicitLocator = isPrimary ? request.locator?.trim() : undefined;
  const explicitSelector = isPrimary ? request.selector?.trim() : undefined;

  // Precedence: structured `locator` > explicit `selector` > positional ref.
  const raw = explicitLocator || explicitSelector || current;
  if (!raw) return;

  const parsed = parseLocatorInput(raw, {
    exact: isPrimary ? request.findExact : undefined,
    name: isPrimary ? request.findName : undefined,
  });

  // Bare snapshot ref (@N / N): preserve the legacy parseRef path and its
  // exact "Unknown ref" error.
  if (parsed.kind === "ref") return;

  // Plain CSS (bare selector or explicit `css=`): use the mature frame-aware
  // selector resolution so OOPIF / same-origin context handling, error
  // messages and the existing get/scroll/upload behaviour stay unchanged.
  if (parsed.kind === "css") {
    // The legacy selector path selects only the first match; an explicit
    // --nth > 0 needs the unified matcher's index selection.
    if (isPrimary && typeof request.nth === "number" && request.nth > 0) {
      const nthResolved = await resolveElement(cdp, targetId, tab, {
        ref: raw,
        nth: request.nth,
      });
      if (!nthResolved.isRef) {
        request[field] = nthResolved.key;
        request.selector = nthResolved.selector;
        request.locator = nthResolved.locator;
        if (nthResolved.warning) {
          rememberLocatorWarning(request, nthResolved.warning);
        }
      }
      return;
    }

    const frameTarget = await resolveActiveFrameTarget(cdp, targetId, tab);
    const backendNodeId = await resolveRefOrSelector(
      cdp,
      targetId,
      tab,
      undefined,
      parsed.value,
      frameTarget,
    );
    const key = locatorCacheKey(parsed, 0);
    const existing = tab.refs[key];
    setLocatorRef(
      tab.refs,
      key,
      existing
        ? {
            ...existing,
            backendDOMNodeId: backendNodeId,
            frameId: frameTarget.frameId ?? existing.frameId,
          }
        : {
            backendDOMNodeId: backendNodeId,
            role: "",
            frameId: frameTarget.frameId ?? undefined,
            rootChain: [],
          },
    );
    request[field] = key;
    if (isPrimary) {
      request.selector = parsed.value;
      request.locator = `css=${parsed.value}`;
    }
    return;
  }

  // Structured locators (text/role/label/testid): unified page matcher.
  const resolved = await resolveElement(cdp, targetId, tab, {
    locator: explicitLocator,
    selector: explicitSelector,
    ref: current,
    nth: isPrimary ? request.nth : undefined,
    exact: isPrimary ? request.findExact : undefined,
    name: isPrimary ? request.findName : undefined,
  });

  if (resolved.isRef) return;

  request[field] = resolved.key;
  if (isPrimary) {
    request.selector = resolved.selector;
    request.locator = resolved.locator;
  }
  if (resolved.warning) rememberLocatorWarning(request, resolved.warning);
}

/**
 * Attach a bot-challenge warning to observation results (#192). Detection is
 * best-effort and never turns a successful command into a failure.
 */
async function withChallengeWarning(
  cdp: CdpConnection,
  targetId: string,
  data: ExtResponseData,
): Promise<ExtResponseData> {
  const tab = cdp.tabManager?.getTab(targetId);
  if (tab) {
    const cached = tab.getCachedChallengeWarning();
    if (cached.hit) {
      return cached.warning ? { ...data, warning: cached.warning } : data;
    }
  }
  const warning = await detectChallengeWarning(cdp, targetId, tab);
  return warning ? { ...data, warning } : data;
}

/**
 * Render a malformed request value for a validation error message.
 * Numbers use String() so NaN / Infinity stay distinguishable (JSON.stringify
 * turns both into "null").
 */
function describeInvalidValue(value: unknown): string {
  if (typeof value === "number") return String(value);
  if (value === undefined) return "undefined";
  if (typeof value === "bigint") return value.toString();
  try {
    const json = JSON.stringify(value);
    return json === undefined ? String(value) : json;
  } catch {
    return String(value);
  }
}

// ---------------------------------------------------------------------------
// Image download helpers (#107)
// ---------------------------------------------------------------------------

/** Hard ceiling for a single downloaded image (base64 travels over CDP/HTTP). */
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

/** loadNetworkResource reports a generic MIME; infer from the URL when possible. */
function imageMimeType(url: string, reported?: string): string {
  if (reported && reported !== "application/octet-stream") return reported;
  const ext = new URL(url).pathname.toLowerCase().split(".").pop() ?? "";
  const byExt: Record<string, string> = {
    png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif",
    webp: "image/webp", bmp: "image/bmp", ico: "image/x-icon", svg: "image/svg+xml",
  };
  return byExt[ext] ?? "application/octet-stream";
}

/**
 * Fetch image bytes from the browser context.
 *
 * Primary path: CDP `Network.loadNetworkResource` — uses the browser's cookie
 * jar and is not subject to page CORS, so logged-in product images work.
 * Fallback: in-page `fetch` (same-origin only; cross-origin fails with a
 * readable error instead of silently writing an empty file).
 */
async function fetchImageBytes(
  cdp: CdpConnection,
  targetId: string,
  url: string,
): Promise<{ data: Buffer; mimeType: string }> {
  try {
    // loadNetworkResource requires an explicit frameId on frame targets; without
    // it Chrome replies "Parameter frameId must be provided" and this path is
    // never taken (the old implementation silently always fell back to fetch).
    const tree = await cdp.sessionCommand<{ frameTree: { frame: { id: string } } }>(
      targetId,
      "Page.getFrameTree",
      {},
    );
    const frameId = tree.frameTree?.frame?.id;
    if (frameId) {
      const loaded = await cdp.sessionCommand<{
        resource: {
          stream?: string;
          success: boolean;
          httpStatusCode?: number;
          mimeType?: string;
        };
      }>(targetId, "Network.loadNetworkResource", {
        frameId,
        url,
        options: { disableCache: false, includeCredentials: true },
      });
      // success/statusCode live on `resource`, not on the top-level response.
      const resource = loaded.resource;
      if (resource?.success && resource.stream) {
        const status = resource.httpStatusCode ?? 200;
        if (status < 200 || status >= 300) throw new Error(`HTTP ${status}`);
        const handle = resource.stream;
        const chunks: Buffer[] = [];
        let total = 0;
        try {
          for (;;) {
            const chunk = await cdp.sessionCommand<{ data: string; eof: boolean }>(
              targetId,
              "IO.read",
              { handle, size: 1024 * 1024 },
            );
            // Each chunk is an INDEPENDENT base64 string. Concatenating the
            // strings corrupts anything past the first 1MB (mid-stream '=').
            const bytes = Buffer.from(chunk.data, "base64");
            total += bytes.length;
            if (total > MAX_IMAGE_BYTES) {
              throw new Error(`Image too large: ${total} bytes (limit ${MAX_IMAGE_BYTES})`);
            }
            chunks.push(bytes);
            if (chunk.eof) break;
          }
        } finally {
          await cdp.sessionCommand(targetId, "IO.close", { handle }).catch(() => {});
        }
        return {
          data: Buffer.concat(chunks, total),
          mimeType: imageMimeType(url, resource.mimeType),
        };
      }
    }
  } catch (error) {
    // Real failures (HTTP error / oversize) must not be masked by the
    // CORS-limited fallback; only protocol/unavailability errors fall through.
    if (error instanceof Error && /^(Image too large|HTTP \d)/.test(error.message)) throw error;
  }

  const expression = `(async () => {
    const response = await fetch(${JSON.stringify(url)});
    if (!response.ok) throw new Error('HTTP ' + response.status);
    const bytes = new Uint8Array(await response.arrayBuffer());
    let binary = '';
    for (let i = 0; i < bytes.length; i += 8192) {
      binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
    }
    return { data: btoa(binary), mimeType: response.headers.get('content-type') || 'application/octet-stream' };
  })()`;
  const evaluated = await cdp.sessionCommand<{
    result: { value?: { data: string; mimeType: string } };
    exceptionDetails?: { text?: string; exception?: { description?: string } };
  }>(targetId, "Runtime.evaluate", {
    expression,
    awaitPromise: true,
    returnByValue: true,
  });
  if (evaluated.exceptionDetails) {
    const detail = evaluated.exceptionDetails.exception?.description || evaluated.exceptionDetails.text;
    throw new Error(`fetch failed: ${detail || "unknown error"}`);
  }
  if (!evaluated.result?.value?.data) throw new Error("empty image body");
  const data = Buffer.from(evaluated.result.value.data, "base64");
  if (data.length > MAX_IMAGE_BYTES) {
    throw new Error(`Image too large: ${data.length} bytes (limit ${MAX_IMAGE_BYTES})`);
  }
  return { data, mimeType: imageMimeType(url, evaluated.result.value.mimeType) };
}

/** Read `currentSrc` / `src` out of the element behind an interactive ref, or null if absent. */
async function tryResolveImageRef(
  cdp: CdpConnection,
  targetId: string,
  tab: TabState,
  ref: string,
): Promise<string | null> {
  const cleanRef = ref.startsWith("@") ? ref.slice(1) : ref;
  const backendNodeId = await parseRef(cdp, targetId, tab, cleanRef);
  const refFrameId = tab.refs[cleanRef]?.frameId ?? tab.activeFrameId;
  const frameTarget = refFrameId
    ? await resolveActiveFrameTarget(cdp, targetId, tab, refFrameId)
    : null;
  const frameSessionId = frameTarget?.isOopif ? frameTarget.sessionId : undefined;
  const resolved = await sendOnFrameSession<{ object?: { objectId?: string } }>(
    cdp,
    targetId,
    frameSessionId,
    "DOM.resolveNode",
    { backendNodeId },
  );
  if (!resolved?.object?.objectId) throw new Error("Cannot resolve element to a DOM object");
  const evaluated = await sendOnFrameSession<{ result: { value?: string } }>(
    cdp,
    targetId,
    frameSessionId,
    "Runtime.callFunctionOn",
    {
      objectId: resolved.object.objectId,
      functionDeclaration: "function() { return this.currentSrc || this.src || ''; }",
      returnByValue: true,
    },
  );
  return evaluated.result?.value || null;
}

/** Validate a download output path and enforce Hub root + BB_BROWSER_HOME guards. */
async function assertDownloadOutputPath(
  rawPath: unknown,
  source: InvokeSource = "cli",
): Promise<string> {
  if (typeof rawPath !== "string" || rawPath.trim().length === 0) {
    throw new Error(
      `Invalid path: expected a non-empty string, got ${describeInvalidValue(rawPath)}`,
    );
  }
  return resolveSafeArtifactPath(rawPath, "downloads", "download.bin", source);
}

/**
 * Re-verify containment after `mkdir` so a symlink swap between initial
 * validation and write/rename cannot escape into `BB_BROWSER_HOME` or outside
 * the Hub downloads directory.
 */
async function assertPostMkdirDownloadContainment(
  resolvedParent: string,
  destPath: string,
  source: InvokeSource,
): Promise<void> {
  const browserHome = process.env.BB_BROWSER_HOME || path.join(os.homedir(), ".bb-browser");
  const currentCanonicalHome = await resolveWithExistingAncestorAsync(browserHome);
  const resolvedDest = path.join(resolvedParent, path.basename(destPath));
  if (
    isPathInside(currentCanonicalHome, resolvedParent) ||
    isPathInside(currentCanonicalHome, resolvedDest)
  ) {
    throw new Error(`Refusing to write inside daemon home: ${destPath}`);
  }
  if (source === "hub") {
    const canonicalDownloadsRoot = await resolveWithExistingAncestorAsync(
      defaultArtifactDir("downloads"),
    );
    if (
      !isPathInside(canonicalDownloadsRoot, resolvedParent) ||
      !isPathInside(canonicalDownloadsRoot, resolvedDest)
    ) {
      throw new Error(`Path escapes download root: ${destPath}`);
    }
  }
}

/**
 * Validate and canonicalize a file path for `upload`.
 *
 * - Remote Hub callers (`source === "hub"`) may only supply relative paths
 *   inside `PINIX_HOME/data/browser/uploads`.
 * - Both local CLI and Hub callers are blocked from reading files inside
 *   `BB_BROWSER_HOME` (including through symlinks).
 * - Resolves the final symlink target with `realpath` before handing the path
 *   to `DOM.setFileInputFiles`.
 */
async function resolveUploadFilePath(
  rawFile: string,
  source: InvokeSource,
): Promise<string> {
  if (rawFile.trim().length === 0) {
    throw new Error("Missing files parameter");
  }
  const uploadRoot = defaultArtifactDir("uploads");
  let candidate: string;
  if (source === "hub") {
    if (path.isAbsolute(rawFile)) {
      throw new Error(`Absolute upload paths are not allowed for remote callers: ${rawFile}`);
    }
    candidate = await resolveWithinRootAsync(uploadRoot, rawFile);
  } else {
    candidate = path.resolve(rawFile);
  }

  const browserHome = process.env.BB_BROWSER_HOME || path.join(os.homedir(), ".bb-browser");
  const canonicalHome = await resolveWithExistingAncestorAsync(browserHome);
  const canonicalCandidate = await resolveWithExistingAncestorAsync(candidate);
  if (isPathInside(canonicalHome, canonicalCandidate)) {
    throw new Error(`Refusing to read inside daemon home: ${candidate}`);
  }

  let realTarget: string;
  try {
    realTarget = await realpath(candidate);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      throw new Error(`File not found: ${candidate}`);
    }
    throw new Error(`Cannot access file: ${candidate}`);
  }

  if (isPathInside(canonicalHome, realTarget)) {
    throw new Error(`Refusing to read inside daemon home: ${candidate}`);
  }

  if (source === "hub") {
    const canonicalUploadRoot = await resolveWithExistingAncestorAsync(uploadRoot);
    if (!isPathInside(canonicalUploadRoot, realTarget)) {
      throw new Error(`Path escapes upload root via symlink: "${rawFile}"`);
    }
  }

  try {
    if ((await stat(realTarget)).isDirectory()) {
      throw new Error(`Path is a directory, not a file: ${realTarget}`);
    }
  } catch (err) {
    if (err instanceof Error && err.message.startsWith("Path is a directory")) {
      throw err;
    }
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      throw new Error(`File not found: ${candidate}`);
    }
    throw new Error(`Cannot access file: ${candidate}`);
  }

  return realTarget;
}

/**
 * Atomically move a staged download file to `destPath`, handling cross-device
 * `EXDEV` by copying to a temp sibling in the destination directory first.
 */
async function moveFileAtomic(
  srcPath: string,
  destPath: string,
  source: InvokeSource = "cli",
): Promise<number> {
  const parent = path.dirname(destPath);
  let createdDirectory = false;
  const tempPath = `${destPath}.tmp-${process.pid}-${Date.now()}-${randomBytes(6).toString("hex")}`;
  try {
    const createdDir = await mkdir(parent, { recursive: true });
    if (createdDir !== undefined) {
      createdDirectory = true;
    }
    const resolvedParent = await realpath(parent);
    await assertPostMkdirDownloadContainment(resolvedParent, destPath, source);
    try {
      await rename(srcPath, destPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EXDEV") {
        throw err;
      }
      await copyFile(srcPath, tempPath);
      await rename(tempPath, destPath);
      await unlink(srcPath).catch(() => {});
    }
    const info = await stat(destPath);
    return info.size;
  } catch (error) {
    await unlink(tempPath).catch(() => {});
    if (createdDirectory) {
      await rmdir(parent).catch(() => {});
    }
    throw error;
  }
}

const TRACE_STEP_CAPTURE_METHODS = new Set<ActionType>([
  "open",
  "goto",
  "click",
  "fill",
  "type",
  "press",
  "scroll",
  "select",
  "check",
  "uncheck",
]);

/**
 * Best-effort capture of per-action screenshot/snapshot assets into the active
 * trace session's temp spill directory when `--screenshots` or `--snapshots`
 * was enabled on `trace start`.
 */
async function maybeCaptureTraceStepAssets(
  cdp: CdpConnection,
  targetId: string,
  tab: TabState,
  seq: number,
): Promise<void> {
  const ownerSession = cdp.tabManager.getSessionForTarget(targetId);
  const session = cdp.tabManager.getTraceSession(ownerSession);
  if (!session || !session.active) return;
  if (!session.screenshots && !session.snapshots) return;
  if (!cdp.tabManager.isTraced(targetId)) return;

  const entry = session.timeline.find((e) => e.type === "action" && e.seq === seq);
  if (!entry || entry.type !== "action") return;

  if (session.screenshots) {
    try {
      const shot = await cdp.sessionCommand<{ data: string }>(
        targetId,
        "Page.captureScreenshot",
        { format: "png" },
      );
      if (shot?.data) {
        const relPath = await spillTraceAsset(
          session,
          "step",
          "png",
          Buffer.from(shot.data, "base64"),
        );
        if (relPath) entry.screenshot = relPath;
      }
    } catch {
      // Best-effort capture
    }
  }

  if (session.snapshots) {
    try {
      const snap = await buildSnapshot(cdp, targetId, tab, {
        method: "snap",
      });
      const relPath = await spillTraceAsset(session, "snapshot", "txt", snap.snapshot);
      if (relPath) entry.snapshot = relPath;
    } catch {
      // Best-effort capture
    }
  }
}

/** Resolved geometry, frame routing, and probe scope for one element ref. */
interface ResolvedRefPoint {
  refInfo?: RefInfo;
  backendNodeId: number;
  point: { x: number; y: number; topFrame: boolean; hitIsContent: boolean };
  frameTarget?: ActiveFrameTarget;
  probeScope: RootChainStep[];
  probeFrameTarget?: { sessionId?: string; contextId?: number };
}

/**
 * Soft-focus, resolve the ref's node and top-viewport point (including frame
 * offsets and OOPIF hit-test sync), and derive the page-side probe scope.
 * Shared by `click`/`dblclick`/`drag`.
 */
async function resolveRefPoint(
  cdp: CdpConnection,
  targetId: string,
  tab: TabState,
  ref: string,
  options: { checkActionability: boolean; force?: boolean },
): Promise<ResolvedRefPoint> {
  // The probe is armed after the point is resolved so a failure in
  // parseRef/getInteractablePoint cannot leave a listener behind.
  await ensureSoftFocus(cdp, targetId);
  const refInfo = tab.refs[ref];
  const refFrameId = refInfo?.frameId ?? tab.activeFrameId;
  const frameTarget = refFrameId
    ? await resolveActiveFrameTarget(cdp, targetId, tab, refFrameId)
    : undefined;
  const backendNodeId = await parseRef(cdp, targetId, tab, ref);
  // The whole chain, not just its frame segments: a frame can sit inside a
  // shadow root, and its path means nothing outside that root. Passing the
  // tail alone made `frameViewportOffset` look the frame up in the top
  // document and click inside a decoy frame with no error.
  const point = await getInteractablePoint(
    cdp,
    targetId,
    backendNodeId,
    refInfo?.rootChain ?? [],
    tab,
    frameTarget,
    { checkActionability: options.checkActionability, force: options.force },
  );
  // The probe is installed in the ref's own document window (top window,
  // or the same-origin iframe's window reached through its root chain), so
  // events dispatched inside an iframe are observed too.
  const probeScope = refInfo?.rootChain ?? [];
  const probeFrameTarget = frameTarget?.active
    ? { sessionId: frameTarget.sessionId, contextId: frameTarget.contextId }
    : undefined;
  return { refInfo, backendNodeId, point, frameTarget, probeScope, probeFrameTarget };
}

/**
 * Click an element identified by ref using soft focus, input probing, and
 * focus-emulation replay when needed. Shared by `click`, `dblclick`, and
 * `download <ref>`.
 */
async function performClickRef(
  cdp: CdpConnection,
  targetId: string,
  tab: TabState,
  ref: string,
  options?: { force?: boolean; button?: MouseButton; clickCount?: number },
): Promise<ResponseData["replay"]> {
  const button = options?.button ?? "left";
  const clickCount = options?.clickCount ?? 1;
  const {
    refInfo,
    backendNodeId,
    point,
    frameTarget,
    probeScope,
    probeFrameTarget,
  } = await resolveRefPoint(cdp, targetId, tab, ref, {
    checkActionability: true,
    force: options?.force,
  });
  tab.lastPointer = { x: point.x, y: point.y };
  const canProbe = point.hitIsContent;

  const movePointer = () =>
    cdp.sessionCommand(targetId, "Input.dispatchMouseEvent", {
      type: "mouseMoved", x: point.x, y: point.y, button: "none",
    });

  // One critical section per tab (#36). The page-side probe registry is a
  // single slot, so a concurrent click arming its probe would remove this
  // one's listener and this press would read a stale token — indistinguishable
  // from "nothing arrived" except that it resolves to "inconclusive" and the
  // click is silently assumed to have landed.
  return withTargetInputLock(targetId, async () => {
    const probeToken = canProbe
      ? await armInputProbe(cdp, targetId, "mousedown", probeScope, probeFrameTarget)
      : null;
    await movePointer();
    try {
      // The pointer is already on the point: sending the second
      // `mouseMoved` inside `mouseClick` costs another ~5s on a hidden
      // renderer and changes nothing (#47). A double-click is two press/
      // release pairs with clickCount 1 then 2.
      for (let count = 1; count <= clickCount; count++) {
        await mouseClick(cdp, targetId, point.x, point.y, {
          pointerAlreadyMoved: true,
          button,
          clickCount: count,
        });
      }
    } catch (err) {
      // Clear the probe even when the press failed, otherwise the guard and
      // its capture listener stay in the page until the next click.
      if (probeToken) await readInputProbe(cdp, targetId, probeToken, probeScope, probeFrameTarget);
      throw err;
    }
    const probe = probeToken
      ? await readInputProbe(cdp, targetId, probeToken, probeScope, probeFrameTarget)
      : null;
    if (!needsHardActivation(probe)) return undefined;
    // The window is not moved and no focus is taken: the only step that
    // actually makes a hidden renderer accept input is the scoped
    // `Emulation.setFocusEmulationEnabled` toggle, applied after the probe
    // has already answered "was this press dropped".
    return await replayWithFocusEmulation(
      cdp,
      targetId,
      async () => {
        let replayX = point.x;
        let replayY = point.y;
        if (frameTarget?.active && frameTarget.isOopif) {
          // Focus emulation just made a hidden tab visible. Wait for the top
          // document to commit a compositor frame (updating Viz's OOPIF
          // HitTestRegion after any async scrollIntoView) and refresh the
          // viewport coordinates before replaying the click.
          const refreshed = await getInteractablePoint(
            cdp,
            targetId,
            backendNodeId,
            refInfo?.rootChain ?? [],
            tab,
            frameTarget,
            { checkActionability: false },
          ).catch(() => null);
          if (refreshed) {
            replayX = refreshed.x;
            replayY = refreshed.y;
          }
        }
        // Probe said nothing arrived in the target document, so replaying
        // cannot click twice there.
        for (let count = 1; count <= clickCount; count++) {
          await mouseClick(cdp, targetId, replayX, replayY, {
            button,
            clickCount: count,
          });
        }
      },
      probeScope,
      probeFrameTarget,
    );
  });
}

/**
 * Drag from a source element to a target element: soft focus, source
 * actionability + input probe, interpolated moves, and a focus-emulation
 * replay only when the source press was dropped on a hidden page. Target is a
 * drop coordinate, so it is resolved without actionability checks (covered
 * drop zones are legitimate targets).
 */
async function performDragRef(
  cdp: CdpConnection,
  targetId: string,
  tab: TabState,
  sourceRef: string,
  targetRef: string,
  options?: { force?: boolean; button?: MouseButton },
): Promise<ResponseData["replay"]> {
  const button = options?.button ?? "left";
  const source = await resolveRefPoint(cdp, targetId, tab, sourceRef, {
    checkActionability: true,
    force: options?.force,
  });
  const target = await resolveRefPoint(cdp, targetId, tab, targetRef, {
    checkActionability: false,
  });
  const from = source.point;
  const to = target.point;
  tab.lastPointer = { x: from.x, y: from.y };
  const canProbe = from.hitIsContent;

  return withTargetInputLock(targetId, async () => {
    const probeToken = canProbe
      ? await armInputProbe(cdp, targetId, "mousedown", source.probeScope, source.probeFrameTarget)
      : null;
    await cdp.sessionCommand(targetId, "Input.dispatchMouseEvent", {
      type: "mouseMoved", x: from.x, y: from.y, button: "none",
    });
    try {
      await mouseDrag(cdp, targetId, from.x, from.y, to.x, to.y, {
        button,
        pointerAlreadyMoved: true,
      });
    } catch (err) {
      if (probeToken) {
        await readInputProbe(cdp, targetId, probeToken, source.probeScope, source.probeFrameTarget);
      }
      throw err;
    }
    tab.lastPointer = { x: to.x, y: to.y };
    const probe = probeToken
      ? await readInputProbe(cdp, targetId, probeToken, source.probeScope, source.probeFrameTarget)
      : null;
    if (!needsHardActivation(probe)) return undefined;

    return await replayWithFocusEmulation(
      cdp,
      targetId,
      async () => {
        let replayFromX = from.x;
        let replayFromY = from.y;
        let replayToX = to.x;
        let replayToY = to.y;
        // After focus emulation flips a hidden tab visible, OOPIF hit-test
        // regions may need a compositor frame and coordinates can shift.
        if (source.frameTarget?.active && source.frameTarget.isOopif) {
          const refreshed = await getInteractablePoint(
            cdp, targetId, source.backendNodeId, source.refInfo?.rootChain ?? [],
            tab, source.frameTarget, { checkActionability: false },
          ).catch(() => null);
          if (refreshed) {
            replayFromX = refreshed.x;
            replayFromY = refreshed.y;
          }
        }
        if (target.frameTarget?.active && target.frameTarget.isOopif) {
          const refreshed = await getInteractablePoint(
            cdp, targetId, target.backendNodeId, target.refInfo?.rootChain ?? [],
            tab, target.frameTarget, { checkActionability: false },
          ).catch(() => null);
          if (refreshed) {
            replayToX = refreshed.x;
            replayToY = refreshed.y;
          }
        }
        await mouseDrag(cdp, targetId, replayFromX, replayFromY, replayToX, replayToY, {
          button,
        });
      },
      source.probeScope,
      source.probeFrameTarget,
    );
  });
}

// ---------------------------------------------------------------------------
// buildDomTree script loading
// ---------------------------------------------------------------------------

interface BuildDomTreeScriptAsset {
  script: string;
  version: string;
}

let cachedBuildDomTreeScript: BuildDomTreeScriptAsset | null = null;

function loadBuildDomTreeScript(): BuildDomTreeScriptAsset {
  if (cachedBuildDomTreeScript) return cachedBuildDomTreeScript;

  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    // Built dist: dist/daemon.js → ../packages/shared/buildDomTree.js
    path.resolve(currentDir, "../packages/shared/buildDomTree.js"),
    // Dev mode: packages/daemon/src/ → ../../shared/buildDomTree.js
    path.resolve(currentDir, "../../shared/buildDomTree.js"),
    // npm installed: dist/daemon.js → same level
    path.resolve(currentDir, "./buildDomTree.js"),
    path.resolve(currentDir, "../buildDomTree.js"),
  ];
  for (const candidate of candidates) {
    try {
      const script = readFileSync(candidate, "utf8");
      const version = createHash("sha256").update(script).digest("hex").slice(0, 16);
      cachedBuildDomTreeScript = { script, version };
      return cachedBuildDomTreeScript;
    } catch {}
  }
  throw new Error("Cannot find buildDomTree.js");
}

// ---------------------------------------------------------------------------
// Snapshot building
// ---------------------------------------------------------------------------

/**
 * Metadata keywords that mark a field as a credential/secret. Matched
 * case-insensitively against the normalized `name`/`id`/`aria-label`/
 * `placeholder`/`autocomplete`. `pat`/`pwd`/`otp` need word boundaries
 * because a substring match would hit "pattern"/"compatible". Compound
 * keywords allow arbitrary whitespace so spaced, kebab/snake and
 * concatenated lowercase forms all match (e.g. `api key`/`api-key`/
 * `api_key`/`apikey`); camelCase is split by `normalizeFieldMetadata`
 * before matching (`apiKey` → `api key`, `otpCode` → `otp code`).
 */
const SENSITIVE_FIELD_PATTERN =
  /password|passwd|passphrase|\bpwd\b|\bpw\b|\bpass\b|secret|token|credential|authorization|bearer|\bjwt\b|\bpat\b|\botp\b|one\s*time\s*code|api\s*key|access\s*key|secret\s*key|private\s*key|sms\s*code|auth\s*code|verification\s*code|otp\s*code|passcode|密码|密钥|令牌|口令|凭证|私钥|访问令牌/i;

function normalizeFieldMetadata(value: string | undefined): string {
  return (value ?? "")
    // Split camelCase before lowercasing so `apiKey` becomes `api key` and
    // `otpCode` becomes `otp code` (word-boundary alternatives can then hit).
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .replace(/[-_]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Whether an editable control is a credential-bearing field whose current
 * value must never be rendered in the snapshot. Detection is metadata-only
 * (the value itself is not scanned); when uncertain we prefer masking.
 */
function isSensitiveControl(node: RawDomElementNode): boolean {
  const tagName = node.tagName?.toLowerCase();
  if (tagName !== "input" && tagName !== "textarea") return false;
  const attrs = node.attributes || {};

  if (normalizeFieldMetadata(attrs.type) === "password") return true;
  // data-1p-ignore marks fields password managers skip; treat them as
  // sensitive too (conservative, per #201 review).
  if (attrs["data-1p-ignore"] !== undefined) return true;

  const metadata = [
    attrs.name,
    attrs.id,
    attrs["aria-label"],
    attrs.placeholder,
    attrs.autocomplete,
  ]
    .map(normalizeFieldMetadata)
    .join(" ");
  return SENSITIVE_FIELD_PATTERN.test(metadata);
}

/**
 * Current value to render for an input/textarea. The live DOM property wins
 * over the default `value` attribute; empty/unset values return no display so
 * getName can fall back to the placeholder. Sensitive fields never return the
 * raw value — only a length marker (e.g. `••••••••（93 chars）`).
 */
function resolveControlValue(node: RawDomElementNode): { display?: string; sensitive: boolean } {
  const sensitive = isSensitiveControl(node);
  const attrs = node.attributes || {};
  let raw: string | undefined;
  if (node.liveValue !== undefined) {
    // The page captured the current property, including "" (user cleared
    // the field). An empty current value must not fall back to the stale
    // default `value` attribute.
    raw = node.liveValue;
  } else if (attrs.value && attrs.value.length > 0) {
    // Older buildDomTree did not capture liveValue: use the attribute.
    raw = attrs.value;
  }
  if (!raw) return { sensitive };

  if (sensitive) {
    return { sensitive, display: `••••••••（${raw.length} chars）` };
  }
  return { sensitive, display: raw };
}

const INPUT_ROLE_MAP: Record<string, string> = {
  text: "textbox",
  password: "textbox",
  email: "textbox",
  url: "textbox",
  tel: "textbox",
  search: "searchbox",
  number: "spinbutton",
  range: "slider",
  checkbox: "checkbox",
  radio: "radio",
  button: "button",
  submit: "button",
  reset: "button",
  file: "button",
};

const TAG_ROLE_MAP: Record<string, string> = {
  a: "link",
  button: "button",
  select: "combobox",
  textarea: "textbox",
  img: "image",
  nav: "navigation",
  main: "main",
  header: "banner",
  footer: "contentinfo",
  aside: "complementary",
  form: "form",
  table: "table",
  ul: "list",
  ol: "list",
  li: "listitem",
  h1: "heading",
  h2: "heading",
  h3: "heading",
  h4: "heading",
  h5: "heading",
  h6: "heading",
  dialog: "dialog",
  article: "article",
  section: "region",
  label: "label",
  details: "group",
  summary: "button",
};

export function convertBuildDomTreeResult(
  result: BuildDomTreeResult,
  options: { interactiveOnly: boolean; compact: boolean; maxDepth?: number },
): SnapshotData {
  const { interactiveOnly, compact, maxDepth } = options;
  const { map } = result;
  const refs: Record<string, RefInfo> = {};
  const lines: string[] = [];

  const getRole = (node: RawDomElementNode): string => {
    const role = node.attributes?.role;
    if (role) return role;
    const tagName = node.tagName.toLowerCase();
    if (tagName === "input") {
      const type = node.attributes?.type?.toLowerCase() || "text";
      return Object.hasOwn(INPUT_ROLE_MAP, type) ? INPUT_ROLE_MAP[type] : "textbox";
    }
    return Object.hasOwn(TAG_ROLE_MAP, tagName) ? TAG_ROLE_MAP[tagName] : tagName;
  };

  const collectTextContent = (node: RawDomElementNode, nodeMap: Record<string, RawDomTreeNode>, depthLimit = 5): string => {
    const texts: string[] = [];
    const visit = (nodeId: string, depth: number): void => {
      if (depth > depthLimit) return;
      const currentNode = nodeMap[nodeId];
      if (!currentNode) return;
      if ("type" in currentNode && currentNode.type === "TEXT_NODE") {
        const text = currentNode.text.trim();
        if (text) texts.push(text);
        return;
      }
      for (const childId of (currentNode as RawDomElementNode).children || []) visit(childId, depth + 1);
    };
    for (const childId of node.children || []) visit(childId, 0);
    return texts.join(" ").trim();
  };

  const getName = (node: RawDomElementNode): string | undefined => {
    const attrs = node.attributes || {};
    // A filled control value (masked for sensitive fields) must beat the
    // placeholder (#201). When empty, the placeholder still applies. `alt`
    // keeps its original precedence for image inputs.
    const control = resolveControlValue(node);
    const explicitLabel = attrs["aria-label"] || attrs.title;
    if (explicitLabel) {
      // A filled sensitive control keeps its accessible label but appends
      // the masked length, so a filled secret is distinguishable from an
      // empty field without exposing the value (#201).
      if (control.sensitive && control.display) {
        return `${explicitLabel} ${control.display}`;
      }
      return explicitLabel;
    }
    const placeholder = control.display ? undefined : attrs.placeholder;
    return placeholder || attrs.alt || control.display || collectTextContent(node, map) || attrs.name || undefined;
  };

  const truncateText = (text: string, length = 50): string =>
    text.length <= length ? text : `${text.slice(0, length - 3)}...`;

  // Scoped snapshots carry every subtree the page built for the selector; older
  // results only carry one root. Scoping is decided in the page — filtering here
  // by matching the selector string against node ids was neither CSS semantics
  // nor a scope, and let siblings into the output (#116).
  const rootIds = result.rootIds?.length ? result.rootIds : result.rootId ? [result.rootId] : [];

  if (interactiveOnly) {
    const interactiveNodes = Object.entries(map)
      .filter(([, node]) => !("type" in node) && node.highlightIndex !== undefined && node.highlightIndex !== null)
      .map(([, node]) => node as RawDomElementNode)
      .sort((a, b) => (a.highlightIndex ?? 0) - (b.highlightIndex ?? 0));

    for (const node of interactiveNodes) {
      const refId = String(node.highlightIndex);
      const role = getRole(node);
      const name = getName(node);
      let line = `${role} [ref=${refId}]`;
      if (name) line += ` ${JSON.stringify(truncateText(name))}`;
      lines.push(line);
      refs[refId] = {
        xpath: node.xpath || "",
        rootChain: node.rootChain,
        role,
        name,
        tagName: node.tagName.toLowerCase(),
      } as RefInfo;
    }
    return { snapshot: lines.join("\n"), refs };
  }

  const walk = (nodeId: string, depth: number): void => {
    if (maxDepth !== undefined && depth > maxDepth) return;
    const node = map[nodeId];
    if (!node) return;

    if ("type" in node && node.type === "TEXT_NODE") {
      const text = node.text.trim();
      if (!text) return;
      lines.push(`${"  ".repeat(depth)}- text ${JSON.stringify(truncateText(text, compact ? 80 : 120))}`);
      return;
    }

    const el = node as RawDomElementNode;
    const role = getRole(el);
    const name = getName(el);

    const indent = "  ".repeat(depth);
    const refId = el.highlightIndex !== undefined && el.highlightIndex !== null ? String(el.highlightIndex) : null;
    let line = `${indent}- ${role}`;
    if (refId) line += ` [ref=${refId}]`;
    if (name) line += ` ${JSON.stringify(truncateText(name, compact ? 50 : 80))}`;
    if (!compact) line += ` <${el.tagName.toLowerCase()}>`;
    lines.push(line);

    if (refId) {
      refs[refId] = {
        xpath: el.xpath || "",
        rootChain: el.rootChain,
        role,
        name,
        tagName: el.tagName.toLowerCase(),
      } as RefInfo;
    }

    for (const childId of el.children || []) walk(childId, depth + 1);
  };

  for (const rootId of rootIds) walk(rootId, 0);
  return { snapshot: lines.join("\n"), refs };
}

const CLEANUP_HIGHLIGHTS_SCRIPT = `(() => {
  if (window._highlightCleanupFunctions && window._highlightCleanupFunctions.length) {
    window._highlightCleanupFunctions.forEach(fn => { try { fn(); } catch {} });
    window._highlightCleanupFunctions = [];
  }
  const c = document.getElementById('playwright-highlight-container');
  if (c) c.remove();
  return document.visibilityState;
})()`;

/**
 * How long a hidden-tab capture may stay unanswered before sending a duplicate.
 * Visible/fresh tabs finish in tens of milliseconds, so the normal path never
 * pays this delay.
 */
const SCREENSHOT_HIDDEN_RETRY_DELAY_MS = 250;

/**
 * Chrome's per-dimension ceiling for `Page.captureScreenshot` output, in CSS
 * pixels (empirically 16384px; issue #157). Chrome does not expose this as a
 * CDP constant and fails with a bare "Unable to capture screenshot": headed
 * off-screen Chrome rejects fast, while headless Chrome may hang until the 30s
 * command timeout. Reject oversized full-page clips ourselves before capture.
 */
const MAX_SCREENSHOT_DIMENSION = 16384;

interface ScreenshotClipSize {
  width: number;
  height: number;
}

/** Error for a full-page clip whose width or height exceeds Chrome's ceiling. */
function screenshotTooLargeError(clip: ScreenshotClipSize): string {
  return (
    `Full-page screenshot is ${clip.width}x${clip.height}px, which exceeds Chrome's maximum ` +
    `screenshot dimension of ${MAX_SCREENSHOT_DIMENSION}px per side. Reduce the viewport ` +
    `size or zoom out so the page fits within ${MAX_SCREENSHOT_DIMENSION}px, or capture the ` +
    `page in parts (viewport screenshots without --full); screenshot --full cannot capture ` +
    `this page as a single image.`
  );
}

/**
 * Turn Chrome's opaque `Unable to capture screenshot` failure into an
 * actionable error carrying the clip dimensions (when known) and the limit.
 * Every other error is returned untouched so existing propagation semantics
 * (e.g. #149/#161 hidden-tab failures) stay unchanged.
 */
function mapScreenshotCaptureError(error: unknown, clip?: ScreenshotClipSize): unknown {
  const original = buildRequestError(error);
  if (!/Unable to capture screenshot/i.test(original.message)) return error;
  const size = clip
    ? `a ${clip.width}x${clip.height}px clip (Chrome's limit is ${MAX_SCREENSHOT_DIMENSION}px per side)`
    : `Chrome's ${MAX_SCREENSHOT_DIMENSION}px per-dimension limit`;
  return new Error(
    `Screenshot capture failed for ${size}: ${original.message}. Try reloading the tab, ` +
      `reducing the viewport size or zooming out, or capturing the page in parts ` +
      `(omit --full for a viewport screenshot).`,
  );
}

/**
 * Capture a screenshot on a tab Chromium reports as hidden.
 *
 * Off-screen/headed Chrome stops producing compositor frames for background
 * tabs once they go idle, and `Page.captureScreenshot` then waits forever
 * (30s COMMAND_TIMEOUT in practice). A second identical capture request makes
 * Chrome complete the pending frame for both requests (#149). Return whichever
 * result arrives, and swallow the first promise if the retry wins — its reply
 * is an identical image we no longer need.
 */
async function captureHiddenTabScreenshot(
  cdp: CdpConnection,
  targetId: string,
  params: Record<string, unknown>,
): Promise<{ data: string }> {
  const first = cdp.sessionCommand<{ data: string }>(
    targetId,
    "Page.captureScreenshot",
    params,
  );
  first.catch(() => {});
  let timer: ReturnType<typeof setTimeout> | undefined;
  const outcome = await Promise.race([
    first.then((result) => ({ kind: "done" as const, result })),
    new Promise<{ kind: "retry" }>((resolve) => {
      timer = setTimeout(() => resolve({ kind: "retry" }), SCREENSHOT_HIDDEN_RETRY_DELAY_MS);
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
  if (outcome.kind === "done") return outcome.result;
  return cdp.sessionCommand<{ data: string }>(
    targetId,
    "Page.captureScreenshot",
    params,
  );
}

interface BuildSnapshotOptions {
  highlightOverlays?: boolean;
  staticHighlightOverlays?: boolean;
  viewportExpansion?: number;
  interactiveOnly?: boolean;
}

async function buildSnapshot(
  cdp: CdpConnection,
  targetId: string,
  tab: TabState,
  request: Request,
  options?: BuildSnapshotOptions,
): Promise<SnapshotData> {
  const frameTarget = await resolveActiveFrameTarget(cdp, targetId, tab);
  const { script, version } = loadBuildDomTreeScript();
  const rootSelector = request.selector?.trim() || undefined;
  const buildArgs: Record<string, unknown> = {
    showHighlightElements: true,
    focusHighlightIndex: -1,
    viewportExpansion: options?.viewportExpansion ?? -1,
    debugMode: false,
    startId: 0,
    startHighlightIndex: 0,
    // Overlay boxes are visual-only; their DOM writes + layout reads are O(n²)
    // on large pages and were the cause of upstream #182. Snapshot data and
    // refs do not depend on them, so snapshots default to false while
    // `screenshot --annotate` opts in explicitly.
    highlightOverlays: options?.highlightOverlays ?? false,
    staticHighlightOverlays: options?.staticHighlightOverlays ?? false,
  };
  // Scope is resolved in the page with querySelectorAll: only CSS semantics can
  // tell which subtree belongs to the selector (#116).
  if (rootSelector) buildArgs.rootSelector = rootSelector;
  const serializedArgs = JSON.stringify(buildArgs);
  const serializedVersion = JSON.stringify(version);
  const cachedExpression = `(() => { const cached = globalThis.__bbBuildDomTree; if (cached && cached.version === ${serializedVersion} && typeof cached.fn === 'function') { return { hit: true, value: cached.fn(${serializedArgs}) }; } return { hit: false }; })()`;
  const cachedProbe = await evaluateOnFrame<
    { hit: true; value: BuildDomTreeResult | null } | { hit: false } | null | undefined
  >(cdp, targetId, frameTarget, cachedExpression, true);
  let value: BuildDomTreeResult | null;
  if (cachedProbe && cachedProbe.hit) {
    value = cachedProbe.value;
  } else {
    const injectExpression = `(() => { ${script}; const fn = globalThis.buildDomTree ?? (typeof window !== 'undefined' ? window.buildDomTree : undefined); if (typeof fn !== 'function') { throw new Error('buildDomTree is not available after script injection'); } globalThis.__bbBuildDomTree = { version: ${serializedVersion}, fn }; return fn(${serializedArgs}); })()`;
    value = await evaluateOnFrame<BuildDomTreeResult | null>(
      cdp,
      targetId,
      frameTarget,
      injectExpression,
      true,
    );
  }

  const rootIds = value?.rootIds?.length ? value.rootIds : value?.rootId ? [value.rootId] : [];
  if (!value || !value.map || rootIds.length === 0) {
    if (rootSelector && value?.matched === 0) {
      // Falling back to the whole page here is exactly the bug in #116: the
      // caller asked for a scope, so report the miss instead of ignoring it.
      throw new Error(`Selector matched no elements: ${rootSelector}`);
    }
    if (rootSelector && (value?.matched ?? 0) > 0) {
      // The selector did match, but every match was filtered out while building
      // (invisible / zero-size). That is an empty scope, not a miss.
      tab.refs = {};
      return { snapshot: "", refs: {} };
    }
    const title = await evaluateOnFrame<string>(cdp, targetId, frameTarget, "document.title", true);
    const pageUrl = await evaluateOnFrame<string>(cdp, targetId, frameTarget, "location.href", true);
    tab.refs = {};
    return { snapshot: title || pageUrl || "", refs: {} };
  }

  const snapshot = convertBuildDomTreeResult(value, {
    interactiveOnly: options?.interactiveOnly ?? !!request.interactive,
    compact: !!request.compact,
    maxDepth: request.maxDepth,
  });
  if (frameTarget.active && frameTarget.frameId) {
    for (const refInfo of Object.values(snapshot.refs)) {
      refInfo.frameId = frameTarget.frameId;
    }
  }
  tab.refs = snapshot.refs || {};
  return snapshot;
}

/**
 * Apply the tab-local snapshot baseline and optional diff mode.
 *
 * Non-diff responses keep the historical `{ snapshot, refs }` shape. Diff
 * responses intentionally replace `snapshot` with the current tree only on a
 * fallback; ordinary increments are returned through `diff`.
 */
function applySnapshotCache(
  tab: TabState,
  request: Request,
  current: SnapshotData,
  pageUrl: string,
): SnapshotData {
  const { options, optionsKey } = normalizeSnapshotOptions(request);
  const previous = tab.lastSnapshot;
  // buildSnapshot normally returns a string; normalize defensive CDP/mock
  // results so a missing title/URL cannot turn into a TypeError.
  const snapshotText = typeof current.snapshot === "string" ? current.snapshot : "";
  const frameScope = tab.getSnapshotFrameScope();
  const documentUrl = tab.getSnapshotDocumentUrl(pageUrl);
  const cacheable = snapshotText.length <= MAX_CACHED_SNAPSHOT_CHARS;

  const storeBaseline = (revision: string): void => {
    if (!cacheable) {
      tab.clearSnapshotCache();
      return;
    }
    tab.setSnapshotCache({
      snapshot: snapshotText,
      revision,
      url: documentUrl,
      frameScope,
      options,
      optionsKey,
    });
  };

  if (!request.diff) {
    if (!cacheable) {
      tab.clearSnapshotCache();
    } else {
      const unchanged = previous !== null
        && previous.url === documentUrl
        && previous.frameScope === frameScope
        && previous.optionsKey === optionsKey
        && areSnapshotsEquivalent(previous.snapshot, snapshotText);
      const revision = unchanged ? previous.revision : tab.nextSnapshotRevision();
      storeBaseline(revision);
    }
    return { snapshot: snapshotText, refs: current.refs };
  }

  let fallbackReason: string | undefined;
  if (!previous) {
    fallbackReason = "No previous snapshot baseline for this tab";
  } else if (previous.frameScope !== frameScope) {
    fallbackReason = `Snapshot frame scope changed since ${previous.revision}`;
  } else if (previous.url !== documentUrl) {
    fallbackReason = `${tab.activeFrameId ? "Frame" : "Page"} URL changed since ${previous.revision}`;
  } else if (previous.optionsKey !== optionsKey) {
    fallbackReason = `Snapshot options changed since ${previous.revision}`;
  } else if (!cacheable) {
    fallbackReason = `Snapshot exceeds the ${MAX_CACHED_SNAPSHOT_CHARS}-character cache limit; full snapshot returned`;
  }

  if (fallbackReason || !previous) {
    const revision = tab.nextSnapshotRevision();
    storeBaseline(revision);
    return {
      snapshot: snapshotText,
      refs: current.refs,
      revision,
      baseRevision: previous?.revision,
      changed: true,
      fallbackReason,
    };
  }

  if (areSnapshotsEquivalent(previous.snapshot, snapshotText)) {
    // Refresh the raw baseline (including ref numbering) without advancing
    // the content revision when normalized lines are unchanged.
    storeBaseline(previous.revision);
    return {
      snapshot: "",
      refs: current.refs,
      revision: previous.revision,
      baseRevision: previous.revision,
      diff: "",
      changed: false,
      added: 0,
      removed: 0,
    };
  }

  const nextRevision = tab.nextSnapshotRevision();
  const diffResult = computeSnapshotDiff(previous.snapshot, snapshotText, {
    baseRevision: previous.revision,
    revision: nextRevision,
  });
  storeBaseline(nextRevision);

  return {
    snapshot: "",
    refs: current.refs,
    revision: nextRevision,
    baseRevision: previous.revision,
    diff: diffResult.diff,
    changed: diffResult.changed,
    added: diffResult.added,
    removed: diffResult.removed,
  };
}

// ---------------------------------------------------------------------------
// Ref resolution
// ---------------------------------------------------------------------------

/**
 * Resolve a ref that lives behind one or more shadow / frame boundaries.
 *
 * Neither XPath nor one `document` can cross these boundaries: a shadow root and
 * an iframe document are both separate roots. So the snapshot stores a chain
 * (`RootChainStep[]`) instead: the first segment resolves from the top document,
 * every following one from the root the previous segment's `kind` opens —
 * `shadowRoot` or `contentDocument`. The chain runs as a single expression in
 * the top frame (same-origin frames can be walked from there), and the element
 * it returns is converted to a backend node id — the currency every downstream
 * call (`DOM.resolveNode`, `DOM.getBoxModel`, input dispatch) uses.
 *
 * CSS via `querySelector` rather than `document.evaluate(xpath, root)`:
 * `ShadowRoot.querySelector` and `Document.querySelector` are well defined, while
 * XPath against a DocumentFragment context is not specified behaviour.
 */
export async function resolveBackendNodeIdByRootChain(
  cdp: CdpConnection,
  targetId: string,
  ref: string,
  steps: RootChainStep[],
  frameTarget?: ActiveFrameTarget,
): Promise<number> {
  const script = buildRootChainResolveScript(steps);

  const described = steps.map((step) => (step.kind ? step.kind + ":" : "") + step.path).join(" > ");
  const sessionId = frameTarget?.isOopif ? frameTarget.sessionId : undefined;
  const evalParams: Record<string, unknown> = { expression: script, returnByValue: false };
  if (frameTarget?.active && frameTarget.contextId !== undefined) {
    evalParams.contextId = frameTarget.contextId;
  }
  const evaluated = await sendOnFrameSession<{
    result?: { objectId?: string };
    exceptionDetails?: { text?: string; exception?: { description?: string } };
  }>(cdp, targetId, sessionId, "Runtime.evaluate", evalParams);
  // A throwing expression still yields a `result` — the thrown value, with an
  // objectId of its own. Feeding that to DOM.describeNode fails with the opaque
  // "Object id doesn't reference a Node", so surface the page-side error (e.g. a
  // selector that `querySelector` refuses to parse) against the ref instead.
  const exceptionText = evaluated.exceptionDetails
    ? evaluated.exceptionDetails.exception?.description || evaluated.exceptionDetails.text
    : undefined;
  if (exceptionText) {
    throw new Error(
      `Unknown ref ${ref}: root chain ${described} could not be evaluated: ${exceptionText}. Run snapshot again.`,
    );
  }
  const objectId = evaluated.result?.objectId;
  if (!objectId) {
    throw new Error(`Unknown ref ${ref}: root chain no longer resolves (${described}). Run snapshot again.`);
  }

  // `DOM.describeNode` takes the remote object directly. `DOM.requestNode` would
  // first turn the objectId into a frontend node id — an extra round-trip and an
  // extra failure mode for no gain.
  const node = await sendOnFrameSession<{ node?: { backendNodeId?: number } }>(
    cdp,
    targetId,
    sessionId,
    "DOM.describeNode",
    { objectId },
  );
  const backendDOMNodeId = node.node?.backendNodeId;
  if (typeof backendDOMNodeId !== "number") {
    throw new Error(`Unknown ref ${ref}: resolved element has no backend node id.`);
  }
  return backendDOMNodeId;
}

export async function parseRef(cdp: CdpConnection, targetId: string, tab: TabState, ref: string): Promise<number> {
  const found = tab.refs[ref];
  if (!found) {
    throw new Error(`Unknown ref: ${ref}. Run snapshot first.`);
  }
  const refFrameId = found.frameId ?? tab.activeFrameId;
  const frameTarget = refFrameId
    ? await resolveActiveFrameTarget(cdp, targetId, tab, refFrameId)
    : undefined;
  if (found.backendDOMNodeId) {
    return found.backendDOMNodeId;
  }
  if (found.rootChain && found.rootChain.length > 0) {
    const backendDOMNodeId = await resolveBackendNodeIdByRootChain(
      cdp,
      targetId,
      ref,
      found.rootChain,
      frameTarget,
    );
    found.backendDOMNodeId = backendDOMNodeId;
    return backendDOMNodeId;
  }
  if (found.xpath) {
    const backendDOMNodeId = await resolveBackendNodeIdByRootChain(
      cdp,
      targetId,
      ref,
      [{ path: found.xpath }],
      frameTarget,
    );
    found.backendDOMNodeId = backendDOMNodeId;
    return backendDOMNodeId;
  }
  throw new Error(`Unknown ref: ${ref}. Run snapshot first.`);
}

// ---------------------------------------------------------------------------
// Input helpers
// ---------------------------------------------------------------------------

/**
 * Cumulative offset of an element's own viewport from the top one.
 *
 * `getBoundingClientRect()` inside a frame is relative to that frame's viewport,
 * but `Input.dispatchMouseEvent` always speaks in top-viewport coordinates —
 * without this the press lands wherever those local coordinates happen to fall
 * in the parent document, i.e. on a neighbour of the frame.
 *
 * Walks the ref's whole root chain rather than the frame segments alone: a frame
 * can sit inside a shadow root (`[shadow:html/body/x-shell, frame:iframe, ...]`),
 * and then its path is relative to that root, not to `document`. Pulling just the
 * frame paths out and re-resolving them from the top with `querySelector` picks
 * the first same-tag element in the document — a decoy iframe — and clicks in the
 * wrong frame with no error at all. Every hop is walked the same way the resolver
 * walks it, so the offset belongs to the frame the ref is actually in.
 */
async function frameViewportOffset(
  cdp: CdpConnection,
  targetId: string,
  steps: RootChainStep[],
): Promise<{ x: number; y: number } | null> {
  if (!steps.some((step) => step.kind === "frame")) return { x: 0, y: 0 };
  const script = buildFrameViewportOffsetScript(steps);

  const evaluated = await cdp.sessionCommand<{
    result?: { value?: { x?: number; y?: number } | null };
    exceptionDetails?: { text?: string };
  }>(targetId, "Runtime.evaluate", { expression: script, returnByValue: true });
  if (evaluated.exceptionDetails) return null;
  const value = evaluated.result?.value;
  if (!value || typeof value.x !== "number" || typeof value.y !== "number") return null;
  return { x: value.x, y: value.y };
}

/**
 * After `scrollIntoView` inside an OOPIF, Chromium propagates the scroll to
 * the embedding document asynchronously across processes and only updates Viz's
 * OOPIF hit-test regions on a subsequent compositor frame. When the top
 * document is visible (including during focus-emulation replay), waiting two
 * animation frames ensures both the parent scroll and hit-test commit have
 * settled before computing viewport coordinates or dispatching mouse input.
 */
async function waitForOopifHitTestSync(
  cdp: CdpConnection,
  targetId: string,
): Promise<void> {
  if (typeof cdp.evaluate !== "function") return;
  try {
    await cdp.evaluate<boolean>(
      targetId,
      `(() => {
        if (document.visibilityState !== "visible") return false;
        return new Promise((resolve) => {
          const timer = setTimeout(() => resolve(true), 150);
          requestAnimationFrame(() => {
            requestAnimationFrame(() => {
              clearTimeout(timer);
              resolve(true);
            });
          });
        });
      })()`,
    );
  } catch {
    // Best-effort sync: mock CDP connections or navigating pages may not support this eval.
  }
}

async function getInteractablePoint(
  cdp: CdpConnection,
  targetId: string,
  backendNodeId: number,
  steps: RootChainStep[] = [],
  tab?: TabState,
  frameTarget?: ActiveFrameTarget,
  options?: { checkActionability?: boolean; force?: boolean },
): Promise<{ x: number; y: number; topFrame: boolean; hitIsContent: boolean }> {
  const sessionId = frameTarget?.isOopif ? frameTarget.sessionId : undefined;
  const checkActionability = options?.checkActionability === true;
  const force = options?.force === true;
  const resolved = await sendOnFrameSession<{ object: { objectId: string } }>(
    cdp,
    targetId,
    sessionId,
    "DOM.resolveNode",
    { backendNodeId },
  );
  const call = await sendOnFrameSession<{
    result: {
      value?: {
        x?: number;
        y?: number;
        topFrame?: boolean;
        hitIsContent?: boolean;
        blocked?: { code: ActionabilityErrorCode; message: string };
      };
    };
    exceptionDetails?: { text?: string };
  }>(cdp, targetId, sessionId, "Runtime.callFunctionOn", {
    objectId: resolved.object.objectId,
    functionDeclaration: `function(checkActionability, force) {
      if (!this || this.nodeType !== 1) {
        throw new Error('Ref does not resolve to an element');
      }
      const describeEl = (el) => {
        if (!el || !el.tagName) return '<unknown>';
        const tag = String(el.tagName).toLowerCase();
        const id = el.id ? '#' + el.id : '';
        const cls = !id && typeof el.className === 'string' && el.className.trim()
          ? '.' + el.className.trim().split(/\\s+/).slice(0, 2).join('.')
          : '';
        return '<' + tag + id + cls + '>';
      };
      const isSelfOrDescendant = (ancestor, node) => {
        if (!node) return false;
        if (node === ancestor) return true;
        if (typeof ancestor.contains === 'function' && ancestor.contains(node)) return true;
        let cur = node;
        while (cur) {
          if (cur === ancestor) return true;
          cur = cur.parentNode || cur.host || null;
        }
        return false;
      };
      const isAssociatedLabel = (target, hit) => {
        if (!hit) return false;
        if (target.labels && target.labels.length) {
          for (let i = 0; i < target.labels.length; i++) {
            if (isSelfOrDescendant(target.labels[i], hit)) return true;
          }
        }
        const label = typeof hit.closest === 'function' ? hit.closest('label') : null;
        if (label) {
          if (label.control === target) return true;
          const htmlFor = typeof label.getAttribute === 'function' ? label.getAttribute('for') : null;
          if (htmlFor && target.id && htmlFor === target.id) return true;
        }
        return false;
      };
      const checkDisabledOrInert = (el) => {
        if (el.disabled === true) return 'element is disabled';
        if (typeof el.getAttribute === 'function' && el.getAttribute('aria-disabled') === 'true') {
          return 'element has aria-disabled="true"';
        }
        if (typeof el.closest === 'function') {
          const disabledFieldset = el.closest('fieldset[disabled]');
          if (disabledFieldset) {
            const firstLegend = typeof disabledFieldset.querySelector === 'function'
              ? disabledFieldset.querySelector(':scope > legend')
              : null;
            if (!firstLegend || !firstLegend.contains(el)) {
              return 'element is inside a disabled fieldset';
            }
          }
        }
        let node = el;
        while (node) {
          if (node.inert === true || (typeof node.hasAttribute === 'function' && node.hasAttribute('inert'))) {
            return 'element is inert';
          }
          if (node.parentElement) {
            node = node.parentElement;
          } else {
            const root = typeof node.getRootNode === 'function' ? node.getRootNode() : null;
            node = root && root.host ? root.host : null;
          }
        }
        return null;
      };

      if (typeof this.scrollIntoView === 'function') {
        this.scrollIntoView({ behavior: 'auto', block: 'center', inline: 'center' });
      }
      const doc = this.ownerDocument || document;
      const win = (doc && doc.defaultView) || (typeof window !== 'undefined' ? window : null);
      const style = win && typeof win.getComputedStyle === 'function' ? win.getComputedStyle(this) : null;
      const rect = this.getBoundingClientRect();

      if (checkActionability && !force) {
        if (style) {
          if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') {
            return {
              blocked: {
                code: 'hidden',
                message: 'Element is not visible (' + (style.display === 'none' ? 'display: none' : 'visibility: ' + style.visibility) + ')',
              },
            };
          }
          if (parseFloat(style.opacity) === 0) {
            return {
              blocked: {
                code: 'hidden',
                message: 'Element is not visible (opacity: 0)',
              },
            };
          }
          if (style.pointerEvents === 'none') {
            return {
              blocked: {
                code: 'pointer_events_none',
                message: 'Element does not receive pointer events (pointer-events: none)',
              },
            };
          }
        }
        if (!rect || rect.width <= 0 || rect.height <= 0) {
          return {
            blocked: {
              code: 'hidden',
              message: 'Element is not visible (zero size)',
            },
          };
        }
      } else if (!force && (!rect || rect.width <= 0 || rect.height <= 0)) {
        throw new Error('Element is not visible');
      }

      const x = rect ? rect.left + rect.width / 2 : 0;
      const y = rect ? rect.top + rect.height / 2 : 0;

      if (checkActionability && !force) {
        const vw = (win && win.innerWidth) || (doc && doc.documentElement && doc.documentElement.clientWidth) || 0;
        const vh = (win && win.innerHeight) || (doc && doc.documentElement && doc.documentElement.clientHeight) || 0;
        if (
          vw > 0 &&
          vh > 0 &&
          (rect.right <= 0 || rect.bottom <= 0 || rect.left >= vw || rect.top >= vh || x < 0 || y < 0 || x >= vw || y >= vh)
        ) {
          return {
            blocked: {
              code: 'outside_viewport',
              message: 'Element is outside the viewport',
            },
          };
        }
        const disabledReason = checkDisabledOrInert(this);
        if (disabledReason) {
          return {
            blocked: {
              code: 'disabled',
              message: 'Element is disabled (' + disabledReason + ')',
            },
          };
        }
      }

      // Hit-test in the element's own document (viewport-local coordinates):
      // a ref that is itself a frame owner, or a press covered by a nested
      // frame, routes into the child document and the probe in this window
      // would never see it. An unknown test is treated as a miss — losing a
      // click is acceptable, activating the window is not.
      let hitIsContent = false;
      let topHit = null;
      try {
        topHit = doc.elementFromPoint(x, y);
        // The i flag matters for application/xhtml+xml, where tagName keeps
        // the authored case (a lowercase iframe is still a frame owner there).
        hitIsContent = !!topHit && !/^(iframe|frame|object|embed)$/i.test(topHit.tagName);
      } catch {
        hitIsContent = false;
      }

      if (checkActionability && !force) {
        let deepHit = topHit;
        const seen = new Set();
        while (deepHit && deepHit.shadowRoot && typeof deepHit.shadowRoot.elementFromPoint === 'function') {
          if (seen.has(deepHit)) break;
          seen.add(deepHit);
          const inner = deepHit.shadowRoot.elementFromPoint(x, y);
          if (!inner || inner === deepHit) break;
          deepHit = inner;
        }
        if (!deepHit) {
          return {
            blocked: {
              code: 'outside_viewport',
              message: 'Element is outside the viewport',
            },
          };
        }
        if (!isSelfOrDescendant(this, deepHit) && !isAssociatedLabel(this, deepHit)) {
          return {
            blocked: {
              code: 'covered',
              message: 'Element is covered by ' + describeEl(deepHit),
            },
          };
        }
      }

      return {
        x,
        y,
        // Same-origin or cross-origin, a child frame's window is not top.
        // Only the top document can be watched by the top-window probe.
        topFrame: win ? win === win.top : window === window.top,
        hitIsContent,
      };
    }`,
    arguments: [{ value: checkActionability }, { value: force }],
    returnByValue: true,
  });

  if (call.exceptionDetails) {
    throw new Error(call.exceptionDetails.text || "Failed to resolve element point");
  }

  const point = call.result.value;
  if (point?.blocked) {
    throw new ActionabilityError(point.blocked.code, point.blocked.message);
  }
  if (
    !point ||
    typeof point.x !== "number" ||
    typeof point.y !== "number" ||
    !Number.isFinite(point.x) ||
    !Number.isFinite(point.y)
  ) {
    throw new Error("Failed to resolve element point");
  }

  const topFrame = point.topFrame === true;
  if (frameTarget?.active && frameTarget.frameId && tab) {
    if (frameTarget.isOopif) {
      await waitForOopifHitTestSync(cdp, targetId);
    }
    const offset = await computeFrameViewportOffset(cdp, targetId, tab, frameTarget.frameId);
    return {
      x: point.x + offset.x,
      y: point.y + offset.y,
      topFrame,
      hitIsContent: point.hitIsContent === true,
    };
  }
  // `topFrame` is authoritative: the element's own window says whether it is in
  // the top document, and a chain can say "frame" while the element ended up
  // reachable from here. Both shortcuts must be consistent with the chain walk
  // below, which is why the chain is passed whole and not pre-filtered.
  if (topFrame || !steps.some((step) => step.kind === "frame")) {
    return { x: point.x, y: point.y, topFrame, hitIsContent: point.hitIsContent === true };
  }
  const offset = await frameViewportOffset(cdp, targetId, steps);
  if (!offset) {
    throw new Error(
      "Element is inside a frame that cannot be reached from the top document " +
        "(cross-origin or detached). Run snapshot again, or drive that frame directly.",
    );
  }
  return {
    x: point.x + offset.x,
    y: point.y + offset.y,
    topFrame,
    hitIsContent: point.hitIsContent === true,
  };
}

/**
 * Send one press/release pair at `x,y`.
 *
 * `mouseMoved` is what puts the pointer over the element (so `mouseover`,
 * `:hover` and the pointer-derived hit test all see the click), but it is also
 * the expensive part: on a hidden renderer one `mouseMoved` takes ~5s because
 * the ack waits for a frame that a hidden page never produces (#47). A caller
 * that has already moved the pointer to exactly this point (the `click` branch,
 * which moves right after arming the press probe and before the press) must pass
 * `pointerAlreadyMoved: true`, otherwise every click pays that ~5s twice.
 *
 * The replay path deliberately does NOT pass it: it runs right after
 * `Emulation.setFocusEmulationEnabled` flips the renderer's input mode, and
 * re-asserting the pointer position after that toggle is a cheap, once-per-
 * -fallback safety net (#36).
 */
async function mouseClick(
  cdp: CdpConnection,
  targetId: string,
  x: number,
  y: number,
  opts?: {
    pointerAlreadyMoved?: boolean;
    button?: MouseButton;
    clickCount?: number;
  },
): Promise<void> {
  const button = opts?.button ?? "left";
  const clickCount = opts?.clickCount ?? 1;
  if (!opts?.pointerAlreadyMoved) {
    await cdp.sessionCommand(targetId, "Input.dispatchMouseEvent", {
      type: "mouseMoved", x, y, button: "none",
    });
  }
  await cdp.sessionCommand(targetId, "Input.dispatchMouseEvent", {
    type: "mousePressed", x, y, button, clickCount,
  });
  await cdp.sessionCommand(targetId, "Input.dispatchMouseEvent", {
    type: "mouseReleased", x, y, button, clickCount,
  });
}

/** CDP `buttons` bitfield for the currently held mouse button. */
function mouseButtonMask(button: MouseButton): number {
  if (button === "right") return 2;
  if (button === "middle") return 4;
  return 1;
}

/** Validate an optional `button` request field (undefined means default left). */
function isValidMouseButton(raw: unknown): raw is MouseButton | undefined {
  return raw === undefined || raw === "left" || raw === "right" || raw === "middle";
}

/**
 * Press at `from`, interpolate `steps` moves while the button is held, and
 * release at `to`. The intermediate moves are what make drag handlers (HTML5
 * DnD, sliders, canvas) observe a drag rather than two disconnected clicks.
 */
async function mouseDrag(
  cdp: CdpConnection,
  targetId: string,
  fromX: number,
  fromY: number,
  toX: number,
  toY: number,
  opts?: {
    button?: MouseButton;
    steps?: number;
    pointerAlreadyMoved?: boolean;
  },
): Promise<void> {
  const button = opts?.button ?? "left";
  const steps = Math.max(1, opts?.steps ?? 10);
  const buttons = mouseButtonMask(button);
  if (!opts?.pointerAlreadyMoved) {
    await cdp.sessionCommand(targetId, "Input.dispatchMouseEvent", {
      type: "mouseMoved", x: fromX, y: fromY, button: "none",
    });
  }
  await cdp.sessionCommand(targetId, "Input.dispatchMouseEvent", {
    type: "mousePressed", x: fromX, y: fromY, button, buttons, clickCount: 1,
  });
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    await cdp.sessionCommand(targetId, "Input.dispatchMouseEvent", {
      type: "mouseMoved",
      x: fromX + (toX - fromX) * t,
      y: fromY + (toY - fromY) * t,
      button,
      buttons,
    });
  }
  await cdp.sessionCommand(targetId, "Input.dispatchMouseEvent", {
    type: "mouseReleased", x: toX, y: toY, button, buttons: 0, clickCount: 1,
  });
}

async function activateTarget(cdp: CdpConnection, targetId: string): Promise<void> {
  await cdp.browserCommand("Target.activateTarget", { targetId });
}

/**
 * `tab_select` promises a Chrome active-tab switch, not an interactive page.
 *
 * #17 measured that `Target.activateTarget` alone leaves an off-screen tab
 * `hidden`, and the withdrawn "move to 0,0 + activate" workaround was
 * unreliable (3/3 failures after earlier successes). Focus emulation is
 * reserved for the click replay in #36, so the only honest report here is the
 * observed visibility plus a warning that says what was not achieved.
 */
function tabSelectWarning(visibility: ObservedVisibility): string | undefined {
  if (visibility === "visible") return undefined;
  if (visibility === "unknown") {
    return "Target.activateTarget succeeded, but document.visibilityState could not be read " +
      "or returned an unrecognised value; tab_select only switches the active tab and cannot " +
      "confirm the page is interactive.";
  }
  return `Target.activateTarget succeeded, but the tab is still ${visibility} (off-screen windows stay hidden); ` +
    "tab_select only switches the active tab, not to an interactive page. " +
    "click uses the #36 focus-emulation replay when input is dropped.";
}

async function insertTextIntoNode(
  cdp: CdpConnection,
  targetId: string,
  backendNodeId: number,
  text: string,
  clearFirst: boolean,
  sessionId?: string,
  options?: { force?: boolean },
): Promise<void> {
  const force = options?.force === true;
  const resolved = await sendOnFrameSession<{ object: { objectId: string } }>(
    cdp,
    targetId,
    sessionId,
    "DOM.resolveNode",
    { backendNodeId },
  );

  const focusCall = await sendOnFrameSession<{
    result?: {
      value?: {
        focused?: boolean;
        tag?: string;
        handled?: boolean;
        blocked?: { code: ActionabilityErrorCode; message: string };
      };
    };
    exceptionDetails?: { text?: string; exception?: { description?: string } };
  }>(cdp, targetId, sessionId, "Runtime.callFunctionOn", {
    objectId: resolved.object.objectId,
    functionDeclaration: `function(clearFirst, text, force) {
      const describe = (el) => {
        if (!el) return 'unknown';
        const tag = String(el.tagName || el.nodeName || 'unknown').toUpperCase();
        const role = typeof el.getAttribute === 'function' ? el.getAttribute('role') : null;
        return tag + (role ? '[role=' + role + ']' : '');
      };
      // Tag-name checks, not instanceof: nodes inside an iframe have a
      // different realm's constructors, so the instanceof check is false
      // there (confirmed in the #172 browser tests). Treating a frame input as
      // unfocusable would regress fill/type across frames.
      const tagName = (el) => String(el?.tagName || el?.nodeName || '').toLowerCase();
      const hasAttribute = (el, name) =>
        typeof el?.hasAttribute === 'function' && el.hasAttribute(name);
      const getAttr = (el, name) =>
        typeof el?.getAttribute === 'function' ? el.getAttribute(name) : null;
      const nonTextInputTypes = new Set([
        'hidden',
        'checkbox',
        'radio',
        'button',
        'submit',
        'reset',
        'image',
        'file',
      ]);
      const isTextInput = (el) =>
        tagName(el) === 'input' && !nonTextInputTypes.has(String(el.type || '').toLowerCase());
      const isContentEditableEl = (el) => {
        if (el?.isContentEditable === true) return true;
        const ce = getAttr(el, 'contenteditable');
        return ce === '' || ce === 'true';
      };
      const isEditable = (el) =>
        isTextInput(el) ||
        tagName(el) === 'textarea' ||
        isContentEditableEl(el);
      const isFocusable = (el) =>
        isEditable(el) ||
        tagName(el) === 'select' ||
        (tagName(el) === 'a' && hasAttribute(el, 'href')) ||
        tagName(el) === 'button' ||
        hasAttribute(el, 'tabindex');
      const checkDisabledOrInert = (el) => {
        if (el.disabled === true) return 'element is disabled';
        if (getAttr(el, 'aria-disabled') === 'true') return 'element has aria-disabled="true"';
        if (typeof el.closest === 'function') {
          const disabledFieldset = el.closest('fieldset[disabled]');
          if (disabledFieldset) {
            const firstLegend = typeof disabledFieldset.querySelector === 'function'
              ? disabledFieldset.querySelector(':scope > legend')
              : null;
            if (!firstLegend || !firstLegend.contains(el)) {
              return 'element is inside a disabled fieldset';
            }
          }
        }
        let node = el;
        while (node) {
          if (node.inert === true || hasAttribute(node, 'inert')) {
            return 'element is inert';
          }
          if (node.parentElement) {
            node = node.parentElement;
          } else {
            const root = typeof node.getRootNode === 'function' ? node.getRootNode() : null;
            node = root && root.host ? root.host : null;
          }
        }
        return null;
      };
      // React-Select exposes role=combobox on a non-focusable wrapper; its real
      // <input> lives inside, sometimes behind a shadow root.
      const findEditable = (root, depth) => {
        if (!root || depth > 3) return null;
        const selector = 'input:not([type=hidden]), textarea, [contenteditable="true"]';
        if (typeof root.querySelector === 'function') {
          const direct = root.querySelector(selector);
          if (direct && isEditable(direct)) return direct;
        }
        if (root.shadowRoot) {
          const shadowMatch = findEditable(root.shadowRoot, depth + 1);
          if (shadowMatch) return shadowMatch;
        }
        if (typeof root.querySelectorAll === 'function') {
          for (const host of root.querySelectorAll('*')) {
            if (!host.shadowRoot) continue;
            const nested = findEditable(host.shadowRoot, depth + 1);
            if (nested) return nested;
          }
        }
        return null;
      };

      let target = this;
      if (!isEditable(target)) {
        const inner = findEditable(target, 0);
        if (inner) {
          target = inner;
        } else if (!force) {
          return {
            blocked: {
              code: 'not_editable',
              message: 'Element is not editable: ' + describe(this),
            },
          };
        } else if (!isFocusable(target)) {
          return { focused: false, tag: describe(this) };
        }
      }

      if (typeof target.scrollIntoView === 'function') {
        target.scrollIntoView({ behavior: 'auto', block: 'center', inline: 'center' });
      }

      if (!force) {
        const doc = target.ownerDocument || (typeof document !== 'undefined' ? document : null);
        const win = (doc && doc.defaultView) || (typeof window !== 'undefined' ? window : null);
        const style = win && typeof win.getComputedStyle === 'function' ? win.getComputedStyle(target) : null;
        const rect = typeof target.getBoundingClientRect === 'function' ? target.getBoundingClientRect() : null;
        if (style) {
          if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') {
            return {
              blocked: {
                code: 'hidden',
                message: 'Element is not visible (' + (style.display === 'none' ? 'display: none' : 'visibility: ' + style.visibility) + '): ' + describe(target),
              },
            };
          }
          if (parseFloat(style.opacity) === 0) {
            return {
              blocked: {
                code: 'hidden',
                message: 'Element is not visible (opacity: 0): ' + describe(target),
              },
            };
          }
        }
        if (rect && (rect.width <= 0 || rect.height <= 0)) {
          return {
            blocked: {
              code: 'hidden',
              message: 'Element is not visible (zero size): ' + describe(target),
            },
          };
        }
        const disabledReason = checkDisabledOrInert(target);
        if (disabledReason) {
          return {
            blocked: {
              code: 'disabled',
              message: 'Element is disabled (' + disabledReason + '): ' + describe(target),
            },
          };
        }
        if (
          target.readOnly === true ||
          hasAttribute(target, 'readonly') ||
          getAttr(target, 'aria-readonly') === 'true'
        ) {
          return {
            blocked: {
              code: 'read_only',
              message: 'Element is read-only: ' + describe(target),
            },
          };
        }
      }

      if (typeof target.focus === 'function') target.focus();
      const rootNode = typeof target.getRootNode === 'function' ? target.getRootNode() : document;
      const active = (rootNode && rootNode.activeElement) || document.activeElement;
      if (active !== target) return { focused: false, tag: describe(this) };

      const directValueInputTypes = new Set([
        'date',
        'time',
        'month',
        'week',
        'datetime-local',
        'range',
        'color',
      ]);
      const inputType = tagName(target) === 'input'
        ? String(target.type || '').toLowerCase()
        : '';
      if (tagName(target) === 'input' && directValueInputTypes.has(inputType)) {
        if (clearFirst || text !== '') {
          const win = target.ownerDocument && target.ownerDocument.defaultView;
          const proto =
            (win && win.HTMLInputElement && win.HTMLInputElement.prototype) ||
            (typeof HTMLInputElement !== 'undefined' ? HTMLInputElement.prototype : null);
          const descriptor = proto ? Object.getOwnPropertyDescriptor(proto, 'value') : null;
          if (descriptor && typeof descriptor.set === 'function') {
            descriptor.set.call(target, text);
          } else {
            target.value = text;
          }
          target.dispatchEvent(new Event('input', { bubbles: true }));
          target.dispatchEvent(new Event('change', { bubbles: true }));
        }
        return { focused: true, handled: true };
      }

      if (isTextInput(target) || tagName(target) === 'textarea') {
        if (clearFirst) {
          target.value = '';
          target.dispatchEvent(new Event('input', { bubbles: true }));
        }
        if (typeof target.setSelectionRange === 'function') {
          try {
            const end = target.value.length;
            target.setSelectionRange(end, end);
          } catch {
            // HTML5 input types such as email/number throw InvalidStateError on setSelectionRange.
          }
        }
      } else if (isContentEditableEl(target)) {
        if (clearFirst) {
          target.textContent = '';
          target.dispatchEvent(new Event('input', { bubbles: true }));
        }
        const selection = window.getSelection();
        if (selection) {
          const range = document.createRange();
          range.selectNodeContents(target);
          range.collapse(false);
          selection.removeAllRanges();
          selection.addRange(range);
        }
      }
      return { focused: true, handled: false };
    }`,
    arguments: [{ value: clearFirst }, { value: text }, { value: force }],
    returnByValue: true,
  });

  if (focusCall.exceptionDetails) {
    throw new Error(
      focusCall.exceptionDetails.exception?.description ||
        focusCall.exceptionDetails.text ||
        "Failed to focus or edit element",
    );
  }

  const focusResult = focusCall.result?.value;
  if (focusResult?.blocked) {
    throw new ActionabilityError(focusResult.blocked.code, focusResult.blocked.message);
  }
  if (!focusResult?.focused) {
    const tag = focusResult?.tag ?? "element";
    throw new Error(
      `Element is not focusable; target=${tag}. Use the inner input ref or a click first.`,
    );
  }

  if (text && !focusResult.handled) {
    await sendOnFrameSession(cdp, targetId, sessionId, "Input.insertText", { text });
  }
}

function keyEventDetails(key: string): { code: string; windowsVirtualKeyCode: number } {
  const named: Record<string, [string, number]> = {
    Enter: ["Enter", 13],
    Tab: ["Tab", 9],
    Escape: ["Escape", 27],
    Esc: ["Escape", 27],
    Backspace: ["Backspace", 8],
    Delete: ["Delete", 46],
    ArrowUp: ["ArrowUp", 38],
    ArrowDown: ["ArrowDown", 40],
    ArrowLeft: ["ArrowLeft", 37],
    ArrowRight: ["ArrowRight", 39],
    Home: ["Home", 36],
    End: ["End", 35],
    PageUp: ["PageUp", 33],
    PageDown: ["PageDown", 34],
    " ": ["Space", 32],
    Space: ["Space", 32],
    // Modifiers use the left-side code; CDP still reports the canonical `key`
    // ("Control") in the event payload.
    Control: ["ControlLeft", 17],
    Alt: ["AltLeft", 18],
    Shift: ["ShiftLeft", 16],
    Meta: ["MetaLeft", 91],
    Command: ["MetaLeft", 91],
    Cmd: ["MetaLeft", 91],
  };
  // Named keys are matched case-insensitively so lowercase chords such as
  // `ctrl+arrowleft` still resolve to the right code/vk (#201).
  const namedLower = new Map(
    Object.entries(named).map(([name, details]) => [name.toLowerCase(), details]),
  );
  const special = named[key] ?? namedLower.get(key.toLowerCase());
  if (special) return { code: special[0], windowsVirtualKeyCode: special[1] };
  if (/^[0-9]$/.test(key)) {
    return { code: `Digit${key}`, windowsVirtualKeyCode: key.charCodeAt(0) };
  }
  if (/^[a-zA-Z]$/.test(key)) {
    const upper = key.toUpperCase();
    return { code: `Key${upper}`, windowsVirtualKeyCode: upper.charCodeAt(0) };
  }
  // US-layout punctuation keys. The physical `code`/vk stay unshifted even when
  // Shift produces the shifted character (e.g. Shift+"/" -> key "?" but
  // code "Slash", vk 191). Without these, Chrome reports an empty `code` and
  // keyCode 0 for synthetic punctuation events (#210 real-page check).
  const punctuation: Record<string, [string, number]> = {
    "`": ["Backquote", 192],
    "-": ["Minus", 189],
    "=": ["Equal", 187],
    "[": ["BracketLeft", 219],
    "]": ["BracketRight", 221],
    "\\": ["Backslash", 220],
    ";": ["Semicolon", 186],
    "'": ["Quote", 222],
    ",": ["Comma", 188],
    ".": ["Period", 190],
    "/": ["Slash", 191],
  };
  const punct = punctuation[key];
  if (punct) return { code: punct[0], windowsVirtualKeyCode: punct[1] };
  return { code: key, windowsVirtualKeyCode: 0 };
}

/**
 * Minimal US-layout Shift map for printable main keys (#210).
 *
 * CDP does not derive the produced character from `code` + the Shift modifier
 * bit the way the real keyboard pipeline does: the page observes the `key`
 * field and the `char` event's `text` we send. Without this table,
 * `press "Shift+1"` dispatched `key:"1", text:"1"` and inserted "1".
 *
 * Only the US ANSI layout is covered; non-US layouts and IME composition are
 * intentionally out of scope.
 */
const US_SHIFTED_KEYS: Record<string, string> = {
  "1": "!",
  "2": "@",
  "3": "#",
  "4": "$",
  "5": "%",
  "6": "^",
  "7": "&",
  "8": "*",
  "9": "(",
  "0": ")",
  "`": "~",
  "-": "_",
  "=": "+",
  "[": "{",
  "]": "}",
  "\\": "|",
  ";": ":",
  "'": '"',
  ",": "<",
  ".": ">",
  "/": "?",
};

/**
 * Return the character a printable main key produces with Shift held on a US
 * layout. The original key is returned when Shift is not held, when a
 * Ctrl/Alt/Meta shortcut modifier is also held (those chords keep the physical
 * key and never emit a `char` event — #201), or when the key has no shift
 * mapping. Letters are uppercased; digits and punctuation use
 * {@link US_SHIFTED_KEYS}.
 */
export function shiftedPrintableKey(
  key: string,
  modifiers: readonly ModifierName[],
): string {
  if (!modifiers.includes("Shift")) return key;
  if (
    modifiers.some(
      (name) => name === "Control" || name === "Alt" || name === "Meta",
    )
  ) {
    return key;
  }
  if (US_SHIFTED_KEYS[key] !== undefined) return US_SHIFTED_KEYS[key];
  if (/^[a-z]$/.test(key)) return key.toUpperCase();
  return key;
}

/**
 * Attached to Ctrl/Cmd+V responses (#201). CDP-synthesized key events do not
 * reliably run the browser's native clipboard-paste pipeline, and the page
 * context's `navigator.clipboard.readText()` is commonly rejected with
 * NotAllowedError. We still dispatch the chord (a focused real Chrome may
 * handle it), but never emit a `char` event for a shortcut modifier, and point
 * callers at the reliable value-setting paths.
 */
const PASTE_NOTE_WARNING =
  "press 的 Ctrl/Cmd+V 是合成按键，浏览器不一定执行原生剪贴板粘贴（页面内 navigator.clipboard.readText() 也常被剪贴板权限拒绝），且不会把字面 V 输入目标框。若目标框没有出现剪贴板内容，请改用 fill <ref> <text>（底层 Input.insertText）；React 等受控组件可用原生 setter 赋值并派发 input 事件，详见 skills/bb-browser/SKILL.md 的「press 组合键与粘贴限制」与「敏感值跨 tab 传值」两节。";

export async function getAttributeValue(
  cdp: CdpConnection,
  targetId: string,
  backendNodeId: number,
  attribute: string,
  sessionId?: string,
): Promise<string> {
  if (attribute === "html") {
    const resolved = await sendOnFrameSession<{ object: { objectId: string } }>(
      cdp,
      targetId,
      sessionId,
      "DOM.resolveNode",
      { backendNodeId },
    );
    const call = await sendOnFrameSession<{ result: { value?: string | null } }>(
      cdp,
      targetId,
      sessionId,
      "Runtime.callFunctionOn",
      {
        objectId: resolved.object.objectId,
        // `html` is not an attribute name — read the serialized element instead.
        functionDeclaration: `function() { return typeof this.outerHTML === 'string' ? this.outerHTML : null; }`,
        returnByValue: true,
      },
    );
    const html = call.result?.value;
    // Text nodes and other non-Element objects have no outerHTML; an empty
    // string would be indistinguishable from "the element is empty".
    if (typeof html !== "string") throw new Error("Element has no HTML");
    return html;
  }
  if (attribute === "text") {
    const resolved = await sendOnFrameSession<{ object: { objectId: string } }>(
      cdp,
      targetId,
      sessionId,
      "DOM.resolveNode",
      { backendNodeId },
    );
    const call = await sendOnFrameSession<{ result: { value: string } }>(
      cdp,
      targetId,
      sessionId,
      "Runtime.callFunctionOn",
      {
        objectId: resolved.object.objectId,
        functionDeclaration: `function() { return (this instanceof HTMLElement ? this.innerText : this.textContent || '').trim(); }`,
        returnByValue: true,
      },
    );
    return String(call.result.value ?? "");
  }
  if (attribute === "value") {
    const resolved = await sendOnFrameSession<{ object: { objectId: string } }>(
      cdp,
      targetId,
      sessionId,
      "DOM.resolveNode",
      { backendNodeId },
    );
    const call = await sendOnFrameSession<{
      result?: { value?: string };
      exceptionDetails?: { text?: string; exception?: { description?: string } };
    }>(cdp, targetId, sessionId, "Runtime.callFunctionOn", {
      objectId: resolved.object.objectId,
      functionDeclaration: `function() {
        const tag = String(this.tagName || this.nodeName || '').toLowerCase();
        if (
          tag === 'input' ||
          tag === 'textarea' ||
          tag === 'select' ||
          tag === 'option' ||
          tag === 'progress' ||
          tag === 'meter'
        ) {
          return this.value != null ? String(this.value) : '';
        }
        return (typeof this.getAttribute === 'function' ? this.getAttribute('value') : null) || '';
      }`,
      returnByValue: true,
    });
    if (call.exceptionDetails) {
      throw new Error(
        call.exceptionDetails.exception?.description ||
          call.exceptionDetails.text ||
          "Failed to read element value",
      );
    }
    return String(call.result?.value ?? "");
  }
  const result = await sendOnFrameSession<{ object: { objectId: string } }>(
    cdp,
    targetId,
    sessionId,
    "DOM.resolveNode",
    { backendNodeId },
  );
  const call = await sendOnFrameSession<{ result: { value: string } }>(
    cdp,
    targetId,
    sessionId,
    "Runtime.callFunctionOn",
    {
      objectId: result.object.objectId,
      functionDeclaration: `function() { if (${JSON.stringify(attribute)} === 'url') return this.href || this.src || location.href; if (${JSON.stringify(attribute)} === 'title') return document.title; return this.getAttribute(${JSON.stringify(attribute)}) || ''; }`,
      returnByValue: true,
    },
  );
  return String(call.result.value ?? "");
}

// ---------------------------------------------------------------------------
// Static asset detection (shared by trace --exclude-static and network --exclude-static)
// ---------------------------------------------------------------------------

function isStaticAsset(url: string): boolean {
  if (url.includes("/_next/static/")) return true;
  const ext = url.split("?")[0].split("#")[0].split(".").pop()?.toLowerCase();
  return ["js", "css", "png", "jpg", "jpeg", "gif", "svg", "ico", "woff", "woff2", "ttf", "eot", "map"].includes(ext || "");
}

// Trace state is now managed by TabStateManager.traceSession

// ---------------------------------------------------------------------------
// Domain-based tab routing
// ---------------------------------------------------------------------------

function hasAsciiControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/**
 * Validate and normalize a bare hostname passed to `eval --domain`.
 * Rejects URL components (scheme, credentials, port, path, query, fragment),
 * whitespace/control characters, and non-canonical host spellings so untrusted
 * input cannot inject arbitrary URLs into `Target.createTarget`.
 */
function normalizeAndValidateDomain(rawDomain: unknown): string {
  if (typeof rawDomain !== "string") {
    throw new Error(`Invalid domain: expected a bare hostname, got ${describeInvalidValue(rawDomain)}`);
  }
  const trimmed = rawDomain.trim();
  if (!trimmed || /[\s@:/?#\\]/.test(trimmed) || hasAsciiControlChar(trimmed)) {
    throw new Error(`Invalid domain: ${JSON.stringify(rawDomain)}. Expected a bare hostname without scheme, port, path, query, or fragment.`);
  }

  let parsed: URL;
  try {
    parsed = new URL(`https://${trimmed}`);
  } catch {
    throw new Error(`Invalid domain: ${JSON.stringify(rawDomain)}. Expected a valid hostname.`);
  }

  if (
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.port !== "" ||
    parsed.search !== "" ||
    parsed.hash !== "" ||
    parsed.pathname !== "/"
  ) {
    throw new Error(`Invalid domain: ${JSON.stringify(rawDomain)}. Expected a bare hostname without credentials, port, path, query, or fragment.`);
  }

  // Normalize case and a single trailing FQDN root dot consistently with parseHostname.
  const normalizedInput = trimmed.toLowerCase().replace(/\.$/, "");
  const normalizedHost = parsed.hostname.toLowerCase().replace(/\.$/, "");
  if (
    !normalizedInput ||
    normalizedInput.startsWith(".") ||
    normalizedInput.endsWith(".") ||
    normalizedInput.includes("..") ||
    normalizedHost !== normalizedInput
  ) {
    throw new Error(`Invalid domain: ${JSON.stringify(rawDomain)}. Expected a valid bare hostname.`);
  }

  return normalizedHost;
}

/**
 * Check if a tab's URL hostname matches a domain (exact or subdomain).
 */
function matchTabDomain(tabUrl: string, domain: string): boolean {
  try {
    const hostname = new URL(tabUrl).hostname.toLowerCase().replace(/\.$/, "");
    return hostname === domain || hostname.endsWith("." + domain);
  } catch {
    return false;
  }
}

/**
 * Resolve a tab by domain: find an existing tab matching the domain, or
 * create a new one.  Returns the targetId, shortId, and TabState.
 */
async function resolveTabByDomain(
  cdp: CdpConnection,
  domain: string,
  source: InvokeSource,
  sessionName?: string,
  options?: { resolveAddresses?: AddressResolver; allowedDomains?: readonly string[] },
): Promise<{ targetId: string; shortId: string; tab: TabState }> {
  const validatedDomain = normalizeAndValidateDomain(domain);
  const effectiveAllowedDomains = options?.allowedDomains ?? cdp.allowedDomains;

  // Search existing tabs in the requested session scope for a hostname match
  const resolveSession = (t: { id: string; browserContextId?: string }): string | undefined =>
    typeof cdp.resolveTargetSession === "function"
      ? cdp.resolveTargetSession(t as Parameters<CdpConnection["resolveTargetSession"]>[0])
      : undefined;
  const allPageTargets = (await cdp.getTargets()).filter(t => t.type === "page");
  const scopedTargets = sessionName
    ? allPageTargets.filter(t => resolveSession(t) === sessionName)
    : allPageTargets.filter(t => resolveSession(t) === undefined);

  for (const t of scopedTargets) {
    if (matchTabDomain(t.url, validatedDomain)) {
      await cdp.attachAndEnable(t.id);
      const tabState = cdp.tabManager.getTab(t.id);
      if (tabState) {
        return { targetId: t.id, shortId: tabState.shortId, tab: tabState };
      }
    }
  }

  // No matching tab — guard URL before creating a new target and waiting for initial load
  const url = await guardNavigationUrl(
    `https://${validatedDomain}`,
    source,
    options?.resolveAddresses,
    effectiveAllowedDomains,
  );
  const created = await createAttachedBlankTarget(cdp, {
    sessionName,
    navigateUrl: url,
  });

  // Wait for the page to reach a loadable state (DOMContentLoaded or timeout)
  const LOAD_TIMEOUT = 10_000;
  await Promise.race([
    new Promise<void>(resolve => {
      const check = (): void => {
        const tab = cdp.tabManager.getTab(created.targetId);
        // Consider loaded once the TabStateManager has tracked the new target
        if (tab) {
          resolve();
          return;
        }
        setTimeout(check, 200);
      };
      // Give CDP events a tick to propagate the new target
      setTimeout(check, 500);
    }),
    new Promise<void>(resolve => setTimeout(resolve, LOAD_TIMEOUT)),
  ]);

  // Additional settle time for JS-heavy pages
  await new Promise(resolve => setTimeout(resolve, 2000));

  const tabState = cdp.tabManager.getTab(created.targetId);
  if (!tabState) throw new Error(`Failed to create tab for domain: ${domain}`);

  return { targetId: created.targetId, shortId: tabState.shortId, tab: tabState };
}

// ---------------------------------------------------------------------------
// Main dispatch
// ---------------------------------------------------------------------------

/**
 * Navigation guard. The URL is normalized through the shared `normalizeNavigationUrl`
 * so `open` and `goto` behave the same; scheme policy is synchronous, and remote
 * callers additionally get their host resolved so a name pointing at loopback or
 * the LAN is refused before CDP ever sees it. Returns the normalized URL to navigate.
 */
async function guardNavigationUrl(
  rawUrl: unknown,
  source: InvokeSource,
  resolveAddresses?: AddressResolver,
  allowedDomains?: readonly string[],
): Promise<string> {
  const url = typeof rawUrl === "string" ? normalizeNavigationUrl(rawUrl) : rawUrl;
  assertNavigableUrl(url, source);
  if (typeof url === "string") {
    assertDomainAllowed(url, allowedDomains);
  }
  if (source !== "hub" || typeof url !== "string") return url as string;
  await assertRemoteUrlPublic(url, process.env, resolveAddresses);
  return url;
}

/**
 * Post-`ensurePageTarget` methods exempt from the centralized current-tab
 * `guardRemotePageUrl` check because they do not read or interact with the
 * current tab's page content before navigating or closing.
 * - `open` and `goto` enforce `guardNavigationUrl` on their destination URL.
 * - `close` closes the target without inspecting page content.
 */
const REMOTE_PAGE_URL_GUARD_EXEMPT_METHODS = new Set<string>([
  "open",
  "goto",
  "close",
]);

/**
 * Validate the current or target page URL for remote Hub callers before
 * executing tab observation, interaction, or history commands.
 */
async function guardRemotePageUrl(
  url: string | undefined,
  source: InvokeSource,
  resolveAddresses?: AddressResolver,
  allowedDomains?: readonly string[],
): Promise<void> {
  if (source !== "hub") return;
  const trimmed = url?.trim() ?? "";
  if (!trimmed || /^about:blank([?#].*)?$/i.test(trimmed)) return;
  assertNavigableUrl(trimmed, source);
  assertDomainAllowed(trimmed, allowedDomains);
  await assertRemoteUrlPublic(trimmed, process.env, resolveAddresses);
}

/**
 * Validate the destination history entry URL via `Page.getNavigationHistory`
 * before executing `back` or `forward` for remote Hub callers.
 */
async function guardHistoryNavigation(
  cdp: CdpConnection,
  targetId: string,
  direction: "back" | "forward",
  source: InvokeSource,
  resolveAddresses?: AddressResolver,
  allowedDomains?: readonly string[],
): Promise<void> {
  if (source !== "hub") return;
  const history = await cdp.sessionCommand<{
    currentIndex?: number;
    entries?: Array<{ id?: number; url?: string }>;
  }>(targetId, "Page.getNavigationHistory", {});
  const currentIndex = typeof history?.currentIndex === "number" ? history.currentIndex : -1;
  const entries = Array.isArray(history?.entries) ? history.entries : [];
  const targetIndex = direction === "back" ? currentIndex - 1 : currentIndex + 1;
  if (targetIndex >= 0 && targetIndex < entries.length) {
    await guardRemotePageUrl(entries[targetIndex]?.url, source, resolveAddresses, allowedDomains);
  }
}

const MAX_SOURCE_GREP_SCRIPT_BYTES = 2 * 1024 * 1024;
const MAX_SOURCE_GREP_LINE_CHUNK = 8192;
const MAX_SOURCE_GREP_MATCHES_PER_SCRIPT = 100;
const MAX_SOURCE_GREP_TOTAL_MATCHES = 500;
const SOURCE_GREP_WORKER_TIMEOUT_MS = 500;

function grepScriptContentLiteral(
  content: string,
  needleLower: string,
  maxMatches: number,
): string[] {
  const bounded =
    content.length > MAX_SOURCE_GREP_SCRIPT_BYTES
      ? content.slice(0, MAX_SOURCE_GREP_SCRIPT_BYTES)
      : content;
  const lines = bounded.split("\n");
  const matches: string[] = [];
  const overlap = Math.min(needleLower.length, 256);

  for (const line of lines) {
    if (matches.length >= maxMatches) break;
    if (line.length <= MAX_SOURCE_GREP_LINE_CHUNK) {
      if (line.toLowerCase().includes(needleLower)) {
        matches.push(line.trim().slice(0, 200));
      }
      continue;
    }
    // Minified single-line bundle: scan in bounded chunks with overlap.
    const step = Math.max(1, MAX_SOURCE_GREP_LINE_CHUNK - overlap);
    for (let offset = 0; offset < line.length && matches.length < maxMatches; offset += step) {
      const chunk = line.slice(offset, offset + MAX_SOURCE_GREP_LINE_CHUNK);
      const hitIdx = chunk.toLowerCase().indexOf(needleLower);
      if (hitIdx >= 0) {
        const start = Math.max(0, hitIdx - 40);
        matches.push(chunk.slice(start, start + 200).trim());
        break;
      }
    }
  }
  return matches;
}

const SOURCE_GREP_WORKER_CODE = `
const { parentPort, workerData } = require("node:worker_threads");
const {
  pattern,
  scripts,
  maxBytes,
  maxLineChunk,
  maxMatchesPerScript,
  maxTotalMatches,
} = workerData;

const regex = new RegExp(pattern, "i");
const results = [];
let totalMatches = 0;

for (const script of scripts) {
  if (totalMatches >= maxTotalMatches) break;
  const raw = typeof script.content === "string" ? script.content : "";
  const bounded = raw.length > maxBytes ? raw.slice(0, maxBytes) : raw;
  const lines = bounded.split("\\n");
  const matches = [];
  const limit = Math.min(maxMatchesPerScript, maxTotalMatches - totalMatches);

  for (const line of lines) {
    if (matches.length >= limit) break;
    if (line.length <= maxLineChunk) {
      if (regex.test(line)) {
        matches.push(line.trim().slice(0, 200));
      }
      continue;
    }
    const step = Math.max(1, maxLineChunk - 256);
    for (let offset = 0; offset < line.length && matches.length < limit; offset += step) {
      const chunk = line.slice(offset, offset + maxLineChunk);
      const match = regex.exec(chunk);
      if (match) {
        const start = Math.max(0, match.index - 40);
        matches.push(chunk.slice(start, start + 200).trim());
        break;
      }
    }
  }
  if (matches.length > 0) {
    totalMatches += matches.length;
    results.push({ idx: script.idx, url: script.url, matches });
  }
}

parentPort.postMessage(results);
`;

async function grepScriptsInWorker(
  pattern: string,
  scripts: Array<{ idx: number; url: string; content: string }>,
  timeoutMs: number = SOURCE_GREP_WORKER_TIMEOUT_MS,
): Promise<Array<{ idx: number; url: string; matches: string[] }>> {
  if (scripts.length === 0) return [];
  return new Promise((resolve, reject) => {
    const worker = new Worker(SOURCE_GREP_WORKER_CODE, {
      eval: true,
      workerData: {
        pattern,
        scripts,
        maxBytes: MAX_SOURCE_GREP_SCRIPT_BYTES,
        maxLineChunk: MAX_SOURCE_GREP_LINE_CHUNK,
        maxMatchesPerScript: MAX_SOURCE_GREP_MATCHES_PER_SCRIPT,
        maxTotalMatches: MAX_SOURCE_GREP_TOTAL_MATCHES,
      },
    });
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };
    const timer = setTimeout(() => {
      finish(() => {
        void worker.terminate().catch(() => {});
        reject(new Error(`Source grep timed out after ${timeoutMs}ms (pattern too complex)`));
      });
    }, timeoutMs);
    timer.unref?.();

    worker.once("message", (results: Array<{ idx: number; url: string; matches: string[] }>) => {
      finish(() => {
        void worker.terminate().catch(() => {});
        resolve(results);
      });
    });
    worker.once("error", (err) => {
      finish(() => {
        void worker.terminate().catch(() => {});
        reject(err);
      });
    });
    worker.once("exit", (code) => {
      finish(() => {
        if (code !== 0) {
          reject(new Error(`Source grep worker exited with code ${code}`));
        } else {
          resolve([]);
        }
      });
    });
  });
}

function resolveOriginSafe(url?: string): string | undefined {
  if (!url) return undefined;
  try {
    const parsed = new URL(url);
    return parsed.origin && parsed.origin !== "null" ? parsed.origin : undefined;
  } catch {
    return undefined;
  }
}

function wrapContentIfEnabled(
  content: string,
  nonce: string | undefined,
  type: string,
  url?: string,
): string {
  if (!nonce) return content;
  return wrapWithContentBoundary(content, nonce, {
    type,
    origin: resolveOriginSafe(url),
  });
}

function wrapEvalResultIfEnabled(
  result: unknown,
  nonce: string | undefined,
  url?: string,
): unknown {
  if (!nonce) return result;
  const serialized = typeof result === "string" ? result : JSON.stringify(result);
  return wrapWithContentBoundary(serialized ?? "undefined", nonce, {
    type: "eval",
    origin: resolveOriginSafe(url),
  });
}

/**
 * Central response boundary sanitizer for diagnostic read commands.
 * Wraps untrusted page-controlled text fields in `networkRequests` (`responseBody`),
 * `consoleMessages` (`text`), `jsErrors` (`message`, `stackTrace`), and
 * `sourceResults` (`matches` items) when `--content-boundaries` is active,
 * without mutating TabState ring buffers or changing response schemas.
 */
function applyDiagnosticContentBoundaries(
  response: Response,
  nonce: string | undefined,
  pageUrl?: string,
): Response {
  if (!nonce || response.error || !response.result) return response;
  const result = response.result as ExtResponseData;
  let updated: ExtResponseData | null = null;

  if (Array.isArray(result.networkRequests)) {
    let changed = false;
    const wrapped = result.networkRequests.map((entry) => {
      if (typeof entry.responseBody !== "string") return entry;
      changed = true;
      return {
        ...entry,
        responseBody: wrapContentIfEnabled(
          entry.responseBody,
          nonce,
          "network:responseBody",
          entry.url || pageUrl,
        ),
      };
    });
    if (changed) {
      updated = { ...(updated ?? result), networkRequests: wrapped };
    }
  }

  if (Array.isArray(result.consoleMessages) && result.consoleMessages.length > 0) {
    const wrapped = result.consoleMessages.map((entry) => ({
      ...entry,
      text: wrapContentIfEnabled(entry.text, nonce, "console:text", entry.url || pageUrl),
    }));
    updated = { ...(updated ?? result), consoleMessages: wrapped };
  }

  if (Array.isArray(result.jsErrors) && result.jsErrors.length > 0) {
    const wrapped = result.jsErrors.map((entry) => ({
      ...entry,
      message: wrapContentIfEnabled(
        entry.message,
        nonce,
        "errors:message",
        entry.url || pageUrl,
      ),
      ...(typeof entry.stackTrace === "string"
        ? {
            stackTrace: wrapContentIfEnabled(
              entry.stackTrace,
              nonce,
              "errors:stackTrace",
              entry.url || pageUrl,
            ),
          }
        : {}),
    }));
    updated = { ...(updated ?? result), jsErrors: wrapped };
  }

  if (Array.isArray(result.sourceResults) && result.sourceResults.length > 0) {
    const wrapped = result.sourceResults.map((entry) => ({
      ...entry,
      matches: entry.matches.map((match) =>
        wrapContentIfEnabled(
          match,
          nonce,
          "source:grep",
          entry.url.startsWith("http://") || entry.url.startsWith("https://")
            ? entry.url
            : pageUrl,
        ),
      ),
    }));
    updated = { ...(updated ?? result), sourceResults: wrapped };
  }

  return updated ? { ...response, result: updated as ResponseData } : response;
}

/**
 * Resolve a CSS selector (or one of several candidate selectors) to a CDP
 * `backendNodeId` without passing any secret values into page JS.
 */
async function findInputBackendNodeId(
  cdp: CdpConnection,
  targetId: string,
  selectors: readonly string[],
): Promise<number | null> {
  const doc = await cdp.sessionCommand<{ root: { nodeId: number } }>(
    targetId,
    "DOM.getDocument",
    { depth: 0 },
  );
  for (const selector of selectors) {
    try {
      const queried = await cdp.sessionCommand<{ nodeId: number }>(
        targetId,
        "DOM.querySelector",
        { nodeId: doc.root.nodeId, selector },
      );
      if (queried.nodeId) {
        const described = await cdp.sessionCommand<{ node: { backendNodeId: number } }>(
          targetId,
          "DOM.describeNode",
          { nodeId: queried.nodeId },
        );
        if (described.node?.backendNodeId) {
          return described.node.backendNodeId;
        }
      }
    } catch {
      // Try next candidate selector
    }
  }
  return null;
}

function scrubSecretFromMessage(message: string, secret: string): string {
  if (!secret) return message;
  return message.split(secret).join("[REDACTED]");
}

const DEFAULT_USERNAME_SELECTORS = [
  'input[autocomplete="username"]',
  'input[type="email"]',
  'input[name*="user" i]',
  'input[name*="email" i]',
  'input[name*="login" i]',
  'input[id*="user" i]',
  'input[id*="email" i]',
  'input[type="text"]',
];

const DEFAULT_PASSWORD_SELECTORS = [
  'input[type="password"]',
  'input[autocomplete="current-password"]',
  'input[name*="pass" i]',
];

const DEFAULT_SUBMIT_SELECTORS = [
  'button[type="submit"]',
  'input[type="submit"]',
  'form button:not([type="button"]):not([type="reset"])',
];

async function handleAuthLogin(
  cdp: CdpConnection,
  target: { id: string; url: string },
  tab: TabState,
  request: Request,
  vaultOptions?: VaultOptions,
): Promise<Response> {
  const profileName = request.profile?.trim();
  if (!profileName) {
    return fail("Missing profile name for auth login");
  }

  let profile;
  try {
    profile = await getVaultProfileAsync(profileName, vaultOptions);
  } catch (error) {
    return fail(error);
  }
  if (!profile) {
    return fail(`Auth profile "${profileName}" not found in vault`);
  }

  // Verify active page origin matches the stored profile origin before touching any input.
  let currentUrl = target.url;
  try {
    const liveHref = await cdp.evaluate<string>(target.id, "location.href", true);
    if (typeof liveHref === "string" && liveHref) {
      currentUrl = liveHref;
    }
  } catch {
    // Fall back to target.url if page evaluation is unavailable
  }

  const currentOrigin = resolveOriginSafe(currentUrl);
  if (!currentOrigin || currentOrigin !== profile.origin) {
    return fail(
      `Origin mismatch for auth profile "${profile.name}": active page origin is ` +
        `"${currentOrigin ?? currentUrl}", expected "${profile.origin}". Refusing to fill credentials.`,
    );
  }

  const usernameSelectors = profile.usernameSelector
    ? [profile.usernameSelector]
    : DEFAULT_USERNAME_SELECTORS;
  const passwordSelectors = profile.passwordSelector
    ? [profile.passwordSelector]
    : DEFAULT_PASSWORD_SELECTORS;

  try {
    const usernameNodeId = await findInputBackendNodeId(cdp, target.id, usernameSelectors);
    if (!usernameNodeId) {
      return fail(
        `Could not locate username field for profile "${profile.name}"` +
          (profile.usernameSelector ? ` (selector: ${profile.usernameSelector})` : ""),
      );
    }

    const passwordNodeId = await findInputBackendNodeId(cdp, target.id, passwordSelectors);
    if (!passwordNodeId) {
      return fail(
        `Could not locate password field for profile "${profile.name}"` +
          (profile.passwordSelector ? ` (selector: ${profile.passwordSelector})` : ""),
      );
    }

    await ensureSoftFocus(cdp, target.id);
    await insertTextIntoNode(cdp, target.id, usernameNodeId, profile.username, true);
    await insertTextIntoNode(cdp, target.id, passwordNodeId, profile.password, true);

    let submitted = false;
    if (!request.noSubmit) {
      const submitSelectors = profile.submitSelector
        ? [profile.submitSelector]
        : DEFAULT_SUBMIT_SELECTORS;
      const submitNodeId = await findInputBackendNodeId(cdp, target.id, submitSelectors);
      if (submitNodeId) {
        const resolved = await cdp.sessionCommand<{ object: { objectId: string } }>(
          target.id,
          "DOM.resolveNode",
          { backendNodeId: submitNodeId },
        );
        await cdp.sessionCommand(target.id, "Runtime.callFunctionOn", {
          objectId: resolved.object.objectId,
          functionDeclaration: "function() { if (typeof this.click === 'function') this.click(); }",
          returnByValue: true,
        });
        submitted = true;
      }
    }

    // Record action WITHOUT any plaintext credentials or username values.
    const seq = tab.recordAction({ action: "auth_login", url: currentOrigin });
    return ok({
      tab: tab.shortId,
      seq,
      authResult: {
        profile: profile.name,
        origin: currentOrigin,
        username: profile.username,
        submitted,
      },
    });
  } catch (error) {
    const rawMsg = error instanceof Error ? error.message : String(error);
    return fail(scrubSecretFromMessage(rawMsg, profile.password));
  }
}

/**
 * Per-request execution budget (#183).
 *
 * Only `eval` may override the daemon-wide COMMAND_TIMEOUT via
 * `request.timeoutMs` (from `eval --timeout <ms>`); other commands ignore the
 * field so a generic request cannot stretch their budget. Invalid values fail
 * loudly instead of silently falling back to the default.
 */
export function resolveRequestTimeoutMs(
  request: Pick<Request, "method" | "timeoutMs">,
): number {
  if (
    (request.method !== "eval" && request.method !== "download") ||
    request.timeoutMs === undefined
  ) {
    return COMMAND_TIMEOUT;
  }
  const timeoutMs = request.timeoutMs;
  if (
    typeof timeoutMs !== "number" ||
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs < 0 ||
    timeoutMs > MAX_TIMEOUT_MS
  ) {
    throw new Error(
      `--timeout must be a safe integer between 0 and ${MAX_TIMEOUT_MS}ms, got ${JSON.stringify(timeoutMs)}`,
    );
  }
  return timeoutMs;
}

/**
 * Run an `eval` script on a tab, honoring the frame selected by `frame`.
 *
 * `Runtime.evaluate` has no `frameId` parameter: it needs the default execution
 * context id of the frame. `frame` only records `tab.activeFrameId` (and DOM
 * commands pass it as a `frameId` param), so without this lookup `eval` kept
 * running in the main frame after switching to an iframe (#179). A frame whose
 * context is gone (navigated away or removed) fails with an actionable message
 * instead of silently evaluating in the wrong document.
 *
 * The request budget (`--timeout`, #183) is passed to the CDP command itself:
 * otherwise `Runtime.evaluate` would still abort at the connection default
 * while the HTTP layer waits for a longer override.
 */
async function runEvalScript(
  cdp: CdpConnection,
  targetId: string,
  tab: TabState,
  request: Request,
): Promise<unknown> {
  if (!request.script) throw new Error("Missing script parameter");
  if (request.scoped !== undefined && typeof request.scoped !== "boolean") {
    throw new Error(`--scoped must be a boolean, got ${describeInvalidValue(request.scoped)}`);
  }
  const timeoutMs = resolveRequestTimeoutMs(request);
  // If args are provided, wrap the script in an IIFE that receives them.
  let script = request.script;
  if (request.args !== undefined) {
    const argsJson = JSON.stringify(request.args);
    script = `(async function(){return (${script})(${argsJson});})()`;
  }
  if (request.scoped) {
    // `--scoped` runs the final script through direct eval inside an arrow
    // function: top-level let/const/class/var declarations stay in that call's
    // function scope (and a "use strict" directive still applies), while direct
    // eval returns the script's completion value unlike a plain IIFE wrapper.
    script = `(() => eval(${JSON.stringify(script)}))()`;
  }
  const frameTarget = await resolveActiveFrameTarget(cdp, targetId, tab);
  try {
    if (
      frameTarget.isOopif &&
      frameTarget.sessionId &&
      typeof cdp.evaluateJsonSafeInSession === "function"
    ) {
      return await cdp.evaluateJsonSafeInSession(
        frameTarget.sessionId,
        script,
        frameTarget.contextId,
        timeoutMs,
      );
    }
    return await cdp.evaluateJsonSafe(targetId, script, frameTarget.contextId, timeoutMs);
  } catch (error) {
    // Direct dispatchRequest callers (Hub provider, tests) have no HTTP
    // wrapper timeout; give them the same actionable timeout message.
    if (
      error instanceof Error &&
      error.message === `Runtime.evaluate: timed out after ${timeoutMs}ms`
    ) {
      throw new Error(formatEvalTimeoutMessage(timeoutMs));
    }
    // Top-level lexical declarations persist in the tab's page scope, so a
    // second eval with the same const/let fails. Point at the two fixes.
    if (
      !request.scoped &&
      error instanceof Error &&
      /SyntaxError: Identifier '.*' has already been declared/.test(error.message)
    ) {
      throw new Error(
        `${error.message}\nHint: eval shares the page's top-level scope within a tab, so top-level const/let/class declarations persist across calls. Wrap the code in an IIFE, e.g. (() => { ... })(), or add --scoped to evaluate it in an isolated scope.`,
      );
    }
    throw error;
  }
}

/** How long `check`/`uncheck` waits for the page to reflect the new state. */
const CHECK_VERIFY_TIMEOUT_MS = 800;
/** Poll interval while waiting for a framework (React etc.) state update. */
const CHECK_VERIFY_INTERVAL_MS = 50;

/**
 * Page-side script for `check` / `uncheck`: read the real state, toggle only
 * when needed, and report how the element exposes it.
 *
 * Native inputs and ARIA widgets are toggled with `click()` so framework
 * handlers (React's onChange listens to click) see the same path a user does.
 * Setting `.checked` directly + dispatching change (the old behaviour) is kept
 * only for custom elements exposing a boolean `checked` property.
 */
const CHECK_APPLY_SCRIPT = `function(desired) {
  // __bbCheckApply
  const tag = String(this.tagName || '').toLowerCase();
  const type = String((this.getAttribute && this.getAttribute('type')) || '').toLowerCase();
  const role = String((this.getAttribute && this.getAttribute('role')) || '').toLowerCase();
  const aria = this.getAttribute ? this.getAttribute('aria-checked') : null;
  const isInput = tag === 'input';
  const isNative = isInput && (type === 'checkbox' || type === 'radio');
  const kind = isNative
    ? 'native'
    : (aria === 'true' || aria === 'false' || aria === 'mixed'
      ? 'aria'
      // Every <input> has a boolean .checked property, including text/hidden/
      // range. Only non-input custom elements may expose one as their state.
      : (!isInput && typeof this.checked === 'boolean' ? 'property' : 'none'));
  const read = () => {
    if (kind === 'native' || kind === 'property') return this.checked ? 'true' : 'false';
    if (kind === 'aria') {
      const now = this.getAttribute('aria-checked');
      return now === 'true' || now === 'false' || now === 'mixed' ? now : null;
    }
    return null;
  };
  const before = read();
  const disabledFieldset = typeof this.closest === 'function' ? this.closest('fieldset[disabled]') : null;
  const inDisabledFieldset = !!disabledFieldset && !(
    typeof disabledFieldset.querySelector === 'function' &&
    disabledFieldset.querySelector(':scope > legend') &&
    disabledFieldset.querySelector(':scope > legend').contains(this)
  );
  const isInert = !!(
    this.inert === true ||
    (typeof this.closest === 'function' && this.closest('[inert]'))
  );
  const result = {
    kind,
    state: before,
    tag,
    type,
    role,
    disabled: !!this.disabled ||
      !!(this.getAttribute && this.getAttribute('aria-disabled') === 'true') ||
      inDisabledFieldset ||
      isInert,
    dispatched: false,
  };
  if (before === null) return result;
  const want = desired ? 'true' : 'false';
  if (before === want) return result;
  if (result.disabled) return result;
  if (kind === 'property' || (isNative && type === 'radio' && !desired)) {
    // Custom checked property, or clearing a radio (a click cannot uncheck one):
    // assign and notify listeners; the daemon verifies the result either way.
    this.checked = desired;
    this.dispatchEvent(new Event('input', { bubbles: true }));
    this.dispatchEvent(new Event('change', { bubbles: true }));
  } else if (typeof this.click === 'function') {
    // Native inputs and ARIA widgets go through click so framework handlers
    // (React's onChange listens to click) see the same path a user does.
    this.click();
  } else {
    // SVG elements and other non-HTMLElement ARIA widgets have no click().
    this.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, composed: true }));
  }
  result.dispatched = true;
  return result;
}`;

/**
 * Page-side read-back of the current checkable state plus connectivity.
 *
 * `connected` guards against reading a detached node after a re-render replaced
 * it: the old node can keep `checked=true` while the live DOM shows unchecked.
 */
const CHECK_READ_SCRIPT = `function() {
  // __bbCheckRead
  const tag = String(this.tagName || '').toLowerCase();
  const type = String((this.getAttribute && this.getAttribute('type')) || '').toLowerCase();
  const aria = this.getAttribute ? this.getAttribute('aria-checked') : null;
  const isInput = tag === 'input';
  let state = null;
  if (isInput && (type === 'checkbox' || type === 'radio')) {
    state = this.checked ? 'true' : 'false';
  } else if (aria === 'true' || aria === 'false' || aria === 'mixed') {
    state = aria;
  } else if (!isInput && typeof this.checked === 'boolean') {
    state = this.checked ? 'true' : 'false';
  }
  return { state, connected: this.isConnected !== false };
}`;

interface CheckableSnapshot {
  kind: "native" | "aria" | "property" | "none";
  state: string | null;
  tag: string;
  type: string;
  role: string;
  disabled: boolean;
  dispatched: boolean;
}

function describeCheckable(probe: CheckableSnapshot): string {
  const parts = [probe.tag || "element"];
  if (probe.type) parts[parts.length - 1] += `[type=${probe.type}]`;
  if (probe.role) parts[parts.length - 1] += `[role=${probe.role}]`;
  if (probe.disabled) parts.push("disabled");
  parts.push(`kind=${probe.kind}`);
  return parts.join(", ");
}

const SCREENSHOT_FORMATS = new Set(["png", "jpeg", "webp"]);

/** Normalize a caller-supplied screenshot format (accepts the common `jpg` alias). */
function normalizeScreenshotFormat(value: unknown): "png" | "jpeg" | "webp" {
  if (value === undefined || value === null || value === "") return "png";
  const fmt = String(value).toLowerCase();
  if (fmt === "jpg") return "jpeg";
  if (SCREENSHOT_FORMATS.has(fmt)) return fmt as "png" | "jpeg" | "webp";
  throw new Error(
    `Unsupported screenshot format "${String(value)}": expected png, jpeg, or webp.`,
  );
}

/** Validate JPEG/WebP quality; PNG is lossless and must not carry a quality value. */
function validateScreenshotQuality(
  format: "png" | "jpeg" | "webp",
  quality: unknown,
): number | undefined {
  if (quality === undefined || quality === null || quality === "") return undefined;
  if (format === "png") {
    throw new Error("--quality is only supported for jpeg/webp screenshots (PNG is lossless).");
  }
  const q = Number(quality);
  if (!Number.isFinite(q) || q < 0 || q > 100) {
    throw new Error(`Invalid --quality ${String(quality)}: expected a number between 0 and 100.`);
  }
  return q;
}

/** Build the CDP `Page.printToPDF` params from a request, validating numeric ranges. */
function buildPdfPrintParams(request: Request): Record<string, unknown> {
  const params: Record<string, unknown> = {};
  const booleanFields: Array<[string, unknown]> = [
    ["landscape", request.landscape],
    ["displayHeaderFooter", request.displayHeaderFooter],
    ["printBackground", request.printBackground],
    ["preferCSSPageSize", request.preferCSSPageSize],
  ];
  for (const [key, value] of booleanFields) {
    if (value === true) params[key] = true;
  }

  const requirePositive = (key: string, value: unknown): void => {
    if (value === undefined || value === null || value === "") return;
    const n = Number(value);
    if (!Number.isFinite(n) || n <= 0) {
      throw new Error(`Invalid PDF ${key} "${String(value)}": expected a positive number.`);
    }
    params[key] = n;
  };
  const requireNonNegative = (key: string, value: unknown): void => {
    if (value === undefined || value === null || value === "") return;
    const n = Number(value);
    if (!Number.isFinite(n) || n < 0) {
      throw new Error(`Invalid PDF ${key} "${String(value)}": expected a non-negative number.`);
    }
    params[key] = n;
  };

  requirePositive("scale", request.scale);
  requirePositive("paperWidth", request.paperWidth);
  requirePositive("paperHeight", request.paperHeight);
  requireNonNegative("marginTop", request.marginTop);
  requireNonNegative("marginBottom", request.marginBottom);
  requireNonNegative("marginLeft", request.marginLeft);
  requireNonNegative("marginRight", request.marginRight);

  if (request.pageRanges !== undefined) {
    const ranges = String(request.pageRanges).trim();
    if (ranges) params.pageRanges = ranges;
  }
  return params;
}

const ELEMENT_CLIP_RECT_FUNCTION = `function() {
  // __bb_element_clip_rect__
  if (typeof this.getBoundingClientRect !== "function") return null;
  const r = this.getBoundingClientRect();
  return { left: r.left, top: r.top, width: r.width, height: r.height };
}`;

/**
 * Resolve a ref's element to page-layout coordinates for `Page.captureScreenshot`
 * `clip` + `captureBeyondViewport`.
 *
 * The element's own rect is viewport-relative inside its frame. For an iframe we
 * add the frame's offset in the top viewport and the top document scroll so the
 * clip is expressed in top-page coordinates. The element's internal iframe
 * scroll is already reflected by `getBoundingClientRect`, so it is not added
 * again. We deliberately do not scroll the element into view: captureBeyondViewport
 * renders the full layout and scrolling would mutate the page.
 */
async function resolveElementClip(
  cdp: CdpConnection,
  targetId: string,
  tab: TabState,
  rawRef: string,
): Promise<{ x: number; y: number; width: number; height: number }> {
  const cleanRef = String(rawRef).replace(/^@/, "");
  if (!cleanRef) throw new Error("Missing element ref for a clipped screenshot.");

  const refInfo = tab.refs[cleanRef];
  const frameId = refInfo?.frameId ?? tab.activeFrameId;
  const frameTarget = frameId
    ? await resolveActiveFrameTarget(cdp, targetId, tab, frameId)
    : await resolveActiveFrameTarget(cdp, targetId, tab);
  const sessionId = frameTarget?.isOopif ? frameTarget.sessionId : undefined;

  const backendNodeId = await parseRef(cdp, targetId, tab, cleanRef);
  const resolved = await sendOnFrameSession<{ object?: { objectId?: string } }>(
    cdp,
    targetId,
    sessionId,
    "DOM.resolveNode",
    { backendNodeId },
  );
  const objectId = resolved.object?.objectId;
  if (!objectId) {
    throw new Error(`Unknown ref ${cleanRef}: could not resolve the element node. Run snapshot first.`);
  }

  const call = await sendOnFrameSession<{
    result?: {
      value?: { left: number; top: number; width: number; height: number } | null;
    };
  }>(cdp, targetId, sessionId, "Runtime.callFunctionOn", {
    objectId,
    functionDeclaration: ELEMENT_CLIP_RECT_FUNCTION,
    returnByValue: true,
  });
  const rect = call.result?.value;
  if (
    !rect ||
    !Number.isFinite(rect.width) ||
    !Number.isFinite(rect.height) ||
    rect.width <= 0 ||
    rect.height <= 0
  ) {
    throw new Error(
      `Element ref ${cleanRef} has no visible bounding box (it may be hidden or display:none).`,
    );
  }

  const topScroll = await cdp
    .evaluate<{ x: number; y: number }>(
      targetId,
      "({ x: window.scrollX || window.pageXOffset || 0, y: window.scrollY || window.pageYOffset || 0 })",
      true,
    )
    .catch(() => ({ x: 0, y: 0 }));

  let offset = { x: 0, y: 0 };
  if (refInfo?.rootChain?.some((step) => step.kind === "frame")) {
    const rootOffset = await frameViewportOffset(cdp, targetId, refInfo.rootChain);
    if (!rootOffset) {
      throw new Error(
        `Could not resolve the iframe position for ref ${cleanRef}. Try 'frame main' or re-run snapshot.`,
      );
    }
    offset = rootOffset;
  } else if (frameId) {
    try {
      offset = await computeFrameViewportOffset(cdp, targetId, tab, frameId);
    } catch {
      offset = { x: 0, y: 0 };
    }
  }

  const x = rect.left + offset.x + (topScroll?.x ?? 0);
  const y = rect.top + offset.y + (topScroll?.y ?? 0);

  if (rect.width > MAX_SCREENSHOT_DIMENSION || rect.height > MAX_SCREENSHOT_DIMENSION) {
    throw screenshotTooLargeError({
      width: Math.ceil(rect.width),
      height: Math.ceil(rect.height),
    });
  }
  return { x, y, width: rect.width, height: rect.height };
}

/**
 * Resolve a CSS selector's bounding rect in top-page coordinates for clipped
 * screenshots (`diff screenshot --selector <sel>`), enforcing MAX_SCREENSHOT_DIMENSION.
 */
async function resolveSelectorClip(
  cdp: CdpConnection,
  targetId: string,
  tab: TabState,
  rawSelector: string,
): Promise<{ x: number; y: number; width: number; height: number }> {
  const selector = rawSelector.trim();
  if (!selector) throw new Error("Missing CSS selector for a clipped screenshot.");

  const frameTarget = await resolveActiveFrameTarget(cdp, targetId, tab);
  const evalScript = `(() => {
    let el;
    try {
      el = document.querySelector(${JSON.stringify(selector)});
    } catch (e) {
      return { error: "Invalid CSS selector: " + (e && e.message ? e.message : String(e)) };
    }
    if (!el) return { error: "Selector matched no elements: " + ${JSON.stringify(selector)} };
    const r = el.getBoundingClientRect();
    return { left: r.left, top: r.top, width: r.width, height: r.height };
  })()`;

  const rect = frameTarget
    ? await evaluateOnFrame<{
        left?: number;
        top?: number;
        width?: number;
        height?: number;
        error?: string;
      }>(cdp, targetId, frameTarget, evalScript, true)
    : await cdp.evaluate<{
        left?: number;
        top?: number;
        width?: number;
        height?: number;
        error?: string;
      }>(targetId, evalScript, true);

  if (rect?.error) {
    throw new Error(rect.error);
  }
  if (
    !rect ||
    !Number.isFinite(rect.width) ||
    !Number.isFinite(rect.height) ||
    (rect.width ?? 0) <= 0 ||
    (rect.height ?? 0) <= 0
  ) {
    throw new Error(
      `Element matching selector "${selector}" has no visible bounding box (it may be hidden or display:none).`,
    );
  }

  const topScroll = await cdp
    .evaluate<{ x: number; y: number }>(
      targetId,
      "({ x: window.scrollX || window.pageXOffset || 0, y: window.scrollY || window.pageYOffset || 0 })",
      true,
    )
    .catch(() => ({ x: 0, y: 0 }));

  let offset = { x: 0, y: 0 };
  if (tab.activeFrameId) {
    try {
      offset = await computeFrameViewportOffset(cdp, targetId, tab, tab.activeFrameId);
    } catch {
      offset = { x: 0, y: 0 };
    }
  }

  const x = (rect.left ?? 0) + offset.x + (topScroll?.x ?? 0);
  const y = (rect.top ?? 0) + offset.y + (topScroll?.y ?? 0);
  const width = rect.width!;
  const height = rect.height!;

  if (width > MAX_SCREENSHOT_DIMENSION || height > MAX_SCREENSHOT_DIMENSION) {
    throw screenshotTooLargeError({
      width: Math.ceil(width),
      height: Math.ceil(height),
    });
  }
  return { x, y, width, height };
}

/**
 * Capture a PNG screenshot buffer from a tab (viewport, fullPage, ref, or selector).
 * Enforces MAX_SCREENSHOT_DIMENSION and supports hidden-tab capture.
 */
async function capturePngScreenshot(
  cdp: CdpConnection,
  targetId: string,
  tab: TabState,
  opts: { fullPage?: boolean; ref?: string; selector?: string },
): Promise<{ base64: string; buffer: Buffer }> {
  const visibilityState = await cdp
    .evaluate<string>(targetId, CLEANUP_HIGHLIGHTS_SCRIPT, true)
    .catch(() => undefined);

  const captureParams: Record<string, unknown> = { format: "png", fromSurface: true };
  let clipSize: ScreenshotClipSize | undefined;

  if (opts.fullPage) {
    const metrics = await cdp.sessionCommand<{
      cssContentSize?: { width: number; height: number };
      contentSize?: { width: number; height: number };
      cssLayoutViewport?: { clientWidth: number; clientHeight: number };
      layoutViewport?: { clientWidth: number; clientHeight: number };
    }>(targetId, "Page.getLayoutMetrics", {});
    const content = metrics.cssContentSize ?? metrics.contentSize;
    const viewport = metrics.cssLayoutViewport ?? metrics.layoutViewport;
    if (content || viewport) {
      const width = Math.max(1, Math.ceil(Math.max(content?.width ?? 0, viewport?.clientWidth ?? 0)));
      const height = Math.max(1, Math.ceil(Math.max(content?.height ?? 0, viewport?.clientHeight ?? 0)));
      if (width > MAX_SCREENSHOT_DIMENSION || height > MAX_SCREENSHOT_DIMENSION) {
        throw new Error(screenshotTooLargeError({ width, height }));
      }
      captureParams.captureBeyondViewport = true;
      captureParams.clip = { x: 0, y: 0, width, height, scale: 1 };
      clipSize = { width, height };
    }
  } else if (opts.ref) {
    const clip = await resolveElementClip(cdp, targetId, tab, opts.ref);
    captureParams.captureBeyondViewport = true;
    captureParams.clip = { x: clip.x, y: clip.y, width: clip.width, height: clip.height, scale: 1 };
    clipSize = { width: clip.width, height: clip.height };
  } else if (opts.selector) {
    const clip = await resolveSelectorClip(cdp, targetId, tab, opts.selector);
    captureParams.captureBeyondViewport = true;
    captureParams.clip = { x: clip.x, y: clip.y, width: clip.width, height: clip.height, scale: 1 };
    clipSize = { width: clip.width, height: clip.height };
  }

  let result: { data: string };
  try {
    result =
      visibilityState === "hidden"
        ? await captureHiddenTabScreenshot(cdp, targetId, captureParams)
        : await cdp.sessionCommand<{ data: string }>(
            targetId,
            "Page.captureScreenshot",
            captureParams,
          );
  } catch (error) {
    const mapped = mapScreenshotCaptureError(error, clipSize);
    if (typeof mapped === "string") throw new Error(mapped);
    throw mapped;
  }

  return {
    base64: result.data,
    buffer: Buffer.from(result.data, "base64"),
  };
}

/**
 * Load and validate a baseline PNG for `diff screenshot`.
 * Remote Hub callers are forbidden from passing raw filesystem paths (`baseline`)
 * and must pass a bounded `baselineBase64` payload instead.
 */
async function loadDiffBaselinePng(
  request: Request,
  source: InvokeSource,
): Promise<Buffer> {
  if (source === "hub" && request.baseline !== undefined) {
    throw new Error(
      "Reading a local --baseline file path is not allowed for remote Hub callers. Provide baselineBase64 instead.",
    );
  }

  if (request.baselineBase64 !== undefined) {
    const raw = String(request.baselineBase64).replace(/^data:image\/png;base64,/i, "").trim();
    if (!raw) {
      throw new Error("baselineBase64 is empty.");
    }
    const maxBase64Chars = Math.ceil((MAX_DIFF_BASELINE_BYTES * 4) / 3) + 16;
    if (raw.length > maxBase64Chars) {
      throw new Error(
        `Baseline PNG payload exceeds maximum size of ${MAX_DIFF_BASELINE_BYTES} bytes (16 MiB).`,
      );
    }
    const buf = Buffer.from(raw, "base64");
    if (buf.byteLength > MAX_DIFF_BASELINE_BYTES) {
      throw new Error(
        `Baseline PNG payload exceeds maximum size of ${MAX_DIFF_BASELINE_BYTES} bytes (16 MiB).`,
      );
    }
    if (!isPngBuffer(buf)) {
      throw new Error("Baseline payload is not a valid PNG image.");
    }
    return buf;
  }

  if (request.baseline) {
    let info;
    try {
      info = await stat(request.baseline);
    } catch {
      throw new Error(`Baseline file not found: ${request.baseline}`);
    }
    if (!info.isFile()) {
      throw new Error(`Baseline path is not a regular file: ${request.baseline}`);
    }
    if (info.size > MAX_DIFF_BASELINE_BYTES) {
      throw new Error(
        `Baseline PNG file exceeds maximum size of ${MAX_DIFF_BASELINE_BYTES} bytes (16 MiB).`,
      );
    }
    const buf = await readFile(request.baseline);
    if (!isPngBuffer(buf)) {
      throw new Error(`Baseline file is not a valid PNG image: ${request.baseline}`);
    }
    return buf;
  }

  throw new Error(
    "Missing baseline PNG: specify --baseline <file> (or baselineBase64 for remote callers).",
  );
}

/**
 * Best-effort wait for a newly navigated document to reach `complete` readyState
 * before taking a screenshot in `diff url`.
 */
async function waitForPageReadyForDiff(
  cdp: CdpConnection,
  targetId: string,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const state = await cdp
      .evaluate<string>(targetId, "document.readyState", true)
      .catch(() => undefined);
    if (state === "complete") return;
    await new Promise((r) => setTimeout(r, 50));
  }
}

/**
 * Dispatch a command request. This is the core function that handles all
 * browser automation commands via CDP.
 */
export async function dispatchRequest(
  cdp: CdpConnection,
  request: Request,
  options: DispatchOptions = {},
): Promise<Response> {
  // Where the request came from. Remote (Hub) invokes are untrusted and get a
  // narrower URL policy; local CLI traffic keeps full capability.
  const source: InvokeSource = options.source ?? "cli";
  if (source === "hub") {
    try {
      assertHubCommandAllowed(request.method);
    } catch (error) {
      return fail(error);
    }
  }
  // Validate optional session name before touching CDP.
  let sessionName: string | undefined;
  if (request.session !== undefined && request.session !== "") {
    try {
      sessionName = validateSessionName(request.session);
    } catch (error) {
      return fail(error);
    }
  }
  const effectiveAllowedDomains = options.allowedDomains ?? cdp.allowedDomains;
  const contentBoundaryNonce = options.contentBoundaryNonce;

  // Session management commands (no page target required).
  if (request.method === "session_list") {
    const sessions = cdp.tabManager.allSessions().map((s) => ({
      name: s.name,
      browserContextId: s.browserContextId,
      tabCount: s.targetIds.size,
      ...(s.currentTargetId ? { currentTargetId: s.currentTargetId } : {}),
    }));
    return ok({ sessions });
  }

  if (request.method === "session_close") {
    const targetSession = sessionName;
    if (!targetSession) {
      return fail("Missing session name. Usage: bb-browser session close <name>");
    }
    try {
      const disposed = await cdp.disposeSession(targetSession);
      if (!disposed.existed) {
        return fail(`Session "${targetSession}" not found`);
      }
      return ok({ closedSessions: [targetSession] });
    } catch (error) {
      return fail(error);
    }
  }

  if (request.method === "session_close_all") {
    const active = cdp.tabManager.allSessions();
    const closedSessions: string[] = [];
    const errors: string[] = [];
    for (const s of active) {
      try {
        await cdp.disposeSession(s.name);
        closedSessions.push(s.name);
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        errors.push(`${s.name}: ${msg}`);
      }
    }
    if (errors.length > 0) {
      const closedNote =
        closedSessions.length > 0 ? ` (closed: ${closedSessions.join(", ")})` : "";
      return fail(
        `Failed to close some sessions${closedNote}: ${errors.join("; ")}`,
      );
    }
    return ok({ closedSessions });
  }

  // Non-tab auth vault commands (`list`, `save`, `delete`). `auth login` needs
  // a target tab and is handled after `ensurePageTarget()` below.
  if (request.method === "auth" && request.action !== "login") {
    const authAction = request.action;
    try {
      if (authAction === "list") {
        const authProfiles = await listVaultProfilesAsync(options.vaultOptions);
        return ok({ authProfiles });
      }
      if (authAction === "save") {
        if (!request.profile) return fail("Missing profile name for auth save");
        if (!request.url) return fail("Missing url for auth save");
        if (!request.username) return fail("Missing username for auth save");
        if (!request.password) return fail("Missing password for auth save");
        const saved = await saveVaultProfileAsync(
          {
            name: request.profile,
            url: request.url,
            username: request.username,
            password: request.password,
            usernameSelector: request.usernameSelector,
            passwordSelector: request.passwordSelector,
            submitSelector: request.submitSelector,
          },
          options.vaultOptions,
        );
        return ok({
          authResult: {
            profile: saved.name,
            origin: saved.origin,
            username: saved.username,
          },
        });
      }
      if (authAction === "delete") {
        if (!request.profile) return fail("Missing profile name for auth delete");
        const deleted = await deleteVaultProfileAsync(request.profile, options.vaultOptions);
        if (!deleted) {
          return fail(`Auth profile "${request.profile}" not found`);
        }
        return ok({
          authResult: {
            profile: request.profile,
            deleted: true,
          },
        });
      }
      return fail(`Unknown auth action: ${JSON.stringify(authAction)}. Use save, login, list, or delete.`);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      return fail(request.password ? scrubSecretFromMessage(msg, request.password) : msg);
    }
  }

  // Direct URL read mode (`bb-browser read <url>`): fetch directly without
  // launching Chrome or touching CDP, enforcing --allowed-domains on every hop
  // and wrapping output with --content-boundaries when enabled.
  if (request.method === "read" && request.url) {
    if (request.llms !== undefined && request.llms !== "index" && request.llms !== "full") {
      return fail(
        `Invalid --llms value ${JSON.stringify(request.llms)}: expected "index" or "full"`,
      );
    }
    if (request.filter) {
      try {
        validateSafeRegexPattern(request.filter, "Filter pattern");
      } catch (error) {
        return fail(error);
      }
    }
    try {
      const readResult = await fetchReadableUrl(request.url, {
        llms: request.llms,
        requireMd: request.requireMd,
        raw: request.raw,
        filter: request.filter,
        outline: request.outline,
        selector: request.selector,
        timeoutMs: request.timeoutMs,
        assertUrlAllowed: async (hopUrl: string) => {
          assertDomainAllowed(hopUrl, effectiveAllowedDomains);
          if (source === "hub") {
            assertNavigableUrl(hopUrl, "hub");
            await assertRemoteUrlPublic(hopUrl, process.env, options.resolveAddresses);
          }
        },
      });
      return ok({
        content: wrapContentIfEnabled(
          readResult.content,
          contentBoundaryNonce,
          "read",
          readResult.url,
        ),
        url: readResult.url,
        source: readResult.source,
        ...(readResult.title ? { title: readResult.title } : {}),
        ...(readResult.outline ? { outline: readResult.outline } : {}),
        ...(readResult.contentType ? { contentType: readResult.contentType } : {}),
      });
    } catch (error) {
      return fail(error);
    }
  }

  // Resolve target from request.tabId (supports short IDs)
  const tabRef = request.tabId;
  const useCurrentTab = tabRef === "current";

  // tab_new must work even when there are no existing tabs,
  // so handle it before ensurePageTarget().
  if (request.method === "tab_new") {
    let url = request.url ?? "about:blank";
    let targetSessionName = sessionName;
    if (request.isolatedContext !== undefined && request.isolatedContext !== "") {
      try {
        targetSessionName = validateSessionName(request.isolatedContext);
      } catch (error) {
        return fail(error);
      }
    }
    try {
      url = await guardNavigationUrl(url, source, options.resolveAddresses, effectiveAllowedDomains);
    } catch (error) {
      return fail(error);
    }
    const created = await createAttachedBlankTarget(cdp, {
      sessionName: targetSessionName,
      navigateUrl: url,
      skipBlankNavigate: true,
    });
    const newTab = cdp.tabManager.getTab(created.targetId);
    return ok({
      tabId: created.targetId,
      url,
      tab: newTab?.shortId ?? created.targetId.slice(-4).toLowerCase(),
      seq: newTab?.recordAction({ action: 'tab_new', url: url }),
    });
  }

  // eval with domain routing: resolve tab by domain before ensurePageTarget,
  // because there may be no existing tabs yet.
  if (request.method === "eval" && request.domain && tabRef === undefined) {
    if (!request.script) return fail("Missing script parameter");
    try {
      const resolved = await resolveTabByDomain(cdp, request.domain, source, sessionName, {
        resolveAddresses: options.resolveAddresses,
        allowedDomains: effectiveAllowedDomains,
      });
      if (resolved.tab.pendingDialog) {
        return buildPendingDialogError(resolved.tab);
      }
      const seq = resolved.tab.recordAction({ action: 'eval', url: request.domain });

      const rawResult = await runEvalScript(cdp, resolved.targetId, resolved.tab, request);
      const result = wrapEvalResultIfEnabled(rawResult, contentBoundaryNonce, `https://${request.domain}`);
      return attachAutoDialogWarning(
        resolved.tab,
        ok(await withChallengeWarning(cdp, resolved.targetId, { result, tab: resolved.shortId, seq })),
      );
    } catch (error) {
      return fail(error);
    }
  }

  // open without tabId opens a brand-new tab; handle before ensurePageTarget()
  // so we avoid redundant Target.getTargets round-trips and work with 0 tabs.
  if (request.method === "open" && tabRef === undefined) {
    if (request.url !== undefined && typeof request.url !== "string") {
      return fail("Invalid url parameter");
    }
    const hasUrl = typeof request.url === "string" && request.url.trim().length > 0;
    const rawUrl = hasUrl ? request.url! : "about:blank";
    let url: string;
    try {
      url = await guardNavigationUrl(
        rawUrl,
        source,
        options.resolveAddresses,
        effectiveAllowedDomains,
      );
    } catch (error) {
      return fail(error);
    }
    // Create the tab blank first, attach and enable Network (and the other
    // domains) via attachAndEnable(), and only then navigate. Passing the
    // URL to Target.createTarget starts the load before Network.enable is
    // sent, so every initial-load request (document, inline fetch/XHR)
    // happens before the daemon is listening and is lost from `network` /
    // `pendingRequests` (#150).
    // When no URL is provided, stay on `about:blank` and skip Page.navigate so
    // callers can stage network routes or state before the first navigation.
    let newTab: ReturnType<CdpConnection["tabManager"]["getTab"]>;
    let seq: number | undefined;
    const created = await createAttachedBlankTarget(cdp, {
      sessionName,
      updateCurrentTargetWhenUnscoped: true,
      navigateUrl: hasUrl ? url : undefined,
      onAttached: (targetId) => {
        newTab = cdp.tabManager.getTab(targetId);
        seq = newTab?.recordAction({ action: 'open', url });
      },
    });
    if (!hasUrl) {
      return ok({
        url,
        tabId: created.targetId,
        tab: newTab?.shortId ?? created.targetId.slice(-4).toLowerCase(),
        seq,
      });
    }
    newTab?.invalidateChallengeCache();
    return ok(await withChallengeWarning(cdp, created.targetId, {
      url,
      tabId: created.targetId,
      tab: newTab?.shortId ?? created.targetId.slice(-4).toLowerCase(),
      seq,
    }));
  }

  // tab_list queries targets directly without needing a pre-resolved page target.
  if (request.method === "tab_list") {
    const resolveSession = (t: { id: string; browserContextId?: string }): string | undefined =>
      typeof cdp.resolveTargetSession === "function"
        ? cdp.resolveTargetSession(t as Parameters<CdpConnection["resolveTargetSession"]>[0])
        : undefined;
    const allTargets = (await cdp.getTargets()).filter((t) => t.type === "page");
    const sessionTargets = sessionName
      ? allTargets.filter((t) => resolveSession(t) === sessionName)
      : allTargets.filter((t) => resolveSession(t) === undefined);
    let targets = sessionTargets;
    if (source === "hub") {
      const checks = await Promise.all(
        sessionTargets.map(async (t) => {
          const tState = cdp.tabManager.getTab(t.id);
          try {
            await guardRemotePageUrl(
              tState?.lastUrl || t.url,
              source,
              options.resolveAddresses,
              effectiveAllowedDomains,
            );
            return true;
          } catch {
            return false;
          }
        }),
      );
      targets = sessionTargets.filter((_, i) => checks[i]);
    }
    const activeTargetId = sessionName
      ? cdp.tabManager.getSession(sessionName)?.currentTargetId
      : cdp.currentTargetId;
    const tabs = targets.map((t, index) => {
      const tState = cdp.tabManager.getTab(t.id);
      return {
        index,
        url: t.url,
        title: t.title,
        active: t.id === activeTargetId || (!activeTargetId && index === 0),
        tabId: t.id,
        tab: tState?.shortId ?? t.id.slice(-4).toLowerCase(),
      };
    });
    return ok({
      tabs,
      activeIndex: tabs.findIndex((t) => t.active),
    });
  }

  // Site adapter commands read local metadata or resolve their own target in executeSiteAdapter.
  if (request.method === "site_list") {
    const sites = await getAllSites();
    return ok({
      sites: sites.map(s => ({
        name: s.name, description: s.description, domain: s.domain, source: s.source,
      })),
    } as ExtResponseData);
  }

  if (request.method === "site_info") {
    const name = request.siteName;
    if (!name) return fail("Missing siteName");
    const site = await findSite(name);
    if (!site) return fail(`Site adapter "${name}" not found`);
    return ok({
      name: site.name, description: site.description, domain: site.domain,
      startPath: site.startPath,
      args: site.args, example: site.example, readOnly: site.readOnly,
      source: site.source, filePath: site.filePath,
    } as ExtResponseData);
  }

  if (request.method === "site_search") {
    const query = request.query || "";
    const sites = await getAllSites();
    // Tokenized AND matching (all tokens, any order) over name/description/
    // domain and argument keys/descriptions (#299). Empty query lists all.
    const matches = sites.filter(s => matchSiteSearch(s, query));
    return ok({
      sites: matches.map(s => ({
        name: s.name, description: s.description, domain: s.domain, source: s.source,
      })),
    } as ExtResponseData);
  }

  if (request.method === "site_run") {
    const name = request.siteName;
    const args = request.siteArgs || {};
    if (!name) return fail("Missing siteName");
    try {
      const result = await executeSiteAdapter(cdp, name, args, request.tabId, {
        rawEnvelope: request.rawEnvelope,
        sessionName,
        source,
        allowedDomains: effectiveAllowedDomains,
        resolveAddresses: options.resolveAddresses,
        contentBoundaryNonce,
      });
      if (result.adapterError && request.rawEnvelope !== true) {
        return {
          error: {
            message: result.adapterError.message,
            ...(result.adapterError.hint ? { hint: result.adapterError.hint } : {}),
            ...(result.adapterError.action ? { action: result.adapterError.action } : {}),
          },
        };
      }
      return ok({
        tab: result.tab,
        result: result.result,
      } as ExtResponseData);
    } catch (error) {
      return fail(error);
    }
  }

  // diff url does not require a pre-existing tab: it opens a temporary
  // background tab, captures both URLs with matching viewport settings, and
  // closes the temporary tab reliably in `finally`.
  if (request.method === "diff" && (request.action ?? "").toLowerCase() === "url") {
    let threshold: number;
    try {
      threshold = validateDiffThreshold(request.threshold);
    } catch (error) {
      return fail(error);
    }
    const rawUrl1 = request.url1?.trim();
    const rawUrl2 = request.url2?.trim();
    if (!rawUrl1 || !rawUrl2) {
      return fail("diff url requires both url1 and url2.");
    }
    if (request.screenshot !== true) {
      return fail("diff url requires --screenshot (screenshot: true).");
    }

    let url1: string;
    let url2: string;
    try {
      url1 = await guardNavigationUrl(
        rawUrl1,
        source,
        options.resolveAddresses,
        effectiveAllowedDomains,
      );
      await guardRemotePageUrl(
        url1,
        source,
        options.resolveAddresses,
        effectiveAllowedDomains,
      );
      url2 = await guardNavigationUrl(
        rawUrl2,
        source,
        options.resolveAddresses,
        effectiveAllowedDomains,
      );
      await guardRemotePageUrl(
        url2,
        source,
        options.resolveAddresses,
        effectiveAllowedDomains,
      );
    } catch (error) {
      return fail(error);
    }

    let tempTargetId: string | undefined;
    try {
      const created = await createAttachedBlankTarget(cdp, {
        sessionName,
        updateCurrentTargetWhenUnscoped: false,
        closeOnError: true,
      });
      tempTargetId = created.targetId;
      const tempTab = cdp.tabManager.getTab(tempTargetId);
      if (!tempTab) {
        return fail("Internal error: temporary tab state not found");
      }

      await cdp.pageCommand(tempTargetId, "Page.navigate", { url: url1 });
      await waitForPageReadyForDiff(cdp, tempTargetId);
      if (source === "hub") {
        const finalUrl1 = await cdp
          .evaluate<string>(tempTargetId, "window.location.href", true)
          .catch(() => tempTab.lastUrl || url1);
        await guardRemotePageUrl(
          finalUrl1,
          source,
          options.resolveAddresses,
          effectiveAllowedDomains,
        );
      }
      const capture1 = await capturePngScreenshot(cdp, tempTargetId, tempTab, {
        fullPage: request.fullPage,
      });

      await cdp.pageCommand(tempTargetId, "Page.navigate", { url: url2 });
      await waitForPageReadyForDiff(cdp, tempTargetId);
      if (source === "hub") {
        const finalUrl2 = await cdp
          .evaluate<string>(tempTargetId, "window.location.href", true)
          .catch(() => tempTab.lastUrl || url2);
        await guardRemotePageUrl(
          finalUrl2,
          source,
          options.resolveAddresses,
          effectiveAllowedDomains,
        );
      }
      const capture2 = await capturePngScreenshot(cdp, tempTargetId, tempTab, {
        fullPage: request.fullPage,
      });

      const diff = diffPngBuffers(capture1.buffer, capture2.buffer, {
        threshold,
        generateDiffImage: true,
      });

      const dataDir = path.join(
        process.env.PINIX_HOME || path.join(os.homedir(), ".pinix"),
        "data",
        "browser",
        "screenshots",
      );
      await mkdir(dataDir, { recursive: true });
      const filename = `diff-${Date.now()}.png`;
      await writeFile(path.join(dataDir, filename), diff.diffPng!);

      const data: Record<string, unknown> = {
        changed: diff.changed,
        diffPixels: diff.diffPixels,
        totalPixels: diff.totalPixels,
        pixelChangeRatio: diff.pixelChangeRatio,
        width: diff.width,
        height: diff.height,
        path: `pinix://browser/screenshots/${filename}`,
        format: "png",
      };
      if (request.includeBase64) {
        data.dataUrl = `data:image/png;base64,${diff.diffPng!.toString("base64")}`;
      }
      return ok(data);
    } catch (error) {
      return fail(error);
    } finally {
      if (tempTargetId) {
        const tempTab = cdp.tabManager.getTab(tempTargetId);
        tempTab?.clearScreenshotCache();
        tempTab?.clearSnapshotCache();
        await cdp.browserCommand("Target.closeTarget", { targetId: tempTargetId }).catch(() => {});
      }
    }
  }

  const target = await cdp.ensurePageTarget(
    tabRef !== undefined && !useCurrentTab ? String(tabRef) : undefined,
    sessionName,
  );
  const tab = cdp.tabManager.getTab(target.id);
  if (!tab) throw new Error("Internal error: tab state not found");

  if (source === "hub" && !REMOTE_PAGE_URL_GUARD_EXEMPT_METHODS.has(request.method)) {
    try {
      await guardRemotePageUrl(
        tab.lastUrl || target.url,
        source,
        options.resolveAddresses,
        effectiveAllowedDomains,
      );
    } catch (error) {
      return fail(error);
    }
  }

  if (tab.pendingDialog && !NON_BLOCKING_DIALOG_METHODS.has(request.method)) {
    return buildPendingDialogError(tab);
  }

  const shortId = tab.shortId;

  const response = await (async (): Promise<Response> => {
  switch (request.method) {
    // -----------------------------------------------------------------------
    // Navigation
    // -----------------------------------------------------------------------
    case "open": {
      // open without tabId is handled before ensurePageTarget() above.
      if (!request.url) return fail("Missing url parameter");
      let url: string;
      try {
        url = await guardNavigationUrl(
          request.url,
          source,
          options.resolveAddresses,
          effectiveAllowedDomains,
        );
      } catch (error) {
        return fail(error);
      }
      const seq = tab.recordAction({ action: 'open', url });
      tab.activeFrameId = null;
      tab.detachedFrameId = null;
      tab.refs = {};
      await cdp.pageCommand(target.id, "Page.navigate", { url });
      tab.invalidateChallengeCache();
      return ok(await withChallengeWarning(cdp, target.id, {
        url,
        title: target.title,
        tabId: target.id,
        tab: shortId,
        seq,
      }));
    }

    case "goto": {
      if (!request.url) return fail("Missing url");
      let url: string;
      try {
        url = await guardNavigationUrl(
          request.url,
          source,
          options.resolveAddresses,
          effectiveAllowedDomains,
        );
      } catch (error) {
        return fail(error);
      }
      const seq = tab.recordAction({ action: "goto", url });
      tab.activeFrameId = null;
      tab.detachedFrameId = null;
      tab.refs = {};
      await cdp.pageCommand(target.id, "Page.navigate", { url });
      // Wait briefly for navigation
      await new Promise(r => setTimeout(r, 500));
      tab.invalidateChallengeCache();
      return ok(await withChallengeWarning(cdp, target.id, { tab: shortId, seq, url }));
    }

    case "back": {
      try {
        await guardHistoryNavigation(
          cdp,
          target.id,
          "back",
          source,
          options.resolveAddresses,
          effectiveAllowedDomains,
        );
      } catch (error) {
        return fail(error);
      }
      const seq = tab.recordAction({ action: 'back' });
      tab.activeFrameId = null;
      tab.detachedFrameId = null;
      tab.refs = {};
      await cdp.evaluate(target.id, "history.back(); undefined");
      tab.invalidateChallengeCache();
      return ok({ tab: shortId, seq });
    }

    case "forward": {
      try {
        await guardHistoryNavigation(
          cdp,
          target.id,
          "forward",
          source,
          options.resolveAddresses,
          effectiveAllowedDomains,
        );
      } catch (error) {
        return fail(error);
      }
      const seq = tab.recordAction({ action: 'forward' });
      tab.activeFrameId = null;
      tab.detachedFrameId = null;
      tab.refs = {};
      await cdp.evaluate(target.id, "history.forward(); undefined");
      tab.invalidateChallengeCache();
      return ok({ tab: shortId, seq });
    }

    case "reload": {
      const seq = tab.recordAction({ action: 'reload' });
      tab.activeFrameId = null;
      tab.detachedFrameId = null;
      tab.refs = {};
      await cdp.sessionCommand(target.id, "Page.reload", { ignoreCache: false });
      tab.invalidateChallengeCache();
      return ok({ tab: shortId, seq });
    }

    case "close": {
      const seq = tab.recordAction({ action: 'close' });
      await cdp.browserCommand("Target.closeTarget", { targetId: target.id });
      tab.refs = {};
      tab.clearSnapshotCache();
      tab.clearScreenshotCache();
      return ok({ tab: shortId, seq });
    }

    // -----------------------------------------------------------------------
    // Snapshot / observation
    // -----------------------------------------------------------------------
    case "snap": {
      let snapshotData: SnapshotData;
      try {
        const rawSnapshot = await buildSnapshot(cdp, target.id, tab, request);
        const pageUrl = tab.lastUrl || target.url;
        snapshotData = applySnapshotCache(tab, request, rawSnapshot, pageUrl);
      } catch (error) {
        // Includes "Selector matched no elements: <sel>" and an unparsable
        // selector, both of which must not fall back to the whole page.
        return fail(error);
      }
      if (contentBoundaryNonce) {
        snapshotData = {
          ...snapshotData,
          snapshot: wrapContentIfEnabled(
            snapshotData.snapshot,
            contentBoundaryNonce,
            "snapshot",
            target.url,
          ),
          ...(snapshotData.diff !== undefined
            ? {
                diff: wrapContentIfEnabled(
                  snapshotData.diff,
                  contentBoundaryNonce,
                  "snapshot-diff",
                  target.url,
                ),
              }
            : {}),
        };
      }
      return ok(await withChallengeWarning(cdp, target.id, {
        title: target.title,
        url: target.url,
        snapshotData,
        tab: shortId,
      }));
    }

    case "screenshot": {
      let imageFormat: "png" | "jpeg" | "webp";
      let imageQuality: number | undefined;
      let diffThreshold = 0;
      try {
        imageFormat = normalizeScreenshotFormat(request.format);
        imageQuality = validateScreenshotQuality(imageFormat, request.quality);
        if (request.fullPage && request.ref) {
          throw new Error(
            "--full and --ref are mutually exclusive: use --ref to clip a single element, or --full for the whole page.",
          );
        }
        if (request.threshold !== undefined || request.ifChanged) {
          diffThreshold = validateDiffThreshold(request.threshold);
        }
        if (request.ifChanged && imageFormat !== "png") {
          throw new Error(
            `--if-changed requires PNG format (received "${imageFormat}").`,
          );
        }
      } catch (error) {
        return fail(error);
      }

      const visibilityState = await cdp
        .evaluate<string>(target.id, CLEANUP_HIGHLIGHTS_SCRIPT, true)
        .catch(() => undefined);
      const captureParams: Record<string, unknown> = { format: imageFormat, fromSurface: true };
      if (imageQuality !== undefined) captureParams.quality = imageQuality;
      let clipSize: ScreenshotClipSize | undefined;
      if (request.fullPage) {
        const metrics = await cdp.sessionCommand<{
          cssContentSize?: { width: number; height: number };
          contentSize?: { width: number; height: number };
          cssLayoutViewport?: { clientWidth: number; clientHeight: number };
          layoutViewport?: { clientWidth: number; clientHeight: number };
        }>(target.id, "Page.getLayoutMetrics", {});
        const content = metrics.cssContentSize ?? metrics.contentSize;
        const viewport = metrics.cssLayoutViewport ?? metrics.layoutViewport;
        if (content || viewport) {
          const width = Math.max(1, Math.ceil(Math.max(content?.width ?? 0, viewport?.clientWidth ?? 0)));
          const height = Math.max(1, Math.ceil(Math.max(content?.height ?? 0, viewport?.clientHeight ?? 0)));
          // Check before Page.captureScreenshot: an oversized clip would only
          // yield Chrome's bare generic error (or a 30s hang), on both headed
          // and headless Chrome, and must never enter the hidden-tab retry.
          if (width > MAX_SCREENSHOT_DIMENSION || height > MAX_SCREENSHOT_DIMENSION) {
            return fail(screenshotTooLargeError({ width, height }));
          }
          captureParams.captureBeyondViewport = true;
          captureParams.clip = { x: 0, y: 0, width, height, scale: 1 };
          clipSize = { width, height };
        }
      } else if (request.ref) {
        // Element clip is mutually exclusive with fullPage (validated above).
        try {
          const clip = await resolveElementClip(cdp, target.id, tab, request.ref);
          captureParams.captureBeyondViewport = true;
          captureParams.clip = {
            x: clip.x,
            y: clip.y,
            width: clip.width,
            height: clip.height,
            scale: 1,
          };
          clipSize = { width: clip.width, height: clip.height };
        } catch (error) {
          return fail(error);
        }
      }
      let snapshotData: SnapshotData | undefined;
      let result: { data: string };
      try {
        if (request.annotate) {
          snapshotData = await buildSnapshot(
            cdp,
            target.id,
            tab,
            { ...request, interactive: true },
            {
              highlightOverlays: true,
              staticHighlightOverlays: true,
              viewportExpansion: request.fullPage ? -1 : 0,
              interactiveOnly: true,
            },
          );
        }
        try {
          result =
            visibilityState === "hidden"
              ? await captureHiddenTabScreenshot(cdp, target.id, captureParams)
              : await cdp.sessionCommand<{ data: string }>(
                  target.id,
                  "Page.captureScreenshot",
                  captureParams,
                );
        } catch (error) {
          const mapped = mapScreenshotCaptureError(error, clipSize);
          if (mapped === error) throw error;
          return fail(mapped);
        }
      } finally {
        if (request.annotate) {
          await cdp
            .evaluate<string>(target.id, CLEANUP_HIGHLIGHTS_SCRIPT, true)
            .catch(() => undefined);
        }
      }

      const imageBuffer = Buffer.from(result.data, "base64");
      let ifChangedMeta:
        | {
            changed: boolean;
            revision: string;
            pixelChangeRatio: number;
            diffPixels?: number;
            totalPixels?: number;
          }
        | undefined;

      if (request.ifChanged) {
        const { options: screenshotOptions, optionsKey } = normalizeScreenshotOptions({
          fullPage: request.fullPage,
          ref: request.ref,
          annotate: request.annotate,
          format: imageFormat,
          quality: imageQuality,
        });
        const pageUrl = tab.lastUrl || target.url;
        const cached = tab.lastScreenshot;
        const isCompatibleBaseline =
          cached !== null &&
          cached.optionsKey === optionsKey &&
          cached.url === pageUrl;

        if (isCompatibleBaseline) {
          const diff = diffPngBuffers(cached.png, imageBuffer, {
            threshold: diffThreshold,
            generateDiffImage: false,
          });
          if (!diff.changed) {
            return ok({
              changed: false,
              revision: cached.revision,
              pixelChangeRatio: diff.pixelChangeRatio,
              diffPixels: diff.diffPixels,
              totalPixels: diff.totalPixels,
              fullPage: Boolean(request.fullPage),
              format: imageFormat,
              tab: shortId,
            });
          }
          const revision = tab.nextScreenshotRevision();
          tab.setScreenshotCache({
            png: imageBuffer,
            revision,
            url: pageUrl,
            options: screenshotOptions,
            optionsKey,
          });
          ifChangedMeta = {
            changed: true,
            revision,
            pixelChangeRatio: diff.pixelChangeRatio,
            diffPixels: diff.diffPixels,
            totalPixels: diff.totalPixels,
          };
        } else {
          const revision = tab.nextScreenshotRevision();
          tab.setScreenshotCache({
            png: imageBuffer,
            revision,
            url: pageUrl,
            options: screenshotOptions,
            optionsKey,
          });
          ifChangedMeta = {
            changed: true,
            revision,
            pixelChangeRatio: 1,
          };
        }
      }

      const dataDir = path.join(process.env.PINIX_HOME || path.join(os.homedir(), ".pinix"), "data", "browser", "screenshots");
      await mkdir(dataDir, { recursive: true });
      const fileExt = imageFormat === "jpeg" ? "jpg" : imageFormat;
      const filename = `${Date.now()}.${fileExt}`;
      await writeFile(path.join(dataDir, filename), imageBuffer);
      const mimeType = imageFormat === "jpeg" ? "image/jpeg" : `image/${imageFormat}`;
      const data: Record<string, unknown> = {
        path: `pinix://browser/screenshots/${filename}`,
        fullPage: Boolean(request.fullPage),
        format: imageFormat,
        tab: shortId,
        ...(ifChangedMeta ?? {}),
      };
      if (request.annotate) {
        data.annotated = true;
        data.snapshotData = snapshotData;
      }
      if (request.includeBase64) {
        data.dataUrl = `data:${mimeType};base64,${result.data}`;
      }
      return ok(data);
    }

    case "diff": {
      const action = (request.action ?? "").toLowerCase();
      if (action !== "screenshot") {
        return fail(
          `Unknown diff subcommand "${request.action ?? ""}". Supported subcommands: screenshot, url.`,
        );
      }

      let threshold: number;
      try {
        threshold = validateDiffThreshold(request.threshold);
        const modeCount =
          (request.fullPage ? 1 : 0) + (request.ref ? 1 : 0) + (request.selector ? 1 : 0);
        if (modeCount > 1) {
          throw new Error(
            "--full, --ref, and --selector are mutually exclusive: choose at most one capture scope.",
          );
        }
      } catch (error) {
        return fail(error);
      }

      try {
        const baselineBuf = await loadDiffBaselinePng(request, source);
        const current = await capturePngScreenshot(cdp, target.id, tab, {
          fullPage: request.fullPage,
          ref: request.ref,
          selector: request.selector,
        });
        const diff = diffPngBuffers(baselineBuf, current.buffer, {
          threshold,
          generateDiffImage: true,
        });

        const dataDir = path.join(
          process.env.PINIX_HOME || path.join(os.homedir(), ".pinix"),
          "data",
          "browser",
          "screenshots",
        );
        await mkdir(dataDir, { recursive: true });
        const filename = `diff-${Date.now()}.png`;
        await writeFile(path.join(dataDir, filename), diff.diffPng!);

        const data: Record<string, unknown> = {
          changed: diff.changed,
          diffPixels: diff.diffPixels,
          totalPixels: diff.totalPixels,
          pixelChangeRatio: diff.pixelChangeRatio,
          width: diff.width,
          height: diff.height,
          path: `pinix://browser/screenshots/${filename}`,
          format: "png",
          tab: shortId,
        };
        if (request.includeBase64) {
          data.dataUrl = `data:image/png;base64,${diff.diffPng!.toString("base64")}`;
        }
        return ok(data);
      } catch (error) {
        return fail(error);
      }
    }

    case "pdf": {
      let printParams: Record<string, unknown>;
      try {
        printParams = buildPdfPrintParams(request);
      } catch (error) {
        return fail(error);
      }

      let pdfResult: { data: string };
      try {
        pdfResult = await cdp.sessionCommand<{ data: string }>(
          target.id,
          "Page.printToPDF",
          printParams,
        );
      } catch (error) {
        return fail(error);
      }
      if (!pdfResult?.data) {
        return fail("Page.printToPDF returned no PDF data.");
      }

      const pdfDir = path.join(
        process.env.PINIX_HOME || path.join(os.homedir(), ".pinix"),
        "data",
        "browser",
        "pdfs",
      );
      await mkdir(pdfDir, { recursive: true });
      const pdfFilename = `${Date.now()}.pdf`;
      await writeFile(path.join(pdfDir, pdfFilename), Buffer.from(pdfResult.data, "base64"));

      const pdfData: Record<string, unknown> = {
        path: `pinix://browser/pdfs/${pdfFilename}`,
        format: "pdf",
        tab: shortId,
      };
      if (request.includeBase64) {
        pdfData.dataUrl = `data:application/pdf;base64,${pdfResult.data}`;
      }
      return ok(pdfData);
    }

    case "download": {
      const subCommand = request.action;

      if (subCommand === "list") {
        const since = request.since;
        if (
          since !== undefined &&
          since !== "last_action" &&
          !(typeof since === "number" && Number.isFinite(since))
        ) {
          return fail(
            `Invalid since: expected a finite number or "last_action", got ${describeInvalidValue(since)}`,
          );
        }
        const sinceSeq =
          since === "last_action"
            ? tab.lastActionSeq
            : typeof since === "number"
              ? since
              : undefined;
        const { items, cursor } = cdp.tabManager.getDownloads({
          since: sinceSeq,
          session: sessionName,
        });
        return ok({ downloads: items, cursor, tab: shortId });
      }

      if (subCommand === "wait") {
        let absolutePath: string;
        try {
          absolutePath = await assertDownloadOutputPath(request.path, source);
        } catch (error) {
          return fail(error);
        }
        const since = request.since;
        if (
          since !== undefined &&
          since !== "last_action" &&
          !(typeof since === "number" && Number.isFinite(since))
        ) {
          return fail(
            `Invalid since: expected a finite number or "last_action", got ${describeInvalidValue(since)}`,
          );
        }
        let timeoutMs: number;
        try {
          timeoutMs = resolveRequestTimeoutMs(request);
        } catch (error) {
          return fail(error);
        }
        const sinceSeq =
          since === "last_action"
            ? tab.lastActionSeq
            : typeof since === "number"
              ? since
              : tab.lastActionSeq;
        try {
          const entry = await cdp.tabManager.waitForDownload({
            sinceSeq,
            timeoutMs,
            session: sessionName,
          });
          if (!entry.stagingPath) {
            cdp.tabManager.releaseDownloadClaim(entry.guid);
            throw new Error(`Download ${entry.guid} completed without a staged file path`);
          }
          let bytes: number;
          try {
            bytes = await moveFileAtomic(entry.stagingPath, absolutePath, source);
          } catch (moveError) {
            const stillExists = await access(entry.stagingPath).then(
              () => true,
              () => false,
            );
            if (stillExists) {
              cdp.tabManager.releaseDownloadClaim(entry.guid);
            }
            throw moveError;
          }
          cdp.tabManager.completeDownloadConsumption(entry.guid);
          return ok({
            downloadedFile: {
              path: absolutePath,
              bytes,
              suggestedFilename: entry.suggestedFilename,
              url: entry.url,
              guid: entry.guid,
            },
            tab: shortId,
          });
        } catch (error) {
          return fail(error);
        }
      }

      if (subCommand !== undefined) {
        return fail(`Unknown download subcommand: ${subCommand}`);
      }

      let absolutePath: string;
      try {
        absolutePath = await assertDownloadOutputPath(request.path, source);
      } catch (error) {
        return fail(error);
      }
      if (!request.url && !request.ref) return fail("Missing image URL or ref");

      let imageUrl: string | null = null;
      if (request.url) {
        imageUrl = request.url;
      } else {
        try {
          imageUrl = await tryResolveImageRef(cdp, target.id, tab, request.ref!);
        } catch (error) {
          return fail(error);
        }
      }

      // Non-image ref (e.g. <a download> or <button> triggering a browser download):
      // arm a download waiter, click the ref via the standard click path, wait for
      // completion, and atomically move the staged file to `absolutePath`.
      if (imageUrl === null && request.ref) {
        let timeoutMs: number;
        try {
          timeoutMs = resolveRequestTimeoutMs(request);
        } catch (error) {
          return fail(error);
        }
        const refInfo = tab.refs[request.ref];
        const sinceSeq = cdp.tabManager.currentSeq();
        const seq = tab.recordAction({
          action: "download",
          ref: Number(request.ref),
          text: refInfo?.name?.slice(0, 80),
          role: refInfo?.role,
          tag: refInfo?.tagName,
        });
        try {
          await performClickRef(cdp, target.id, tab, request.ref, { force: request.force });
          const entry = await cdp.tabManager.waitForDownload({
            sinceSeq,
            timeoutMs,
            session: sessionName,
          });
          if (!entry.stagingPath) {
            cdp.tabManager.releaseDownloadClaim(entry.guid);
            throw new Error(`Download ${entry.guid} completed without a staged file path`);
          }
          let bytes: number;
          try {
            bytes = await moveFileAtomic(entry.stagingPath, absolutePath, source);
          } catch (moveError) {
            const stillExists = await access(entry.stagingPath).then(
              () => true,
              () => false,
            );
            if (stillExists) {
              cdp.tabManager.releaseDownloadClaim(entry.guid);
            }
            throw moveError;
          }
          cdp.tabManager.completeDownloadConsumption(entry.guid);
          return ok({
            downloadedFile: {
              path: absolutePath,
              bytes,
              suggestedFilename: entry.suggestedFilename,
              url: entry.url,
              guid: entry.guid,
            },
            tab: shortId,
            seq,
          });
        } catch (error) {
          return fail(error);
        }
      }

      // Existing image URL / <img> ref download path
      try {
        assertNavigableUrl(imageUrl!, source);
        const scheme = new URL(imageUrl!).protocol;
        if (scheme !== "http:" && scheme !== "https:") {
          throw new Error("Only http/https image URLs are allowed");
        }
        assertDomainAllowed(imageUrl!, effectiveAllowedDomains);
        if (source === "hub") {
          await assertRemoteUrlPublic(imageUrl!, process.env, options.resolveAddresses);
        }
      } catch (error) {
        return fail(error);
      }

      const temporaryPath = `${absolutePath}.tmp-${process.pid}-${Date.now()}-${randomBytes(6).toString("hex")}`;
      let createdDirectory = false;
      try {
        const { data: buffer, mimeType } = await fetchImageBytes(cdp, target.id, imageUrl!);
        if (buffer.length > MAX_IMAGE_BYTES) {
          throw new Error(`Image too large: ${buffer.length} bytes (limit ${MAX_IMAGE_BYTES})`);
        }
        const parent = path.dirname(absolutePath);
        const createdDir = await mkdir(parent, { recursive: true });
        if (createdDir !== undefined) {
          createdDirectory = true;
        }
        const resolvedParent = await realpath(parent);
        await assertPostMkdirDownloadContainment(resolvedParent, absolutePath, source);
        await writeFile(temporaryPath, buffer);
        await rename(temporaryPath, absolutePath);
        return ok({
          downloadedImage: { path: absolutePath, bytes: buffer.length, mimeType },
          tab: shortId,
        });
      } catch (error) {
        try { await unlink(temporaryPath); } catch { /* best effort cleanup */ }
        if (createdDirectory) {
          try { await rmdir(path.dirname(absolutePath)); } catch { /* non-empty or absent */ }
        }
        return fail(error);
      }
    }

    // -----------------------------------------------------------------------
    // Element interaction
    // -----------------------------------------------------------------------
    case "click":
    case "dblclick":
    case "hover": {
      if (!request.ref) return fail("Missing ref parameter");
      if (request.method !== "hover" && !isValidMouseButton(request.button)) {
        return fail(
          `Invalid mouse button: ${String(request.button)} (expected left, right, or middle)`,
        );
      }
      await normalizeElementTarget(cdp, target.id, tab, request);
      const refInfo = tab.refs[request.ref];
      const seq = tab.recordAction({
        action: request.method,
        ref: numericRef(request.ref),
        selector: request.selector,
        locator: request.locator,
        text: refInfo?.name?.slice(0, 80),
        role: refInfo?.role,
        tag: refInfo?.tagName,
      });
      if (request.method === "hover") {
        await ensureSoftFocus(cdp, target.id);
        const refFrameId = refInfo?.frameId ?? tab.activeFrameId;
        const frameTarget = refFrameId
          ? await resolveActiveFrameTarget(cdp, target.id, tab, refFrameId)
          : undefined;
        const backendNodeId = await parseRef(cdp, target.id, tab, request.ref);
        const point = await getInteractablePoint(
          cdp,
          target.id,
          backendNodeId,
          refInfo?.rootChain ?? [],
          tab,
          frameTarget,
        );
        await cdp.sessionCommand(target.id, "Input.dispatchMouseEvent", {
          type: "mouseMoved", x: point.x, y: point.y, button: "none",
        });
        return ok({
          tab: shortId,
          seq,
          ...(refInfo?.role ? { role: refInfo.role } : {}),
          ...(refInfo?.name ? { name: refInfo.name } : {}),
        });
      }

      try {
        const replayStatus = await performClickRef(cdp, target.id, tab, request.ref, {
          force: request.force,
          button: (request.button as MouseButton | undefined) ?? "left",
          clickCount: request.method === "dblclick" ? 2 : 1,
        });

        return ok({
          tab: shortId,
          seq,
          ...(refInfo?.role ? { role: refInfo.role } : {}),
          ...(refInfo?.name ? { name: refInfo.name } : {}),
          ...(replayStatus ? { replay: replayStatus } : {}),
        });
      } catch (error) {
        if (error instanceof ActionabilityError) {
          return fail(error);
        }
        throw error;
      }
    }

    case "drag": {
      if (!request.ref) return fail("Missing source ref parameter");
      if (!request.targetRef) return fail("Missing target ref parameter");
      if (!isValidMouseButton(request.button)) {
        return fail(
          `Invalid mouse button: ${String(request.button)} (expected left, right, or middle)`,
        );
      }
      await normalizeElementTarget(cdp, target.id, tab, request);
      const sourceInfo = tab.refs[request.ref];
      const seq = tab.recordAction({
        action: "drag",
        ref: numericRef(request.ref),
        selector: request.selector,
        locator: request.locator,
        text: sourceInfo?.name?.slice(0, 80),
        role: sourceInfo?.role,
        tag: sourceInfo?.tagName,
      });
      try {
        const replayStatus = await performDragRef(
          cdp,
          target.id,
          tab,
          request.ref,
          request.targetRef,
          {
            force: request.force,
            button: (request.button as MouseButton | undefined) ?? "left",
          },
        );
        return ok({
          tab: shortId,
          seq,
          ...(sourceInfo?.role ? { role: sourceInfo.role } : {}),
          ...(sourceInfo?.name ? { name: sourceInfo.name } : {}),
          ...(replayStatus ? { replay: replayStatus } : {}),
        });
      } catch (error) {
        if (error instanceof ActionabilityError) {
          return fail(error);
        }
        throw error;
      }
    }

    case "mouse": {
      const subAction = request.action;
      if (
        subAction !== "move" &&
        subAction !== "down" &&
        subAction !== "up" &&
        subAction !== "wheel"
      ) {
        return fail(
          `Unknown mouse action: ${String(subAction)} (expected move, down, up, or wheel)`,
        );
      }
      if (!isValidMouseButton(request.button)) {
        return fail(
          `Invalid mouse button: ${String(request.button)} (expected left, right, or middle)`,
        );
      }
      const button = (request.button ?? "left") as MouseButton;
      const hasX = request.x !== undefined;
      const hasY = request.y !== undefined;
      if (hasX !== hasY) {
        return fail("x and y must be provided together");
      }
      if (hasX && (typeof request.x !== "number" || !Number.isFinite(request.x))) {
        return fail("Invalid x coordinate (expected a finite number)");
      }
      if (hasY && (typeof request.y !== "number" || !Number.isFinite(request.y))) {
        return fail("Invalid y coordinate (expected a finite number)");
      }
      const deltaX = request.deltaX ?? 0;
      const deltaY = request.deltaY ?? 0;
      if (!Number.isFinite(deltaX) || !Number.isFinite(deltaY)) {
        return fail("Invalid wheel delta (expected finite numbers)");
      }

      let x = request.x;
      let y = request.y;
      if (x === undefined || y === undefined) {
        x = tab.lastPointer?.x ?? 0;
        y = tab.lastPointer?.y ?? 0;
      }

      const seq = tab.recordAction({ action: `mouse_${subAction}` });
      await ensureSoftFocus(cdp, target.id);
      await withTargetInputLock(target.id, async () => {
        if (subAction === "move") {
          await cdp.sessionCommand(target.id, "Input.dispatchMouseEvent", {
            type: "mouseMoved", x, y, button: "none",
          });
          tab.lastPointer = { x, y };
        } else if (subAction === "down") {
          await cdp.sessionCommand(target.id, "Input.dispatchMouseEvent", {
            type: "mousePressed", x, y, button, buttons: mouseButtonMask(button), clickCount: 1,
          });
          tab.lastPointer = { x, y };
        } else if (subAction === "up") {
          await cdp.sessionCommand(target.id, "Input.dispatchMouseEvent", {
            type: "mouseReleased", x, y, button, buttons: 0, clickCount: 1,
          });
          tab.lastPointer = { x, y };
        } else {
          await cdp.sessionCommand(target.id, "Input.dispatchMouseEvent", {
            type: "mouseWheel", x, y, deltaX, deltaY, button: "none",
          });
        }
      });

      return ok({ tab: shortId, seq });
    }

    case "fill":
    case "type": {
      if (!request.ref) return fail("Missing ref parameter");
      await ensureSoftFocus(cdp, target.id);
      if (request.text == null) return fail("Missing text parameter");
      await normalizeElementTarget(cdp, target.id, tab, request);
      const fillRefInfo = tab.refs[request.ref];
      const seq = tab.recordAction({
        action: request.method,
        ref: numericRef(request.ref),
        selector: request.selector,
        locator: request.locator,
        value: request.text,
        text: fillRefInfo?.name?.slice(0, 80),
        role: fillRefInfo?.role,
        tag: fillRefInfo?.tagName,
      });
      const fillFrameId = fillRefInfo?.frameId ?? tab.activeFrameId;
      const fillFrameTarget = fillFrameId
        ? await resolveActiveFrameTarget(cdp, target.id, tab, fillFrameId)
        : undefined;
      const backendNodeId = await parseRef(cdp, target.id, tab, request.ref);
      try {
        await insertTextIntoNode(
          cdp,
          target.id,
          backendNodeId,
          request.text,
          request.method === "fill",
          fillFrameTarget?.isOopif ? fillFrameTarget.sessionId : undefined,
          { force: request.force },
        );
      } catch (error) {
        if (error instanceof ActionabilityError) {
          return fail(error);
        }
        throw error;
      }
      return ok({
        value: request.text,
        tab: shortId,
        seq,
      });
    }

    case "check":
    case "uncheck": {
      if (!request.ref) return fail("Missing ref parameter");
      await normalizeElementTarget(cdp, target.id, tab, request);
      const seq = tab.recordAction({
        action: request.method,
        ref: numericRef(request.ref),
        selector: request.selector,
        locator: request.locator,
      });
      const desired = request.method === "check";
      const checkRefInfo = tab.refs[request.ref];
      const checkFrameId = checkRefInfo?.frameId ?? tab.activeFrameId;
      const checkFrameTarget = checkFrameId
        ? await resolveActiveFrameTarget(cdp, target.id, tab, checkFrameId)
        : undefined;
      const checkSessionId = checkFrameTarget?.isOopif ? checkFrameTarget.sessionId : undefined;
      const backendNodeId = await parseRef(cdp, target.id, tab, request.ref);
      const resolved = await sendOnFrameSession<{ object: { objectId: string } }>(
        cdp,
        target.id,
        checkSessionId,
        "DOM.resolveNode",
        { backendNodeId },
      );
      const objectId = resolved.object.objectId;
      const call = (functionDeclaration: string, args?: unknown[]) =>
        sendOnFrameSession<{
          result?: { value?: unknown };
          exceptionDetails?: { text?: string; exception?: { description?: string } };
        }>(cdp, target.id, checkSessionId, "Runtime.callFunctionOn", {
          objectId,
          functionDeclaration,
          returnByValue: true,
          ...(args ? { arguments: args } : {}),
        });

      const applied = await call(CHECK_APPLY_SCRIPT, [{ value: desired }]);
      if (applied.exceptionDetails) {
        return fail(
          applied.exceptionDetails.exception?.description ||
            applied.exceptionDetails.text ||
            `Failed to read checkbox state for ref @${request.ref}`,
        );
      }
      const probe = applied.result?.value as CheckableSnapshot | undefined;
      if (!probe || probe.kind === "none" || probe.state === null) {
        return fail(
          `Element is not a checkable checkbox/switch (tag=${probe?.tag ?? "unknown"}` +
            `${probe?.type ? `, type=${probe.type}` : ""}` +
            `${probe?.role ? `, role=${probe.role}` : ""}). ` +
            "Use 'snap -i' to pick a checkbox ref, or 'click' the control directly.",
        );
      }
      const want = desired ? "true" : "false";
      if (probe.state === want) {
        return ok({ tab: shortId, seq, checked: desired });
      }
      if (probe.disabled) {
        return fail(
          `Failed to ${request.method} ref @${request.ref}: expected checked=${want} but read back ` +
            `${probe.state} (${describeCheckable(probe)}). Element is disabled.`,
          "disabled",
        );
      }

      // Read back through CDP (not an in-page setTimeout): hidden tabs throttle
      // page timers to ~1s, and a framework state update may land on the next
      // task. Poll for a short window so React-style re-renders can settle.
      // A detached node is never accepted as success: React can replace the
      // element on click, leaving the old node with checked=true while the live
      // DOM is unchecked — exactly the false "已勾选" this verification exists
      // to prevent.
      let finalState: string | null = probe.state;
      let disconnected = false;
      const deadline = Date.now() + CHECK_VERIFY_TIMEOUT_MS;
      for (;;) {
        const read = await call(CHECK_READ_SCRIPT);
        if (read.exceptionDetails) {
          finalState = null;
          break;
        }
        const readback = read.result?.value as
          | { state?: string | null; connected?: boolean }
          | undefined;
        if (readback?.connected === false) {
          disconnected = true;
          break;
        }
        finalState = typeof readback?.state === "string" ? readback.state : null;
        if (finalState === want) {
          return ok({ tab: shortId, seq, checked: desired });
        }
        if (Date.now() >= deadline) break;
        await new Promise((resolve) => setTimeout(resolve, CHECK_VERIFY_INTERVAL_MS));
      }
      if (disconnected) {
        return fail(
          `Failed to ${request.method} ref @${request.ref}: the element was removed or replaced ` +
            "during verification, so its final state cannot be confirmed. Run 'snap' again and retry.",
        );
      }
      return fail(
        `Failed to ${request.method} ref @${request.ref}: expected checked=${want} but read back ` +
          `${finalState ?? "unknown"} after ${CHECK_VERIFY_TIMEOUT_MS}ms ` +
          `(${describeCheckable(probe)}). The page may have rejected the change ` +
          "(controlled input or disabled), or the ref may point to a wrapper rather than the checkbox.",
      );
    }

    case "select": {
      if (!request.ref || request.value == null) return fail("Missing ref or value parameter");
      await normalizeElementTarget(cdp, target.id, tab, request);
      const seq = tab.recordAction({
        action: 'select',
        ref: numericRef(request.ref),
        selector: request.selector,
        locator: request.locator,
        value: request.value,
      });
      const selectRefInfo = tab.refs[request.ref];
      const selectFrameId = selectRefInfo?.frameId ?? tab.activeFrameId;
      const selectFrameTarget = selectFrameId
        ? await resolveActiveFrameTarget(cdp, target.id, tab, selectFrameId)
        : undefined;
      const selectSessionId = selectFrameTarget?.isOopif ? selectFrameTarget.sessionId : undefined;
      const backendNodeId = await parseRef(cdp, target.id, tab, request.ref);
      const resolved = await sendOnFrameSession<{ object: { objectId: string } }>(
        cdp,
        target.id,
        selectSessionId,
        "DOM.resolveNode",
        { backendNodeId },
      );
      const selectCall = await sendOnFrameSession<{
        result?: {
          value?: {
            ok: boolean;
            reason?: "not_select" | "select_disabled" | "option_not_found" | "option_disabled" | "mismatch";
            tag?: string;
            value?: string;
            available?: string[];
            totalOptions?: number;
          };
        };
        exceptionDetails?: { text?: string; exception?: { description?: string } };
      }>(cdp, target.id, selectSessionId, "Runtime.callFunctionOn", {
        objectId: resolved.object.objectId,
        functionDeclaration: `function(wanted) {
          // __bbSelectApply
          const tag = String(this.tagName || this.nodeName || 'unknown').toLowerCase();
          if (tag !== 'select') {
            return { ok: false, reason: 'not_select', tag };
          }
          if (this.disabled) {
            return { ok: false, reason: 'select_disabled', tag };
          }
          const options = Array.from(this.options || []);
          const isOptionDisabled = (opt) =>
            !!opt.disabled ||
            !!(
              opt.parentElement &&
              String(opt.parentElement.tagName || '').toLowerCase() === 'optgroup' &&
              opt.parentElement.disabled
            );
          const matching = options.filter((opt) => String(opt.value) === wanted);
          if (matching.length === 0) {
            const maxListed = 10;
            const available = options
              .filter((opt) => !isOptionDisabled(opt))
              .slice(0, maxListed)
              .map((opt) => String(opt.value));
            return {
              ok: false,
              reason: 'option_not_found',
              tag,
              available,
              totalOptions: options.filter((opt) => !isOptionDisabled(opt)).length,
            };
          }
          const enabledMatch = matching.find((opt) => !isOptionDisabled(opt));
          if (!enabledMatch) {
            return { ok: false, reason: 'option_disabled', tag };
          }
          const win = this.ownerDocument && this.ownerDocument.defaultView;
          const proto =
            (win && win.HTMLSelectElement && win.HTMLSelectElement.prototype) ||
            (typeof HTMLSelectElement !== 'undefined' ? HTMLSelectElement.prototype : null);
          const descriptor = proto ? Object.getOwnPropertyDescriptor(proto, 'value') : null;
          if (descriptor && typeof descriptor.set === 'function') {
            descriptor.set.call(this, wanted);
          } else {
            this.value = wanted;
          }
          this.dispatchEvent(new Event('input', { bubbles: true }));
          this.dispatchEvent(new Event('change', { bubbles: true }));
          const actual = String(this.value ?? '');
          if (actual !== wanted) {
            return { ok: false, reason: 'mismatch', tag, value: actual };
          }
          return { ok: true, value: actual };
        }`,
        arguments: [{ value: request.value }],
        returnByValue: true,
      });

      if (selectCall.exceptionDetails) {
        return fail(
          selectCall.exceptionDetails.exception?.description ||
            selectCall.exceptionDetails.text ||
            `Failed to select option on ref @${request.ref}`,
        );
      }

      const outcome = selectCall.result?.value;
      if (!outcome?.ok) {
        if (outcome?.reason === "not_select") {
          return fail(
            `Element is not a <select> (tag=${outcome.tag ?? "unknown"}). ` +
              "For custom dropdown widgets, use 'click' instead.",
          );
        }
        if (outcome?.reason === "select_disabled") {
          return fail(`Cannot select option on ref @${request.ref}: <select> element is disabled.`);
        }
        if (outcome?.reason === "option_disabled") {
          return fail(
            `Cannot select value ${JSON.stringify(request.value)} on ref @${request.ref}: matching <option> is disabled.`,
          );
        }
        if (outcome?.reason === "option_not_found") {
          const available = outcome.available ?? [];
          const total = outcome.totalOptions ?? available.length;
          const listed = available.map((v) => JSON.stringify(v)).join(", ");
          const extra = total > available.length ? `, ... (+${total - available.length} more)` : "";
          const suffix =
            available.length > 0
              ? ` Available option values: [${listed}${extra}].`
              : " No enabled <option> elements found.";
          return fail(
            `Option value ${JSON.stringify(request.value)} not found in <select> ref @${request.ref}.${suffix}`,
          );
        }
        if (outcome?.reason === "mismatch") {
          return fail(
            `Failed to select ${JSON.stringify(request.value)} on ref @${request.ref}: ` +
              `read back ${JSON.stringify(outcome.value ?? "")}. The page may have rejected the change.`,
          );
        }
        return fail(`Failed to select option ${JSON.stringify(request.value)} on ref @${request.ref}`);
      }

      return ok({
        value: outcome.value ?? request.value,
        tab: shortId,
        seq,
      });
    }

    case "upload": {
      let fileList: string[] = [];
      const rawFiles = request.files;

      if (Array.isArray(rawFiles)) {
        const nonString = (rawFiles as unknown[]).find((f) => typeof f !== "string");
        if (nonString !== undefined) {
          return fail(
            `Invalid files: expected an array of file path strings, got non-string entry ${describeInvalidValue(nonString)}`,
          );
        }
        fileList = [...rawFiles];
      } else if (typeof rawFiles === "string") {
        const raw = rawFiles.trim();
        if (raw.startsWith("[") && raw.endsWith("]")) {
          try {
            const parsed = JSON.parse(raw);
            if (Array.isArray(parsed)) {
              const nonString = (parsed as unknown[]).find((f) => typeof f !== "string");
              if (nonString !== undefined) {
                return fail(
                  `Invalid files: expected an array of file path strings, got non-string entry ${describeInvalidValue(nonString)}`,
                );
              }
              fileList = parsed as string[];
            }
          } catch { /* fall through to string parsing */ }
        }
        if (fileList.length === 0 && raw.length > 0) {
          if (source === "hub") {
            // Avoid unvalidated filesystem existence probes on raw Hub input.
            fileList = raw.includes(",")
              ? raw.split(",").map((s) => s.trim()).filter(Boolean)
              : [raw];
          } else {
            let rawExists = false;
            try {
              await access(raw);
              rawExists = true;
            } catch {
              rawExists = false;
            }
            if (rawExists) {
              fileList = [raw];
            } else if (raw.includes(",")) {
              fileList = raw.split(",").map((s) => s.trim()).filter(Boolean);
            } else {
              fileList = [raw];
            }
          }
        }
      } else if (rawFiles !== undefined) {
        return fail(
          `Invalid files: expected an array of file path strings or a string, got ${describeInvalidValue(rawFiles)}`,
        );
      }

      if (fileList.length === 0) {
        return fail("Missing files parameter");
      }

      const resolvedFiles: string[] = [];
      for (const rawFile of fileList) {
        try {
          resolvedFiles.push(await resolveUploadFilePath(rawFile, source));
        } catch (err) {
          return fail(err);
        }
      }

      let nth: number | undefined;
      if (request.nth !== undefined) {
        if (
          typeof request.nth !== "number" ||
          !Number.isSafeInteger(request.nth) ||
          request.nth < 0
        ) {
          return fail(
            `--nth must be a non-negative integer, got ${describeInvalidValue(request.nth)}`,
          );
        }
        nth = request.nth;
      }

      let backendNodeId: number | undefined;
      let selectorMatches: number | undefined;
      let selectorIndex: number | undefined;
      const targetRef = request.ref;

      try {
        const activeUploadTarget = await resolveActiveFrameTarget(cdp, target.id, tab);
        let uploadSessionId = activeUploadTarget.isOopif
          ? activeUploadTarget.sessionId
          : undefined;

        if (targetRef) {
          const cleanRef = targetRef.startsWith("@") ? targetRef.slice(1) : targetRef;
          if (tab.refs[cleanRef]) {
            const refFrameId = tab.refs[cleanRef].frameId;
            if (refFrameId) {
              const refFrameTarget = await resolveActiveFrameTarget(cdp, target.id, tab, refFrameId);
              uploadSessionId = refFrameTarget.isOopif ? refFrameTarget.sessionId : undefined;
            }
            backendNodeId = await parseRef(cdp, target.id, tab, cleanRef);
          } else if (/^\d+$/.test(cleanRef)) {
            backendNodeId = await parseRef(cdp, target.id, tab, cleanRef);
          } else if (!request.selector) {
            // If cleanRef is not in refs and not purely numeric, treat as CSS selector
            request.selector = targetRef;
          }
        }

        if (nth !== undefined && backendNodeId !== undefined) {
          return fail("--nth can only be used with a CSS selector, not a snapshot ref");
        }
        if (nth !== undefined && !request.selector) {
          return fail("--nth requires a CSS selector");
        }

        if (!backendNodeId && request.selector) {
          const index = nth ?? 0;
          if (
            activeUploadTarget.active &&
            !activeUploadTarget.isOopif &&
            activeUploadTarget.contextId !== undefined
          ) {
            const { objectId, matchCount } = await resolveSelectorInContext(
              cdp,
              target.id,
              activeUploadTarget.contextId,
              request.selector,
              index,
            );
            selectorMatches = matchCount;
            selectorIndex = index;
            const described = await cdp.sessionCommand<{
              node?: { backendNodeId?: number };
            }>(target.id, "DOM.describeNode", { objectId });
            backendNodeId = described.node?.backendNodeId;
          } else {
            const sendDom = uploadSessionId
              ? <T>(method: string, params: Record<string, unknown>) =>
                  sendOnFrameSession<T>(cdp, target.id, uploadSessionId, method, params)
              : <T>(method: string, params: Record<string, unknown>) =>
                  cdp.pageCommand<T>(target.id, method, params);
            const document = await sendDom<{ root: { nodeId: number } }>("DOM.getDocument", {});
            const { nodeIds } = await sendDom<{ nodeIds: number[] }>("DOM.querySelectorAll", {
              nodeId: document.root.nodeId,
              selector: request.selector,
            });
            const matches = Array.isArray(nodeIds) ? nodeIds : [];
            if (matches.length === 0) {
              return fail(`Element not found for selector: ${request.selector}`);
            }
            if (index >= matches.length) {
              return fail(
                `--nth ${index} is out of range: selector "${request.selector}" matched ` +
                  `${matches.length} element(s) (valid: 0-${matches.length - 1})`,
              );
            }
            selectorMatches = matches.length;
            selectorIndex = index;
            const described = await sendDom<{
              node: { backendNodeId?: number };
            }>("DOM.describeNode", { nodeId: matches[index] });
            backendNodeId = described.node.backendNodeId;
          }
        }

        if (!backendNodeId) {
          return fail("Missing ref or selector parameter");
        }

        // Auto-resolve associated or contained <input type="file"> if target is a label or container
        try {
          const resolved = await sendOnFrameSession<{ object: { objectId: string } }>(
            cdp,
            target.id,
            uploadSessionId,
            "DOM.resolveNode",
            { backendNodeId },
          );
          if (resolved?.object?.objectId) {
            const fileInputNode = await sendOnFrameSession<{
              result: { objectId?: string; subtype?: string };
            }>(cdp, target.id, uploadSessionId, "Runtime.callFunctionOn", {
              objectId: resolved.object.objectId,
              functionDeclaration: `function() {
                if (this instanceof HTMLInputElement && (this.type || '').toLowerCase() === 'file') {
                  return this;
                }
                if (this instanceof HTMLLabelElement) {
                  if (this.control && (this.control.type || '').toLowerCase() === 'file') {
                    return this.control;
                  }
                  if (this.htmlFor) {
                    const el = document.getElementById(this.htmlFor);
                    if (el && (el.type || '').toLowerCase() === 'file') return el;
                  }
                }
                if (typeof this.querySelector === 'function') {
                  const input = this.querySelector('input[type="file"]');
                  if (input) return input;
                }
                return this;
              }`,
              returnByValue: false,
            });

            if (fileInputNode?.result?.objectId) {
              const describedInput = await sendOnFrameSession<{
                node: { backendNodeId?: number };
              }>(cdp, target.id, uploadSessionId, "DOM.describeNode", {
                objectId: fileInputNode.result.objectId,
              });
              if (describedInput?.node?.backendNodeId) {
                backendNodeId = describedInput.node.backendNodeId;
              }
            }
          }
        } catch {
          // If auto-resolution fails, proceed with original backendNodeId
        }

        await sendOnFrameSession(cdp, target.id, uploadSessionId, "DOM.setFileInputFiles", {
          files: resolvedFiles,
          backendNodeId,
        });

        const cleanRefKey = targetRef?.startsWith("@") ? targetRef.slice(1) : targetRef;
        const refInfo = cleanRefKey ? tab.refs[cleanRefKey] : undefined;
        const seq = tab.recordAction({
          action: "upload",
          ref: cleanRefKey && /^\d+$/.test(cleanRefKey) ? Number(cleanRefKey) : undefined,
          selector: request.selector,
          text: resolvedFiles.map((f) => path.basename(f)).join(", "),
          role: refInfo?.role,
          tag: refInfo?.tagName,
        });

        return ok({
          tab: shortId,
          seq,
          files: resolvedFiles,
          ...(selectorMatches !== undefined
            ? { selectorMatches, selectorIndex }
            : {}),
        });
      } catch (err) {
        return fail(err);
      }
    }

    case "find": {
      // The Hub clip JSON schema exposes the short field names
      // (kind/query/name/exact/action/actionArgs/...); the CLI maps them to
      // find* fields via buildFindRequest. Accept both shapes so a remote
      // caller using the published schema does not get a Usage error.
      const short = request as unknown as {
        kind?: string;
        name?: string;
        exact?: boolean;
        actionArgs?: string[];
      };
      const kind = request.findKind ?? short.kind;
      const query = request.findQuery ?? request.query;
      const findName = request.findName ?? short.name;
      const findExact = request.findExact ?? short.exact;
      const findLimit = request.findLimit ?? request.limit;
      const action = request.findAction ?? request.action;
      const actionArgs = Array.isArray(request.findActionArgs)
        ? request.findActionArgs
        : Array.isArray(short.actionArgs)
          ? short.actionArgs
          : [];
      if (!kind || !query) {
        return fail("Usage: find <role|text|label|testid|css> <query> [action] [action-args...]");
      }
      const locator = `${kind}=${query}`;

      // Read-only list mode (no delegated action).
      if (!action) {
        try {
          const found = await findMatches(cdp, target.id, tab, locator, {
            limit: findLimit,
            nth: request.nth,
            exact: findExact,
            name: findName,
          });
          // Wrap visible text/name for untrusted Hub callers when a content
          // boundary nonce is configured (mirrors the get/snap output).
          const matches = contentBoundaryNonce
            ? found.items.map((item) => ({
                ...item,
                ...(item.text
                  ? { text: wrapContentIfEnabled(item.text, contentBoundaryNonce, "find:text", target.url) }
                  : {}),
                ...(item.name
                  ? { name: wrapContentIfEnabled(item.name, contentBoundaryNonce, "find:name", target.url) }
                  : {}),
              }))
            : found.items;
          return ok({
            matches,
            matchCount: found.matchCount,
            findLimit: found.limit,
            truncated: found.truncated,
            ...(found.warning ? { warning: found.warning } : {}),
            tab: shortId,
          });
        } catch (error) {
          return fail(error);
        }
      }

      // Action mode: resolve once, then delegate through the same dispatch
      // pipeline (hidden-tab probing, checkbox verification, trace).
      const supported = [
        "click",
        "dblclick",
        "hover",
        "fill",
        "type",
        "check",
        "uncheck",
        "select",
        "get",
      ];
      if (!supported.includes(action)) {
        return fail(
          `Unsupported find action "${action}". Supported: ${supported.join(", ")}`,
        );
      }
      try {
        const resolved = await resolveElement(cdp, target.id, tab, {
          locator,
          nth: request.nth,
          exact: findExact,
          name: findName,
        });
        if (resolved.warning) rememberLocatorWarning(request, resolved.warning);

        const actionRequest: Request = {
          method: action as Request["method"],
          tabId: request.tabId,
          ref: resolved.key,
          ...(resolved.selector ? { selector: resolved.selector } : {}),
          ...(resolved.locator ? { locator: resolved.locator } : {}),
          ...(request.force !== undefined ? { force: request.force } : {}),
        };
        if (action === "fill" || action === "type") {
          actionRequest.text = actionArgs[0];
        } else if (action === "select") {
          actionRequest.value = actionArgs[0];
        } else if (action === "get") {
          // `find text=X get attr href` arrives as ["attr","href"]; the
          // literal "attr" keyword must be stripped or getAttribute("attr")
          // silently returns "". Bare `get href`/`get text` use args[0].
          if (actionArgs[0] === "attr" && !actionArgs[1]) {
            return fail("Usage: find <locator> get attr <name> (missing attribute name)");
          }
          const attribute =
            actionArgs[0] === "attr" ? actionArgs[1] : actionArgs[0];
          actionRequest.attribute = attribute || "text";
        }

        const inner = await dispatchRequest(cdp, actionRequest, options);
        const locatorWarning = takeLocatorWarning(request);
        if (!inner.error && locatorWarning && inner.result) {
          inner.result.warning = inner.result.warning
            ? `${inner.result.warning}\n${locatorWarning}`
            : locatorWarning;
        }
        return inner;
      } catch (error) {
        return fail(error);
      }
    }

    case "get": {
      if (!request.attribute) return fail("Missing attribute parameter");
      if (request.attribute === "url" && !request.ref) {
        try {
          const frameTarget = await resolveActiveFrameTarget(cdp, target.id, tab);
          const rawUrl = await evaluateOnFrame<string>(cdp, target.id, frameTarget, "location.href", true);
          return ok(await withChallengeWarning(cdp, target.id, {
            value: wrapContentIfEnabled(rawUrl, contentBoundaryNonce, "get:url", target.url),
            tab: shortId,
          }));
        } catch (error) {
          return fail(error);
        }
      }
      if (request.attribute === "title" && !request.ref) {
        try {
          const frameTarget = await resolveActiveFrameTarget(cdp, target.id, tab);
          const rawTitle = await evaluateOnFrame<string>(cdp, target.id, frameTarget, "document.title", true);
          return ok(await withChallengeWarning(cdp, target.id, {
            value: wrapContentIfEnabled(rawTitle, contentBoundaryNonce, "get:title", target.url),
            tab: shortId,
          }));
        } catch (error) {
          return fail(error);
        }
      }
      if (request.attribute === "count") {
        const structuredRaw =
          request.locator ||
          (hasExplicitLocatorPrefix(request.selector) ? request.selector : undefined) ||
          (hasExplicitLocatorPrefix(request.ref) ? request.ref : undefined);
        if (structuredRaw) {
          try {
            const counted = await countMatches(cdp, target.id, tab, structuredRaw);
            return ok(await withChallengeWarning(cdp, target.id, {
              count: counted.matchCount,
              tab: shortId,
            }));
          } catch (error) {
            return fail(error);
          }
        }
        const selector = request.selector ?? request.ref;
        if (!selector) return fail("Missing selector parameter");
        try {
          const frameTarget = await resolveActiveFrameTarget(cdp, target.id, tab);
          const count = await evaluateOnFrame<number>(
            cdp,
            target.id,
            frameTarget,
            `document.querySelectorAll(${JSON.stringify(selector)}).length`,
            true,
          );
          return ok(await withChallengeWarning(cdp, target.id, {
            count: Number(count) || 0,
            tab: shortId,
          }));
        } catch (error) {
          return fail(error);
        }
      }
      if (request.attribute === "box") {
        try {
          await normalizeElementTarget(cdp, target.id, tab, request);
          const frameTarget = await resolveActiveFrameTarget(cdp, target.id, tab);
          const backendNodeId = await resolveRefOrSelector(
            cdp,
            target.id,
            tab,
            request.ref,
            request.selector,
            frameTarget,
          );
          const boxSessionId = frameTarget.isOopif ? frameTarget.sessionId : undefined;
          const resolved = await sendOnFrameSession<{ object: { objectId: string } }>(
            cdp,
            target.id,
            boxSessionId,
            "DOM.resolveNode",
            { backendNodeId },
          );
          const call = await sendOnFrameSession<{
            result: { value?: { x: number; y: number; width: number; height: number } | null };
          }>(cdp, target.id, boxSessionId, "Runtime.callFunctionOn", {
            objectId: resolved.object.objectId,
            functionDeclaration: `function() {
              if (typeof this.getBoundingClientRect !== 'function') return null;
              const r = this.getBoundingClientRect();
              return { x: r.x, y: r.y, width: r.width, height: r.height };
            }`,
            returnByValue: true,
          });
          const box = call.result?.value;
          if (!box) return fail("Element has no bounding box");
          return ok(await withChallengeWarning(cdp, target.id, { box, tab: shortId }));
        } catch (error) {
          return fail(error);
        }
      }
      if (!request.ref && !request.selector && !request.locator) {
        return fail("Missing ref parameter");
      }
      await normalizeElementTarget(cdp, target.id, tab, request);
      if (!request.ref) return fail("Missing ref parameter");
      const getRefInfo = tab.refs[request.ref];
      const getFrameId = getRefInfo?.frameId ?? tab.activeFrameId;
      const getFrameTarget = getFrameId
        ? await resolveActiveFrameTarget(cdp, target.id, tab, getFrameId)
        : undefined;
      const backendNodeId = await parseRef(cdp, target.id, tab, request.ref);
      let value: string;
      try {
        value = await getAttributeValue(
          cdp,
          target.id,
          backendNodeId,
          request.attribute,
          getFrameTarget?.isOopif ? getFrameTarget.sessionId : undefined,
        );
      } catch (error) {
        return fail(error);
      }
      return ok(await withChallengeWarning(cdp, target.id, {
        value: wrapContentIfEnabled(value, contentBoundaryNonce, `get:${request.attribute}`, target.url),
        tab: shortId,
      }));
    }

    case "read": {
      if (request.llms !== undefined) {
        return fail("--llms requires a direct URL argument (e.g. bb-browser read <url> --llms index)");
      }
      if (request.requireMd) {
        return fail("--require-md requires a direct URL argument (e.g. bb-browser read <url> --require-md)");
      }
      if (request.filter) {
        try {
          validateSafeRegexPattern(request.filter, "Filter pattern");
        } catch (error) {
          return fail(error);
        }
      }

      try {
        const frameTarget = await resolveActiveFrameTarget(cdp, target.id, tab);
        const selectorJson = JSON.stringify(request.selector ?? null);
        const extracted = await evaluateOnFrame<{
          url?: string;
          title?: string;
          html?: string;
          error?: string;
        }>(
          cdp,
          target.id,
          frameTarget,
          `(() => {
            const sel = ${selectorJson};
            const url = location.href;
            const title = document.title || "";
            if (sel) {
              const el = document.querySelector(sel);
              if (!el) return { error: "Selector not found: " + sel };
              return { url, title, html: el.outerHTML };
            }
            const root = document.documentElement || document.body;
            return { url, title, html: root ? root.outerHTML : "" };
          })()`,
          true,
        );

        if (!extracted || extracted.error) {
          return fail(extracted?.error ?? "Failed to read active tab DOM");
        }

        const pageUrl = extracted.url || tab.lastUrl || target.url;
        const pageHtml = extracted.html ?? "";

        if (request.raw) {
          return ok(await withChallengeWarning(cdp, target.id, {
            content: wrapContentIfEnabled(pageHtml, contentBoundaryNonce, "read", pageUrl),
            url: pageUrl,
            ...(extracted.title ? { title: extracted.title } : {}),
            source: "raw",
            tab: shortId,
          }));
        }

        const readable = extractReadableMarkdown(pageHtml, {
          baseUrl: pageUrl,
          scoped: Boolean(request.selector),
          title: extracted.title,
        });
        const processed = postProcessReadContent(readable.markdown, {
          filter: request.filter,
          outline: request.outline,
        });

        return ok(await withChallengeWarning(cdp, target.id, {
          content: wrapContentIfEnabled(processed.content, contentBoundaryNonce, "read", pageUrl),
          url: pageUrl,
          ...(readable.title ? { title: readable.title } : {}),
          source: "tab",
          ...(processed.outline ? { outline: processed.outline } : {}),
          tab: shortId,
        }));
      } catch (error) {
        return fail(error);
      }
    }

    case "press": {
      const rawKey = typeof request.key === "string" ? request.key : "";
      const explicitModifiers = Array.isArray(request.modifiers)
        ? request.modifiers
        : [];

      // The CLI splits "Control+V" into key="V" + modifiers=["Control"]; Hub
      // callers may send the whole chord in `key`. parseKeyCombo merges both.
      const combo = parseKeyCombo(rawKey, explicitModifiers);

      // A misspelled modifier (e.g. "Crtl+V") would otherwise be parsed as a
      // literal main key and silently type a character; abort with a suggestion
      // instead of dispatching (#201 review).
      if (combo.modifierTypos.length > 0) {
        return fail(new Error(formatModifierTypoError(combo.modifierTypos)));
      }

      // A pure modifier chord ("Control+Shift") has an empty main key but is
      // still a valid press/release of the modifiers.
      if (!rawKey.trim() && explicitModifiers.length === 0) {
        return fail("Missing key parameter");
      }
      if (!combo.key && combo.modifiers.length === 0) {
        return fail("Missing key parameter");
      }

      // Key events are dropped by a frozen/hidden renderer just like mouse
      // events; keep the renderer active without raising the window.
      await ensureSoftFocus(cdp, target.id);

      const seq = tab.recordAction({ action: 'press', key: combo.display });

      const sendKeyEvent = async (
        type: "keyDown" | "keyUp" | "char",
        keyToken: string,
        modifiers: number,
        extra: Record<string, unknown> = {},
        // The `key` payload may be the shifted produced character (e.g. "!"),
        // while `code`/vk must still describe the physical key (Digit1/49).
        detailsKey: string = keyToken,
      ) => {
        const { code, windowsVirtualKeyCode } = keyEventDetails(detailsKey);
        await cdp.sessionCommand(target.id, "Input.dispatchKeyEvent", {
          type,
          key: keyToken,
          code,
          windowsVirtualKeyCode,
          nativeVirtualKeyCode: windowsVirtualKeyCode,
          modifiers,
          ...extra,
        });
      };

      // Modifier down events first, each carrying the bits already held.
      const held: ModifierName[] = [];
      const heldBits = () =>
        held.reduce((bits, name) => bits | MODIFIER_BITS[name], 0);
      for (const name of combo.modifiers) {
        await sendKeyEvent("keyDown", name, heldBits());
        held.push(name);
      }

      // Main key down with the current modifier bitmask. A modifier-only chord
      // (e.g. "Control+Shift") has no main key; the modifier down/up pairs above
      // already cover it.
      if (combo.key) {
        // A `char` event is what inserts a printable character. Send it only for
        // an unmodified key, or Shift alone (which changes the produced char,
        // e.g. Shift+1 -> "!" and Shift+V -> "V"). Ctrl/Alt/Meta chords are
        // browser shortcuts; a char event there would type a literal letter
        // (the #201 "Control+V inputs V" bug).
        const isShortcutModifier = combo.modifiers.some(
          (name) => name === "Control" || name === "Alt" || name === "Meta",
        );
        const printable = !isShortcutModifier && combo.key.length === 1;
        // The page observes the shifted character in both `key` and the char
        // `text`; code/vk stay physical via detailsKey (#210 real-page check).
        const producedKey = printable
          ? shiftedPrintableKey(combo.key, combo.modifiers)
          : combo.key;

        await sendKeyEvent("keyDown", producedKey, heldBits(), {}, combo.key);

        if (printable) {
          await sendKeyEvent(
            "char",
            producedKey,
            heldBits(),
            { text: producedKey },
            combo.key,
          );
        }

        await sendKeyEvent("keyUp", producedKey, heldBits(), {}, combo.key);
      }

      // Release modifiers in reverse order; each keyUp reports the bits that
      // remain held after this modifier is removed.
      for (let i = combo.modifiers.length - 1; i >= 0; i--) {
        const name = combo.modifiers[i];
        held.pop();
        await sendKeyEvent("keyUp", name, heldBits());
      }

      const pressResult: ExtResponseData = { tab: shortId, seq };
      if (combo.isPaste) pressResult.warning = PASTE_NOTE_WARNING;
      return ok(pressResult);
    }

    case "scroll": {
      if (request.direction === "into-view") {
        try {
          await normalizeElementTarget(cdp, target.id, tab, request);
          const frameTarget = await resolveActiveFrameTarget(cdp, target.id, tab);
          const backendNodeId = await resolveRefOrSelector(
            cdp,
            target.id,
            tab,
            request.ref,
            request.selector,
            frameTarget,
          );
          const seq = tab.recordAction({
            action: "scroll",
            direction: "into-view",
            selector: request.selector,
            locator: request.locator,
          });
          await ensureSoftFocus(cdp, target.id);
          const scrollSessionId = frameTarget.isOopif ? frameTarget.sessionId : undefined;
          const resolved = await sendOnFrameSession<{ object: { objectId: string } }>(
            cdp,
            target.id,
            scrollSessionId,
            "DOM.resolveNode",
            { backendNodeId },
          );
          const call = await sendOnFrameSession<{
            result: { value?: { ok: boolean; x: number; y: number } };
          }>(cdp, target.id, scrollSessionId, "Runtime.callFunctionOn", {
            objectId: resolved.object.objectId,
            functionDeclaration: `function() {
              if (typeof this.scrollIntoView !== 'function') {
                return { ok: false, x: Math.round(window.scrollX), y: Math.round(window.scrollY) };
              }
              this.scrollIntoView({ behavior: "instant", block: "center", inline: "center" });
              return { ok: true, x: Math.round(window.scrollX), y: Math.round(window.scrollY) };
            }`,
            returnByValue: true,
          });
          const info = call.result?.value;
          if (!info?.ok) {
            return fail("Element does not support scrollIntoView");
          }
          return ok({
            tab: shortId,
            seq,
            scrollOffset: { scrolled: true, x: info.x, y: info.y },
          });
        } catch (error) {
          return fail(error);
        }
      }
      // `pixels` is interpolated into the scroll script below, and Hub invoke is
      // an untrusted source, so coerce before it ever reaches an expression.
      const rawPixels = Number(request.pixels ?? 300);
      if (!Number.isFinite(rawPixels) || Math.abs(rawPixels) > 100_000) {
        return fail("Invalid pixels parameter");
      }
      const pixels = Math.trunc(rawPixels);
      const seq = tab.recordAction({
        action: 'scroll',
        direction: request.direction,
        selector: request.selector,
      });
      let deltaX = 0;
      let deltaY = 0;
      switch (request.direction) {
        case "up": deltaY = -pixels; break;
        case "down": deltaY = pixels; break;
        case "left": deltaX = -pixels; break;
        case "right": deltaX = pixels; break;
        default:
          return fail(
            `Invalid scroll direction: ${JSON.stringify(request.direction)}. Use "up", "down", "left", "right", or "into-view".`,
          );
      }
      // Pure JS scroll: no CDP input event is dispatched, so no activation is
      // needed and the window stays off-screen. When a frame is active, runs in
      // that frame's session/context so both same-origin and cross-origin OOPIF
      // iframes scroll directly.
      await ensureSoftFocus(cdp, target.id);
      try {
        const frameTarget = await resolveActiveFrameTarget(cdp, target.id, tab);
        const scrollOffset = await scrollByOffset(
          cdp,
          target.id,
          deltaX,
          deltaY,
          request.selector,
          frameTarget.active
            ? { sessionId: frameTarget.sessionId, contextId: frameTarget.contextId }
            : undefined,
        );
        return ok({ tab: shortId, seq, scrollOffset });
      } catch (error) {
        return fail(error);
      }
    }

    // -----------------------------------------------------------------------
    // Resize viewport
    // -----------------------------------------------------------------------
    case "resize": {
      let width: number;
      let height: number;
      let deviceScaleFactor = 1;
      let mobile = false;
      try {
        width = validatePositiveInteger(request.width, "width");
        height = validatePositiveInteger(request.height, "height");
        if (request.deviceScaleFactor !== undefined) {
          deviceScaleFactor = validatePositiveScale(request.deviceScaleFactor);
        }
        if (request.mobile !== undefined) {
          if (typeof request.mobile !== "boolean") {
            throw new Error(
              `Invalid mobile: expected a boolean, got ${JSON.stringify(request.mobile)}`,
            );
          }
          mobile = request.mobile;
        }
      } catch (error) {
        return fail(error);
      }

      const seq = tab.recordAction({ action: "resize" });
      await cdp.sessionCommand(target.id, "Emulation.setDeviceMetricsOverride", {
        width,
        height,
        deviceScaleFactor,
        mobile,
      });

      const viewport = { width, height, deviceScaleFactor, mobile };
      tab.emulation = {
        ...(tab.emulation ?? {}),
        viewport,
      };

      return ok({ tab: shortId, seq, viewport });
    }

    // -----------------------------------------------------------------------
    // Emulate device / media / touch
    // -----------------------------------------------------------------------
    case "emulate": {
      if (request.reset !== undefined && typeof request.reset !== "boolean") {
        return fail(
          `Invalid reset: expected a boolean, got ${JSON.stringify(request.reset)}`,
        );
      }
      if (request.mobile !== undefined && typeof request.mobile !== "boolean") {
        return fail(
          `Invalid mobile: expected a boolean, got ${JSON.stringify(request.mobile)}`,
        );
      }

      const hasOverrides =
        request.device !== undefined ||
        request.colorScheme !== undefined ||
        request.reducedMotion !== undefined ||
        request.media !== undefined ||
        request.mobile !== undefined ||
        request.deviceScaleFactor !== undefined;

      if (request.reset === true) {
        if (hasOverrides) {
          return fail("Cannot combine --reset with other emulate options");
        }
        const seq = tab.recordAction({ action: "emulate" });
        await resetEmulationState((method, params) =>
          cdp.sessionCommand(target.id, method, params),
        );
        tab.emulation = null;
        return ok({ tab: shortId, seq, emulation: { reset: true } });
      }

      if (!hasOverrides) {
        return fail(
          "emulate requires at least one option (--device, --color-scheme, --reduced-motion, --media, --mobile, --scale, or --reset)",
        );
      }

      let preset: ReturnType<typeof resolveDevicePreset>;
      let scaleOverride: number | undefined;
      let colorScheme: ReturnType<typeof validateColorScheme> | undefined;
      let reducedMotion: ReturnType<typeof validateReducedMotion> | undefined;
      let media: ReturnType<typeof validateMediaType> | undefined;

      try {
        if (request.device !== undefined) {
          if (typeof request.device !== "string" || request.device.trim() === "") {
            throw new Error(
              `Unknown device: ${JSON.stringify(request.device)}. Available devices: ${DEVICE_PRESET_NAMES.join(", ")}`,
            );
          }
          preset = resolveDevicePreset(request.device);
          if (!preset) {
            throw new Error(
              `Unknown device: "${request.device}". Available devices: ${DEVICE_PRESET_NAMES.join(", ")}`,
            );
          }
        }
        if (request.deviceScaleFactor !== undefined) {
          scaleOverride = validatePositiveScale(request.deviceScaleFactor);
        }
        if (request.colorScheme !== undefined) {
          colorScheme = validateColorScheme(request.colorScheme);
        }
        if (request.reducedMotion !== undefined) {
          reducedMotion = validateReducedMotion(request.reducedMotion);
        }
        if (request.media !== undefined) {
          media = validateMediaType(request.media);
        }
      } catch (error) {
        return fail(error);
      }

      const prev = tab.emulation ?? {};
      const next: TabEmulationState = { ...prev };

      let updateViewport = false;
      let updateUserAgent = false;
      let updateTouch = false;
      let updateMedia = false;

      if (preset) {
        next.device = preset.name;
        next.viewport = {
          width: preset.width,
          height: preset.height,
          deviceScaleFactor: scaleOverride ?? preset.deviceScaleFactor,
          mobile: request.mobile ?? preset.mobile,
        };
        next.userAgent = preset.userAgent;
        next.hasTouch = request.mobile ?? preset.hasTouch;
        updateViewport = true;
        updateUserAgent = true;
        updateTouch = true;
      } else {
        if (request.mobile !== undefined) {
          next.hasTouch = request.mobile;
          updateTouch = true;
          if (next.viewport) {
            next.viewport = {
              ...next.viewport,
              mobile: request.mobile,
              ...(scaleOverride !== undefined
                ? { deviceScaleFactor: scaleOverride }
                : {}),
            };
            updateViewport = true;
          } else if (request.mobile) {
            next.viewport = {
              ...DEFAULT_MOBILE_VIEWPORT,
              ...(scaleOverride !== undefined
                ? { deviceScaleFactor: scaleOverride }
                : {}),
            };
            updateViewport = true;
          }
        } else if (scaleOverride !== undefined) {
          if (!next.viewport) {
            return fail(
              "--scale in emulate requires --device, --mobile, or a prior resize on this tab",
            );
          }
          next.viewport = {
            ...next.viewport,
            deviceScaleFactor: scaleOverride,
          };
          updateViewport = true;
        }
      }

      if (colorScheme !== undefined) {
        next.colorScheme = colorScheme;
        updateMedia = true;
      }
      if (reducedMotion !== undefined) {
        next.reducedMotion = reducedMotion;
        updateMedia = true;
      }
      if (media !== undefined) {
        next.media = media;
        updateMedia = true;
      }

      const seq = tab.recordAction({ action: "emulate" });
      if (updateViewport && next.viewport) {
        await cdp.sessionCommand(target.id, "Emulation.setDeviceMetricsOverride", {
          width: next.viewport.width,
          height: next.viewport.height,
          deviceScaleFactor: next.viewport.deviceScaleFactor,
          mobile: next.viewport.mobile,
        });
      }
      if (updateUserAgent && next.userAgent !== undefined) {
        await cdp.sessionCommand(target.id, "Emulation.setUserAgentOverride", {
          userAgent: next.userAgent,
        });
      }
      if (updateTouch && next.hasTouch !== undefined) {
        await cdp.sessionCommand(target.id, "Emulation.setTouchEmulationEnabled", {
          enabled: next.hasTouch,
        });
      }
      if (updateMedia) {
        await cdp.sessionCommand(
          target.id,
          "Emulation.setEmulatedMedia",
          buildEmulatedMediaParams(next),
        );
      }

      tab.emulation = next;
      return ok({ tab: shortId, seq, emulation: { ...next } });
    }

    case "clipboard": {
      const action = request.action;
      if (action !== "read" && action !== "write") {
        return fail(
          `Invalid clipboard action: ${JSON.stringify(action)}. Use "read" or "write".`,
        );
      }
      if (action === "write" && typeof request.text !== "string") {
        return fail("Missing text parameter for clipboard write");
      }
      let originInfo: { origin: string; href: string; isSecureContext: boolean };
      try {
        originInfo = await cdp.evaluate<{ origin: string; href: string; isSecureContext: boolean }>(
          target.id,
          "({ origin: location.origin, href: location.href, isSecureContext: window.isSecureContext })",
          true,
        );
      } catch (error) {
        return fail(error);
      }
      if (!originInfo?.isSecureContext || !originInfo.origin || originInfo.origin === "null") {
        return fail(
          `Clipboard API requires a secure origin (https:// or http://localhost), got "${originInfo?.href || target.url || "about:blank"}".`,
        );
      }
      const permission = action === "read" ? "clipboardReadWrite" : "clipboardSanitizedWrite";
      try {
        await cdp.browserCommand("Browser.grantPermissions", {
          origin: originInfo.origin,
          permissions: [permission],
        });
      } catch (error) {
        return fail(
          `Failed to grant clipboard permission (${permission}) for ${originInfo.origin}: ${buildRequestError(error).message}`,
        );
      }
      await ensureSoftFocus(cdp, target.id);
      const seq = tab.recordAction({ action: "clipboard" });
      try {
        if (action === "read") {
          const value = await cdp.evaluate<string>(
            target.id,
            "(async () => String(await navigator.clipboard.readText()))()",
            true,
          );
          return ok({ value: String(value ?? ""), tab: shortId, seq });
        }
        await cdp.evaluate<boolean>(
          target.id,
          `(async () => { await navigator.clipboard.writeText(${JSON.stringify(request.text)}); return true; })()`,
          true,
        );
        return ok({ tab: shortId, seq });
      } catch (error) {
        return fail(`Clipboard ${action} failed: ${buildRequestError(error).message}`);
      }
    }

    case "eval": {
      // Note: eval with domain routing (no explicit tab) is handled before
      // ensurePageTarget() above.  This branch handles eval with an explicit
      // tab, or eval without domain.
      if (!request.script) return fail("Missing script parameter");
      const seq = tab.recordAction({ action: 'eval' });
      try {
        const rawResult = await runEvalScript(cdp, target.id, tab, request);
        const result = wrapEvalResultIfEnabled(rawResult, contentBoundaryNonce, target.url);
        return ok(await withChallengeWarning(cdp, target.id, { result, tab: shortId, seq }));
      } catch (error) {
        return fail(error);
      }
    }

    case "auth": {
      return handleAuthLogin(cdp, target, tab, request, options.vaultOptions);
    }

    // -----------------------------------------------------------------------
    // Tab management
    // -----------------------------------------------------------------------
    // tab_list and tab_new are handled before ensurePageTarget() above

    case "tab_select": {
      // Semantics: switch Chrome's active tab, nothing more. `Target.activateTarget`
      // does NOT make an off-screen tab visible or interactive (#17), and the
      // withdrawn "move to 0,0 + activate" workaround is not coming back. Focus
      // emulation stays reserved for #36's click replay. The window position is
      // snapshotted/restored best effort so activation does not park the window
      // on the user's desktop; z-order and focus are not restorable via CDP.
      if (tabRef === undefined) {
        return fail("Missing tab parameter. Run 'tab list' to see open tabs.");
      }
      const seq = tab.recordAction({ action: 'tab_select', url: target.url });
      const snapshot = await captureWindowBounds(cdp, target.id);
      let windowRestored = false;
      try {
        await activateTarget(cdp, target.id);
      } finally {
        windowRestored = await restoreWindowBounds(cdp, snapshot);
      }
      const visibility = await readDocumentVisibility(cdp, target.id);
      const warning = tabSelectWarning(visibility);
      if (warning) console.error(`[bb-browser] tab_select: ${warning}`);
      return ok({
        tab: shortId,
        tabId: target.id,
        title: target.title,
        url: target.url,
        activated: true,
        visibility,
        ...(warning ? { warning } : {}),
        windowRestored,
        seq,
      });
    }

    // -----------------------------------------------------------------------
    // Frame navigation
    // -----------------------------------------------------------------------
    case "frame_list": {
      const frames = await collectFrameTree(cdp, target.id, tab);
      return ok({
        frames,
        tab: shortId,
      });
    }

    case "frame": {
      if (!request.selector) return fail("Missing selector parameter");
      const seq = tab.recordAction({ action: 'frame' });
      try {
        const resolved = await resolveFrameTarget(
          cdp,
          target.id,
          tab,
          request.selector,
          parseRef,
        );
        await guardRemotePageUrl(
          resolved.url,
          source,
          options.resolveAddresses,
          effectiveAllowedDomains,
        );
        const resolvedSession =
          typeof cdp.resolveFrameSession === "function"
            ? cdp.resolveFrameSession(target.id, resolved.frameId)
            : null;
        if (resolvedSession?.isOopif && typeof cdp.waitForSessionReady === "function") {
          await cdp.waitForSessionReady(resolvedSession.sessionId);
        }
        const frameContextId = cdp.getFrameExecutionContextId(target.id, resolved.frameId);
        if (frameContextId === undefined) {
          return fail(
            `Cannot switch to frame ${request.selector} (${resolved.frameId}): frame has no execution context. ` +
              "Run 'frame main' to stay in or return to the top document.",
          );
        }
        tab.detachedFrameId = null;
        tab.activeFrameId = resolved.frameId;
        tab.refs = {};
        return ok({
          frameInfo: {
            selector: request.selector,
            name: resolved.name,
            url: resolved.url,
            frameId: resolved.frameId,
            ...(resolved.origin ? { origin: resolved.origin } : {}),
          },
          tab: shortId,
          seq,
        });
      } catch (error) {
        return fail(error);
      }
    }

    case "frame_main": {
      const seq = tab.recordAction({ action: 'frame_main' });
      tab.activeFrameId = null;
      tab.detachedFrameId = null;
      tab.refs = {};
      return ok({
        frameInfo: { frameId: 0 },
        tab: shortId,
        seq,
      });
    }

    // -----------------------------------------------------------------------
    // Dialog
    // -----------------------------------------------------------------------
    case "dialog": {
      // 严格校验：未知值/拼写错误绝不能落到 accept（armed 会静默接管下一次弹窗）。
      const dialogAction = request.dialogResponse;
      if (
        dialogAction !== "accept" &&
        dialogAction !== "dismiss" &&
        dialogAction !== "status" &&
        dialogAction !== "disarm"
      ) {
        return fail(
          `Invalid dialog action: ${JSON.stringify(dialogAction)}. Use "accept", "dismiss", "status", or "disarm".`,
        );
      }

      if (dialogAction === "status") {
        // Read-only inspection: never mutate tab state or call Page.enable.
        const pendingDialog = tab.pendingDialog
          ? { type: tab.pendingDialog.type, message: tab.pendingDialog.message }
          : null;
        const dialogHandler = tab.dialogHandler ? { ...tab.dialogHandler } : null;
        const autoDialog = cdp.autoDialog ?? true;
        return ok({
          dialogInfo: {
            type: pendingDialog ? pendingDialog.type : "none",
            message: pendingDialog ? pendingDialog.message : "",
            handled: false,
            pendingDialog,
            dialogHandler,
            autoDialog,
          },
          tab: shortId,
        });
      }

      if (dialogAction === "disarm") {
        // Clear armed handler without touching any open dialog or calling Page.enable.
        const wasArmed = tab.dialogHandler !== null;
        tab.dialogHandler = null;
        const seq = tab.recordAction({ action: "dialog" });
        return ok({
          dialogInfo: {
            type: "disarmed",
            message: wasArmed ? "Dialog handler disarmed" : "No dialog handler was armed",
            handled: false,
            wasArmed,
          },
          tab: shortId,
          seq,
        });
      }

      const seq = tab.recordAction({ action: 'dialog' });
      const accept = dialogAction === "accept";
      tab.dialogHandler = {
        accept,
        ...(request.promptText !== undefined ? { promptText: request.promptText } : {}),
      };

      // 已经弹出的对话框：事件早就过去了，只能直接处理它。
      // 此时绝不能再 `Page.enable`——弹窗阻塞渲染线程期间它会一直挂住。
      const pending = tab.pendingDialog;
      if (pending) {
        const dialogParams = {
          accept,
          ...(request.promptText !== undefined ? { promptText: request.promptText } : {}),
        };
        if (pending.sessionId && typeof cdp.sendToSession === "function") {
          await cdp.sendToSession(pending.sessionId, "Page.handleJavaScriptDialog", dialogParams);
        } else {
          await cdp.sessionCommand(target.id, "Page.handleJavaScriptDialog", dialogParams);
        }
        tab.pendingDialog = null;
        return ok({
          dialogInfo: { type: pending.type, message: pending.message, handled: true },
          tab: shortId,
          seq,
        });
      }

      // 没有待处理对话框：保持 arm 语义，让处理器接住下一次弹出。
      // `Page.enable` 只用于开启事件，失败不阻塞返回。
      await cdp.sessionCommand(target.id, "Page.enable").catch(() => {});
      return ok({
        dialogInfo: {
          type: "armed",
          message: `Dialog handler armed: ${dialogAction}`,
          handled: false,
        },
        tab: shortId,
        seq,
      });
    }

    // -----------------------------------------------------------------------
    // Network observation
    // -----------------------------------------------------------------------
    case "network": {
      // #156: requests can come from Hub invoke / raw HTTP with arbitrary
      // JSON shapes, so validate everything before it reaches TabState
      // (e.g. `httpMethod: []` used to throw in `method.toUpperCase()` and
      // `since: {}` leaked straight into the response cursor).
      const rawSubCommand = request.action ?? "requests";
      if (typeof rawSubCommand !== "string" || rawSubCommand.trim().length === 0) {
        return fail(
          `Invalid network subcommand: expected a non-empty string, got ${describeInvalidValue(rawSubCommand)}`,
        );
      }
      const subCommand = rawSubCommand;
      if (
        subCommand !== "requests" &&
        subCommand !== "route" &&
        subCommand !== "unroute" &&
        subCommand !== "routes" &&
        subCommand !== "offline" &&
        subCommand !== "clear"
      ) {
        return fail(`Unknown network subcommand: ${subCommand}`);
      }

      // Common query parameters — validated whenever present, even on
      // subcommands that ignore them, so bad input is never silently accepted.
      const since = request.since;
      if (
        since !== undefined &&
        since !== "last_action" &&
        !(typeof since === "number" && Number.isFinite(since))
      ) {
        return fail(
          `Invalid since: expected a finite number or "last_action", got ${describeInvalidValue(since)}`,
        );
      }

      const httpMethod = request.httpMethod;
      if (httpMethod !== undefined) {
        if (typeof httpMethod !== "string") {
          return fail(`Invalid httpMethod: expected a string, got ${describeInvalidValue(httpMethod)}`);
        }
        if (httpMethod.trim().length === 0) {
          return fail(
            `Invalid httpMethod: expected a non-empty string, got ${describeInvalidValue(httpMethod)}`,
          );
        }
      }

      const filter = request.filter;
      if (filter !== undefined && typeof filter !== "string") {
        return fail(`Invalid filter: expected a string, got ${describeInvalidValue(filter)}`);
      }

      const status = request.status;
      if (status !== undefined && typeof status !== "string") {
        return fail(`Invalid status: expected a string, got ${describeInvalidValue(status)}`);
      }

      const rawLimit = request.limit;
      if (
        rawLimit !== undefined &&
        !(typeof rawLimit === "number" && Number.isInteger(rawLimit) && rawLimit > 0)
      ) {
        return fail(
          `Invalid limit: expected a positive integer, got ${describeInvalidValue(rawLimit)}`,
        );
      }
      // A limit beyond the ring capacity cannot return more than the buffer
      // holds; clamp so callers asking for "everything" get all stored entries.
      const limit =
        rawLimit === undefined ? undefined : Math.min(rawLimit, tab.networkRequests.capacity);

      switch (subCommand) {
        case "requests": {
          const queryResult = tab.getNetworkRequests({
            since,
            filter,
            method: httpMethod,
            status,
            limit,
          });

          let items = queryResult.items;

          // Exclude static assets if requested
          if (request.excludeStatic) {
            items = items.filter(item => !isStaticAsset(item.url));
          }
          // Fetch response bodies if requested (shallow-clone so TabState
          // RingBuffer entries never pin response payloads in memory)
          if (request.withBody) {
            items = await Promise.all(
              items.map(async (item) => {
                if (item.failed || item.responseBody !== undefined || item.bodyError !== undefined) {
                  return item;
                }
                try {
                  const body =
                    item.sessionId && typeof cdp.sendToSession === "function"
                      ? await cdp.sendToSession<{ body: string; base64Encoded: boolean }>(
                          item.sessionId,
                          "Network.getResponseBody",
                          { requestId: item.requestId },
                        )
                      : await cdp.sessionCommand<{ body: string; base64Encoded: boolean }>(
                          target.id,
                          "Network.getResponseBody",
                          { requestId: item.requestId },
                        );
                  return {
                    ...item,
                    responseBody: body.body,
                    responseBodyBase64: body.base64Encoded,
                  };
                } catch (error) {
                  return {
                    ...item,
                    bodyError: error instanceof Error ? error.message : String(error),
                  };
                }
              }),
            );
          }

          return ok({
            networkRequests: items,
            pendingRequests: tab.getPendingRequestCount(),
            tab: shortId,
            cursor: queryResult.cursor,
          });
        }
        case "route": {
          const pattern = request.url?.trim();
          if (!pattern) return fail("route requires a URL pattern (e.g. \"*/api/user\")");
          let route;
          try {
            route = createRoute(pattern, request.routeOptions ?? {});
          } catch (error) {
            return fail(error);
          }
          // Enforce attach-before-route lock order so nothing inside withRouteLock
          // ever calls attachAndEnable or awaits CdpConnection.attaching.
          const sessionId =
            typeof cdp.attachAndEnable === "function"
              ? await cdp.attachAndEnable(tab.targetId)
              : undefined;
          return withRouteLock(tab, async () => {
            const previous = tab.networkRoutes;
            tab.networkRoutes = upsertRoute(previous, route);
            const applied = await syncTabRoutes(cdp, tab, sessionId, effectiveAllowedDomains);
            if (applied.error) {
              // Restore the exact previous set (not just drop the pattern — the
              // new rule may have replaced an older one).
              tab.networkRoutes = previous;
              return fail(`Failed to install route: ${applied.error}`);
            }
            return ok({ routeCount: tab.networkRoutes.length, tab: shortId });
          });
        }
        case "unroute": {
          let resourceType: string | undefined;
          if (request.routeOptions?.resourceType !== undefined) {
            try {
              resourceType = normalizeResourceType(request.routeOptions.resourceType);
            } catch (error) {
              return fail(error);
            }
          }
          const sessionId =
            typeof cdp.attachAndEnable === "function"
              ? await cdp.attachAndEnable(tab.targetId)
              : undefined;
          return withRouteLock(tab, async () => {
            const previous = tab.networkRoutes;
            tab.networkRoutes = removeRoute(previous, request.url, resourceType);
            const applied = await syncTabRoutes(cdp, tab, sessionId, effectiveAllowedDomains);
            if (applied.error) {
              tab.networkRoutes = previous;
              return fail(`Failed to remove route: ${applied.error}`);
            }
            return ok({ routeCount: tab.networkRoutes.length, tab: shortId });
          });
        }
        case "routes": {
          const networkRoutes = tab.networkRoutes.map((r) => ({
            pattern: r.pattern,
            action: r.action,
            status: r.status,
            headers: r.headers,
            ...(r.resourceType ? { resourceType: r.resourceType } : {}),
            ...(r.body !== undefined ? { body: r.body } : {}),
          }));
          return ok({
            networkRoutes,
            routeCount: networkRoutes.length,
            tab: shortId,
          });
        }
        case "offline": {
          if (typeof request.offline !== "boolean") {
            return fail(
              `Invalid offline: expected a boolean, got ${describeInvalidValue(request.offline)}`,
            );
          }
          if (typeof cdp.setTabOffline === "function") {
            await cdp.setTabOffline(tab.targetId, request.offline);
          } else {
            await cdp.sessionCommand(target.id, "Network.emulateNetworkConditions", {
              offline: request.offline,
              latency: 0,
              downloadThroughput: -1,
              uploadThroughput: -1,
            });
            tab.offline = request.offline;
          }
          return ok({ offline: tab.offline, tab: shortId });
        }
        case "clear":
          tab.clearNetwork();
          return ok({ tab: shortId });
        default:
          return fail(`Unknown network subcommand: ${subCommand}`);
      }
    }

    // -----------------------------------------------------------------------
    // Console observation
    // -----------------------------------------------------------------------
    case "console": {
      const subCommand = request.action ?? "get";
      switch (subCommand) {
        case "get": {
          const queryResult = tab.getConsoleMessages({
            since: request.since,
            filter: request.filter,
            limit: request.limit,
          });
          return ok({
            consoleMessages: queryResult.items,
            tab: shortId,
            cursor: queryResult.cursor,
          });
        }
        case "clear":
          tab.clearConsole();
          return ok({ tab: shortId });
        default:
          return fail(`Unknown console subcommand: ${subCommand}`);
      }
    }

    // -----------------------------------------------------------------------
    // JS Errors observation
    // -----------------------------------------------------------------------
    case "errors": {
      const subCommand = request.action ?? "get";
      switch (subCommand) {
        case "get": {
          const queryResult = tab.getJSErrors({
            since: request.since,
            filter: request.filter,
            limit: request.limit,
          });
          return ok({
            jsErrors: queryResult.items,
            tab: shortId,
            cursor: queryResult.cursor,
          });
        }
        case "clear":
          tab.clearErrors();
          return ok({ tab: shortId });
        default:
          return fail(`Unknown errors subcommand: ${subCommand}`);
      }
    }

    // -----------------------------------------------------------------------
    // Trace
    // -----------------------------------------------------------------------
    case "trace": {
      const subCommand = request.action ?? "status";
      const tm = cdp.tabManager;
      switch (subCommand) {
        case "start": {
          // Resolve target tab if specified
          let traceTargetId: string | undefined;
          if (tabRef !== undefined) {
            traceTargetId = target.id;
          }
          const session = tm.traceStart(
            traceTargetId,
            {
              screenshots: Boolean(request.screenshots),
              snapshots: Boolean(request.snapshots),
            },
            sessionName,
          );
          // Enable human action capture on traced tabs
          for (const tid of session.tracedTabs) {
            cdp.enableHumanCapture(tid).catch(() => {});
          }
          const tracedShortIds = Array.from(session.tracedTabs)
            .map(tid => tm.getTabShortId(tid))
            .filter(Boolean) as string[];
          return ok({
            traceStatus: {
              recording: true,
              eventCount: 0,
              tracedTabs: tracedShortIds,
              screenshots: session.screenshots,
              snapshots: session.snapshots,
            } satisfies TraceStatus,
            tab: shortId,
          });
        }
        case "stop": {
          const session = tm.getTraceSession(sessionName);
          tm.traceStop(sessionName);
          const tracedShortIds = session
            ? (Array.from(session.tracedTabs).map(tid => tm.getTabShortId(tid)).filter(Boolean) as string[])
            : [];
          let exportPath: string | undefined;
          if (request.path !== undefined) {
            if (!session) return fail("No trace session to export");
            try {
              exportPath = await resolveSafeArtifactPath(
                request.path,
                "traces",
                `trace-${Date.now()}.zip`,
                source,
              );
              await exportTraceBundle(session, exportPath, tracedShortIds);
            } catch (error) {
              return fail(error);
            }
          }
          return ok({
            ...(exportPath ? { traceExportPath: exportPath } : {}),
            traceStatus: {
              recording: false,
              eventCount: session?.timeline.length ?? 0,
              tracedTabs: tracedShortIds,
              screenshots: session?.screenshots ?? false,
              snapshots: session?.snapshots ?? false,
              ...(exportPath ? { exportPath } : {}),
            } satisfies TraceStatus,
            tab: shortId,
          });
        }
        case "export": {
          const session = tm.getTraceSession(sessionName);
          if (!session) return fail("No trace session");
          const tracedShortIds = Array.from(session.tracedTabs)
            .map(tid => tm.getTabShortId(tid))
            .filter(Boolean) as string[];
          try {
            const exportPath = await resolveSafeArtifactPath(
              request.path,
              "traces",
              `trace-${Date.now()}.zip`,
              source,
            );
            await exportTraceBundle(session, exportPath, tracedShortIds);
            return ok({
              traceExportPath: exportPath,
              traceStatus: {
                recording: session.active,
                eventCount: session.timeline.length,
                tracedTabs: tracedShortIds,
                screenshots: session.screenshots,
                snapshots: session.snapshots,
                exportPath,
              } satisfies TraceStatus,
              tab: shortId,
            });
          } catch (error) {
            return fail(error);
          }
        }
        case "status": {
          const session = tm.getTraceSession(sessionName);
          return ok({
            traceStatus: {
              recording: session?.active ?? false,
              eventCount: session?.timeline.length ?? 0,
              tracedTabs: session ? Array.from(session.tracedTabs).map(tid => tm.getTabShortId(tid)).filter(Boolean) as string[] : [],
              screenshots: session?.screenshots ?? false,
              snapshots: session?.snapshots ?? false,
            } satisfies TraceStatus,
            tab: shortId,
          });
        }
        case "events": {
          const session = tm.getTraceSession(sessionName);
          if (!session) return ok({ traceEvents: [], cursor: 0, tab: shortId });

          let events: TraceEntry[] = [...session.timeline];

          // Filter by tab
          if (request.tabId !== undefined) {
            const filterTab = String(request.tabId);
            events = events.filter(e => e.tab === filterTab);
          }

          // Filter by type
          if (request.traceType) {
            events = events.filter(e => e.type === request.traceType);
          }

          // Incremental query (since)
          if (request.since !== undefined) {
            const threshold = typeof request.since === 'number' ? request.since : 0;
            events = events.filter(e => e.seq > threshold);
          }

          // Exclude static assets (both requests and their responses)
          if (request.excludeStatic) {
            const excludedRequestIds = new Set<string>();
            events = events.filter((e: TraceEntry) => {
              if (e.type === "request") {
                if (isStaticAsset(e.url)) {
                  excludedRequestIds.add(e.requestId);
                  return false;
                }
                return true;
              }
              if (e.type === "response") {
                return !excludedRequestIds.has(e.requestId);
              }
              return true;
            });
          }

          // Text/URL filter
          if (request.filter) {
            const f = request.filter.toLowerCase();
            events = events.filter(e => {
              if (e.type === 'request') return e.url.toLowerCase().includes(f);
              if (e.type === 'navigation') return e.url.toLowerCase().includes(f);
              if (e.type === 'action') return (e.text || e.action || '').toLowerCase().includes(f);
              if (e.type === 'console') return e.text.toLowerCase().includes(f);
              if (e.type === 'error') return e.message.toLowerCase().includes(f);
              return false;
            });
          }

          // Limit
          if (request.limit !== undefined && request.limit > 0 && events.length > request.limit) {
            events = events.slice(-request.limit);
          }

          const cursor = events.length > 0 ? events[events.length - 1].seq : (typeof request.since === 'number' ? request.since : 0);
          return ok({ traceEvents: events, cursor, tab: shortId });
        }
        case "body": {
          if (!request.requestId) return fail("Missing requestId parameter");
          const session = tm.getTraceSession(sessionName);
          if (!session) return fail("No trace session");

          // Find the request entry to get its tab
          const reqEntry = session.timeline.find(
            e => e.type === 'request' && e.requestId === request.requestId,
          );
          if (!reqEntry || reqEntry.type !== 'request') return fail(`Request ${request.requestId} not found in trace`);

          // Resolve the tab's targetId to fetch the body, verifying session ownership
          const reqTabShortId = reqEntry.tab;
          const reqTargetId = tm.resolveShortId(reqTabShortId);
          if (!reqTargetId) return fail(`Tab ${reqTabShortId} no longer exists`);
          if (tm.getSessionForTarget(reqTargetId) !== sessionName) {
            return fail(`Request ${request.requestId} not found in trace`);
          }

          try {
            const body = await cdp.sessionCommand<{ body: string; base64Encoded: boolean }>(
              reqTargetId,
              "Network.getResponseBody",
              { requestId: request.requestId },
            );
            // Also include request body from trace timeline if available
            const traceRequestBody = reqEntry.body;
            return ok({
              traceBody: {
                requestId: request.requestId,
                body: body.body,
                base64Encoded: body.base64Encoded,
                requestBody: traceRequestBody,
              },
              tab: shortId,
            });
          } catch (error) {
            // Even if response body fetch fails, try to return the request body
            const traceRequestBody = reqEntry.body;
            if (traceRequestBody) {
              return ok({
                traceBody: {
                  requestId: request.requestId,
                  body: "",
                  base64Encoded: false,
                  requestBody: traceRequestBody,
                },
                tab: shortId,
              });
            }
            return fail(error);
          }
        }
        default:
          return fail(`Unknown trace subcommand: ${subCommand}`);
      }
    }

    // -----------------------------------------------------------------------
    // Cookies
    // -----------------------------------------------------------------------
    case "cookies": {
      const currentUrl = tab.lastUrl || target.url;
      const subAction = request.action ?? "list";

      if (subAction === "list" || subAction === "get") {
        const seq = tab.recordAction({ action: "cookies_list" });
        const scope = resolveCookieScope({
          url: request.url,
          domain: request.domain,
          path: request.cookiePath,
          currentUrl,
          allowedDomains: effectiveAllowedDomains,
        });
        const urls = scope.url ? [scope.url] : undefined;
        const { cookies } = await cdp.sessionCommand<{ cookies: any[] }>(
          target.id,
          "Network.getCookies",
          urls ? { urls } : {},
        );
        const currentHost = scope.url ? new URL(scope.url).hostname : undefined;
        let filtered = cookies.filter((cookie) =>
          cookieMatchesScope(cookie, scope, currentHost),
        );
        if (request.name) {
          filtered = filtered.filter((c: any) => c.name === request.name);
        }
        if (request.filter) {
          const f = request.filter.toLowerCase();
          filtered = filtered.filter((c: any) =>
            c.name.toLowerCase().includes(f) ||
            c.domain.toLowerCase().includes(f) ||
            (typeof c.value === "string" && c.value.toLowerCase().includes(f))
          );
        }
        if (subAction === "get" && filtered.length === 0) {
          return fail(`Cookie not found: ${request.name ?? request.filter ?? ""}`);
        }
        return ok({
          tab: shortId,
          seq,
          cookies: filtered.map((c: any) => ({
            name: c.name,
            value: c.value,
            domain: c.domain,
            path: c.path,
            expires: c.expires,
            httpOnly: c.httpOnly,
            secure: c.secure,
            ...(c.sameSite ? { sameSite: c.sameSite } : {}),
          })),
        });
      }

      if (subAction === "set") {
        const cookie = validateCookieWrite({
          name: request.name,
          value: request.value,
          url: request.url,
          domain: request.domain,
          path: request.cookiePath,
          expires: request.expires,
          sameSite: request.sameSite,
          secure: request.secure,
          httpOnly: request.httpOnly,
          currentUrl,
          allowedDomains: effectiveAllowedDomains,
        });
        const seq = tab.recordAction({ action: "cookies_set", url: cookie.url });
        const params: Record<string, unknown> = {
          name: cookie.name,
          value: cookie.value,
          ...(cookie.url ? { url: cookie.url } : {}),
          ...(cookie.domain ? { domain: cookie.domain } : {}),
          ...(cookie.path ? { path: cookie.path } : {}),
          ...(cookie.expires !== undefined ? { expires: cookie.expires } : {}),
          ...(cookie.sameSite ? { sameSite: cookie.sameSite } : {}),
          secure: cookie.secure,
          httpOnly: cookie.httpOnly,
        };
        const result = await cdp.sessionCommand<{ success?: boolean }>(
          target.id,
          "Network.setCookie",
          params,
        );
        if (result.success === false) return fail(`Failed to set cookie ${cookie.name}`);
        const resolvedDomain = cookie.domain ?? (cookie.url ? new URL(cookie.url).hostname : undefined);
        return ok({
          tab: shortId,
          seq,
          action: "set",
          name: cookie.name,
          domain: resolvedDomain,
          path: cookie.path,
          success: true,
        });
      }

      if (subAction === "delete") {
        if (!request.name) return fail("Missing cookie name");
        const scope = resolveCookieScope({
          url: request.url,
          domain: request.domain,
          path: request.cookiePath,
          currentUrl,
          allowedDomains: effectiveAllowedDomains,
        });
        const seq = tab.recordAction({ action: "cookies_delete", url: scope.url });
        await cdp.sessionCommand(target.id, "Network.deleteCookies", {
          name: request.name,
          ...(scope.url ? { url: scope.url } : {}),
          ...(scope.domain ? { domain: scope.domain } : {}),
          ...(scope.path ? { path: scope.path } : {}),
        });
        return ok({
          tab: shortId,
          seq,
          action: "delete",
          name: request.name,
          success: true,
        });
      }

      if (subAction === "clear") {
        const seq = tab.recordAction({ action: "cookies_clear" });
        if (request.all) {
          const { cookies } = await cdp.sessionCommand<{ cookies?: any[] }>(
            target.id,
            "Network.getCookies",
            {},
          );
          const allCookies = cookies ?? [];
          if (effectiveAllowedDomains && effectiveAllowedDomains.length > 0) {
            const allowedCookies = allCookies.filter((cookie) =>
              isCookieDomainAllowed(cookie.domain, effectiveAllowedDomains),
            );
            const count = await runWithBoundedConcurrency(
              allowedCookies,
              (cookie) => deleteSingleCookie(cdp, target.id, {
                name: cookie.name,
                domain: cookie.domain,
                path: cookie.path || "/",
              }),
              { concurrency: DEFAULT_CDP_CONCURRENCY },
            );
            return ok({ tab: shortId, seq, action: "clear", all: true, count });
          }
          await cdp.sessionCommand(target.id, "Network.clearBrowserCookies", {});
          return ok({ tab: shortId, seq, action: "clear", all: true, count: allCookies.length });
        }

        const scope = resolveCookieScope({
          url: request.url,
          domain: request.domain,
          path: request.cookiePath,
          currentUrl,
          allowedDomains: effectiveAllowedDomains,
        });
        if (!scope.url && !scope.domain) {
          return fail("Cannot determine cookie scope; provide --url, --domain, or use --all");
        }
        // Explicit URLs are matched by CDP and naturally cover only paths
        // applicable to that URL. Default origin clearing enumerates the
        // whole context because a root-only URL would omit /app and /api.
        const enumerationParams = scope.explicitUrl && scope.url
          ? { urls: [scope.url] }
          : {};
        const { cookies } = await cdp.sessionCommand<{ cookies: any[] }>(
          target.id,
          "Network.getCookies",
          enumerationParams,
        );
        const currentHost = scope.url ? new URL(scope.url).hostname : undefined;
        const matchedCookies = cookies.filter((cookie) =>
          cookieMatchesScope(cookie, scope, currentHost),
        );
        const count = await runWithBoundedConcurrency(
          matchedCookies,
          (cookie) => deleteSingleCookie(cdp, target.id, {
            name: cookie.name,
            domain: cookie.domain,
            path: cookie.path || "/",
          }),
          { concurrency: DEFAULT_CDP_CONCURRENCY },
        );
        return ok({ tab: shortId, seq, action: "clear", all: false, count });
      }

      return fail(`Unknown cookies subcommand: ${subAction}`);
    }

    // -----------------------------------------------------------------------
    // Web storage
    // -----------------------------------------------------------------------
    case "storage": {
      const subAction = request.action;
      if (!["list", "get", "set", "delete", "clear"].includes(subAction ?? "")) {
        return fail("Unknown storage subcommand. Use list, get, set, delete, or clear");
      }

      const currentUrl = tab.lastUrl || target.url;
      const storage = resolveStorageTarget({
        origin: request.origin,
        type: request.storageType,
        currentUrl,
        allowedDomains: effectiveAllowedDomains,
      });
      const storageId = toDomStorageId(storage.origin, storage.isLocalStorage);
      await enableDomStorage(cdp, target.id);
      const seq = tab.recordAction({ action: `storage_${subAction}`, url: storage.origin });

      if (subAction === "list" || subAction === "get") {
        let entries = await getDomStorageItems(cdp, target.id, storageId);
        if (request.name) entries = entries.filter((entry) => entry.name === request.name);
        if (subAction === "get" && entries.length === 0) {
          return fail(`Storage key not found: ${request.name}`);
        }
        return ok({
          tab: shortId,
          seq,
          storageEntries: entries,
          storageResult: {
            action: subAction,
            type: storage.storageType,
            origin: storage.origin,
            count: entries.length,
          },
        });
      }

      if (subAction === "set") {
        const key = validateStorageKey(request.name);
        const value = validateStorageValue(request.value);
        await setDomStorageItem(cdp, target.id, storageId, key, value);
        return ok({
          tab: shortId,
          seq,
          storageResult: {
            action: "set",
            type: storage.storageType,
            origin: storage.origin,
            count: 1,
          },
        });
      }

      if (subAction === "delete") {
        const key = validateStorageKey(request.name);
        await removeDomStorageItem(cdp, target.id, storageId, key);
        return ok({
          tab: shortId,
          seq,
          storageResult: {
            action: "delete",
            type: storage.storageType,
            origin: storage.origin,
            count: 1,
            deleted: true,
          },
        });
      }

      const entries = await getDomStorageItems(cdp, target.id, storageId);
      if (entries.length > 0) {
        try {
          await clearDomStorage(cdp, target.id, storageId);
        } catch {
          await runWithBoundedConcurrency(
            entries,
            (entry) => removeDomStorageItem(cdp, target.id, storageId, entry.name),
            { concurrency: DEFAULT_CDP_CONCURRENCY },
          );
        }
      }
      return ok({
        tab: shortId,
        seq,
        storageResult: {
          action: "clear",
          type: storage.storageType,
          origin: storage.origin,
          count: entries.length,
          cleared: true,
        },
      });
    }

    // -----------------------------------------------------------------------
    // State snapshots
    // -----------------------------------------------------------------------
    case "state": {
      const subAction = request.action;
      if (subAction !== "save" && subAction !== "load") {
        return fail("Unknown state subcommand. Use save or load");
      }
      const currentUrl = tab.lastUrl || target.url;

      if (subAction === "save") {
        const storage = resolveStorageTarget({
          type: "local",
          currentUrl,
          allowedDomains: effectiveAllowedDomains,
        });
        const filePath = await resolveStateSnapshotPath(request.path, process.env, {
          createParent: true,
        });
        const storageId = toDomStorageId(storage.origin, true);
        await enableDomStorage(cdp, target.id);
        const [cookieResult, localStorage] = await Promise.all([
          cdp.sessionCommand<{ cookies?: any[] }>(target.id, "Network.getCookies", {}),
          getDomStorageItems(cdp, target.id, storageId),
        ]);
        const currentHost = new URL(storage.origin).hostname;
        const cookies = (cookieResult.cookies ?? [])
          .filter((cookie) => {
            if (!isCookieDomainAllowed(cookie.domain, effectiveAllowedDomains)) {
              return false;
            }
            try {
              return cookieDomainMatchesHost(String(cookie.domain ?? ""), currentHost);
            } catch {
              return false;
            }
          })
          .map((cookie) => ({
            name: String(cookie.name ?? ""),
            value: String(cookie.value ?? ""),
            domain: String(cookie.domain ?? ""),
            path: String(cookie.path ?? "/"),
            expires: normalizeCookieExpires(cookie.expires) ?? 0,
            httpOnly: cookie.httpOnly === true,
            secure: cookie.secure === true,
            ...(cookie.sameSite ? { sameSite: cookie.sameSite } : {}),
          }));
        const snapshot = buildStateSnapshot({
          origin: storage.origin,
          cookies,
          localStorage,
          allowedDomains: effectiveAllowedDomains,
        });
        await writeStateSnapshot(filePath, snapshot);
        const seq = tab.recordAction({ action: "state_save", url: storage.origin });
        return ok({
          tab: shortId,
          seq,
          stateResult: {
            action: "save",
            path: filePath,
            origin: storage.origin,
            cookieCount: cookies.length,
            storageCount: localStorage.length,
          },
        });
      }

      const filePath = await resolveStateSnapshotPath(request.path, process.env);
      let snapshot;
      try {
        snapshot = await readStateSnapshotFile(filePath, effectiveAllowedDomains);
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
          return fail(
            `State snapshot not found: ${filePath} (snapshots are stored in ${getStateSnapshotDir(process.env)})`,
          );
        }
        throw error;
      }
      let restoredCookieCount = 0;
      let restoredStorageCount = 0;
      try {
        for (let offset = 0; offset < snapshot.cookies.length; offset += COOKIE_BATCH_SIZE) {
          const chunk = snapshot.cookies.slice(offset, offset + COOKIE_BATCH_SIZE);
          try {
            await setCookiesBatch(cdp, target.id, chunk);
            restoredCookieCount += chunk.length;
          } catch {
            await runWithBoundedConcurrency(
              chunk,
              (cookie) => setSingleCookie(cdp, target.id, cookie),
              {
                concurrency: DEFAULT_CDP_CONCURRENCY,
                onItemComplete: () => {
                  restoredCookieCount++;
                },
              },
            );
          }
        }

        for (const originEntry of snapshot.origins) {
          if (originEntry.localStorage.length === 0) continue;
          await enableDomStorage(cdp, target.id);
          const storageId = toDomStorageId(originEntry.origin, true);

          // Probe item 0 sequentially so missing-storage-area recovery triggers
          // at most one Page.navigate per origin before fanning out remaining items.
          const [firstItem, ...remainingItems] = originEntry.localStorage;
          try {
            await setDomStorageItem(cdp, target.id, storageId, firstItem.name, firstItem.value);
          } catch (error) {
            if (!isMissingStorageAreaError(error)) {
              throw error;
            }

            // A fresh browser context may not have a storage area for this
            // origin yet. Navigate once to the validated origin, then retry.
            const navigationUrl = await guardNavigationUrl(
              originEntry.origin,
              source,
              options.resolveAddresses,
              effectiveAllowedDomains,
            );
            tab.activeFrameId = null;
            tab.detachedFrameId = null;
            tab.refs = {};
            await cdp.pageCommand(target.id, "Page.navigate", { url: navigationUrl });
            await new Promise((resolve) => setTimeout(resolve, 500));
            tab.invalidateChallengeCache();
            await enableDomStorage(cdp, target.id);

            await setDomStorageItem(cdp, target.id, storageId, firstItem.name, firstItem.value);
          }
          restoredStorageCount++;

          if (remainingItems.length > 0) {
            await runWithBoundedConcurrency(
              remainingItems,
              (item) => setDomStorageItem(cdp, target.id, storageId, item.name, item.value),
              {
                concurrency: DEFAULT_CDP_CONCURRENCY,
                onItemComplete: () => {
                  restoredStorageCount++;
                },
              },
            );
          }
        }
      } catch (error) {
        return fail(
          `State restore partially failed after ${restoredCookieCount} cookies and ` +
          `${restoredStorageCount} storage items: ${error instanceof Error ? error.message : String(error)}`,
        );
      }

      const seq = tab.recordAction({ action: "state_load" });
      return ok({
        tab: shortId,
        seq,
        stateResult: {
          action: "load",
          path: filePath,
          cookieCount: snapshot.cookies.length,
          storageCount: snapshot.origins.reduce((sum, originEntry) => sum + originEntry.localStorage.length, 0),
          restoredCookieCount,
          restoredStorageCount,
        },
      });
    }

    // -----------------------------------------------------------------------
    // Source search
    // -----------------------------------------------------------------------
    case "source": {
      const subCmd = request.action;
      if (subCmd !== "grep") return fail("Unknown source subcommand. Use: source --action grep --pattern <pattern>");
      const pattern = request.pattern;
      if (!pattern) return fail("Missing search pattern");
      if (pattern.length > MAX_REGEX_PATTERN_LENGTH) {
        return fail(
          `Search pattern too long (${pattern.length} chars; max ${MAX_REGEX_PATTERN_LENGTH})`,
        );
      }

      const literalOnly = isLiteralRegexPattern(pattern);
      if (!literalOnly) {
        try {
          new RegExp(pattern, "i");
        } catch (err) {
          return fail(`Invalid regex pattern: ${err instanceof Error ? err.message : String(err)}`);
        }
        if (hasUnsafeRegex(pattern)) {
          return fail("Unsafe regex pattern: nested quantifiers or backreferences are not allowed");
        }
      }

      const seq = tab.recordAction({ action: "source", url: `grep ${pattern}` });

      // Get all frames and their resources
      const { frameTree } = await cdp.sessionCommand<any>(target.id, "Page.getResourceTree", {});

      // Collect all script URLs from the resource tree
      const scripts: { url: string; frameId: string }[] = [];
      function collectScripts(node: any) {
        if (node.resources) {
          for (const r of node.resources) {
            if (r.type === "Script" && r.url && !r.url.startsWith("data:")) {
              scripts.push({ url: r.url, frameId: node.frame.id });
            }
          }
        }
        if (node.childFrames) {
          for (const child of node.childFrames) collectScripts(child);
        }
      }
      collectScripts(frameTree);

      // Fetch each script with bounded concurrency while preserving script order
      const SOURCE_GREP_CONCURRENCY = 8;
      const fetchedContents: Array<string | undefined> = new Array(scripts.length);
      let nextIndex = 0;

      const workerCount = Math.min(SOURCE_GREP_CONCURRENCY, scripts.length);
      const workers = Array.from({ length: workerCount }, async () => {
        while (true) {
          const idx = nextIndex++;
          if (idx >= scripts.length) return;
          const script = scripts[idx];
          try {
            const { content } = await cdp.sessionCommand<{ content: string }>(
              target.id, "Page.getResourceContent",
              { frameId: script.frameId, url: script.url }
            );
            if (content) {
              fetchedContents[idx] = content;
            }
          } catch {
            // Skip scripts that can't be fetched (e.g., cross-origin)
            continue;
          }
        }
      });

      await Promise.all(workers);

      const sourceResults: { url: string; matches: string[] }[] = [];
      if (literalOnly) {
        const needleLower = pattern.toLowerCase();
        let totalMatches = 0;
        for (let idx = 0; idx < scripts.length && totalMatches < MAX_SOURCE_GREP_TOTAL_MATCHES; idx++) {
          const content = fetchedContents[idx];
          if (!content) continue;
          const limit = Math.min(
            MAX_SOURCE_GREP_MATCHES_PER_SCRIPT,
            MAX_SOURCE_GREP_TOTAL_MATCHES - totalMatches,
          );
          const matches = grepScriptContentLiteral(content, needleLower, limit);
          if (matches.length > 0) {
            totalMatches += matches.length;
            const shortUrl = scripts[idx].url.replace(/^https?:\/\/[^/]+/, "");
            sourceResults.push({ url: shortUrl, matches });
          }
        }
      } else {
        const workerScripts: Array<{ idx: number; url: string; content: string }> = [];
        for (let idx = 0; idx < scripts.length; idx++) {
          const content = fetchedContents[idx];
          if (!content) continue;
          workerScripts.push({
            idx,
            url: scripts[idx].url.replace(/^https?:\/\/[^/]+/, ""),
            content:
              content.length > MAX_SOURCE_GREP_SCRIPT_BYTES
                ? content.slice(0, MAX_SOURCE_GREP_SCRIPT_BYTES)
                : content,
          });
        }
        try {
          const workerResults = await grepScriptsInWorker(pattern, workerScripts);
          workerResults.sort((a, b) => a.idx - b.idx);
          for (const entry of workerResults) {
            sourceResults.push({ url: entry.url, matches: entry.matches });
          }
        } catch (err) {
          return fail(err);
        }
      }

      return ok({ tab: shortId, seq, sourceResults });
    }

    // -----------------------------------------------------------------------
    // Screencast video recording
    // -----------------------------------------------------------------------
    case "record": {
      const subCommand = request.action ?? "status";
      switch (subCommand) {
        case "start": {
          try {
            const outputPath = await resolveSafeArtifactPath(
              request.path,
              "recordings",
              `record-${Date.now()}.webm`,
              source,
            );
            const recordStatus = await cdp.recorder.start(cdp, {
              targetId: target.id,
              tabShortId: shortId,
              outputPath,
              cursor: Boolean(request.cursor),
              fps: request.fps,
              maxWidth: request.maxWidth,
              maxHeight: request.maxHeight,
              sessionName,
            });
            return ok({ recordStatus, tab: shortId });
          } catch (error) {
            return fail(error);
          }
        }
        case "stop": {
          try {
            const recordStatus = await cdp.recorder.stop(cdp, sessionName);
            return ok({ recordStatus, tab: shortId });
          } catch (error) {
            return fail(error);
          }
        }
        case "status": {
          return ok({ recordStatus: cdp.recorder.getStatus(sessionName), tab: shortId });
        }
        default:
          return fail(`Unknown record subcommand: ${subCommand}`);
      }
    }

    // -----------------------------------------------------------------------
    // Site adapters
    // -----------------------------------------------------------------------
    // site_list, site_info, site_search, and site_run are handled before
    // ensurePageTarget() above.

    default:
      return fail(`Unknown method: ${request.method}`);
  }
  })();

  if (
    !response.error &&
    response.result?.seq !== undefined &&
    TRACE_STEP_CAPTURE_METHODS.has(request.method)
  ) {
    await maybeCaptureTraceStepAssets(cdp, target.id, tab, response.result.seq);
  }

  // Surface non-fatal locator warnings (e.g. multi-match defaulting to first).
  const locatorWarning = takeLocatorWarning(request);
  if (!response.error && locatorWarning && response.result) {
    response.result.warning = response.result.warning
      ? `${response.result.warning}\n${locatorWarning}`
      : locatorWarning;
  }

  const skipDialogWarning =
    (request.method === "dialog" && request.dialogResponse === "status") ||
    (request.method === "open" && tabRef === undefined);
  const boundedResponse = applyDiagnosticContentBoundaries(
    response,
    contentBoundaryNonce,
    target.url,
  );
  return attachAutoDialogWarning(tab, boundedResponse, skipDialogWarning);
}
