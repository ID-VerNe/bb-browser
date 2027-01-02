/**
 * TabState — per-tab event state with global seq counter.
 *
 * Each tab maintains its own ring-buffered event collections:
 *   - networkRequests (max 500)
 *   - consoleMessages (max 200)
 *   - jsErrors (max 100)
 *
 * A global monotonic `seq` counter is shared across all events and
 * operations. Each event or action increments seq so that callers can
 * use the `since` mechanism for incremental queries.
 */

import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  NetworkRequestInfo,
  ConsoleMessageInfo,
  JSErrorInfo,
  RefInfo,
  TraceEntry,
  TraceAction,
  DownloadEntry,
} from "@bb-browser/shared";
import { RingBuffer } from "./ring-buffer.js";
import type { NetworkRoute } from "./network-routes.js";
import type { TabEmulationState } from "./emulation.js";

// ---------------------------------------------------------------------------
// Trace session — lives on TabStateManager, spans multiple tabs
// ---------------------------------------------------------------------------

/**
 * Hard cap on TraceSession.timeline entries.
 *
 * The timeline is an append-only event log spanning all traced tabs; without
 * a cap a long trace grows without bound (memory leak) and `trace events`
 * copies the whole array on every query. Keep the most recent entries so
 * recent activity is preserved while memory stays bounded.
 */
export const MAX_TRACE_TIMELINE_ENTRIES = 10_000;

/**
 * Number of oldest entries dropped per trim. Trimming in chunks keeps the
 * amortized cost of appending low (no O(n) shift on every entry past the cap).
 */
const TRACE_TIMELINE_TRIM_CHUNK = Math.max(1, Math.floor(MAX_TRACE_TIMELINE_ENTRIES / 10));

export interface TraceSession {
  /** Whether recording is active */
  active: boolean;
  /** Set of targetIds being traced */
  tracedTabs: Set<string>;
  /** Unified timeline of all events across traced tabs */
  timeline: TraceEntry[];
  /** Seq at the start of recording */
  startSeq: number;
  /** Whether per-action viewport PNGs are captured to disk */
  screenshots: boolean;
  /** Whether per-action accessibility snapshots are captured to disk */
  snapshots: boolean;
  /** Temporary directory on disk where binary assets (screenshots/snapshots) are spilled */
  tempDir?: string;
  /** Monotonic asset counter for naming spilled files */
  assetCounter: number;
  /** Cumulative bytes written to tempDir so disk usage stays bounded */
  spilledBytes: number;
}

export interface TraceStartOptions {
  screenshots?: boolean;
  snapshots?: boolean;
}

/** Maximum number of browser download records kept in memory. */
export const MAX_DOWNLOAD_RECORDS = 200;

interface DownloadWaiter {
  sinceSeq: number;
  resolve: (entry: DownloadEntry) => void;
  reject: (error: Error) => void;
  cleanup: () => void;
}

/** Detail passed to recordAction when trace is active */
export interface ActionDetail {
  action: string;
  ref?: number;
  selector?: string;
  /** Structured locator string (css=/text=/role=/label=/testid=, #298). */
  locator?: string;
  text?: string;
  role?: string;
  tag?: string;
  value?: string;
  key?: string;
  direction?: string;
  url?: string;
}

// ---------------------------------------------------------------------------
// Seq-tagged event wrappers
// ---------------------------------------------------------------------------

export type SeqNetworkRequest = NetworkRequestInfo & { seq: number; sessionId?: string };
export type SeqConsoleMessage = ConsoleMessageInfo & { seq: number };
export type SeqJSError = JSErrorInfo & { seq: number };

// ---------------------------------------------------------------------------
// Per-tab state
// ---------------------------------------------------------------------------

const NETWORK_CAPACITY = 500;
const CONSOLE_CAPACITY = 200;
const ERRORS_CAPACITY = 100;

/**
 * Positive challenge verdicts expire after a short TTL even without a
 * navigation event so an in-place Turnstile solve clears promptly on retry.
 */
export const POSITIVE_CHALLENGE_CACHE_TTL_MS = 2_000;

export interface ChallengeCacheEntry {
  epoch: number;
  warning: string | undefined;
  checkedAt: number;
}

export interface SnapshotOptionsSignature {
  interactive: boolean;
  compact: boolean;
  maxDepth?: number;
  selector?: string;
}

/** Single latest cached snapshot stored per open tab. */
export interface CachedSnapshot {
  snapshot: string;
  revision: string;
  /** URL of the document represented by the cached snapshot. */
  url: string;
  /** Active frame scope (`main` for the top-level document, otherwise frameId). */
  frameScope: string;
  options: SnapshotOptionsSignature;
  optionsKey: string;
}

export interface ScreenshotOptionsSignature {
  fullPage: boolean;
  ref?: string;
  annotate: boolean;
  format: "png" | "jpeg" | "webp";
  quality?: number;
}

/** Single latest cached screenshot baseline stored per open tab (bounded to 16 MiB). */
export interface CachedScreenshot {
  png: Buffer;
  revision: string;
  /** URL of the document represented by the cached screenshot. */
  url: string;
  options: ScreenshotOptionsSignature;
  optionsKey: string;
}

/** Maximum per-tab cached screenshot PNG buffer size (16 MiB). */
export const MAX_TAB_SCREENSHOT_CACHE_BYTES = 16 * 1024 * 1024;

