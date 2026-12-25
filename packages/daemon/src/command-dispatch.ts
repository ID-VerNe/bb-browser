/**
 * Command dispatch — handles all browser commands via CDP.
 *
 * Ported from cli/cdp-client.ts dispatchRequest, adapted to use
 * CdpConnection + TabStateManager for per-tab state and seq tracking.
 */

import { readFileSync, mkdirSync, writeFileSync, existsSync, statSync, renameSync, unlinkSync, rmdirSync, realpathSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import {
  COMMAND_TIMEOUT,
  MAX_TIMEOUT_MS,
  MODIFIER_BITS,
  formatEvalTimeoutMessage,
  formatModifierTypoError,
  parseKeyCombo,
  type CookieInfo,
  type CookieSameSite,
  type ModifierName,
  type Request,
  type Response,
  type ResponseData,
  type RefInfo,
  type RootChainStep,
  type SnapshotData,
  type StorageScope,
  type StorageStateOrigin,
  type TraceEntry,
  type TraceStatus,
  normalizeNavigationUrl,
} from "@bb-browser/shared";
import { CdpConnection } from "./cdp-connection.js";
import type { TabState } from "./tab-state.js";
import { getAllSites, executeSiteAdapter } from "./site-adapter.js";
import {
  createRoute,
  removeRoute,
  syncFetchInterception,
  upsertRoute,
  withRouteLock,
} from "./network-routes.js";
import { assertNavigableUrl, assertRemoteUrlPublic, type InvokeSource } from "./security.js";
import {
  STATE_SAVE_SECURITY_WARNING,
  buildStorageEvalExpression,
  mapCdpCookie,
  normalizeSameSite,
  parseHttpOrigin,
  readAndValidateStateSnapshot,
  writeStateSnapshotAtomically,
} from "./state-storage.js";
import { detectChallengeWarning } from "./challenge-detection.js";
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
function tabSender(cdp: CdpConnection, tab: TabState) {
  return (method: string, params: Record<string, unknown>) =>
    cdp.sessionCommand(tab.targetId, method, params);
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface DispatchOptions {
  /** Origin of the request: local CLI (trusted) or Hub provider stream. */
  source?: InvokeSource;
}

interface RawDomTextNode {
  type: "TEXT_NODE";
  text: string;
  isVisible: boolean;
}

interface RawDomElementNode {
  tagName: string;
  xpath: string | null;
  /**
   * Root chain, outermost boundary first, each segment complete within its own
   * root. Only emitted by buildDomTree for nodes behind a shadow or frame
   * boundary, where `xpath` is a path missing its head segment(s). Built in the
   * page from `getRootNode()` — the daemon cannot reconstruct it from this map.
   */
  rootChain?: RootChainStep[];
  attributes: Record<string, string>;
  /**
   * Current DOM `value` property for input/textarea, captured by
   * buildDomTree. The `value` attribute is only the default value and is
   * stale for React-controlled fields; this is the live typed value.
   */
  liveValue?: string;
  children: string[];
  isVisible?: boolean;
  isInteractive?: boolean;
  isTopElement?: boolean;
  isInViewport?: boolean;
  highlightIndex?: number;
  shadowRoot?: boolean;
}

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

function ok(data?: ExtResponseData): Response {
  return { result: data as ResponseData };
}

function fail(error: unknown): Response {
  return { error: { message: buildRequestError(error).message } };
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
  const warning = await detectChallengeWarning(cdp, targetId);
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

/** Read `currentSrc` / `src` out of the element behind an interactive ref. */
async function resolveImageRef(
  cdp: CdpConnection,
  targetId: string,
  tab: TabState,
  ref: string,
): Promise<string> {
  const cleanRef = ref.startsWith("@") ? ref.slice(1) : ref;
  const backendNodeId = await parseRef(cdp, targetId, tab, cleanRef);
  const resolved = await cdp.sessionCommand<{ object?: { objectId?: string } }>(
    targetId,
    "DOM.resolveNode",
    { backendNodeId },
  );
  if (!resolved?.object?.objectId) throw new Error("Cannot resolve element to a DOM object");
  const evaluated = await cdp.sessionCommand<{ result: { value?: string } }>(
    targetId,
    "Runtime.callFunctionOn",
    {
      objectId: resolved.object.objectId,
      functionDeclaration: "function() { return this.currentSrc || this.src || ''; }",
      returnByValue: true,
    },
  );
  if (!evaluated.result?.value) throw new Error("Element has no currentSrc / src");
  return evaluated.result.value;
}

// ---------------------------------------------------------------------------
// buildDomTree script loading
// ---------------------------------------------------------------------------

let cachedBuildDomTreeScript: string | null = null;

function loadBuildDomTreeScript(): string {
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
      cachedBuildDomTreeScript = readFileSync(candidate, "utf8");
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

export function convertBuildDomTreeResult(
  result: BuildDomTreeResult,
  options: { interactiveOnly: boolean; compact: boolean; maxDepth?: number },
): SnapshotData {
  const { interactiveOnly, compact, maxDepth } = options;
  const { map } = result;
  const refs: Record<string, RefInfo> = {};
  const lines: string[] = [];

  const getRole = (node: RawDomElementNode): string => {
    const tagName = node.tagName.toLowerCase();
    const role = node.attributes?.role;
    if (role) return role;
    const type = node.attributes?.type?.toLowerCase() || "text";
    const inputRoleMap: Record<string, string> = {
      text: "textbox", password: "textbox", email: "textbox", url: "textbox", tel: "textbox",
      search: "searchbox", number: "spinbutton", range: "slider", checkbox: "checkbox",
      radio: "radio", button: "button", submit: "button", reset: "button", file: "button",
    };
    const roleMap: Record<string, string> = {
      a: "link", button: "button", input: inputRoleMap[type] || "textbox", select: "combobox",
      textarea: "textbox", img: "image", nav: "navigation", main: "main", header: "banner",
      footer: "contentinfo", aside: "complementary", form: "form", table: "table", ul: "list",
      ol: "list", li: "listitem", h1: "heading", h2: "heading", h3: "heading", h4: "heading",
      h5: "heading", h6: "heading", dialog: "dialog", article: "article", section: "region",
      label: "label", details: "group", summary: "button",
    };
    return roleMap[tagName] || tagName;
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

async function buildSnapshot(
  cdp: CdpConnection,
  targetId: string,
  tab: TabState,
  request: Request,
): Promise<SnapshotData> {
  const script = loadBuildDomTreeScript();
  const rootSelector = request.selector?.trim() || undefined;
  const buildArgs: Record<string, unknown> = {
    showHighlightElements: true,
    focusHighlightIndex: -1,
    viewportExpansion: -1,
    debugMode: false,
    startId: 0,
    startHighlightIndex: 0,
    // Overlay boxes are visual-only; their DOM writes + layout reads are O(n²)
    // on large pages and were the cause of upstream #182. Snapshot data and
    // refs do not depend on them.
    highlightOverlays: false,
  };
  // Scope is resolved in the page with querySelectorAll: only CSS semantics can
  // tell which subtree belongs to the selector (#116).
  if (rootSelector) buildArgs.rootSelector = rootSelector;
  const expression = `(() => { ${script}; const fn = globalThis.buildDomTree ?? (typeof window !== 'undefined' ? window.buildDomTree : undefined); if (typeof fn !== 'function') { throw new Error('buildDomTree is not available after script injection'); } return fn(${JSON.stringify(buildArgs)}); })()`;
  const value = await cdp.evaluate<BuildDomTreeResult | null>(targetId, expression, true);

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
    const title = await cdp.evaluate<string>(targetId, "document.title", true);
    const pageUrl = await cdp.evaluate<string>(targetId, "location.href", true);
    tab.refs = {};
    return { snapshot: title || pageUrl, refs: {} };
  }

  const snapshot = convertBuildDomTreeResult(value, {
    interactiveOnly: !!request.interactive,
    compact: !!request.compact,
    maxDepth: request.maxDepth,
  });
  tab.refs = snapshot.refs || {};
  return snapshot;
}

// ---------------------------------------------------------------------------
// Ref resolution
// ---------------------------------------------------------------------------

async function resolveBackendNodeIdByXPath(
  cdp: CdpConnection,
  targetId: string,
  xpath: string,
): Promise<number> {
  await cdp.sessionCommand(targetId, "DOM.getDocument", { depth: 0 });
  const search = await cdp.sessionCommand<{ searchId: string; resultCount: number }>(
    targetId,
    "DOM.performSearch",
    { query: xpath, includeUserAgentShadowDOM: true },
  );

  try {
    if (!search.resultCount) {
      throw new Error(`Unknown ref xpath: ${xpath}`);
    }
    const { nodeIds } = await cdp.sessionCommand<{ nodeIds: number[] }>(
      targetId,
      "DOM.getSearchResults",
      { searchId: search.searchId, fromIndex: 0, toIndex: search.resultCount },
    );

    for (const nodeId of nodeIds) {
      const described = await cdp.sessionCommand<{
        node: { backendNodeId?: number };
      }>(targetId, "DOM.describeNode", { nodeId });
      if (described.node.backendNodeId) {
        return described.node.backendNodeId;
      }
    }
    throw new Error(`XPath resolved but no backend node id found: ${xpath}`);
  } finally {
    await cdp.sessionCommand(targetId, "DOM.discardSearchResults", { searchId: search.searchId }).catch(() => {});
  }
}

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
): Promise<number> {
  const script = `(() => {
    const steps = ${JSON.stringify(steps)};
    // 'tag[2]' -> the 2nd direct child named 'tag'. The producer emits the index
    // only when the tag repeats among its siblings, and it counts 1-based, so 0
    // means "the only element of its type". Parsed by hand instead of a regex
    // because this code is generated inside a template literal, where every
    // backslash would have to be doubled.
    //
    // Descent, not CSS: 'section > div > button' means "a button with some
    // ancestor section" and matches at any depth, so a look-alike nested inside
    // the root wins on document order and the wrong element gets clicked with no
    // error. XPath's child::section is anchored at the root's own children, and
    // that anchoring is exactly what a chain means.
    const descend = (container, segment) => {
      const open = segment.indexOf('[');
      const tag = (open < 0 ? segment : segment.slice(0, open)).toLowerCase();
      const close = open < 0 ? -1 : segment.indexOf(']', open);
      const index = close < 0 ? 0 : Number(segment.slice(open + 1, close)) || 0;
      const matches = [];
      // nodeName, matching the producer: getElementPosition filters siblings by
      // nodeName.toLowerCase(), and both sides lowercase here too, so HTML and SVG
      // tags agree. (tagName would work identically once lowercased -- the
      // choice is symmetry with the producer, not a casing requirement.)
      const children = container.children;
      for (let i = 0; i < children.length; i += 1) {
        if (children[i].nodeName.toLowerCase() === tag) matches.push(children[i]);
      }
      return matches[index > 0 ? index - 1 : 0] || null;
    };
    let root = document;
    let element = null;
    for (let i = 0; i < steps.length; i += 1) {
      // Each step is a whole path relative to its root ('html/body/div[2]'), not
      // a single segment, so every slash starts a fresh descent from the nearest
      // ancestor reached so far.
      const path = steps[i].path.split('/').filter(Boolean);
      for (let j = 0; j < path.length; j += 1) {
        element = descend(root, path[j]);
        if (!element) return null;
        root = element;
      }
      // A closed shadow root has no shadowRoot, and a cross-origin frame has no
      // contentDocument. Either way there is no way in; fail instead of falling
      // back to something that might resolve elsewhere.
      if (steps[i].kind === 'shadow') root = element.shadowRoot;
      else if (steps[i].kind === 'frame') root = element.contentDocument;
      else root = null;
      if (i < steps.length - 1 && !root) return null;
    }
    return element;
  })()`;

  const described = steps.map((step) => (step.kind ? step.kind + ":" : "") + step.path).join(" > ");
  const evaluated = await cdp.sessionCommand<{
    result?: { objectId?: string };
    exceptionDetails?: { text?: string; exception?: { description?: string } };
  }>(targetId, "Runtime.evaluate", { expression: script, returnByValue: false });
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
  const node = await cdp.sessionCommand<{ node?: { backendNodeId?: number } }>(
    targetId,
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
  if (found.backendDOMNodeId) {
    return found.backendDOMNodeId;
  }
  if (found.rootChain && found.rootChain.length > 0) {
    const backendDOMNodeId = await resolveBackendNodeIdByRootChain(
      cdp,
      targetId,
      ref,
      found.rootChain,
    );
    found.backendDOMNodeId = backendDOMNodeId;
    return backendDOMNodeId;
  }
  if (found.xpath) {
    const backendDOMNodeId = await resolveBackendNodeIdByXPath(cdp, targetId, found.xpath);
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
  const script = `(() => {
    const steps = ${JSON.stringify(steps)};
    // Same indexed descent as the resolver, for the same reason: a CSS
    // descendant combinator matches at any depth and would find a look-alike.
    const descend = (container, segment) => {
      const open = segment.indexOf('[');
      const tag = (open < 0 ? segment : segment.slice(0, open)).toLowerCase();
      const close = open < 0 ? -1 : segment.indexOf(']', open);
      const index = close < 0 ? 0 : Number(segment.slice(open + 1, close)) || 0;
      const matches = [];
      const children = container.children;
      for (let i = 0; i < children.length; i += 1) {
        if (children[i].nodeName.toLowerCase() === tag) matches.push(children[i]);
      }
      return matches[index > 0 ? index - 1 : 0] || null;
    };
    let root = document;
    let x = 0;
    let y = 0;
    for (let i = 0; i < steps.length; i += 1) {
      const path = steps[i].path.split('/').filter(Boolean);
      let element = null;
      for (let j = 0; j < path.length; j += 1) {
        element = descend(root, path[j]);
        if (!element) return null;
        root = element;
      }
      if (steps[i].kind === 'shadow') {
        root = element.shadowRoot;
        if (!root) return null;
      } else if (steps[i].kind === 'frame') {
        // Border-box origin plus the frame's own border: the content viewport of
        // the frame starts inside its border, and a click is dispatched in the
        // parent's coordinate space.
        const rect = element.getBoundingClientRect();
        x += rect.left + (element.clientLeft || 0);
        y += rect.top + (element.clientTop || 0);
        root = element.contentDocument;
        if (!root) return null;
      } else {
        break; // last step: the target element itself
      }
    }
    return { x, y };
  })()`;

  const evaluated = await cdp.sessionCommand<{
    result?: { value?: { x?: number; y?: number } | null };
    exceptionDetails?: { text?: string };
  }>(targetId, "Runtime.evaluate", { expression: script, returnByValue: true });
  if (evaluated.exceptionDetails) return null;
  const value = evaluated.result?.value;
  if (!value || typeof value.x !== "number" || typeof value.y !== "number") return null;
  return { x: value.x, y: value.y };
}

async function getInteractablePoint(
  cdp: CdpConnection,
  targetId: string,
  backendNodeId: number,
  steps: RootChainStep[] = [],
): Promise<{ x: number; y: number; topFrame: boolean; hitIsContent: boolean }> {
  const resolved = await cdp.sessionCommand<{ object: { objectId: string } }>(
    targetId,
    "DOM.resolveNode",
    { backendNodeId },
  );
  const call = await cdp.sessionCommand<{
    result: { value?: { x?: number; y?: number; topFrame?: boolean; hitIsContent?: boolean } };
    exceptionDetails?: { text?: string };
  }>(targetId, "Runtime.callFunctionOn", {
    objectId: resolved.object.objectId,
    functionDeclaration: `function() {
      if (!(this instanceof Element)) {
        throw new Error('Ref does not resolve to an element');
      }
      this.scrollIntoView({ behavior: 'auto', block: 'center', inline: 'center' });
      const rect = this.getBoundingClientRect();
      if (!rect || rect.width <= 0 || rect.height <= 0) {
        throw new Error('Element is not visible');
      }
      const x = rect.left + rect.width / 2;
      const y = rect.top + rect.height / 2;
      // Hit-test in the element's own document (viewport-local coordinates):
      // a ref that is itself a frame owner, or a press covered by a nested
      // frame, routes into the child document and the probe in this window
      // would never see it. An unknown test is treated as a miss — losing a
      // click is acceptable, activating the window is not.
      let hitIsContent = false;
      try {
        const hit = this.ownerDocument.elementFromPoint(x, y);
        // The i flag matters for application/xhtml+xml, where tagName keeps
        // the authored case (a lowercase iframe is still a frame owner there).
        hitIsContent = !!hit && !/^(iframe|frame|object|embed)$/i.test(hit.tagName);
      } catch {
        hitIsContent = false;
      }
      return {
        x,
        y,
        // Same-origin or cross-origin, a child frame's window is not top.
        // Only the top document can be watched by the top-window probe.
        topFrame: window === window.top,
        hitIsContent,
      };
    }`,
    returnByValue: true,
  });

  if (call.exceptionDetails) {
    throw new Error(call.exceptionDetails.text || "Failed to resolve element point");
  }

  const point = call.result.value;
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
  opts?: { pointerAlreadyMoved?: boolean },
): Promise<void> {
  if (!opts?.pointerAlreadyMoved) {
    await cdp.sessionCommand(targetId, "Input.dispatchMouseEvent", {
      type: "mouseMoved", x, y, button: "none",
    });
  }
  await cdp.sessionCommand(targetId, "Input.dispatchMouseEvent", {
    type: "mousePressed", x, y, button: "left", clickCount: 1,
  });
  await cdp.sessionCommand(targetId, "Input.dispatchMouseEvent", {
    type: "mouseReleased", x, y, button: "left", clickCount: 1,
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
): Promise<void> {
  const resolved = await cdp.sessionCommand<{ object: { objectId: string } }>(
    targetId,
    "DOM.resolveNode",
    { backendNodeId },
  );

  const focusCall = await cdp.sessionCommand<{
    result: { value?: { focused?: boolean; tag?: string } };
  }>(targetId, "Runtime.callFunctionOn", {
    objectId: resolved.object.objectId,
    functionDeclaration: `function(clearFirst) {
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
      const isTextInput = (el) =>
        tagName(el) === 'input' && String(el.type || '').toLowerCase() !== 'hidden';
      const isEditable = (el) =>
        isTextInput(el) ||
        tagName(el) === 'textarea' ||
        tagName(el) === 'select' ||
        el?.isContentEditable === true;
      const isFocusable = (el) =>
        isEditable(el) ||
        (tagName(el) === 'a' && hasAttribute(el, 'href')) ||
        tagName(el) === 'button' ||
        hasAttribute(el, 'tabindex');
      // React-Select exposes role=combobox on a non-focusable wrapper; its real
      // <input> lives inside, sometimes behind a shadow root.
      const findEditable = (root, depth) => {
        if (!root || depth > 3) return null;
        const selector = 'input:not([type=hidden]), textarea, [contenteditable="true"]';
        if (typeof root.querySelector === 'function') {
          const direct = root.querySelector(selector);
          if (direct) return direct;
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
      if (!isFocusable(target)) {
        const inner = findEditable(target, 0);
        if (!inner) return { focused: false, tag: describe(this) };
        target = inner;
      }

      if (typeof target.scrollIntoView === 'function') {
        target.scrollIntoView({ behavior: 'auto', block: 'center', inline: 'center' });
      }
      if (typeof target.focus === 'function') target.focus();
      const rootNode = typeof target.getRootNode === 'function' ? target.getRootNode() : document;
      const active = (rootNode && rootNode.activeElement) || document.activeElement;
      if (active !== target) return { focused: false, tag: describe(this) };

      if (isTextInput(target) || tagName(target) === 'textarea') {
        if (clearFirst) {
          target.value = '';
          target.dispatchEvent(new Event('input', { bubbles: true }));
        }
        if (typeof target.setSelectionRange === 'function') {
          const end = target.value.length;
          target.setSelectionRange(end, end);
        }
      } else if (target.isContentEditable === true) {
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
      return { focused: true };
    }`,
    arguments: [{ value: clearFirst }],
    returnByValue: true,
  });

  const focusResult = focusCall.result?.value;
  if (!focusResult?.focused) {
    const tag = focusResult?.tag ?? "element";
    throw new Error(
      `Element is not focusable; target=${tag}. Use the inner input ref or a click first.`,
    );
  }

  if (text) {
    await cdp.sessionCommand(targetId, "Input.insertText", { text });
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
): Promise<string> {
  if (attribute === "html") {
    const resolved = await cdp.sessionCommand<{ object: { objectId: string } }>(
      targetId,
      "DOM.resolveNode",
      { backendNodeId },
    );
    const call = await cdp.sessionCommand<{ result: { value?: string | null } }>(
      targetId,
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
    const resolved = await cdp.sessionCommand<{ object: { objectId: string } }>(
      targetId,
      "DOM.resolveNode",
      { backendNodeId },
    );
    const call = await cdp.sessionCommand<{ result: { value: string } }>(
      targetId,
      "Runtime.callFunctionOn",
      {
        objectId: resolved.object.objectId,
        functionDeclaration: `function() { return (this instanceof HTMLElement ? this.innerText : this.textContent || '').trim(); }`,
        returnByValue: true,
      },
    );
    return String(call.result.value ?? "");
  }
  const result = await cdp.sessionCommand<{ object: { objectId: string } }>(
    targetId,
    "DOM.resolveNode",
    { backendNodeId },
  );
  const call = await cdp.sessionCommand<{ result: { value: string } }>(
    targetId,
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

/**
 * Check if a tab's URL hostname matches a domain (exact or subdomain).
 */
function matchTabDomain(tabUrl: string, domain: string): boolean {
  try {
    const hostname = new URL(tabUrl).hostname;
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
): Promise<{ targetId: string; shortId: string; tab: TabState }> {
  // Search existing tabs for a hostname match
  const targets = (await cdp.getTargets()).filter(t => t.type === "page");
  for (const t of targets) {
    if (matchTabDomain(t.url, domain)) {
      await cdp.attachAndEnable(t.id);
      const tabState = cdp.tabManager.getTab(t.id);
      if (tabState) {
        return { targetId: t.id, shortId: tabState.shortId, tab: tabState };
      }
    }
  }

  // No matching tab — create one and wait for initial load
  const created = await cdp.browserCommand<{ targetId: string }>(
    "Target.createTarget",
    { url: `https://${domain}`, background: true },
  );
  await cdp.attachAndEnable(created.targetId);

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
async function guardNavigationUrl(rawUrl: unknown, source: InvokeSource): Promise<string> {
  const url = typeof rawUrl === "string" ? normalizeNavigationUrl(rawUrl) : rawUrl;
  assertNavigableUrl(url, source);
  if (source !== "hub" || typeof url !== "string") return url as string;
  await assertRemoteUrlPublic(url);
  return url;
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
  if (request.method !== "eval" || request.timeoutMs === undefined) {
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
  let contextId: number | undefined;
  if (tab.activeFrameId) {
    contextId = cdp.getFrameExecutionContextId(targetId, tab.activeFrameId);
    if (contextId === undefined) {
      throw new Error(
        `Active frame (${tab.activeFrameId}) has no execution context — it may have navigated or been removed ` +
          "(cross-origin iframes have no execution context in the page session). " +
          "Run 'frame <selector>' again, or 'frame main' to return to the top document.",
      );
    }
  }
  try {
    return await cdp.evaluateJsonSafe(targetId, script, contextId, timeoutMs);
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
  const result = {
    kind,
    state: before,
    tag,
    type,
    role,
    disabled: !!this.disabled ||
      !!(this.getAttribute && this.getAttribute('aria-disabled') === 'true'),
    dispatched: false,
  };
  if (before === null) return result;
  const want = desired ? 'true' : 'false';
  if (before === want) return result;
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
  // Resolve target from request.tabId (supports short IDs)
  const tabRef = request.tabId;
  const useCurrentTab = tabRef === "current";

  // tab_new must work even when there are no existing tabs,
  // so handle it before ensurePageTarget().
  if (request.method === "tab_new") {
    let url = request.url ?? "about:blank";
    try {
      url = await guardNavigationUrl(url, source);
    } catch (error) {
      return fail(error);
    }
    const created = await cdp.browserCommand<{ targetId: string }>(
      "Target.createTarget",
      { url, background: true },
    );
    await cdp.attachAndEnable(created.targetId);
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
      const resolved = await resolveTabByDomain(cdp, request.domain);
      const seq = resolved.tab.recordAction({ action: 'eval', url: request.domain });

      const result = await runEvalScript(cdp, resolved.targetId, resolved.tab, request);
      return ok(await withChallengeWarning(cdp, resolved.targetId, { result, tab: resolved.shortId, seq }));
    } catch (error) {
      return fail(error);
    }
  }

  const target = await cdp.ensurePageTarget(
    tabRef !== undefined && !useCurrentTab ? String(tabRef) : undefined,
  );
  const tab = cdp.tabManager.getTab(target.id);
  if (!tab) throw new Error("Internal error: tab state not found");

  const shortId = tab.shortId;

  switch (request.method) {
    // -----------------------------------------------------------------------
    // Navigation
    // -----------------------------------------------------------------------
    case "open": {
      if (!request.url) return fail("Missing url parameter");
      let url: string;
      try {
        url = await guardNavigationUrl(request.url, source);
      } catch (error) {
        return fail(error);
      }
      const seq = tab.recordAction({ action: 'open', url });
      if (tabRef === undefined) {
        // No specific tab requested — open in new tab.
        //
        // Create the tab blank first, attach and enable Network (and the other
        // domains) via ensurePageTarget(), and only then navigate. Passing the
        // URL to Target.createTarget starts the load before Network.enable is
        // sent, so every initial-load request (document, inline fetch/XHR)
        // happens before the daemon is listening and is lost from `network` /
        // `pendingRequests` (#150).
        const created = await cdp.browserCommand<{ targetId: string }>(
          "Target.createTarget",
          { url: "about:blank", background: true },
        );
        const newTarget = await cdp.ensurePageTarget(created.targetId);
        await cdp.pageCommand(newTarget.id, "Page.navigate", { url });
        const newTab = cdp.tabManager.getTab(newTarget.id);
        return ok(await withChallengeWarning(cdp, newTarget.id, {
          url,
          tabId: newTarget.id,
          tab: newTab?.shortId ?? newTarget.id.slice(-4).toLowerCase(),
          seq,
        }));
      }
      await cdp.pageCommand(target.id, "Page.navigate", { url });
      tab.refs = {};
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
        url = await guardNavigationUrl(request.url, source);
      } catch (error) {
        return fail(error);
      }
      const seq = tab.recordAction({ action: "goto", url });
      await cdp.pageCommand(target.id, "Page.navigate", { url });
      // Wait briefly for navigation
      await new Promise(r => setTimeout(r, 500));
      tab.refs = {};
      return ok(await withChallengeWarning(cdp, target.id, { tab: shortId, seq, url }));
    }

    case "back": {
      const seq = tab.recordAction({ action: 'back' });
      await cdp.evaluate(target.id, "history.back(); undefined");
      return ok({ tab: shortId, seq });
    }

    case "forward": {
      const seq = tab.recordAction({ action: 'forward' });
      await cdp.evaluate(target.id, "history.forward(); undefined");
      return ok({ tab: shortId, seq });
    }

    case "reload": {
      const seq = tab.recordAction({ action: 'reload' });
      await cdp.sessionCommand(target.id, "Page.reload", { ignoreCache: false });
      return ok({ tab: shortId, seq });
    }

    case "close": {
      const seq = tab.recordAction({ action: 'close' });
      await cdp.browserCommand("Target.closeTarget", { targetId: target.id });
      tab.refs = {};
      return ok({ tab: shortId, seq });
    }

    // -----------------------------------------------------------------------
    // Snapshot / observation
    // -----------------------------------------------------------------------
    case "snap": {
      let snapshotData: SnapshotData;
      try {
        snapshotData = await buildSnapshot(cdp, target.id, tab, request);
      } catch (error) {
        // Includes "Selector matched no elements: <sel>" and an unparsable
        // selector, both of which must not fall back to the whole page.
        return fail(error);
      }
      return ok(await withChallengeWarning(cdp, target.id, {
        title: target.title,
        url: target.url,
        snapshotData,
        tab: shortId,
      }));
    }

    case "screenshot": {
      const visibilityState = await cdp
        .evaluate<string>(target.id, CLEANUP_HIGHLIGHTS_SCRIPT, true)
        .catch(() => undefined);
      const captureParams: Record<string, unknown> = { format: "png", fromSurface: true };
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
      }
      let result: { data: string };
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
      const dataDir = path.join(process.env.PINIX_HOME || path.join(os.homedir(), ".pinix"), "data", "browser", "screenshots");
      mkdirSync(dataDir, { recursive: true });
      const filename = `${Date.now()}.png`;
      writeFileSync(path.join(dataDir, filename), Buffer.from(result.data, "base64"));
      const data: Record<string, unknown> = {
        path: `pinix://browser/screenshots/${filename}`,
        fullPage: Boolean(request.fullPage),
        tab: shortId,
      };
      if (request.includeBase64) {
        data.dataUrl = `data:image/png;base64,${result.data}`;
      }
      return ok(data);
    }

    case "download": {
      if (
        typeof request.path !== "string" ||
        request.path.trim().length === 0
      ) {
        return fail(
          `Invalid path: expected a non-empty string, got ${describeInvalidValue(request.path)}`,
        );
      }
      if (!request.url && !request.ref) return fail("Missing image URL or ref");

      let imageUrl: string;
      try {
        imageUrl = request.url ?? (await resolveImageRef(cdp, target.id, tab, request.ref!));
        assertNavigableUrl(imageUrl, source);
        const scheme = new URL(imageUrl).protocol;
        if (scheme !== "http:" && scheme !== "https:") {
          throw new Error("Only http/https image URLs are allowed");
        }
      } catch (error) {
        return fail(error);
      }

      const absolutePath = path.resolve(request.path);
      if (existsSync(absolutePath) && statSync(absolutePath).isDirectory()) {
        return fail(`Output path is a directory: ${absolutePath}`);
      }
      // Refuse the whole daemon home, not just two filenames: win32 paths are
      // case-insensitive, and a symlinked parent can spell a protected file
      // differently while resolving to the same place. Compare realpaths of
      // the existing ancestors on both sides.
      const browserHome = process.env.BB_BROWSER_HOME || path.join(os.homedir(), ".bb-browser");
      const fold = (p: string) => (process.platform === "win32" ? p.toLowerCase() : p);
      const homeRoot = path.resolve(browserHome);
      const normalizedHome = fold(existsSync(homeRoot) ? realpathSync(homeRoot) : homeRoot);
      const parentDir = path.dirname(absolutePath);
      const outputForCheck = existsSync(parentDir)
        ? path.join(realpathSync(parentDir), path.basename(absolutePath))
        : absolutePath;
      const normalizedOutput = fold(path.resolve(outputForCheck));
      if (
        normalizedOutput === normalizedHome ||
        normalizedOutput.startsWith(`${normalizedHome}${path.sep}`)
      ) {
        return fail(`Refusing to write inside daemon home: ${absolutePath}`);
      }

      const temporaryPath = `${absolutePath}.tmp-${process.pid}-${Date.now()}`;
      let createdDirectory = false;
      try {
        const { data: buffer, mimeType } = await fetchImageBytes(cdp, target.id, imageUrl);
        if (buffer.length > MAX_IMAGE_BYTES) {
          throw new Error(`Image too large: ${buffer.length} bytes (limit ${MAX_IMAGE_BYTES})`);
        }
        const parent = path.dirname(absolutePath);
        if (!existsSync(parent)) {
          mkdirSync(parent, { recursive: true });
          createdDirectory = true;
        }
        writeFileSync(temporaryPath, buffer);
        renameSync(temporaryPath, absolutePath);
        return ok({
          downloadedImage: { path: absolutePath, bytes: buffer.length, mimeType },
          tab: shortId,
        });
      } catch (error) {
        try { unlinkSync(temporaryPath); } catch { /* best effort cleanup */ }
        if (createdDirectory) {
          try { rmdirSync(path.dirname(absolutePath)); } catch { /* non-empty or absent */ }
        }
        return fail(error);
      }
    }

    // -----------------------------------------------------------------------
    // Element interaction
    // -----------------------------------------------------------------------
    case "click":
    case "hover": {
      if (!request.ref) return fail("Missing ref parameter");
      const refInfo = tab.refs[request.ref];
      const seq = tab.recordAction({
        action: request.method,
        ref: Number(request.ref),
        text: refInfo?.name?.slice(0, 80),
        role: refInfo?.role,
        tag: refInfo?.tagName,
      });
      // Soft focus first: a hidden renderer drops input, but activating the
      // target would raise the browser window (issue #9). Only a probe that
      // confirms the press never arrived on a hidden page falls back to a hard
      // activation, which toggles focus emulation around one replay and leaves
      // the window where it is.
      // The probe is armed after the point is resolved so a failure in
      // parseRef/getInteractablePoint cannot leave a listener behind.
      await ensureSoftFocus(cdp, target.id);
      const backendNodeId = await parseRef(cdp, target.id, tab, request.ref);
      // The whole chain, not just its frame segments: a frame can sit inside a
      // shadow root, and its path means nothing outside that root. Passing the
      // tail alone made `frameViewportOffset` look the frame up in the top
      // document and click inside a decoy frame with no error.
      const point = await getInteractablePoint(cdp, target.id, backendNodeId, refInfo?.rootChain ?? []);
      // The probe is installed in the ref's own document window (top window,
      // or the same-origin iframe's window reached through its root chain), so
      // events dispatched inside an iframe are observed too. The hit test runs
      // in that same document: a ref that is itself a frame owner, or a point
      // covered by a nested frame, routes the press elsewhere, and without a
      // probe there is no replay (and no double click).
      const probeScope = refInfo?.rootChain ?? [];
      const canProbe = request.method === "click" && point.hitIsContent;

      const movePointer = () =>
        cdp.sessionCommand(target.id, "Input.dispatchMouseEvent", {
          type: "mouseMoved", x: point.x, y: point.y, button: "none",
        });

      if (request.method === "hover") {
        await movePointer();
        return ok({ tab: shortId, seq });
      }

      // One critical section per tab (#36). The page-side probe registry is a
      // single slot, so a concurrent click arming its probe would remove this
      // one's listener and this press would read a stale token — indistinguishable
      // from "nothing arrived" except that it resolves to "inconclusive" and the
      // click is silently assumed to have landed.
      const replayStatus = await withTargetInputLock(target.id, async () => {
        const probeToken = canProbe
          ? await armInputProbe(cdp, target.id, "mousedown", probeScope)
          : null;
        await movePointer();
        try {
          // The pointer is already on the point: sending the second
          // `mouseMoved` inside `mouseClick` costs another ~5s on a hidden
          // renderer and changes nothing (#47).
          await mouseClick(cdp, target.id, point.x, point.y, { pointerAlreadyMoved: true });
        } catch (err) {
          // Clear the probe even when the press failed, otherwise the guard and
          // its capture listener stay in the page until the next click.
          if (probeToken) await readInputProbe(cdp, target.id, probeToken, probeScope);
          throw err;
        }
        const probe = probeToken ? await readInputProbe(cdp, target.id, probeToken, probeScope) : null;
        if (!needsHardActivation(probe)) return undefined;
        // The window is not moved and no focus is taken: the only step that
        // actually makes a hidden renderer accept input is the scoped
        // `Emulation.setFocusEmulationEnabled` toggle, applied after the probe
        // has already answered "was this press dropped".
        return await replayWithFocusEmulation(cdp, target.id, () =>
          // Probe said nothing arrived in the target document, so replaying
          // cannot click twice there.
          mouseClick(cdp, target.id, point.x, point.y),
          probeScope,
        );
      });

      return ok({
        tab: shortId,
        seq,
        ...(replayStatus ? { replay: replayStatus } : {}),
      });
    }

    case "fill":
    case "type": {
      if (!request.ref) return fail("Missing ref parameter");
      await ensureSoftFocus(cdp, target.id);
      if (request.text == null) return fail("Missing text parameter");
      const fillRefInfo = tab.refs[request.ref];
      const seq = tab.recordAction({
        action: request.method,
        ref: Number(request.ref),
        value: request.text,
        text: fillRefInfo?.name?.slice(0, 80),
        role: fillRefInfo?.role,
        tag: fillRefInfo?.tagName,
      });
      const backendNodeId = await parseRef(cdp, target.id, tab, request.ref);
      await insertTextIntoNode(cdp, target.id, backendNodeId, request.text, request.method === "fill");
      return ok({
        value: request.text,
        tab: shortId,
        seq,
      });
    }

    case "check":
    case "uncheck": {
      if (!request.ref) return fail("Missing ref parameter");
      const seq = tab.recordAction({ action: request.method, ref: Number(request.ref) });
      const desired = request.method === "check";
      const backendNodeId = await parseRef(cdp, target.id, tab, request.ref);
      const resolved = await cdp.sessionCommand<{ object: { objectId: string } }>(
        target.id,
        "DOM.resolveNode",
        { backendNodeId },
      );
      const objectId = resolved.object.objectId;
      const call = (functionDeclaration: string, args?: unknown[]) =>
        cdp.sessionCommand<{
          result?: { value?: unknown };
          exceptionDetails?: { text?: string; exception?: { description?: string } };
        }>(target.id, "Runtime.callFunctionOn", {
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
      const seq = tab.recordAction({ action: 'select', ref: Number(request.ref), value: request.value });
      const backendNodeId = await parseRef(cdp, target.id, tab, request.ref);
      const resolved = await cdp.sessionCommand<{ object: { objectId: string } }>(
        target.id,
        "DOM.resolveNode",
        { backendNodeId },
      );
      await cdp.sessionCommand(target.id, "Runtime.callFunctionOn", {
        objectId: resolved.object.objectId,
        functionDeclaration: `function() { this.value = ${JSON.stringify(request.value)}; this.dispatchEvent(new Event('input', { bubbles: true })); this.dispatchEvent(new Event('change', { bubbles: true })); }`,
      });
      return ok({
        value: request.value,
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
        if (fileList.length === 0) {
          if (existsSync(raw)) {
            fileList = [raw];
          } else if (raw.includes(",")) {
            fileList = raw.split(",").map((s) => s.trim()).filter(Boolean);
          } else {
            fileList = [raw];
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

      const resolvedFiles = fileList.map((f) => path.resolve(f));
      for (const filePath of resolvedFiles) {
        if (!existsSync(filePath)) {
          return fail(`File not found: ${filePath}`);
        }
        try {
          if (statSync(filePath).isDirectory()) {
            return fail(`Path is a directory, not a file: ${filePath}`);
          }
        } catch {
          return fail(`Cannot access file: ${filePath}`);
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
        if (targetRef) {
          const cleanRef = targetRef.startsWith("@") ? targetRef.slice(1) : targetRef;
          if (tab.refs[cleanRef]) {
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
          const document = await cdp.pageCommand<{ root: { nodeId: number } }>(
            target.id,
            "DOM.getDocument",
            {},
          );
          const { nodeIds } = await cdp.pageCommand<{ nodeIds: number[] }>(
            target.id,
            "DOM.querySelectorAll",
            { nodeId: document.root.nodeId, selector: request.selector },
          );
          const matches = Array.isArray(nodeIds) ? nodeIds : [];
          if (matches.length === 0) {
            return fail(`Element not found for selector: ${request.selector}`);
          }
          const index = nth ?? 0;
          if (index >= matches.length) {
            return fail(
              `--nth ${index} is out of range: selector "${request.selector}" matched ` +
                `${matches.length} element(s) (valid: 0-${matches.length - 1})`,
            );
          }
          selectorMatches = matches.length;
          selectorIndex = index;
          const described = await cdp.pageCommand<{
            node: { backendNodeId?: number };
          }>(target.id, "DOM.describeNode", { nodeId: matches[index] });
          backendNodeId = described.node.backendNodeId;
        }

        if (!backendNodeId) {
          return fail("Missing ref or selector parameter");
        }

        // Auto-resolve associated or contained <input type="file"> if target is a label or container
        try {
          const resolved = await cdp.sessionCommand<{ object: { objectId: string } }>(
            target.id,
            "DOM.resolveNode",
            { backendNodeId },
          );
          if (resolved?.object?.objectId) {
            const fileInputNode = await cdp.sessionCommand<{
              result: { objectId?: string; subtype?: string };
            }>(target.id, "Runtime.callFunctionOn", {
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
              const describedInput = await cdp.sessionCommand<{
                node: { backendNodeId?: number };
              }>(target.id, "DOM.describeNode", {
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

        await cdp.sessionCommand(target.id, "DOM.setFileInputFiles", {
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

    case "get": {
      if (!request.attribute) return fail("Missing attribute parameter");
      if (request.attribute === "url" && !request.ref) {
        return ok(await withChallengeWarning(cdp, target.id, {
          value: await cdp.evaluate<string>(target.id, "location.href", true),
          tab: shortId,
        }));
      }
      if (request.attribute === "title" && !request.ref) {
        return ok(await withChallengeWarning(cdp, target.id, {
          value: await cdp.evaluate<string>(target.id, "document.title", true),
          tab: shortId,
        }));
      }
      if (!request.ref) return fail("Missing ref parameter");
      const backendNodeId = await parseRef(cdp, target.id, tab, request.ref);
      let value: string;
      try {
        value = await getAttributeValue(cdp, target.id, backendNodeId, request.attribute);
      } catch (error) {
        return fail(error);
      }
      return ok(await withChallengeWarning(cdp, target.id, { value, tab: shortId }));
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
      // `pixels` is interpolated into the scroll script below, and Hub invoke is
      // an untrusted source, so coerce before it ever reaches an expression.
      const rawPixels = Number(request.pixels ?? 300);
      if (!Number.isFinite(rawPixels) || Math.abs(rawPixels) > 100_000) {
        return fail("Invalid pixels parameter");
      }
      const pixels = Math.trunc(rawPixels);
      const seq = tab.recordAction({ action: 'scroll', direction: request.direction });
      let deltaX = 0;
      let deltaY = 0;
      switch (request.direction) {
        case "up": deltaY = -pixels; break;
        case "down": deltaY = pixels; break;
        case "left": deltaX = -pixels; break;
        case "right": deltaX = pixels; break;
      }
      // Pure JS scroll: no CDP input event is dispatched, so no activation is
      // needed and the window stays off-screen. Note: the script runs in the
      // main frame, so `frame` + `scroll` scrolls the page, not the iframe. Synthetic `mouseWheel` on a
      // hidden renderer is dropped, which is what forced the old
      // `Target.activateTarget` call. Lifecycle is still pinned to "active" so a
      // frozen/discarded renderer wakes up for the script.
      await ensureSoftFocus(cdp, target.id);
      const scrollOffset = await scrollByOffset(cdp, target.id, deltaX, deltaY);
      return ok({ tab: shortId, seq, scrollOffset });
    }

    case "eval": {
      // Note: eval with domain routing (no explicit tab) is handled before
      // ensurePageTarget() above.  This branch handles eval with an explicit
      // tab, or eval without domain.
      if (!request.script) return fail("Missing script parameter");
      const seq = tab.recordAction({ action: 'eval' });
      try {
        const result = await runEvalScript(cdp, target.id, tab, request);
        return ok(await withChallengeWarning(cdp, target.id, { result, tab: shortId, seq }));
      } catch (error) {
        return fail(error);
      }
    }

    // -----------------------------------------------------------------------
    // Tab management
    // -----------------------------------------------------------------------
    case "tab_list": {
      const targets = (await cdp.getTargets()).filter((t) => t.type === "page");
      const tabs = targets.map((t, index) => {
        const tState = cdp.tabManager.getTab(t.id);
        return {
          index,
          url: t.url,
          title: t.title,
          active: t.id === cdp.currentTargetId || (!cdp.currentTargetId && index === 0),
          tabId: t.id,
          tab: tState?.shortId ?? t.id.slice(-4).toLowerCase(),
        };
      });
      return ok({
        tabs,
        activeIndex: tabs.findIndex((t) => t.active),
      });
    }

    // tab_new is handled before ensurePageTarget() above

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
    case "frame": {
      if (!request.selector) return fail("Missing selector parameter");
      const seq = tab.recordAction({ action: 'frame' });
      const document = await cdp.pageCommand<{ root: { nodeId: number } }>(
        target.id,
        "DOM.getDocument",
        {},
      );
      const node = await cdp.pageCommand<{ nodeId: number }>(
        target.id,
        "DOM.querySelector",
        { nodeId: document.root.nodeId, selector: request.selector },
      );
      if (!node.nodeId) return fail(`iframe not found: ${request.selector}`);
      const described = await cdp.pageCommand<{
        node: { frameId?: string; nodeName?: string; attributes?: string[] };
      }>(target.id, "DOM.describeNode", { nodeId: node.nodeId });
      const frameId = described.node.frameId;
      const nodeName = String(described.node.nodeName ?? "").toLowerCase();
      if (!frameId) return fail(`Cannot get iframe frameId: ${request.selector}`);
      if (nodeName && nodeName !== "iframe" && nodeName !== "frame") {
        return fail(`Element is not an iframe: ${nodeName}`);
      }
      tab.activeFrameId = frameId;
      const attributes = described.node.attributes ?? [];
      const attrMap: Record<string, string> = {};
      for (let i = 0; i < attributes.length; i += 2) {
        attrMap[String(attributes[i])] = String(attributes[i + 1] ?? "");
      }
      return ok({
        frameInfo: {
          selector: request.selector,
          name: attrMap.name ?? "",
          url: attrMap.src ?? "",
          frameId,
        },
        tab: shortId,
        seq,
      });
    }

    case "frame_main": {
      const seq = tab.recordAction({ action: 'frame_main' });
      tab.activeFrameId = null;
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
      if (dialogAction !== "accept" && dialogAction !== "dismiss") {
        return fail(
          `Invalid dialog action: ${JSON.stringify(dialogAction)}. Use "accept" or "dismiss".`,
        );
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
        await cdp.sessionCommand(target.id, "Page.handleJavaScriptDialog", {
          accept,
          ...(request.promptText !== undefined ? { promptText: request.promptText } : {}),
        });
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
      const rawSubCommand = request.action ?? request.networkCommand ?? "requests";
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
          // Fetch response bodies if requested
          if (request.withBody) {
            await Promise.all(
              items.map(async (item) => {
                if (item.failed || item.responseBody !== undefined || item.bodyError !== undefined) return;
                try {
                  const body = await cdp.sessionCommand<{ body: string; base64Encoded: boolean }>(
                    target.id,
                    "Network.getResponseBody",
                    { requestId: item.requestId },
                  );
                  item.responseBody = body.body;
                  item.responseBodyBase64 = body.base64Encoded;
                } catch (error) {
                  item.bodyError = error instanceof Error ? error.message : String(error);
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
          return withRouteLock(tab, async () => {
            const previous = tab.networkRoutes;
            tab.networkRoutes = upsertRoute(previous, route);
            const applied = await syncFetchInterception(tabSender(cdp, tab), tab);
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
          return withRouteLock(tab, async () => {
            const previous = tab.networkRoutes;
            tab.networkRoutes = removeRoute(previous, request.url);
            const applied = await syncFetchInterception(tabSender(cdp, tab), tab);
            if (applied.error) {
              tab.networkRoutes = previous;
              return fail(`Failed to remove route: ${applied.error}`);
            }
            return ok({ routeCount: tab.networkRoutes.length, tab: shortId });
          });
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
      const subCommand = request.action ?? request.consoleCommand ?? "get";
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
      const subCommand = request.action ?? request.errorsCommand ?? "get";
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
      const subCommand = request.action ?? request.traceCommand ?? "status";
      const tm = cdp.tabManager;
      switch (subCommand) {
        case "start": {
          // Resolve target tab if specified
          let traceTargetId: string | undefined;
          if (tabRef !== undefined) {
            traceTargetId = target.id;
          }
          const session = tm.traceStart(traceTargetId);
          // Enable human action capture on traced tabs
          for (const tid of session.tracedTabs) {
            cdp.enableHumanCapture(tid).catch(() => {});
          }
          const tracedShortIds = Array.from(session.tracedTabs)
            .map(tid => tm.getTabShortId(tid))
            .filter(Boolean) as string[];
          return ok({
            traceStatus: { recording: true, eventCount: 0, tracedTabs: tracedShortIds } satisfies TraceStatus,
            tab: shortId,
          });
        }
        case "stop": {
          const session = tm.traceSession;
          tm.traceStop();
          return ok({
            traceStatus: {
              recording: false,
              eventCount: session?.timeline.length ?? 0,
              tracedTabs: session ? Array.from(session.tracedTabs).map(tid => tm.getTabShortId(tid)).filter(Boolean) as string[] : [],
            } satisfies TraceStatus,
            tab: shortId,
          });
        }
        case "status": {
          const session = tm.traceSession;
          return ok({
            traceStatus: {
              recording: session?.active ?? false,
              eventCount: session?.timeline.length ?? 0,
              tracedTabs: session ? Array.from(session.tracedTabs).map(tid => tm.getTabShortId(tid)).filter(Boolean) as string[] : [],
            } satisfies TraceStatus,
            tab: shortId,
          });
        }
        case "events": {
          const session = tm.traceSession;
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
          const session = tm.traceSession;
          if (!session) return fail("No trace session");

          // Find the request entry to get its tab
          const reqEntry = session.timeline.find(
            e => e.type === 'request' && e.requestId === request.requestId,
          );
          if (!reqEntry || reqEntry.type !== 'request') return fail(`Request ${request.requestId} not found in trace`);

          // Resolve the tab's targetId to fetch the body
          const reqTabShortId = reqEntry.tab;
          const reqTargetId = tm.resolveShortId(reqTabShortId);
          if (!reqTargetId) return fail(`Tab ${reqTabShortId} no longer exists`);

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
      const action = (request.action ?? "list").toLowerCase();

      const resolveTabHttpUrl = async (): Promise<{ url: string; origin: string } | null> => {
        try {
          const evalRes = await cdp.sessionCommand<{ result?: { value?: unknown } }>(
            target.id,
            "Runtime.evaluate",
            { expression: "window.location.href", returnByValue: true },
          );
          if (typeof evalRes.result?.value === "string") {
            const fromPage = parseHttpOrigin(evalRes.result.value);
            if (fromPage) return fromPage;
          }
        } catch {
          // fall back to target.url
        }
        return parseHttpOrigin(target.url);
      };

      switch (action) {
        case "list": {
          const seq = tab.recordAction({ action: "cookies" });
          const getParams = request.url ? { urls: [request.url] } : {};
          const { cookies } = await cdp.sessionCommand<{ cookies: Record<string, unknown>[] }>(
            target.id,
            "Network.getCookies",
            getParams,
          );
          let filtered = (cookies ?? []).map(mapCdpCookie);
          if (request.domain) {
            const d = request.domain.toLowerCase();
            filtered = filtered.filter((c) => c.domain.toLowerCase() === d || c.domain.toLowerCase().endsWith(`.${d.replace(/^\./, "")}`));
          }
          if (request.filter) {
            const f = request.filter.toLowerCase();
            filtered = filtered.filter((c) =>
              c.name.toLowerCase().includes(f) || c.domain.toLowerCase().includes(f),
            );
          }
          return ok({
            tab: shortId,
            seq,
            cookies: filtered,
          });
        }

        case "get": {
          if (!request.name) return fail("Missing cookie name. Use: cookies get <name> --tab <tabId>");
          const seq = tab.recordAction({ action: "cookies:get", text: request.name });
          const getParams = request.url ? { urls: [request.url] } : {};
          const { cookies } = await cdp.sessionCommand<{ cookies: Record<string, unknown>[] }>(
            target.id,
            "Network.getCookies",
            getParams,
          );
          let matches = (cookies ?? []).map(mapCdpCookie).filter((c) => c.name === request.name);
          if (request.domain) {
            const d = request.domain.toLowerCase();
            matches = matches.filter((c) => c.domain.toLowerCase() === d || c.domain.toLowerCase() === `.${d.replace(/^\./, "")}`);
          }
          return ok({
            tab: shortId,
            seq,
            cookie: matches[0] ?? null,
            cookies: matches,
          });
        }

        case "set": {
          if (!request.name) return fail("Missing cookie name. Use: cookies set <name> <value> --tab <tabId>");
          if (request.value === undefined) return fail("Missing cookie value. Use: cookies set <name> <value> --tab <tabId>");
          if (request.expires !== undefined && (typeof request.expires !== "number" || !Number.isFinite(request.expires))) {
            return fail(`Invalid expires value: ${JSON.stringify(request.expires)} (expected Unix timestamp in seconds)`);
          }
          let sameSite: CookieSameSite | undefined;
          if (request.sameSite !== undefined) {
            try {
              sameSite = normalizeSameSite(request.sameSite);
            } catch (err) {
              return fail(err);
            }
          }

          let cookieUrl = request.url;
          if (!cookieUrl && !request.domain) {
            const current = await resolveTabHttpUrl();
            if (!current) {
              return fail(
                `Cannot determine cookie URL/domain from current tab (${target.url || "unknown"}). Pass --url or --domain.`,
              );
            }
            cookieUrl = current.url;
          }

          const seq = tab.recordAction({ action: "cookies:set", text: request.name });
          const setParams: Record<string, unknown> = {
            name: request.name,
            value: String(request.value),
          };
          if (cookieUrl) setParams.url = cookieUrl;
          if (request.domain) setParams.domain = request.domain;
          if (request.path) setParams.path = request.path;
          if (request.expires !== undefined) setParams.expires = request.expires;
          if (request.httpOnly !== undefined) setParams.httpOnly = request.httpOnly;
          if (request.secure !== undefined) setParams.secure = request.secure;
          if (sameSite !== undefined) setParams.sameSite = sameSite;

          const setRes = await cdp.sessionCommand<{ success?: boolean }>(
            target.id,
            "Network.setCookie",
            setParams,
          );
          if (setRes && setRes.success === false) {
            return fail(`Failed to set cookie "${request.name}" (rejected by browser)`);
          }

          // Confirm stored attributes via Network.getCookies when possible
          let stored: CookieInfo | undefined;
          try {
            const lookupUrl =
              cookieUrl ||
              `${request.secure ? "https" : "http"}://${request.domain!.replace(/^\./, "")}${request.path || "/"}`;
            const { cookies } = await cdp.sessionCommand<{ cookies: Record<string, unknown>[] }>(
              target.id,
              "Network.getCookies",
              { urls: [lookupUrl] },
            );
            const found = (cookies ?? []).map(mapCdpCookie).find((c) => {
              if (c.name !== request.name) return false;
              if (request.domain && c.domain.toLowerCase() !== request.domain.toLowerCase() && c.domain.toLowerCase() !== `.${request.domain.replace(/^\./, "").toLowerCase()}`) {
                return false;
              }
              if (request.path && c.path !== request.path) return false;
              return true;
            });
            stored = found;
          } catch {
            // fall back to requested attributes
          }

          const fallbackDomain =
            request.domain ??
            (() => {
              try {
                return cookieUrl ? new URL(cookieUrl).hostname : "";
              } catch {
                return "";
              }
            })();

          const cookie: CookieInfo = stored ?? {
            name: request.name,
            value: String(request.value),
            domain: fallbackDomain,
            path: request.path ?? "/",
            expires: request.expires ?? -1,
            httpOnly: Boolean(request.httpOnly),
            secure: Boolean(request.secure),
            ...(sameSite !== undefined ? { sameSite } : {}),
          };

          return ok({
            tab: shortId,
            seq,
            cookie,
          });
        }

        case "delete": {
          if (!request.name) return fail("Missing cookie name. Use: cookies delete <name> [--domain <d> | --url <u>] --tab <tabId>");
          let cookieUrl = request.url;
          if (!cookieUrl && !request.domain) {
            const current = await resolveTabHttpUrl();
            if (!current) {
              return fail(
                `Cannot determine cookie URL/domain from current tab (${target.url || "unknown"}). Pass --url or --domain.`,
              );
            }
            cookieUrl = current.url;
          }
          const seq = tab.recordAction({ action: "cookies:delete", text: request.name });
          const delParams: Record<string, unknown> = { name: request.name };
          if (cookieUrl) delParams.url = cookieUrl;
          if (request.domain) delParams.domain = request.domain;
          if (request.path) delParams.path = request.path;

          await cdp.sessionCommand(target.id, "Network.deleteCookies", delParams);
          return ok({
            tab: shortId,
            seq,
            cookieDeleted: {
              name: request.name,
              ...(request.domain ? { domain: request.domain } : {}),
              ...(cookieUrl ? { url: cookieUrl } : {}),
              ...(request.path ? { path: request.path } : {}),
            },
          });
        }

        case "clear": {
          if (request.all === true) {
            const seq = tab.recordAction({ action: "cookies:clear", text: "all" });
            await cdp.sessionCommand(target.id, "Network.clearBrowserCookies", {});
            return ok({
              tab: shortId,
              seq,
              cookieCleared: { all: true },
            });
          }

          const current = await resolveTabHttpUrl();
          if (!current) {
            return fail(
              `Cannot clear origin cookies on non-HTTP(S) tab (${target.url || "unknown"}). Navigate to an http:// or https:// page, or pass --all to clear the entire browser cookie jar.`,
            );
          }

          const seq = tab.recordAction({ action: "cookies:clear", text: "origin" });
          const { cookies } = await cdp.sessionCommand<{ cookies: Record<string, unknown>[] }>(
            target.id,
            "Network.getCookies",
            { urls: [current.url] },
          );
          const list = (cookies ?? []).map(mapCdpCookie);
          for (const c of list) {
            const delParams: Record<string, unknown> = { name: c.name };
            if (c.domain) {
              delParams.domain = c.domain;
              if (c.path) delParams.path = c.path;
            } else {
              delParams.url = current.url;
            }
            await cdp.sessionCommand(target.id, "Network.deleteCookies", delParams);
          }
          return ok({
            tab: shortId,
            seq,
            cookieCleared: { all: false, origin: current.origin, count: list.length },
          });
        }

        default:
          return fail(`Unknown cookies subcommand: ${action}. Use: list, get, set, delete, or clear`);
      }
    }

    // -----------------------------------------------------------------------
    // Web Storage (localStorage / sessionStorage)
    // -----------------------------------------------------------------------
    case "storage": {
      const scope = request.scope;
      if (scope !== "local" && scope !== "session") {
        return fail(`Invalid storage scope: ${JSON.stringify(scope)}. Use 'local' or 'session'.`);
      }
      const action = (request.action ?? "list").toLowerCase();
      if (!["list", "get", "set", "delete", "clear"].includes(action)) {
        return fail(`Unknown storage subcommand: ${action}. Use: list, get, set, delete, or clear`);
      }

      const typedAction = action as "list" | "get" | "set" | "delete" | "clear";
      if ((typedAction === "get" || typedAction === "set" || typedAction === "delete") && !request.key) {
        return fail(`Missing key for storage ${scope} ${typedAction}`);
      }
      if (typedAction === "set" && request.value === undefined) {
        return fail(`Missing value for storage ${scope} set <key> <value>`);
      }

      // Trace-safe: never record raw storage values
      const seq = tab.recordAction({
        action: `storage:${scope}:${typedAction}`,
        ...(request.key ? { text: request.key } : {}),
      });

      const expression = buildStorageEvalExpression(
        scope as StorageScope,
        typedAction,
        request.key,
        request.value !== undefined ? String(request.value) : undefined,
      );

      const evalRes = await cdp.sessionCommand<{
        result?: { value?: Record<string, unknown> };
        exceptionDetails?: { text?: string };
      }>(target.id, "Runtime.evaluate", {
        expression,
        returnByValue: true,
      });

      if (evalRes.exceptionDetails) {
        return fail(`Failed to access ${scope}Storage: ${evalRes.exceptionDetails.text ?? "evaluation error"}`);
      }

      const payload = evalRes.result?.value;
      if (!payload || payload.ok !== true) {
        const origin = String(payload?.origin ?? "null");
        const href = String(payload?.href ?? target.url ?? "");
        const reason = String(payload?.error ?? "storage unavailable");
        return fail(
          `Cannot access ${scope}Storage on origin "${origin}" (${href || "unknown URL"}): ${reason}. Navigate to an http:// or https:// page first.`,
        );
      }

      const origin = String(payload.origin ?? "");
      if (typedAction === "list") {
        const entries = (payload.entries ?? {}) as Record<string, string>;
        const count = typeof payload.count === "number" ? payload.count : Object.keys(entries).length;
        return ok({
          tab: shortId,
          seq,
          storage: { scope, origin, entries, count },
        });
      }
      if (typedAction === "get") {
        return ok({
          tab: shortId,
          seq,
          storage: {
            scope,
            origin,
            key: String(payload.key ?? request.key),
            value: payload.value === null || payload.value === undefined ? null : String(payload.value),
            exists: Boolean(payload.exists),
          },
        });
      }
      if (typedAction === "set") {
        return ok({
          tab: shortId,
          seq,
          storage: {
            scope,
            origin,
            key: String(payload.key ?? request.key),
            value: String(payload.value ?? request.value),
          },
        });
      }
      if (typedAction === "delete") {
        return ok({
          tab: shortId,
          seq,
          storage: {
            scope,
            origin,
            key: String(payload.key ?? request.key),
            deleted: Boolean(payload.deleted),
          },
        });
      }
      return ok({
        tab: shortId,
        seq,
        storage: {
          scope,
          origin,
          clearedCount: typeof payload.clearedCount === "number" ? payload.clearedCount : 0,
        },
      });
    }

    // -----------------------------------------------------------------------
    // State snapshots (Playwright-compatible cookies + origin localStorage)
    // -----------------------------------------------------------------------
    case "state": {
      const action = (request.action ?? "").toLowerCase();
      if (action !== "save" && action !== "load") {
        return fail(`Unknown state subcommand: ${request.action ?? "(missing)"}. Use: state save <path> or state load <path>`);
      }
      if (!request.path) {
        return fail(`Missing path parameter. Use: state ${action} <path>`);
      }
      const filePath = path.resolve(request.path);

      if (action === "save") {
        const { cookies: rawCookies } = await cdp.sessionCommand<{ cookies: Record<string, unknown>[] }>(
          target.id,
          "Network.getAllCookies",
          {},
        );
        const cookies = (rawCookies ?? []).map(mapCdpCookie);

        // Collect origin localStorage from the requested tab (if --tab given) or all open page targets
        const targetIdsToInspect: string[] = [];
        if (tabRef !== undefined && !useCurrentTab) {
          targetIdsToInspect.push(target.id);
        } else {
          const allTargets = (await cdp.getTargets()).filter((t) => t.type === "page");
          for (const t of allTargets) {
            if (parseHttpOrigin(t.url)) {
              targetIdsToInspect.push(t.id);
            }
          }
          if (!targetIdsToInspect.includes(target.id) && parseHttpOrigin(target.url)) {
            targetIdsToInspect.unshift(target.id);
          }
        }

        const originsByKey = new Map<string, Array<{ name: string; value: string }>>();
        const readExpr = buildStorageEvalExpression("local", "list");

        for (const tid of targetIdsToInspect) {
          try {
            if (tid !== target.id) {
              await cdp.attachAndEnable(tid);
            }
            const evalRes = await cdp.sessionCommand<{ result?: { value?: Record<string, unknown> } }>(
              tid,
              "Runtime.evaluate",
              { expression: readExpr, returnByValue: true },
            );
            const payload = evalRes.result?.value;
            if (!payload || payload.ok !== true) continue;
            const originInfo = parseHttpOrigin(String(payload.origin ?? ""));
            if (!originInfo) continue;
            if (originsByKey.has(originInfo.origin)) continue;
            const entries = (payload.entries ?? {}) as Record<string, string>;
            const list = Object.entries(entries).map(([name, value]) => ({ name, value }));
            if (list.length > 0) {
              originsByKey.set(originInfo.origin, list);
            }
          } catch {
            // Skip tabs that cannot be inspected (closed or restricted)
          }
        }

        const origins: StorageStateOrigin[] = Array.from(originsByKey.entries()).map(
          ([origin, localStorage]) => ({ origin, localStorage }),
        );

        try {
          writeStateSnapshotAtomically(filePath, { cookies, origins });
        } catch (err) {
          return fail(`Failed to write state snapshot to ${filePath}: ${err instanceof Error ? err.message : String(err)}`);
        }

        // Trace-safe: record counts only, never raw cookie or storage values
        const seq = tab.recordAction({
          action: "state:save",
          text: `${cookies.length} cookies, ${origins.length} origins`,
        });

        return ok({
          tab: shortId,
          seq,
          warning: STATE_SAVE_SECURITY_WARNING,
          state: {
            action: "save",
            path: filePath,
            cookieCount: cookies.length,
            originCount: origins.length,
          },
        });
      }

      // action === "load"
      let snapshot;
      try {
        snapshot = readAndValidateStateSnapshot(filePath);
      } catch (err) {
        return fail(err);
      }

      // Validate all origin URLs against navigation policy before applying any mutations
      for (const originEntry of snapshot.origins) {
        if (originEntry.localStorage.length === 0) continue;
        try {
          await guardNavigationUrl(originEntry.origin, source);
        } catch (err) {
          return fail(`Invalid origin "${originEntry.origin}" in state snapshot: ${err instanceof Error ? err.message : String(err)}`);
        }
      }

      // 1. Restore cookies via CDP Network.setCookie
      let restoredCookies = 0;
      for (const c of snapshot.cookies) {
        const setParams: Record<string, unknown> = {
          name: c.name,
          value: c.value,
          domain: c.domain,
          path: c.path || "/",
          httpOnly: c.httpOnly,
          secure: c.secure,
        };
        if (c.expires > 0) {
          setParams.expires = c.expires;
        }
        if (c.sameSite) {
          setParams.sameSite = c.sameSite;
        }
        const setRes = await cdp.sessionCommand<{ success?: boolean }>(
          target.id,
          "Network.setCookie",
          setParams,
        );
        if (!setRes || setRes.success !== false) {
          restoredCookies++;
        }
      }

      // 2. Restore origin localStorage
      const pageTargets = (await cdp.getTargets()).filter((t) => t.type === "page");
      let restoredOrigins = 0;
      let storageEntriesRestored = 0;

      const writeOriginEntries = async (
        tid: string,
        entries: Array<{ name: string; value: string }>,
      ): Promise<number> => {
        const expr = `(() => {
          try {
            const items = ${JSON.stringify(entries)};
            for (const item of items) {
              window.localStorage.setItem(item.name, item.value);
            }
            return { ok: true, count: items.length };
          } catch (err) {
            return { ok: false, error: err && err.message ? String(err.message) : String(err) };
          }
        })()`;
        const evalRes = await cdp.sessionCommand<{ result?: { value?: Record<string, unknown> } }>(
          tid,
          "Runtime.evaluate",
          { expression: expr, returnByValue: true },
        );
        const payload = evalRes.result?.value;
        if (!payload || payload.ok !== true) {
          throw new Error(String(payload?.error ?? "localStorage write failed"));
        }
        return typeof payload.count === "number" ? payload.count : entries.length;
      };

      for (const originEntry of snapshot.origins) {
        if (originEntry.localStorage.length === 0) continue;

        // Prefer the active/requested target if it is already on the same origin
        const currentOrigin = parseHttpOrigin(target.url)?.origin;
        const matchingTarget =
          currentOrigin === originEntry.origin
            ? target
            : pageTargets.find((t) => parseHttpOrigin(t.url)?.origin === originEntry.origin);

        if (matchingTarget) {
          if (matchingTarget.id !== target.id) {
            await cdp.attachAndEnable(matchingTarget.id);
          }
          const written = await writeOriginEntries(matchingTarget.id, originEntry.localStorage);
          restoredOrigins++;
          storageEntriesRestored += written;
          continue;
        }

        // Fresh session: open a temporary background tab on the origin, write localStorage, and close it
        const created = await cdp.browserCommand<{ targetId: string }>(
          "Target.createTarget",
          { url: originEntry.origin, background: true },
        );
        try {
          await cdp.attachAndEnable(created.targetId);
          // Poll briefly until the temporary tab reaches the target origin
          const deadline = Date.now() + 5000;
          while (Date.now() < deadline) {
            try {
              const check = await cdp.sessionCommand<{ result?: { value?: string } }>(
                created.targetId,
                "Runtime.evaluate",
                { expression: "window.location.origin", returnByValue: true },
              );
              if (check.result?.value === originEntry.origin) break;
            } catch {
              // still navigating
            }
            await new Promise((r) => setTimeout(r, 100));
          }
          const written = await writeOriginEntries(created.targetId, originEntry.localStorage);
          restoredOrigins++;
          storageEntriesRestored += written;
        } finally {
          try {
            await cdp.browserCommand("Target.closeTarget", { targetId: created.targetId });
          } catch {
            // ignore cleanup failure
          }
        }
      }

      // Trace-safe: record counts only, never raw cookie or storage values
      const seq = tab.recordAction({
        action: "state:load",
        text: `${restoredCookies} cookies, ${restoredOrigins} origins`,
      });

      return ok({
        tab: shortId,
        seq,
        state: {
          action: "load",
          path: filePath,
          cookieCount: restoredCookies,
          originCount: restoredOrigins,
          storageEntriesRestored,
        },
      });
    }

    // -----------------------------------------------------------------------
    // Source search
    // -----------------------------------------------------------------------
    case "source": {
      const subCmd = request.action ?? request.sourceCommand;
      if (subCmd !== "grep") return fail("Unknown source subcommand. Use: source --action grep --pattern <pattern>");
      const pattern = request.pattern ?? request.sourcePattern;
      if (!pattern) return fail("Missing search pattern");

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

      // Search each script
      const sourceResults: { url: string; matches: string[] }[] = [];
      for (const script of scripts) {
        try {
          const { content } = await cdp.sessionCommand<{ content: string }>(
            target.id, "Page.getResourceContent",
            { frameId: script.frameId, url: script.url }
          );
          if (!content) continue;

          // Find all lines containing the pattern
          const regex = new RegExp(pattern, "gi");
          const lines = content.split("\n");
          const matches: string[] = [];
          for (const line of lines) {
            if (regex.test(line)) {
              // Extract a short context around the match (trim to 200 chars)
              const trimmed = line.trim().slice(0, 200);
              matches.push(trimmed);
              regex.lastIndex = 0; // Reset regex state
            }
          }
          if (matches.length > 0) {
            // Shorten URL for display
            const shortUrl = script.url.replace(/^https?:\/\/[^/]+/, "");
            sourceResults.push({ url: shortUrl, matches });
          }
        } catch {
          // Skip scripts that can't be fetched (e.g., cross-origin)
          continue;
        }
      }

      return ok({ tab: shortId, seq, sourceResults });
    }

    // -----------------------------------------------------------------------
    // Site adapters
    // -----------------------------------------------------------------------
    case "site_list": {
      const sites = getAllSites();
      return ok({
        sites: sites.map(s => ({
          name: s.name, description: s.description, domain: s.domain, source: s.source,
        })),
      } as ExtResponseData);
    }

    case "site_info": {
      const name = request.siteName;
      if (!name) return fail("Missing siteName");
      const sites = getAllSites();
      const site = sites.find(s => s.name === name);
      if (!site) return fail(`Site adapter "${name}" not found`);
      return ok({
        name: site.name, description: site.description, domain: site.domain,
        startPath: site.startPath,
        args: site.args, example: site.example, readOnly: site.readOnly,
      } as ExtResponseData);
    }

    case "site_search": {
      const query = (request.query || "").toLowerCase();
      const sites = getAllSites();
      const matches = sites.filter(s =>
        s.name.toLowerCase().includes(query) ||
        s.description?.toLowerCase().includes(query) ||
        s.domain?.toLowerCase().includes(query),
      );
      return ok({
        sites: matches.map(s => ({
          name: s.name, description: s.description, domain: s.domain, source: s.source,
        })),
      } as ExtResponseData);
    }

    case "site_run": {
      const name = request.siteName;
      const args = request.siteArgs || {};
      if (!name) return fail("Missing siteName");
      try {
        const result = await executeSiteAdapter(cdp, name, args, request.tabId);
        return ok({
          tab: result.tab,
          result: result.result,
        } as ExtResponseData);
      } catch (error) {
        return fail(error);
      }
    }

    default:
      return fail(`Unknown method: ${request.method}`);
  }
}
