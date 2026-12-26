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

import type {
  NetworkRequestInfo,
  ConsoleMessageInfo,
  JSErrorInfo,
  RefInfo,
  TraceEntry,
  TraceAction,
} from "@bb-browser/shared";
import { RingBuffer } from "./ring-buffer.js";
import type { NetworkRoute } from "./network-routes.js";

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
}

/** Detail passed to recordAction when trace is active */
export interface ActionDetail {
  action: string;
  ref?: number;
  selector?: string;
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

export type SeqNetworkRequest = NetworkRequestInfo & { seq: number };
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

  /** Active frame ID for iframe navigation, null = main frame. */
  activeFrameId: string | null = null;

  /** Dialog auto-handler config. */
  dialogHandler: { accept: boolean; promptText?: string } | null = null;

  /**
   * 当前已弹出但未处理的对话框。没有它就只能靠 `Page.javascriptDialogOpening`
   * 事件驱动，而事件在弹窗那一刻就已过去，之后的 `dialog` 命令无从得知。
   */
  pendingDialog: { type: string; message: string } | null = null;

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
    const session = this.manager?.traceSession;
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
        text: detail.text,
        role: detail.role,
        tag: detail.tag,
        value: detail.value,
        key: detail.key,
        direction: detail.direction,
        url: detail.url,
      };
      this.manager.tracePush(entry);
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

  addNetworkRequest(requestId: string, info: Omit<NetworkRequestInfo, "requestId">): void {
    const seq = this.nextSeq();
    const entry: SeqNetworkRequest = { ...info, requestId, seq };
    const evicted = this.networkRequests.push(entry);
    if (evicted) {
      // Only drop the lookup when it still points at this exact entry; a
      // redirect may have reused requestId and mapped a newer hop already.
      if (this.networkByRequestId.get(evicted.requestId) === evicted) {
        this.networkByRequestId.delete(evicted.requestId);
      }
    }
    this.networkByRequestId.set(requestId, entry);
    this.pendingNetwork.set(requestId, info.type);
  }

  updateNetworkResponse(
    requestId: string,
    data: {
      status?: number;
      statusText?: string;
      responseHeaders?: Record<string, string>;
      mimeType?: string;
    },
  ): void {
    const existing = this.networkByRequestId.get(requestId);
    if (!existing) return;
    if (data.status !== undefined) existing.status = data.status;
    if (data.statusText !== undefined) existing.statusText = data.statusText;
    if (data.responseHeaders !== undefined) existing.responseHeaders = data.responseHeaders;
    if (data.mimeType !== undefined) existing.mimeType = data.mimeType;
  }

  updateNetworkFailure(requestId: string, reason: string): void {
    const existing = this.networkByRequestId.get(requestId);
    this.pendingNetwork.delete(requestId);
    if (!existing) return;
    existing.failed = true;
    existing.failureReason = reason;
  }

  /** Mark a request as fully loaded (Network.loadingFinished). */
  finishNetworkRequest(requestId: string): void {
    this.pendingNetwork.delete(requestId);
  }

  /**
   * Drop in-flight bookkeeping when the CDP session that owned those requests
   * is replaced (detach/reattach). Their loadingFinished events can only arrive
   * on the dead session, so keeping them would count them as pending forever.
   */
  clearPendingNetworkRequests(): void {
    this.pendingNetwork.clear();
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

  // --------------- Challenge detection cache ---------------

  /** Advance navigation epoch and drop any cached challenge verdict. */
  invalidateChallengeCache(): void {
    this.navigationEpoch += 1;
    this.challengeCache = null;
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

  /** Active trace session (at most one at a time) */
  traceSession: TraceSession | null = null;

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

  // --------------- Trace session helpers ---------------

  /** Start a new trace session. If a targetId is given, only trace that tab
   *  (plus any tabs it opens). If omitted, trace all current and future tabs. */
  traceStart(targetId?: string): TraceSession {
    const tracedTabs = new Set<string>();
    if (targetId) {
      tracedTabs.add(targetId);
    } else {
      for (const tid of this.tabs.keys()) tracedTabs.add(tid);
    }
    this.traceSession = {
      active: true,
      tracedTabs,
      timeline: [],
      startSeq: this.seq,
    };
    return this.traceSession;
  }

  /** Stop the current trace session. Data is preserved for querying. */
  traceStop(): void {
    if (this.traceSession) {
      this.traceSession.active = false;
    }
  }

  /** Push a trace entry (used by cdp-connection for network/navigation events).
   *  Bounded to MAX_TRACE_TIMELINE_ENTRIES: trims the oldest entries from the
   *  front so the newest tail is retained. */
  tracePush(entry: TraceEntry): void {
    const session = this.traceSession;
    if (!session) return;
    const timeline = session.timeline;
    timeline.push(entry);
    if (timeline.length > MAX_TRACE_TIMELINE_ENTRIES) {
      const excess = timeline.length - MAX_TRACE_TIMELINE_ENTRIES;
      timeline.splice(0, Math.max(excess, TRACE_TIMELINE_TRIM_CHUNK));
    }
  }

  /** Check if a target is being traced. */
  isTraced(targetId: string): boolean {
    const s = this.traceSession;
    return !!s?.active && s.tracedTabs.has(targetId);
  }

  /** Get shortId for a tab being traced, for building trace entries. */
  getTabShortId(targetId: string): string | undefined {
    return this.tabs.get(targetId)?.shortId;
  }

  /** Infer which action likely triggered a network request (heuristic). */
  inferTriggerSeq(requestTs: number): number | undefined {
    const tl = this.traceSession?.timeline;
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