/** Mapping from a frameId to its owning CDP session and metadata. */
export interface FrameSessionMapping {
  frameId: string;
  sessionId: string;
  targetId: string;
  isOopif: boolean;
  parentFrameId?: string;
  url?: string;
  name?: string;
}

export class TabState {
  readonly targetId: string;
  shortId: string;

  networkRequests = new RingBuffer<SeqNetworkRequest>(NETWORK_CAPACITY);
  consoleMessages = new RingBuffer<SeqConsoleMessage>(CONSOLE_CAPACITY);
  jsErrors = new RingBuffer<SeqJSError>(ERRORS_CAPACITY);

  /** Lookup in-flight network requests by requestId for response/failure updates. */
  private networkByRequestId = new Map<string, SeqNetworkRequest>();

  /**
   * In-flight requests (requestId -> resource type) that have not received
   * Network.loadingFinished / loadingFailed yet. Kept independent of the
   * bounded networkRequests ring so evicting an old entry never drops pending
   * bookkeeping. One entry per requestId also dedupes redirect hops that reuse
   * the same requestId.
   */
  private pendingNetwork = new Map<string, string>();

  /** seq of the last user-initiated action on this tab. */
  lastActionSeq = 0;

  /** Element refs from the most recent snapshot. */
  refs: Record<string, RefInfo> = {};

  /** Most recent cached snapshot for incremental `snap --diff` comparisons. */
  lastSnapshot: CachedSnapshot | null = null;

  /** Per-tab monotonic counter for snapshot revisions (r1, r2, ...). */
  private snapshotRevisionCounter = 0;

  /** Most recent cached screenshot baseline for `screenshot --if-changed`. */
  lastScreenshot: CachedScreenshot | null = null;

  /** Per-tab monotonic counter for screenshot revisions (s1, s2, ...). */
  private screenshotRevisionCounter = 0;

  /**
   * Last known pointer position in top-frame viewport coordinates. Raw
   * `mouse` down/up/wheel without explicit x/y reuse this so a press follows
   * the most recent move or ref click.
   */
  lastPointer?: { x: number; y: number };

  /** Active frame ID for iframe navigation, null = main frame. */
  activeFrameId: string | null = null;

  /**
   * When the active frame detaches (e.g. OOPIF target closed or iframe removed),
   * `activeFrameId` is immediately reset to `null` and the detached frame ID is
   * recorded here so the next frame-scoped command returns an actionable error
   * instead of silently falling back to the main frame.
   */
  detachedFrameId: string | null = null;

  /** Mapping from frameId -> owning CDP session metadata (page or OOPIF). */
  frameSessions = new Map<string, FrameSessionMapping>();

  /** Dialog auto-handler config. */
  dialogHandler: { accept: boolean; promptText?: string } | null = null;

  /**
   * 当前已弹出但未处理的对话框。没有它就只能靠 `Page.javascriptDialogOpening`
   * 事件驱动，而事件在弹窗那一刻就已过去，之后的 `dialog` 命令无从得知。
   */
  pendingDialog: { type: string; message: string; sessionId?: string } | null = null;

  /**
   * Auto-handled dialog notices queued to be surfaced once in
   * `ResponseData.warning` on the next successful response for this tab.
   */
  autoHandledDialogs: Array<{ type: string; message: string }> = [];

  /**
   * Active network interception rules (Fetch domain). Installed by
   * `network route` and dropped together with the tab.
   */
  networkRoutes: NetworkRoute[] = [];

  /** Whether the Fetch domain is currently enabled for this tab. */
  fetchEnabled = false;

  /** Whether offline network emulation is enabled for this tab. */
  offline = false;

  /**
   * Active CDP emulation overrides (viewport, UA, touch, media). `null` means
   * the tab has never been explicitly emulated and no `Emulation.*` call is
   * made during attach/re-attach (preserves default browser behavior).
   */
  emulation: TabEmulationState | null = null;

  /** Last observed main-frame URL for emitting TraceNavigation `from`. */
  lastUrl?: string;

  /** Monotonic navigation epoch used to invalidate per-tab challenge cache. */
  navigationEpoch = 0;

  /** Cached bot-challenge verdict for the current navigation epoch. */
  challengeCache: ChallengeCacheEntry | null = null;

  /** Reference to the manager (set after construction) */
  manager!: TabStateManager;

  constructor(
    targetId: string,
    shortId: string,
    private readonly nextSeq: () => number,
  ) {
    this.targetId = targetId;
    this.shortId = shortId;
  }

  // --------------- Action seq ---------------

  /** Increment global seq and record it as this tab's last action.
   *  When trace is active, pushes a TraceAction to the timeline. */
  recordAction(detail?: ActionDetail): number {
    const seq = this.nextSeq();
    this.lastActionSeq = seq;

    // Push to trace timeline if this tab is being traced
    const ownerSession = this.manager?.getSessionForTarget(this.targetId);
    const session = this.manager?.getTraceSession(ownerSession);
    if (session?.active && session.tracedTabs.has(this.targetId) && detail) {
      const entry: TraceAction = {
        seq,
        ts: Date.now(),
        tab: this.shortId,
        type: 'action',
        source: 'command',
        action: detail.action,
        ref: detail.ref,
        selector: detail.selector,
        locator: detail.locator,
        text: detail.text,
        role: detail.role,
        tag: detail.tag,
        value: detail.value,
        key: detail.key,
        direction: detail.direction,
        url: detail.url,
      };
      this.manager?.tracePush(entry, ownerSession);
    }

    return seq;
  }

  /** Record an auto-handled dialog so the next response for this tab can surface a warning. */
  recordAutoHandledDialog(type: string, message: string): void {
    if (this.autoHandledDialogs.length >= 20) {
      this.autoHandledDialogs.shift();
    }
    this.autoHandledDialogs.push({ type, message });
  }

  /**
   * Consume and format all pending auto-handled dialog notices once.
   * Returns undefined when there are no queued notices.
   */
  consumeAutoHandledDialogWarning(): string | undefined {
    if (this.autoHandledDialogs.length === 0) return undefined;
    const notices = this.autoHandledDialogs.splice(0, this.autoHandledDialogs.length);
    return notices
      .map((d) => `Auto-accepted ${d.type} dialog: ${JSON.stringify(d.message)}`)
      .join("; ");
  }

  // --------------- Network events ---------------

  private static networkKey(requestId: string, sessionId?: string): string {
    return sessionId ? `${sessionId}\0${requestId}` : requestId;
  }

  addNetworkRequest(
    requestId: string,
    info: Omit<NetworkRequestInfo, "requestId">,
    sessionId?: string,
  ): void {
    const seq = this.nextSeq();
    const key = TabState.networkKey(requestId, sessionId);
    const entry: SeqNetworkRequest = {
      ...info,
      requestId,
      seq,
      ...(sessionId ? { sessionId } : {}),
    };
    const evicted = this.networkRequests.push(entry);
    if (evicted) {
      // Only drop the lookup when it still points at this exact entry; a
      // redirect may have reused requestId and mapped a newer hop already.
      const evictedKey = TabState.networkKey(evicted.requestId, evicted.sessionId);
      if (this.networkByRequestId.get(evictedKey) === evicted) {
        this.networkByRequestId.delete(evictedKey);
      }
    }
    this.networkByRequestId.set(key, entry);
    this.pendingNetwork.set(key, info.type);
  }

  updateNetworkResponse(
    requestId: string,
    data: {
      status?: number;
      statusText?: string;
      responseHeaders?: Record<string, string>;
      mimeType?: string;
    },
    sessionId?: string,
  ): void {
    const existing = this.networkByRequestId.get(TabState.networkKey(requestId, sessionId));
    if (!existing) return;
    if (data.status !== undefined) existing.status = data.status;
    if (data.statusText !== undefined) existing.statusText = data.statusText;
    if (data.responseHeaders !== undefined) existing.responseHeaders = data.responseHeaders;
    if (data.mimeType !== undefined) existing.mimeType = data.mimeType;
  }

  updateNetworkFailure(requestId: string, reason: string, sessionId?: string): void {
    const key = TabState.networkKey(requestId, sessionId);
    const existing = this.networkByRequestId.get(key);
    this.pendingNetwork.delete(key);
    if (!existing) return;
    existing.failed = true;
    existing.failureReason = reason;
  }

  /** Mark a request as fully loaded (Network.loadingFinished). */
  finishNetworkRequest(requestId: string, sessionId?: string): void {
    this.pendingNetwork.delete(TabState.networkKey(requestId, sessionId));
  }

  /**
   * Drop in-flight bookkeeping when the CDP session that owned those requests
   * is replaced (detach/reattach). Their loadingFinished events can only arrive
   * on the dead session, so keeping them would count them as pending forever.
   * When `sessionId` is provided, only requests belonging to that session are cleared.
   */
  clearPendingNetworkRequests(sessionId?: string): void {
    if (!sessionId) {
      this.pendingNetwork.clear();
      return;
    }
    const prefix = `${sessionId}\0`;
    for (const key of this.pendingNetwork.keys()) {
      if (key.startsWith(prefix)) {
        this.pendingNetwork.delete(key);
      }
    }
  }

  /**
   * Number of network requests that have started but not finished yet.
   *
   * Long-lived stream transports (WebSocket / EventSource / Media) never emit
   * loadingFinished while open, so counting them would make network-idle
   * waits on pages with such streams always time out.
   */
  getPendingRequestCount(): number {
    let count = 0;
    for (const type of this.pendingNetwork.values()) {
      if (type === "WebSocket" || type === "EventSource" || type === "Media") continue;
      count += 1;
    }
    return count;
  }

  // --------------- Console events ---------------

  addConsoleMessage(info: Omit<ConsoleMessageInfo, never>): void {
    const seq = this.nextSeq();
    this.consoleMessages.push({ ...info, seq });
  }

  // --------------- JS Error events ---------------

  addJSError(info: Omit<JSErrorInfo, never>): void {
    const seq = this.nextSeq();
    this.jsErrors.push({ ...info, seq });
  }

  // --------------- Query helpers ---------------

  getNetworkRequests(options?: {
    since?: number | "last_action";
    filter?: string;
    method?: string;
    status?: string;
    limit?: number;
  }): { items: SeqNetworkRequest[]; cursor: number } {
    let items = this.networkRequests.toArray();

    // since
    if (options?.since !== undefined) {
      const threshold =
        options.since === "last_action" ? this.lastActionSeq : options.since;
      items = items.filter((item) => item.seq > threshold);
    }

    // filter (URL substring)
    if (options?.filter) {
      const f = options.filter;
      items = items.filter((item) => item.url.includes(f));
    }

    // method
    if (options?.method) {
      const m = options.method.toUpperCase();
      items = items.filter((item) => item.method === m);
    }

    // status
    if (options?.status) {
      const s = options.status;
      if (s === "4xx") {
        items = items.filter((item) => item.status !== undefined && item.status >= 400 && item.status < 500);
      } else if (s === "5xx") {
        items = items.filter((item) => item.status !== undefined && item.status >= 500 && item.status < 600);
      } else {
        const code = Number(s);
        if (!Number.isNaN(code)) {
          items = items.filter((item) => item.status === code);
        }
      }
    }

    // limit
    if (options?.limit !== undefined && options.limit > 0 && items.length > options.limit) {
      items = items.slice(-options.limit);
    }

    const sinceThreshold = options?.since !== undefined
      ? (options.since === "last_action" ? this.lastActionSeq : options.since)
      : 0;
    const cursor = items.length > 0 ? Math.max(...items.map((i) => i.seq)) : sinceThreshold;
    return { items, cursor };
  }

  getConsoleMessages(options?: {
    since?: number | "last_action";
    filter?: string;
    limit?: number;
  }): { items: SeqConsoleMessage[]; cursor: number } {
    let items = this.consoleMessages.toArray();

    if (options?.since !== undefined) {
      const threshold =
        options.since === "last_action" ? this.lastActionSeq : options.since;
      items = items.filter((item) => item.seq > threshold);
    }

    if (options?.filter) {
      const f = options.filter;
      items = items.filter((item) => item.text.includes(f));
    }

    if (options?.limit !== undefined && options.limit > 0 && items.length > options.limit) {
      items = items.slice(-options.limit);
    }

    const sinceThreshold = options?.since !== undefined
      ? (options.since === "last_action" ? this.lastActionSeq : options.since)
      : 0;
    const cursor = items.length > 0 ? Math.max(...items.map((i) => i.seq)) : sinceThreshold;
    return { items, cursor };
  }

  getJSErrors(options?: {
    since?: number | "last_action";
    filter?: string;
    limit?: number;
  }): { items: SeqJSError[]; cursor: number } {
    let items = this.jsErrors.toArray();

    if (options?.since !== undefined) {
      const threshold =
        options.since === "last_action" ? this.lastActionSeq : options.since;
      items = items.filter((item) => item.seq > threshold);
    }

    if (options?.filter) {
      const f = options.filter;
      items = items.filter(
        (item) => item.message.includes(f) || (item.url?.includes(f) ?? false),
      );
    }

    if (options?.limit !== undefined && options.limit > 0 && items.length > options.limit) {
      items = items.slice(-options.limit);
    }

    const sinceThreshold = options?.since !== undefined
      ? (options.since === "last_action" ? this.lastActionSeq : options.since)
      : 0;
    const cursor = items.length > 0 ? Math.max(...items.map((i) => i.seq)) : sinceThreshold;
    return { items, cursor };
  }

  // --------------- Clear helpers ---------------

  clearNetwork(): void {
    this.networkRequests.clear();
    this.networkByRequestId.clear();
    this.pendingNetwork.clear();
  }

  clearConsole(): void {
    this.consoleMessages.clear();
  }

  clearErrors(): void {
    this.jsErrors.clear();
  }

  // --------------- Frame session mappings ---------------

  setFrameSession(mapping: FrameSessionMapping): void {
    const existing = this.frameSessions.get(mapping.frameId);
    this.frameSessions.set(mapping.frameId, {
      ...existing,
      ...mapping,
    });
  }

  getFrameSession(frameId: string): FrameSessionMapping | undefined {
    return this.frameSessions.get(frameId);
  }

  removeFrameSession(frameId: string): boolean {
    const removed = this.frameSessions.delete(frameId);
    if (this.activeFrameId === frameId) {
      this.detachedFrameId = frameId;
      this.activeFrameId = null;
    }
    return removed;
  }

  /**
   * Remove all frame mappings owned by a detached CDP session.
   * If the active frame belonged to that session, resets `activeFrameId` to
   * `null` and records `detachedFrameId`.
   */
  removeSessionsBySessionId(sessionId: string): string[] {
    const removed: string[] = [];
    for (const [frameId, mapping] of this.frameSessions) {
      if (mapping.sessionId === sessionId) {
        this.frameSessions.delete(frameId);
        removed.push(frameId);
      }
    }
    if (this.activeFrameId && removed.includes(this.activeFrameId)) {
      this.detachedFrameId = this.activeFrameId;
      this.activeFrameId = null;
    }
    return removed;
  }

  clearFrameSessions(): void {
    this.frameSessions.clear();
  }

  // --------------- Challenge detection cache ---------------

  /** Advance navigation epoch and drop navigation-sensitive caches. */
  invalidateChallengeCache(): void {
    this.navigationEpoch += 1;
    this.challengeCache = null;
    this.clearSnapshotCache();
    this.clearScreenshotCache();
  }

  /** Drop the cached snapshot baseline (on tab close or URL navigation). */
  clearSnapshotCache(): void {
    this.lastSnapshot = null;
  }

  /** Replace the tab's single cached snapshot baseline. */
  setSnapshotCache(entry: CachedSnapshot): void {
    this.lastSnapshot = entry;
  }

  /** Drop the cached screenshot baseline (on tab close or URL navigation). */
  clearScreenshotCache(): void {
    this.lastScreenshot = null;
  }

  /**
   * Replace the tab's single cached screenshot baseline if its PNG size is
   * within MAX_TAB_SCREENSHOT_CACHE_BYTES (16 MiB). Oversized captures clear
   * the cache and return false so daemon memory stays bounded.
   */
  setScreenshotCache(entry: CachedScreenshot): boolean {
    if (entry.png.byteLength > MAX_TAB_SCREENSHOT_CACHE_BYTES) {
      this.lastScreenshot = null;
      return false;
    }
    this.lastScreenshot = entry;
    return true;
  }

  /** Return the next tab-local screenshot revision (`s1`, `s2`, ...). */
  nextScreenshotRevision(): string {
    this.screenshotRevisionCounter += 1;
    return `s${this.screenshotRevisionCounter}`;
  }

  /** Stable scope identifier for the document currently selected by `frame`. */
  getSnapshotFrameScope(): string {
    return this.activeFrameId ?? "main";
  }

  /** URL of the active frame/document, falling back to the top-level page URL. */
  getSnapshotDocumentUrl(topLevelUrl: string): string {
    if (!this.activeFrameId) return topLevelUrl;
    return this.getFrameSession(this.activeFrameId)?.url || topLevelUrl;
  }

  /** Return the next tab-local snapshot revision (`r1`, `r2`, ...). */
  nextSnapshotRevision(): string {
    this.snapshotRevisionCounter += 1;
    return `r${this.snapshotRevisionCounter}`;
  }

  /**
   * Look up a cached challenge verdict for the current navigation epoch.
   * Negative verdicts remain valid for the whole epoch; positive verdicts
   * expire after POSITIVE_CHALLENGE_CACHE_TTL_MS so in-place solves clear.
   */
  getCachedChallengeWarning(
    now = Date.now(),
  ): { hit: true; warning: string | undefined } | { hit: false } {
    const cached = this.challengeCache;
    if (!cached || cached.epoch !== this.navigationEpoch) {
      return { hit: false };
    }
    if (
      cached.warning !== undefined &&
      now - cached.checkedAt >= POSITIVE_CHALLENGE_CACHE_TTL_MS
    ) {
      return { hit: false };
    }
    return { hit: true, warning: cached.warning };
  }

  /**
   * Store a challenge verdict if the tab is still on the same navigation epoch
   * that the probe started on.
   */
  setCachedChallengeWarning(
    epoch: number,
    warning: string | undefined,
    now = Date.now(),
  ): void {
    if (this.navigationEpoch !== epoch) return;
    this.challengeCache = { epoch, warning, checkedAt: now };
  }
}

// ---------------------------------------------------------------------------
// TabStateManager — manages all tabs + named sessions + global seq
// ---------------------------------------------------------------------------

export interface NamedSession {
  name: string;
  browserContextId: string;
  currentTargetId?: string;
  targetIds: Set<string>;
}

/** Reserved map key for the default (unnamed) browser profile. Cannot collide with validateSessionName. */
const DEFAULT_SESSION_KEY = "";

function toSessionKey(sessionName?: string): string {
  return sessionName ?? DEFAULT_SESSION_KEY;
}

interface SessionDownloadStore {
  byGuid: Map<string, DownloadEntry>;
  order: string[];
  waiters: Set<DownloadWaiter>;
  claimedGuids: Set<string>;
}

export class TabStateManager {
  private seq = 0;
  private tabs = new Map<string, TabState>(); // targetId -> TabState
  private shortToTarget = new Map<string, string>(); // shortId -> targetId
  private targetToShort = new Map<string, string>(); // targetId -> shortId

  /** Named isolated sessions (session name -> NamedSession). */
  private namedSessions = new Map<string, NamedSession>();
  /** CDP browserContextId -> session name. */
  private contextToSession = new Map<string, string>();
  /** targetId -> owning named session name. */
  private targetToSession = new Map<string, string>();

  /** Active trace sessions partitioned by session key ("" for default profile). */
  private traceSessions = new Map<string, TraceSession>();

  /** Bounded browser-level download registries partitioned by session key. */
  private downloadStores = new Map<string, SessionDownloadStore>();
  /** guid -> owning session key for O(1) progress and consumption updates. */
  private downloadGuidToSession = new Map<string, string>();

  /** Default-session trace getter/setter for backwards compatibility. */
  get traceSession(): TraceSession | null {
    return this.traceSessions.get(DEFAULT_SESSION_KEY) ?? null;
  }

  set traceSession(session: TraceSession | null) {
    if (session) {
      this.traceSessions.set(DEFAULT_SESSION_KEY, session);
    } else {
      this.traceSessions.delete(DEFAULT_SESSION_KEY);
    }
  }

  private getOrCreateDownloadStore(sessionName?: string): SessionDownloadStore {
    const key = toSessionKey(sessionName);
    let store = this.downloadStores.get(key);
    if (!store) {
      store = {
        byGuid: new Map<string, DownloadEntry>(),
        order: [],
        waiters: new Set<DownloadWaiter>(),
        claimedGuids: new Set<string>(),
      };
      this.downloadStores.set(key, store);
    }
    return store;
  }

  /** Generate a globally unique short ID for a target. */
  private generateShortId(targetId: string): string {
    for (let len = 4; len <= targetId.length; len++) {
      const candidate = targetId.slice(-len).toLowerCase();
      if (!this.shortToTarget.has(candidate)) {
        return candidate;
      }
    }
    // Extremely unlikely fallback
    return targetId.toLowerCase();
  }

  /** Get next seq (globally monotonic). */
  nextSeq(): number {
    return ++this.seq;
  }

  /** Get current seq without incrementing. */
  currentSeq(): number {
    return this.seq;
  }

  /** Register a new tab. Returns the TabState. */
  addTab(targetId: string): TabState {
    const existing = this.tabs.get(targetId);
    if (existing) return existing;

    const shortId = this.generateShortId(targetId);
    const tab = new TabState(targetId, shortId, () => this.nextSeq());
    tab.manager = this;
    this.tabs.set(targetId, tab);
    this.shortToTarget.set(shortId, targetId);
    this.targetToShort.set(targetId, shortId);
    return tab;
  }

  /** Remove a tab (on targetDestroyed / detach). */
  removeTab(targetId: string): void {
    const owner = this.targetToSession.get(targetId);
    if (owner) {
      const session = this.namedSessions.get(owner);
      if (session) {
        session.targetIds.delete(targetId);
        if (session.currentTargetId === targetId) {
          session.currentTargetId = undefined;
        }
      }
      this.targetToSession.delete(targetId);
    }
    const tab = this.tabs.get(targetId);
    if (!tab) return;
    this.shortToTarget.delete(tab.shortId);
    this.targetToShort.delete(targetId);
    this.tabs.delete(targetId);
  }

  // --------------- Named session registry ---------------

  /** Register a named isolated session backed by a CDP BrowserContext. */
  registerSession(name: string, browserContextId: string): NamedSession {
    const existing = this.namedSessions.get(name);
    if (existing) {
      return existing;
    }
    const session: NamedSession = {
      name,
      browserContextId,
      targetIds: new Set<string>(),
    };
    this.namedSessions.set(name, session);
    this.contextToSession.set(browserContextId, name);
    return session;
  }

  /** Look up a named session by name. */
  getSession(name: string): NamedSession | undefined {
    return this.namedSessions.get(name);
  }

  /** Look up a named session by its CDP browserContextId. */
  getSessionByContextId(browserContextId: string): NamedSession | undefined {
    const name = this.contextToSession.get(browserContextId);
    return name ? this.namedSessions.get(name) : undefined;
  }

  /** Return the owning session name for a targetId, or undefined for the default session. */
  getSessionForTarget(targetId: string): string | undefined {
    return this.targetToSession.get(targetId);
  }

  /** Associate a targetId with a registered named session. */
  assignTargetToSession(targetId: string, sessionName: string): void {
    const session = this.namedSessions.get(sessionName);
    if (!session) return;
    const prevOwner = this.targetToSession.get(targetId);
    if (prevOwner && prevOwner !== sessionName) {
      const prev = this.namedSessions.get(prevOwner);
      prev?.targetIds.delete(targetId);
      if (prev?.currentTargetId === targetId) {
        prev.currentTargetId = undefined;
      }
    }
    session.targetIds.add(targetId);
    this.targetToSession.set(targetId, sessionName);
  }

  /** Update the active targetId for a named session. */
  setSessionCurrentTarget(sessionName: string, targetId: string | undefined): void {
    const session = this.namedSessions.get(sessionName);
    if (!session) return;
    session.currentTargetId = targetId;
  }

  /** Remove a named session and unlink all targets owned by it. */
  removeSession(name: string): NamedSession | undefined {
    const session = this.namedSessions.get(name);
    if (!session) return undefined;
    this.namedSessions.delete(name);
    this.contextToSession.delete(session.browserContextId);
    for (const tid of session.targetIds) {
      this.targetToSession.delete(tid);
    }
    return session;
  }

  /** Clear all named session records and context/target mappings (e.g. on CDP disconnect). */
  clearNamedSessions(): void {
    this.namedSessions.clear();
    this.contextToSession.clear();
    this.targetToSession.clear();
  }

  /** Return all active named sessions sorted by name. */
  allSessions(): NamedSession[] {
    return Array.from(this.namedSessions.values()).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
  }

  /** Get tab by targetId. */
  getTab(targetId: string): TabState | undefined {
    return this.tabs.get(targetId);
  }

  /** Resolve a short ID to a targetId. */
  resolveShortId(shortId: string): string | undefined {
    return this.shortToTarget.get(shortId);
  }

  /** Get the short ID for a targetId. */
  getShortId(targetId: string): string | undefined {
    return this.targetToShort.get(targetId);
  }

  /** Get all active tabs. */
  allTabs(): TabState[] {
    return Array.from(this.tabs.values());
  }

  /** Get tab count. */
  get tabCount(): number {
    return this.tabs.size;
  }

  // --------------- Browser download tracking ---------------

  recordDownloadWillBegin(info: {
    guid: string;
    url: string;
    suggestedFilename: string;
    tab?: string;
    stagingPath?: string;
    session?: string;
  }): DownloadEntry {
    const key = toSessionKey(info.session);
    const store = this.getOrCreateDownloadStore(info.session);
    const existing = store.byGuid.get(info.guid);
    if (existing) {
      existing.url = info.url || existing.url;
      existing.suggestedFilename = info.suggestedFilename || existing.suggestedFilename;
      if (info.tab) existing.tab = info.tab;
      if (info.stagingPath) existing.stagingPath = info.stagingPath;
      return existing;
    }

    const entry: DownloadEntry = {
      guid: info.guid,
      url: info.url,
      suggestedFilename: info.suggestedFilename,
      state: "inProgress",
      receivedBytes: 0,
      totalBytes: 0,
      seq: this.nextSeq(),
      ...(info.tab ? { tab: info.tab } : {}),
      ...(info.stagingPath ? { stagingPath: info.stagingPath } : {}),
      startedAt: Date.now(),
    };
    store.byGuid.set(info.guid, entry);
    store.order.push(info.guid);
    this.downloadGuidToSession.set(info.guid, key);
    while (store.order.length > MAX_DOWNLOAD_RECORDS) {
      const oldestGuid = store.order.shift();
      if (oldestGuid) {
        store.byGuid.delete(oldestGuid);
        store.claimedGuids.delete(oldestGuid);
        if (this.downloadGuidToSession.get(oldestGuid) === key) {
          this.downloadGuidToSession.delete(oldestGuid);
        }
      }
    }
    return entry;
  }

  updateDownloadProgress(info: {
    guid: string;
    state: "inProgress" | "completed" | "canceled";
    receivedBytes?: number;
    totalBytes?: number;
  }): DownloadEntry | undefined {
    const key = this.downloadGuidToSession.get(info.guid);
    const store = key !== undefined ? this.downloadStores.get(key) : undefined;
    const entry = store?.byGuid.get(info.guid);
    if (!store || !entry) return undefined;
    entry.state = info.state;
    if (typeof info.receivedBytes === "number" && Number.isFinite(info.receivedBytes)) {
      entry.receivedBytes = info.receivedBytes;
    }
    if (typeof info.totalBytes === "number" && Number.isFinite(info.totalBytes)) {
      entry.totalBytes = info.totalBytes;
    }
    if (info.state === "completed" || info.state === "canceled") {
      entry.completedAt = Date.now();
      this.notifyDownloadWaiters(store, entry);
    }
    return entry;
  }

  /** Mark a claimed download as moved so its stagingPath is cleared while history remains. */
  completeDownloadConsumption(guid: string): void {
    const key = this.downloadGuidToSession.get(guid);
    if (key === undefined) return;
    const store = this.downloadStores.get(key);
    if (!store) return;
    store.claimedGuids.add(guid);
    const entry = store.byGuid.get(guid);
    if (entry) {
      entry.stagingPath = undefined;
    }
  }

  /** Release a download claim if moving the staged file failed while the file still exists. */
  releaseDownloadClaim(guid: string): void {
    const key = this.downloadGuidToSession.get(guid);
    if (key === undefined) return;
    const store = this.downloadStores.get(key);
    if (!store) return;
    store.claimedGuids.delete(guid);
  }

  private notifyDownloadWaiters(store: SessionDownloadStore, entry: DownloadEntry): void {
    if (entry.state === "completed") {
      if (store.claimedGuids.has(entry.guid)) return;
      for (const waiter of Array.from(store.waiters)) {
        if (entry.seq <= waiter.sinceSeq) continue;
        store.claimedGuids.add(entry.guid);
        waiter.cleanup();
        waiter.resolve(entry);
        return;
      }
      return;
    }

    for (const waiter of Array.from(store.waiters)) {
      if (entry.seq <= waiter.sinceSeq) continue;
      waiter.cleanup();
      waiter.reject(
        new Error(
          `Download canceled: ${entry.suggestedFilename || entry.guid} (${entry.url || "unknown URL"})`,
        ),
      );
    }
  }

  /** Reject all active download waiters across all sessions (e.g. Chrome disconnected mid-download). */
  failAllDownloadWaiters(reason: string): void {
    const error = new Error(reason);
    for (const store of this.downloadStores.values()) {
      for (const waiter of Array.from(store.waiters)) {
        waiter.cleanup();
        waiter.reject(error);
      }
    }
  }

  /** Fail pending waiters and clear all tracked download state for a disposed named session. */
  cleanupSessionDownloads(sessionName: string, reason: string): void {
    const key = toSessionKey(sessionName);
    const store = this.downloadStores.get(key);
    if (!store) return;
    const error = new Error(reason);
    for (const waiter of Array.from(store.waiters)) {
      waiter.cleanup();
      waiter.reject(error);
    }
    for (const guid of store.byGuid.keys()) {
      if (this.downloadGuidToSession.get(guid) === key) {
        this.downloadGuidToSession.delete(guid);
      }
    }
    this.downloadStores.delete(key);
  }

  getDownloads(options?: { since?: number; session?: string }): { items: DownloadEntry[]; cursor: number } {
    const threshold = options?.since ?? 0;
    const store = this.downloadStores.get(toSessionKey(options?.session));
    if (!store) {
      return { items: [], cursor: threshold };
    }
    const items: DownloadEntry[] = [];
    for (const guid of store.order) {
      const entry = store.byGuid.get(guid);
      if (!entry) continue;
      if (entry.seq > threshold) {
        items.push({ ...entry });
      }
    }
    const cursor = items.length > 0 ? items[items.length - 1].seq : threshold;
    return { items, cursor };
  }

  /**
   * Wait for the next unconsumed download in `session` with `entry.seq > sinceSeq`
   * to reach `completed`. Claims the matched download so repeated calls advance
   * to subsequent downloads instead of re-reading a moved file.
   */
  waitForDownload(options: { sinceSeq: number; timeoutMs: number; session?: string }): Promise<DownloadEntry> {
    const { sinceSeq, timeoutMs, session } = options;
    const store = this.getOrCreateDownloadStore(session);

    // Check already-settled, unconsumed downloads since sinceSeq first.
    for (const guid of store.order) {
      if (store.claimedGuids.has(guid)) continue;
      const entry = store.byGuid.get(guid);
      if (!entry || entry.seq <= sinceSeq) continue;
      if (entry.state === "completed") {
        store.claimedGuids.add(entry.guid);
        return Promise.resolve(entry);
      }
      if (entry.state === "canceled") {
        return Promise.reject(
          new Error(
            `Download canceled: ${entry.suggestedFilename || entry.guid} (${entry.url || "unknown URL"})`,
          ),
        );
      }
    }

    return new Promise<DownloadEntry>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const waiter: DownloadWaiter = {
        sinceSeq,
        resolve,
        reject,
        cleanup: () => {
          if (timer) clearTimeout(timer);
          timer = undefined;
          store.waiters.delete(waiter);
        },
      };
      store.waiters.add(waiter);
      timer = setTimeout(() => {
        waiter.cleanup();
        reject(new Error(`Download timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();
    });
  }

  // --------------- Trace session helpers ---------------

  /** Get the trace session for a given session name (or default profile when omitted). */
  getTraceSession(sessionName?: string): TraceSession | null {
    return this.traceSessions.get(toSessionKey(sessionName)) ?? null;
  }

  /** Clean up temporary directory for one session's trace (or all trace sessions when omitted). */
  cleanupTraceTempDir(sessionName?: string): void {
    const targets =
      sessionName !== undefined
        ? [this.traceSessions.get(toSessionKey(sessionName))].filter(
            (s): s is TraceSession => s !== undefined,
          )
        : Array.from(this.traceSessions.values());
    for (const session of targets) {
      const dir = session.tempDir;
      if (!dir) continue;
      session.tempDir = undefined;
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // best effort cleanup
      }
    }
  }

  /** Clean up temp files and remove all trace state for a disposed named session. */
  cleanupTraceSession(sessionName: string): void {
    this.cleanupTraceTempDir(sessionName);
    this.traceSessions.delete(toSessionKey(sessionName));
  }

  /** Start a new trace session scoped to `sessionName` (or default profile).
   *  If a targetId is given, only trace that tab (plus any same-session tabs it opens).
   *  If omitted, trace all current and future tabs belonging to that session. */
  traceStart(
    targetId?: string,
    options: TraceStartOptions = {},
    sessionName?: string,
  ): TraceSession {
    const resolvedSession = sessionName ?? (targetId ? this.getSessionForTarget(targetId) : undefined);
    const key = toSessionKey(resolvedSession);
    this.cleanupTraceTempDir(resolvedSession);
    const tracedTabs = new Set<string>();
    if (targetId) {
      tracedTabs.add(targetId);
    } else {
      for (const tid of this.tabs.keys()) {
        if (this.getSessionForTarget(tid) === resolvedSession) {
          tracedTabs.add(tid);
        }
      }
    }
    const screenshots = Boolean(options.screenshots);
    const snapshots = Boolean(options.snapshots);
    let tempDir: string | undefined;
    if (screenshots || snapshots) {
      tempDir = mkdtempSync(path.join(os.tmpdir(), "bb-browser-trace-"));
    }
    const session: TraceSession = {
      active: true,
      tracedTabs,
      timeline: [],
      startSeq: this.seq,
      screenshots,
      snapshots,
      tempDir,
      assetCounter: 0,
      spilledBytes: 0,
    };
    this.traceSessions.set(key, session);
    return session;
  }

  /** Stop the current trace session for `sessionName`. Data is preserved for querying. */
  traceStop(sessionName?: string): void {
    const session = this.traceSessions.get(toSessionKey(sessionName));
    if (session) {
      session.active = false;
    }
  }

  /** Push a trace entry into the owning session's timeline.
   *  Bounded to MAX_TRACE_TIMELINE_ENTRIES: trims the oldest entries from the
   *  front so the newest tail is retained. */
  tracePush(entry: TraceEntry, sessionName?: string): void {
    const session = this.traceSessions.get(toSessionKey(sessionName));
    if (!session) return;
    const timeline = session.timeline;
    timeline.push(entry);
    if (timeline.length > MAX_TRACE_TIMELINE_ENTRIES) {
      const excess = timeline.length - MAX_TRACE_TIMELINE_ENTRIES;
      timeline.splice(0, Math.max(excess, TRACE_TIMELINE_TRIM_CHUNK));
    }
  }

  /** Check if a target is being traced in its owning session. */
  isTraced(targetId: string): boolean {
    const owner = this.getSessionForTarget(targetId);
    const s = this.traceSessions.get(toSessionKey(owner));
    return !!s?.active && s.tracedTabs.has(targetId);
  }

  /** Get shortId for a tab being traced, for building trace entries. */
  getTabShortId(targetId: string): string | undefined {
    return this.tabs.get(targetId)?.shortId;
  }

  /** Infer which action likely triggered a network request (heuristic) within the owning session. */
  inferTriggerSeq(requestTs: number, sessionName?: string): number | undefined {
    const tl = this.traceSessions.get(toSessionKey(sessionName))?.timeline;
    if (!tl) return undefined;
    for (let i = tl.length - 1; i >= 0; i--) {
      const e = tl[i];
      if (e.type !== 'action') continue;
      if (requestTs - e.ts < 2000) return e.seq;
      break; // action is too old
    }
    return undefined;
  }
}
