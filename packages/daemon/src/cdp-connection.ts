/**
 * CdpConnection — manages the browser-level WebSocket to Chrome DevTools
 * Protocol. Handles target discovery, auto-attach, session multiplexing,
 * and routes per-target session events to the TabStateManager.
 *
 * Merged from cli/cdp-client.ts (connection management) and
 * cli/cdp-monitor.ts (persistent connection + event listening).
 */

import { mkdirSync, mkdtempSync, rmSync, unlinkSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import os from "node:os";
import path from "node:path";
import WebSocket from "ws";
import {
  COMMAND_TIMEOUT,
  formatHostForUrl,
  parseUrlScheme,
  redactCdpUrl,
  redactSensitiveText,
  validateSessionName,
  type CdpProtocol,
  type InitScriptInfo,
} from "@bb-browser/shared";
import { TabStateManager, type NamedSession, type TabState } from "./tab-state.js";
import {
  respondToPausedRequest,
  syncFetchInterception,
  toFetchPatterns,
  withRouteLock,
} from "./network-routes.js";
import { applyEmulationState } from "./emulation.js";
import {
  assertRemoteUrlPublic,
  createCachedAddressResolver,
  isSubresourceUrlAllowed,
  type AddressResolver,
} from "./security.js";
import { serializeRemoteObject, type RawRemoteObject } from "./eval-serialize.js";
import { ScreencastRecorder } from "./screencast-recorder.js";
import {
  describeChromeUnavailable,
  type ManagedChromeStatus,
} from "./chrome-supervisor.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

type JsonObject = Record<string, unknown>;

interface PendingCommand {
  socket: WebSocket;
  resolve: (value: unknown) => void;
  reject: (reason?: unknown) => void;
  method: string;
  /** Cancel the timeout timer and drop the registry entry. */
  cleanup: () => void;
}

/** One in-flight session command, bound to the socket that sent it. */
interface PendingSessionCommand {
  socket: WebSocket;
  sessionId: string;
  method: string;
  resolve: (value: unknown) => void;
  reject: (reason?: unknown) => void;
  /** Cancel the timeout timer and drop the registry entry. */
  cleanup: () => void;
}

export interface CdpTargetInfo {
  id: string;
  type: string;
  title: string;
  url: string;
  browserContextId?: string;
}

/** Tracked out-of-process iframe (OOPIF) child session attached under a page tab. */
export interface ChildSessionInfo {
  sessionId: string;
  targetId: string;
  parentTabTargetId: string;
  parentSessionId?: string;
  url: string;
  title: string;
  /** Root frameId owned by this OOPIF session (initially targetId). */
  rootFrameId: string;
  /** All frameIds known to live in this OOPIF session. */
  frameIds: Set<string>;
}

// ---------------------------------------------------------------------------
// CDP helpers
// ---------------------------------------------------------------------------

/**
 * Upper bound on one connection attempt (HTTP discovery + WebSocket handshake).
 *
 * Without it a Chrome that is listening but not yet answering — the usual state
 * right after a restart, while the DevTools handler is still coming up — leaves
 * `doConnect()` pending forever. `connectionPromise` then never settles, so no
 * retry is ever scheduled and the daemon reports "reconnecting" while nothing
 * is retrying: the same dead end this whole change is meant to remove.
 */
const CONNECT_ATTEMPT_TIMEOUT_MS = 5000;

/**
 * Short budget for one CDP domain enable during attach.
 *
 * A JS dialog already open before attach blocks the renderer: `Page.enable`
 * does not get a reply until the dialog is answered via
 * `Page.handleJavaScriptDialog` (#142). The full command budget (COMMAND_TIMEOUT)
 * would hang attach on each blocked domain, so each enable races against this
 * shorter timeout instead. Normal enables reply in milliseconds, so the no-dialog
 * path is unaffected; this only caps the blocked-renderer wait.
 */
const ATTACH_ENABLE_TIMEOUT_MS = 5000;

/**
 * Default upper bound on concurrent tab attachments during `doConnect()`.
 *
 * Keeps multi-tab startup and reconnect sub-linear without flooding Chrome's
 * browser WebSocket with unbounded parallel attach + domain-enable bursts.
 */
export const DEFAULT_ATTACH_CONCURRENCY = 6;

function fetchJson(
  url: string,
  timeoutMs: number = CONNECT_ATTEMPT_TIMEOUT_MS,
  headers?: Record<string, string>,
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const parsedUrl = new URL(url);
    const requestFn = parsedUrl.protocol === "https:" ? httpsRequest : httpRequest;
    const safeUrl = redactCdpUrl(url);
    // `agent: false` keeps this one-shot discovery request off the shared
    // keep-alive pool: a Chrome that was just closed and relaunched on the
    // same port would otherwise let a pooled socket from the dead process be
    // reused and fail the new attempt with ECONNRESET.
    const req = requestFn(
      url,
      {
        method: "GET",
        agent: false,
        ...(headers && Object.keys(headers).length > 0 ? { headers } : {}),
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
        res.on("end", () => {
          const raw = Buffer.concat(chunks).toString("utf8");
          if ((res.statusCode ?? 500) >= 400) {
            reject(new Error(`HTTP ${res.statusCode ?? 500}: ${redactSensitiveText(raw)}`));
            return;
          }
          try {
            resolve(JSON.parse(raw));
          } catch (error) {
            reject(error);
          }
        });
      },
    );
    // Server accepted the connection but never finished responding.
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`Timed out after ${timeoutMs}ms talking to ${safeUrl}`));
    });
    req.on("error", reject);
    req.end();
  });
}

function connectWebSocket(
  url: string,
  timeoutMs: number = CONNECT_ATTEMPT_TIMEOUT_MS,
  headers?: Record<string, string>,
): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, {
      handshakeTimeout: timeoutMs,
      ...(headers && Object.keys(headers).length > 0 ? { headers } : {}),
    });
    ws.once("open", () => resolve(ws));
    ws.once("error", reject);
  });
}

function normalizeHeaders(headers: unknown): Record<string, string> | undefined {
  if (!headers || typeof headers !== "object") return undefined;
  return Object.fromEntries(
    Object.entries(headers as Record<string, unknown>).map(([key, value]) => [key, String(value)]),
  );
}

/**
 * 记录刚弹出的对话框。无论是否已 arm 都要记：`Page.javascriptDialogOpening`
 * 事件一闪而过，之后才执行的 `dialog` 命令只能靠这份快照知道页面被什么卡住。
 */
function recordDialogOpening(tab: TabState, params: JsonObject, sessionId?: string): void {
  tab.pendingDialog = {
    type: String(params.type ?? "alert"),
    message: String(params.message ?? ""),
    ...(sessionId ? { sessionId } : {}),
  };
}

// ---------------------------------------------------------------------------
// CdpConnection
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Reconnect policy
// ---------------------------------------------------------------------------

/**
 * Backoff for re-attaching to a lost CDP socket. Capped at 5s: a Chrome restart
 * takes a few seconds, and every queued command is bounded by COMMAND_TIMEOUT
 * anyway, so there is no point in backing off for minutes.
 */
export const CDP_RECONNECT_DELAYS_MS: readonly number[] = [250, 500, 1000, 2000, 5000];

/**
 * How long a command waits for an in-flight reconnect before the daemon answers
 * 503. Long enough that a normal Chrome restart is invisible to the caller,
 * short enough that the caller gets an answer it can act on instead of timing
 * out on the same 30s budget as the daemon.
 */
export const RECONNECT_REQUEST_GRACE_MS = 3000;

/** Delay before reconnect attempt `attempt` (1-based). The last entry repeats. */
export function nextReconnectDelay(
  attempt: number,
  delays: readonly number[] = CDP_RECONNECT_DELAYS_MS,
): number {
  if (delays.length === 0) return 0;
  const index = Math.min(Math.max(attempt, 1), delays.length) - 1;
  return delays[index];
}

export interface CdpUnavailableDescription {
  context: string;
  hint: string;
  connectionState: "never-connected" | "lost";
  chromeState: string | null;
  launchCommand: string | null;
}

export interface InitScriptInput {
  /** Resolved local file path (or synthetic path/label in tests). */
  path: string;
  /** Optional display label (defaults to `path`). */
  label?: string;
  /** JavaScript source evaluated before page scripts on every new document. */
  source: string;
  /** Whether registered at daemon startup or added at runtime. */
  origin?: "startup" | "runtime";
}

interface RegisteredInitScript {
  id: string;
  path: string;
  label: string;
  source: string;
  origin: "startup" | "runtime";
}

export interface CdpConnectionOptions {
  /** Reconnect automatically after an unexpected socket close. Default true. */
  autoReconnect?: boolean;
  /** Automatically accept unarmed alert and beforeunload dialogs. Default true. */
  autoDialog?: boolean;
  /** Backoff schedule; injectable so tests do not sleep for 5s. */
  reconnectDelaysMs?: readonly number[];
  /**
   * Bound on one transport step (HTTP discovery, WebSocket handshake) in ms.
   * The whole attempt gets 3x this. Injectable so a test can watch a hung
   * handshake fail without waiting five real seconds.
   */
  connectAttemptTimeoutMs?: number;
  /**
   * Reply budget for one flat-session command. Defaults to COMMAND_TIMEOUT;
   * injectable so tests can exercise the timeout without waiting 30s.
   */
  commandTimeoutMs?: number;
  /**
   * Short budget for one domain enable during attach (see
   * `ATTACH_ENABLE_TIMEOUT_MS`). Injectable so tests can exercise the
   * blocked-renderer timeout without waiting seconds.
   */
  attachEnableTimeoutMs?: number;
  /**
   * Maximum number of page targets attached concurrently during `doConnect()`.
   * Defaults to `DEFAULT_ATTACH_CONCURRENCY` (6).
   */
  attachConcurrency?: number;
  /** Current managed-Chrome lifecycle state, used for actionable 503 hints. */
  chromeStatus?: () => ManagedChromeStatus | null;
  /** Called after a successful connect/reconnect. */
  onConnectionSuccess?: () => void;
  /** Called after a failed connect attempt; `everConnected` is pre-failure state. */
  onConnectionFailure?: (error: unknown, everConnected: boolean) => void;
  /** Optional domain allowlist enforced on sub-resource requests via CDP Fetch. */
  allowedDomains?: readonly string[];
  /** Block private/loopback/link-local requests via CDP Fetch (default for --hub mode). */
  blockPrivateNetwork?: boolean;
  /** Optional DNS resolver override for private-network Fetch checks (injectable for tests). */
  resolveAddresses?: AddressResolver;
  /** HTTP discovery protocol (`"http"` or `"https"`). Defaults to `"http"`. */
  protocol?: CdpProtocol;
  /** Custom HTTP/WebSocket headers forwarded on `/json/version` discovery and WS upgrade. */
  headers?: Record<string, string>;
  /** Optional proxy credentials answered over CDP `Fetch.authRequired` (HTTP/HTTPS proxies). */
  proxyAuth?: { username: string; password: string };
  /** Ordered pre-navigation init scripts registered at daemon startup. */
  initScripts?: ReadonlyArray<InitScriptInput>;
}

export class CdpConnection {
  private socket: WebSocket | null = null;
  private pending = new Map<number, PendingCommand>();
  /** id -> session command, so a dead socket can settle all of them at once. */
  private sessionPending = new Map<number, PendingSessionCommand>();
  private nextId = 1;

  /** targetId -> sessionId (flat-mode, top-level page targets only) */
  private sessions = new Map<string, string>();
  /** sessionId -> targetId (top-level page targets only) */
  private attachedTargets = new Map<string, string>();
  /** childSessionId -> ChildSessionInfo (attached OOPIF iframe targets) */
  private childSessions = new Map<string, ChildSessionInfo>();
  /** childTargetId -> childSessionId */
  private childSessionByTarget = new Map<string, string>();
  /** childSessionId -> in-flight bounded domain enable promise */
  private childSessionEnabling = new Map<string, Promise<void>>();
  /**
   * targetId -> in-flight attach+enable. `sessions` is populated as soon as the
   * attach response (or Target.attachedToTarget event) arrives, before the
   * domains are enabled; concurrent callers must await this promise instead of
   * treating an existing session as ready (#150).
   */
  private attaching = new Map<string, Promise<string>>();
  /**
   * sessionId -> frameId -> default execution context id (from
   * `Runtime.executionContextCreated`). Keyed by sessionId so a child OOPIF
   * session's `Runtime.executionContextsCleared` never wipes parent or sibling
   * frame contexts.
   */
  private sessionFrameContexts = new Map<string, Map<string, number>>();
  /**
   * Ordered registry of user-managed pre-navigation init scripts (startup and
   * runtime). Kept strictly separate from `HUMAN_CAPTURE_SCRIPT` so
   * `clearInitScripts()` never removes internal `__bb_trace` instrumentation.
   */
  private initScripts: RegisteredInitScript[] = [];
  private nextInitScriptSeq = 1;
  /**
   * sessionId -> (scriptId -> CDP Page.ScriptIdentifier).
   * Cleaned up whenever a session detaches, target is destroyed, or socket
   * reconnects so stale identifiers never leak or break removal.
   */
  private sessionInitScriptIdentifiers = new Map<string, Map<string, string>>();

  /**
   * targetId -> frameId -> default execution context id view for top-level
   * page sessions (preserves compatibility with internal diagnostics/tests).
   */
  private get frameExecutionContexts(): Map<string, Map<string, number>> {
    const view = new Map<string, Map<string, number>>();
    for (const [targetId, sessionId] of this.sessions) {
      const byFrame = this.sessionFrameContexts.get(sessionId);
      if (byFrame) view.set(targetId, byFrame);
    }
    return view;
  }

  // Mutable only via `updateEndpoint` for the delayed two-phase boot (#295);
  // the constructor is the normal assignment site.
  host: string;
  port: number;
  protocol: CdpProtocol;
  browserWebSocketUrl: string | undefined;
  private readonly headers?: Record<string, string>;
  readonly tabManager: TabStateManager;
  readonly autoDialog: boolean;
  readonly allowedDomains: readonly string[];
  readonly blockPrivateNetwork: boolean;
  private readonly cachedResolveAddresses: AddressResolver;

  /** In-flight named session context creations (coalesces concurrent calls). */
  private creatingSessions = new Map<string, Promise<NamedSession>>();

  /** Monotonic counter incremented on every socket teardown to invalidate in-flight session creation. */
  private socketGeneration = 0;

  /** Current (most recently selected) target ID. */
  currentTargetId: string | undefined;

  /** Daemon-managed staging directory for browser-triggered downloads (outside BB_BROWSER_HOME). */
  private downloadStagingDir: string | null = null;

  /** Screencast video recorder instance bound to this CDP connection. */
  readonly recorder = new ScreencastRecorder();

  private connectionPromise: Promise<void> | null = null;
  private _connected = false;
  private _browserFetchEnabled = false;
  private readonly proxyAuth: { username: string; password: string } | null;
  private readonly proxyAuthAttempted = new Set<string>();

  /** Last connection error (for diagnostics in 503 responses). */
  lastError: string | null = null;

  private readonly autoReconnect: boolean;
  private readonly reconnectDelays: readonly number[];
  private readonly chromeStatus?: () => ManagedChromeStatus | null;
  private readonly onConnectionSuccess?: () => void;
  private readonly onConnectionFailure?: (error: unknown, everConnected: boolean) => void;

  /** Explicit `disconnect()`: do not reconnect. */
  private stopped = false;
  /** Pending reconnect timer, null when no retry is scheduled. */
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  /** Consecutive failed reconnect attempts since the last good connection. */
  private attemptsSinceConnect = 0;
  /**
   * Whether a connection ever succeeded.
   *
   * Requests that arrive *before* the first success fail fast (the same 503 as
   * always: Chrome is simply not there). Requests that arrive after a working
   * connection was lost **wait** for the reconnect — that is #180.
   */
  private hasEverConnected = false;

  /** Resolvers for commands queued before CDP is ready. */
  private readyWaiters: Array<{ resolve: () => void; reject: (err: Error) => void }> = [];

  /** Bumped per attempt; a stale attempt must not touch connection state. */
  private attemptSeq = 0;

  /** Bound on one transport step; see CONNECT_ATTEMPT_TIMEOUT_MS. */
  private readonly connectAttemptTimeoutMs: number;
  /** Reply budget for one flat-session command. */
  private readonly commandTimeoutMs: number;
  /** Short budget for one domain enable during attach. */
  private readonly attachEnableTimeoutMs: number;
  /** Bounded worker-pool size for initial tab attachments in doConnect(). */
  private readonly attachConcurrency: number;

  constructor(
    host: string,
    port: number,
    tabManager: TabStateManager,
    browserWebSocketUrl?: string,
    options: CdpConnectionOptions = {},
  ) {
    this.host = host;
    this.port = port;
    this.protocol =
      options.protocol ??
      (browserWebSocketUrl?.startsWith("wss://") ? "https" : "http");
    this.browserWebSocketUrl = browserWebSocketUrl;
    this.headers =
      options.headers && Object.keys(options.headers).length > 0
        ? { ...options.headers }
        : undefined;
    this.tabManager = tabManager;
    this.autoDialog = options.autoDialog ?? true;
    this.allowedDomains = options.allowedDomains ?? [];
    this.proxyAuth = options.proxyAuth ? { ...options.proxyAuth } : null;
    this.blockPrivateNetwork = options.blockPrivateNetwork ?? false;
    this.cachedResolveAddresses = createCachedAddressResolver(options.resolveAddresses);
    this.autoReconnect = options.autoReconnect ?? true;
    this.reconnectDelays = options.reconnectDelaysMs ?? CDP_RECONNECT_DELAYS_MS;
    this.connectAttemptTimeoutMs = options.connectAttemptTimeoutMs ?? CONNECT_ATTEMPT_TIMEOUT_MS;
    this.commandTimeoutMs = options.commandTimeoutMs ?? COMMAND_TIMEOUT;
    this.attachEnableTimeoutMs = options.attachEnableTimeoutMs ?? ATTACH_ENABLE_TIMEOUT_MS;
    this.attachConcurrency =
      options.attachConcurrency !== undefined && Number.isFinite(options.attachConcurrency)
        ? Math.max(1, Math.floor(options.attachConcurrency))
        : DEFAULT_ATTACH_CONCURRENCY;
    this.chromeStatus = options.chromeStatus;
    this.onConnectionSuccess = options.onConnectionSuccess;
    this.onConnectionFailure = options.onConnectionFailure;
    if (options.initScripts) {
      for (const script of options.initScripts) {
        this.registerInitScriptEntry({
          path: script.path,
          label: script.label ?? script.path,
          source: script.source,
          origin: script.origin ?? "startup",
        });
      }
    }
  }

  get connected(): boolean {
    return this._connected && this.socket !== null && this.socket.readyState === WebSocket.OPEN;
  }

  /** Whether browser-level `Fetch.enable` is active for `--allowed-domains`. */
  get browserFetchEnabled(): boolean {
    return this._browserFetchEnabled;
  }

  /** A reconnect is scheduled or in flight. */
  get reconnecting(): boolean {
    return this.reconnectTimer !== null || this.connectionPromise !== null;
  }

  /**
   * True once a connection has been established at least once.
   *
   * Separates the two situations that both look like "not connected and
   * something is in flight": boot (the first `connect()` is still running, the
   * caller may legitimately wait the whole command budget) and a reconnect
   * after a live connection (give it a short grace window, then answer 503).
   * Without this distinction a request during boot gets the reconnect grace and
   * a 503 that claims a Chrome restart was detected — when none ever happened.
   */
  get everConnected(): boolean {
    return this.hasEverConnected;
  }

  /**
   * Replace the target endpoint after delayed managed-Chrome provisioning
   * resolves the real CDP port (#295). Only valid before the first successful
   * `connect()`; the initial attempt uses the placeholder port and is not
   * connected yet when this runs.
   */
  updateEndpoint(
    host: string,
    port: number,
    browserWebSocketUrl?: string,
    protocol?: CdpProtocol,
  ): void {
    this.host = host;
    this.port = port;
    if (browserWebSocketUrl !== undefined) {
      this.browserWebSocketUrl = browserWebSocketUrl;
    }
    if (protocol !== undefined) {
      this.protocol = protocol;
    }
  }

  /**
   * Why a command cannot run right now, in words the caller can act on.
   *
   * Lives here because only the connection knows whether this is a restart
   * (a live connection was lost and retries are running) or a Chrome that never
   * answered. Telling someone "a Chrome restart was detected" when the daemon
   * has not reached a browser even once sends them looking for the wrong thing.
   */
  describeUnavailable(): CdpUnavailableDescription {
    const context = `${this.host}:${this.port}${this.lastError ? `, reason: ${this.lastError}` : ""}`;
    const chrome = this.chromeStatus?.() ?? null;
    const copy = describeChromeUnavailable({
      everConnected: this.hasEverConnected,
      reconnecting: this.reconnecting,
      reconnectAttempts: this.attemptsSinceConnect,
      chrome,
      host: this.host,
      port: this.port,
      lastError: this.lastError,
    });
    return {
      context,
      hint: copy.hint,
      connectionState: copy.connectionState,
      chromeState: copy.chromeState,
      launchCommand: copy.launchCommand,
    };
  }

  /** Failed reconnect attempts since the last good connection. */
  get reconnectAttempts(): number {
    return this.attemptsSinceConnect;
  }

  /**
   * Requests waiting for CDP. Exposed for diagnostics and tests: a request that
   * gives up on its budget must not leave an entry here for the next connect to
   * resolve.
   */
  get waitingRequests(): number {
    return this.readyWaiters.length;
  }

  /**
   * CDP commands sent but not yet answered. Diagnostics only: an abandoned
   * connect attempt must leave none of them behind.
   */
  get inFlightCommands(): number {
    return this.pending.size;
  }

  /**
   * Session commands whose response has not arrived. Diagnostics only; must be
   * zero after a response, a timeout, a socket close, or an explicit disconnect.
   */
  get inFlightSessionCommands(): number {
    return this.sessionPending.size;
  }

  /**
   * Target sessions and attached targets held by this connection. Diagnostics
   * only: they belong to the socket that created them and must not survive it,
   * or the next connection inherits stale bookkeeping.
   */
  get sessionCount(): number {
    return this.sessions.size;
  }

  get attachedTargetCount(): number {
    return this.attachedTargets.size;
  }

  /** Attached OOPIF child sessions held by this connection. Diagnostics/tests only. */
  get childSessionCount(): number {
    return this.childSessions.size;
  }

  // ---------------------------------------------------------------------------
  // Connection lifecycle
  // ---------------------------------------------------------------------------

  /**
   * Connect to Chrome's browser-level WebSocket endpoint.
   * Idempotent — returns immediately if already connected.
   */
  async connect(): Promise<void> {
    if (this._connected) return;
    if (this.connectionPromise) return this.connectionPromise;

    this.stopped = false;
    this.clearReconnect();
    this.connectionPromise = this.attemptConnect();
    try {
      await this.connectionPromise;
      this.lastError = null;
      this.hasEverConnected = true;
      this.attemptsSinceConnect = 0;
      this.onConnectionSuccess?.();
    } catch (err) {
      this.lastError = redactSensitiveText(err instanceof Error ? err.message : String(err));
      try {
        this.onConnectionFailure?.(err, this.hasEverConnected);
      } catch {
        // Diagnostics must not change the CDP reconnect state machine.
      }
      // Waiters survive a reconnect so a command issued during a Chrome restart
      // is not thrown away. At boot there is nothing to survive: nobody has ever
      // seen a working connection, so the request is answered with the real
      // error now while the retries keep going in the background.
      if (this.hasEverConnected) {
        if (!this.shouldReconnect()) this.rejectWaiters(this.lastError);
      } else {
        this.rejectWaiters(this.lastError);
      }
      if (this.shouldReconnect()) {
        // A command waiter is actively waiting for this reconnect to recover.
        // Do not make it burn its short grace window on the ordinary backoff.
        this.scheduleReconnect(this.readyWaiters.length > 0 ? 0 : undefined);
      }
      throw err;
    } finally {
      this.connectionPromise = null;
    }
  }

  private shouldReconnect(): boolean {
    return this.autoReconnect && !this.stopped;
  }

  /**
   * Drop the current socket and everything scoped to it.
   *
   * Shared by the close handler and a failed/timed-out attempt: both have to
   * leave the same state behind. Nulling `this.socket` first is deliberate — the
   * close handler's identity guard then ignores the close event this produces,
   * so the work happens exactly once.
   */
  private teardownSocket(): void {
    const socket = this.socket;
    this.socket = null;
    this._connected = false;
    this._browserFetchEnabled = false;
    this.proxyAuthAttempted?.clear();
    this.socketGeneration += 1;

    this.rejectBrowserCommands(socket ?? undefined);

    // A session command promised a reply from *this* socket. Once it is gone
    // no reply can arrive, so settle those promises now instead of leaving the
    // caller (and its message listener) waiting forever.
    this.rejectSessionCommands(socket ?? undefined);

    // Sessions died with the socket, and target ids change when Chrome comes
    // back; drop the maps instead of letting them leak into the next
    // connection's bookkeeping.
    this.sessions.clear();
    this.attachedTargets.clear();
    this.childSessions.clear();
    this.childSessionByTarget.clear();
    this.childSessionEnabling.clear();
    this.attaching.clear();
    this.sessionFrameContexts.clear();
    this.sessionInitScriptIdentifiers?.clear();
    this.creatingSessions.clear();
    this.tabManager.clearNamedSessions();
    this.currentTargetId = undefined;

    // Fail any in-flight download waiters immediately instead of hanging.
    this.tabManager.failAllDownloadWaiters("Chrome disconnected during download");
    void this.recorder.shutdown();

    try {
      socket?.close();
    } catch {}
  }

  /** Lazily create and return the staging directory for CDP browser downloads. */
  ensureDownloadStagingDir(): string {
    if (!this.downloadStagingDir) {
      this.downloadStagingDir = mkdtempSync(path.join(os.tmpdir(), "bb-browser-downloads-"));
    }
    return this.downloadStagingDir;
  }

  /** Return a dedicated download staging subdirectory for a named session (or root dir for default). */
  ensureSessionDownloadStagingDir(sessionName?: string): string {
    const root = this.ensureDownloadStagingDir();
    if (!sessionName) return root;
    const validName = validateSessionName(sessionName);
    const sessionDir = path.join(root, "sessions", validName);
    mkdirSync(sessionDir, { recursive: true });
    return sessionDir;
  }

  /** Remove a named session's download staging subdirectory. */
  cleanupSessionDownloadStagingDir(sessionName: string): void {
    if (!this.downloadStagingDir) return;
    const validName = validateSessionName(sessionName);
    const sessionDir = path.join(this.downloadStagingDir, "sessions", validName);
    try {
      rmSync(sessionDir, { recursive: true, force: true });
    } catch {
      // best effort cleanup
    }
  }

  /** Remove the staging directory and any leftover temporary downloads. */
  cleanupDownloadStagingDir(): void {
    const dir = this.downloadStagingDir;
    this.downloadStagingDir = null;
    if (!dir) return;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // best effort cleanup
    }
  }

  /**
   * Settle every pending command in `registry` sent on `socket` (all of them
   * when no socket is given). Each entry's cleanup cancels its timer and drops
   * its registry entry, so a dead socket never accumulates waiters across
   * reconnects.
   */
  private rejectPendingCommands<T extends PendingCommand>(
    registry: Map<number, T>,
    socket?: WebSocket,
  ): void {
    const entries = [...registry.values()].filter(
      (entry) => !socket || entry.socket === socket,
    );
    const error = new Error("CDP connection closed");
    for (const entry of entries) {
      entry.cleanup();
      entry.reject(error);
    }
  }

  private rejectBrowserCommands(socket?: WebSocket): void {
    this.rejectPendingCommands(this.pending, socket);
  }

  private rejectSessionCommands(socket?: WebSocket): void {
    this.rejectPendingCommands(this.sessionPending, socket);
  }

  /**
   * Settle only the commands sent on one flat CDP session (a closed tab or a
   * session replaced during cross-origin navigation). Chrome drops those
   * replies silently, so without this they hang until COMMAND_TIMEOUT.
   */
  private rejectSessionCommandsForSession(sessionId: string, message: string): void {
    const entries = [...this.sessionPending.values()].filter(
      (entry) => entry.sessionId === sessionId,
    );
    if (entries.length === 0) return;
    for (const entry of entries) {
      entry.cleanup();
      entry.reject(new Error(`${entry.method}: ${message}`));
    }
  }

  /**
   * One connect attempt, bounded end to end.
   *
   * The individual transport steps have their own timeouts, but the discovery
   * commands that follow the handshake do not — a Chrome that accepts the
   * WebSocket and then stops answering would leave the attempt pending forever.
   * `connectionPromise` would never settle, no retry would ever be scheduled,
   * and the daemon would keep reporting "reconnecting" while nothing retries.
   *
   * A timed-out attempt is *abandoned*, not cancelled: `Promise.race` cannot stop
   * doConnect(). Bumping the attempt id makes every later step of that attempt
   * notice it is stale and bail out, instead of resurrecting a connection nobody
   * is waiting for and leaking its pending commands.
   */
  private async attemptConnect(): Promise<void> {
    const attemptId = ++this.attemptSeq;
    const budget = this.connectAttemptTimeoutMs * 3;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // The loser of the race is abandoned, and is *expected* to fail once it
    // notices: without this handler that rejection has no owner and node reports
    // it as unhandled.
    const attempt = this.doConnect(attemptId);
    attempt.catch(() => {});
    try {
      await Promise.race([
        attempt,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            // Abandon first, then drop what this attempt was holding. No other
            // attempt can exist yet — this timer belongs to this one — so the
            // socket and its pending commands are unambiguously ours.
            this.attemptSeq += 1;
            this.teardownSocket();
            reject(new Error(`CDP connect attempt timed out after ${budget}ms`));
          }, budget);
        }),
      ]);
    } catch (error) {
      // DoConnect() cleans up what it created and the budget timer cleans up its
      // own attempt, so this is a backstop for a throw that slipped past both.
      // `teardownSocket()` is idempotent, so a second call costs nothing; the
      // attempt-identity check is what keeps it away from a newer connection.
      if (attemptId === this.attemptSeq) this.teardownSocket();
      throw error;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /** Guard for an in-flight attempt that may have been abandoned. */
  private assertAttemptActive(attemptId: number): void {
    if (attemptId !== this.attemptSeq) {
      throw new Error("CDP connect attempt was abandoned");
    }
  }

  private clearReconnect(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private rejectWaiters(message: string): void {
    const error = new Error(message);
    for (const waiter of this.readyWaiters) {
      waiter.reject(error);
    }
    this.readyWaiters = [];
  }

  /**
   * Queue one reconnect attempt. Never more than one timer is pending, and the
   * timer is unref'd so a daemon that is shutting down is not kept alive by a
   * pending retry.
   */
  private scheduleReconnect(delayOverrideMs?: number): void {
    if (!this.shouldReconnect() || this.reconnectTimer !== null || this._connected) return;

    this.attemptsSinceConnect += 1;
    const delay =
      delayOverrideMs ?? nextReconnectDelay(this.attemptsSinceConnect, this.reconnectDelays);
    // Log the first few attempts individually, then once every six (~30s at the
    // 5s cap): a daemon waiting for a Chrome that never comes should not fill
    // the log with one line every five seconds.
    if (this.attemptsSinceConnect <= 3 || this.attemptsSinceConnect % 6 === 0) {
      console.error(
        `[CDP] reconnecting in ${delay}ms (attempt ${this.attemptsSinceConnect})`,
      );
    }

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      // connect() schedules the next attempt itself when this one fails.
      this.connect().catch(() => {});
    }, delay);
    this.reconnectTimer.unref?.();
  }

  private async doConnect(attemptId: number): Promise<void> {
    let wsUrl = this.browserWebSocketUrl;
    if (!wsUrl) {
      const versionData = (await fetchJson(
        `${this.protocol}://${formatHostForUrl(this.host)}:${this.port}/json/version`,
        this.connectAttemptTimeoutMs,
        this.headers,
      )) as JsonObject;
      wsUrl = versionData.webSocketDebuggerUrl as string | undefined;
    }
    if (typeof wsUrl !== "string" || !wsUrl) {
      throw new Error("CDP endpoint missing webSocketDebuggerUrl");
    }

    const ws = await connectWebSocket(wsUrl, this.connectAttemptTimeoutMs, this.headers);
    this.assertAttemptActive(attemptId);
    this.socket = ws;
    this._connected = true;
    this.setupListeners(ws);
    try {
      // Configure browser-level download capture into a daemon-managed staging dir
      // outside BB_BROWSER_HOME on connect and every reconnect. Swallowed if an
      // older or mock CDP endpoint does not implement Browser.setDownloadBehavior.
      const stagingDir = this.ensureDownloadStagingDir();
      await this.browserCommand("Browser.setDownloadBehavior", {
        behavior: "allowAndName",
        downloadPath: stagingDir,
        eventsEnabled: true,
      }).catch(() => {});
      this.assertAttemptActive(attemptId);

      // Enable browser-level Fetch interception whenever --allowed-domains or
      // proxy credentials are configured so every tab, initial navigation,
      // redirect, sub-resource, and out-of-process iframe obeys the allowlist
      // and answers proxy auth challenges over CDP. When neither is configured,
      // skip Fetch.enable for zero overhead.
      const needAllowedDomainsFetch = this.allowedDomains.length > 0;
      const needProxyAuthFetch = this.proxyAuth !== null;
      if (needAllowedDomainsFetch || needProxyAuthFetch) {
        await this.browserCommand("Fetch.enable", {
          patterns: [{ urlPattern: "*", requestStage: "Request" }],
          ...(needProxyAuthFetch ? { handleAuthRequests: true } : {}),
        });
        this.assertAttemptActive(attemptId);
        this._browserFetchEnabled = true;
      } else {
        this._browserFetchEnabled = false;
      }

      // Discover + auto-attach existing page targets
      await this.browserCommand("Target.setDiscoverTargets", { discover: true });
      this.assertAttemptActive(attemptId);
      const result = await this.browserCommand<{
        targetInfos: Array<{ targetId: string; type: string; title: string; url: string }>;
      }>("Target.getTargets");
      this.assertAttemptActive(attemptId);

      const pages = (result.targetInfos || []).filter((t) => t.type === "page");
      if (pages.length > 0) {
        let nextIndex = 0;
        const workerCount = Math.min(this.attachConcurrency, pages.length);
        const worker = async (): Promise<void> => {
          while (true) {
            // Check before claiming the next tab so an abandoned attempt stops
            // scheduling remaining tabs promptly instead of mutating state for
            // a newer connection.
            this.assertAttemptActive(attemptId);
            const index = nextIndex++;
            if (index >= pages.length) return;
            await this.attachAndEnable(pages[index].targetId).catch(() => {});
          }
        };
        await Promise.allSettled(Array.from({ length: workerCount }, () => worker()));
        this.assertAttemptActive(attemptId);
      }

      // Reconcile tab state with what Chrome actually has. After a restart every
      // target id changes, so entries from the previous connection would surface
      // as ghost tabs in `tab list`.
      const liveIds = new Set(pages.map((page) => page.targetId));
      for (const tab of this.tabManager.allTabs()) {
        if (!liveIds.has(tab.targetId)) this.tabManager.removeTab(tab.targetId);
      }

      // Reconcile named sessions so no cached session can reference a disposed
      // browserContextId after a reconnect.
      if (this.tabManager.allSessions().length > 0) {
        const contextsRes = await this.browserCommand<{ browserContextIds?: string[] }>(
          "Target.getBrowserContexts",
        ).catch(() => null);
        this.assertAttemptActive(attemptId);
        if (contextsRes && Array.isArray(contextsRes.browserContextIds)) {
          const liveContexts = new Set(contextsRes.browserContextIds);
          for (const s of this.tabManager.allSessions()) {
            if (!liveContexts.has(s.browserContextId)) {
              this.tabManager.removeSession(s.name);
            }
          }
        } else {
          this.tabManager.clearNamedSessions();
        }
      }

      // Notify any waiters that CDP is ready
      for (const waiter of this.readyWaiters) {
        waiter.resolve();
      }
      this.readyWaiters = [];
    } catch (error) {
      // This attempt created the socket, so this attempt closes it. When it no
      // longer owns `this.socket`, a newer attempt is connected: closing the
      // stale socket is still ours to do, tearing down the maps is not.
      if (this.socket === ws) {
        this.teardownSocket();
      } else {
        // Stale attempt: teardownSocket() must not touch the newer connection,
        // but session waiters bound to this dead socket still need settling.
        this.rejectSessionCommands(ws);
        try {
          ws.close();
        } catch {}
      }
      throw error;
    }
  }

  /**
   * Wait until CDP is ready.
   *
   * Two distinct situations share this gate:
   *  - nothing connected yet (boot): reject on a known error, the caller turns
   *    that into the "Chrome not connected" 503;
   *  - a working connection was lost and a reconnect is in flight: wait, so a
   *    command issued during a Chrome restart survives it (bounded by
   *    COMMAND_TIMEOUT at the HTTP layer).
   */
  waitUntilReady(): Promise<void> {
    if (this._connected) return Promise.resolve();
    const waitingForReconnect = this.hasEverConnected && this.reconnecting;
    if (this.lastError && !waitingForReconnect) {
      return Promise.reject(new Error(this.lastError));
    }
    return this.enqueueWaiter().promise;
  }

  /**
   * Register a ready waiter.
   *
   * `cancel` removes the entry again, so a request that gave up on its budget
   * does not leave one behind for the next successful connect to resolve.
   */
  private enqueueWaiter(): { promise: Promise<void>; cancel: () => void } {
    const entry: { resolve: () => void; reject: (err: Error) => void } = {
      resolve: () => {},
      reject: () => {},
    };
    const promise = new Promise<void>((resolve, reject) => {
      entry.resolve = resolve;
      entry.reject = reject;
      this.readyWaiters.push(entry);
    });
    return {
      promise,
      cancel: () => {
        const at = this.readyWaiters.indexOf(entry);
        if (at >= 0) this.readyWaiters.splice(at, 1);
      },
    };
  }

  /**
   * Wait until a command may run, without holding the request hostage to a
   * reconnect loop.
   *
   * At boot a caller may legitimately wait the whole command budget: Chrome is
   * being spawned and usually shows up in a second or two. After a connection
   * has been established and then lost it is different — Chrome may stay gone
   * for minutes, and `waitUntilReady()` would park every command for the full
   * COMMAND_TIMEOUT. The CLI uses the same budget, so it aborts at the same
   * instant the daemon gives up and the caller never sees the "still
   * reconnecting" hint. Give an in-flight reconnect a short grace window so a
   * fast restart still transparently serves the command, then fail so the
   * daemon can answer 503 with something actionable.
   */
  async waitForCommandWindow(graceSecondsMs: number = RECONNECT_REQUEST_GRACE_MS): Promise<void> {
    if (this._connected) return;

    // `reconnecting` is also true while the very first connect() is still in
    // flight, because that is a pending connectionPromise too. Only a
    // reconnect after a live connection gets the short grace window.
    const reconnectAfterLive = this.hasEverConnected && this.reconnecting;
    if (this.lastError && !reconnectAfterLive) {
      // Nothing is coming: the boot attempt already failed. Fail now instead of
      // parking the request for the budget.
      throw new Error(this.lastError);
    }
    if (reconnectAfterLive) {
      // A command arriving now is a strong hint that the browser just came
      // back (for example the CLI launched a new window after the previous one
      // was closed). Wake the reconnect loop immediately instead of letting
      // this request burn its short grace window waiting for a reconnect timer
      // that may be seconds away. connect() dedupes an in-flight attempt and
      // clears any pending timer before trying.
      void this.connect().catch(() => {});
    }

    const waiter = this.enqueueWaiter();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        waiter.promise,
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error("CDP connection timeout")),
            reconnectAfterLive ? graceSecondsMs : COMMAND_TIMEOUT,
          );
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
      waiter.cancel();
    }
  }

  /** Gracefully close the CDP connection. Stops auto-reconnect. */
  disconnect(): void {
    this.stopped = true;
    this.clearReconnect();
    // One teardown path for explicit and unexpected disconnects: socket,
    // pending commands, session listeners and the target->session maps all
    // belong to that socket. Reusing teardownSocket() also keeps #25's close
    // identity guard intact — the close it causes is ignored there.
    this.teardownSocket();
    this.cleanupDownloadStagingDir();
    this.tabManager.cleanupTraceTempDir();

    // Reject any waiters
    for (const waiter of this.readyWaiters) {
      waiter.reject(new Error("CDP connection closed before ready"));
    }
    this.readyWaiters = [];
  }

  // ---------------------------------------------------------------------------
  // WebSocket message handling
  // ---------------------------------------------------------------------------

  private setupListeners(ws: WebSocket): void {
    // The only `message` listener on the socket: parses each frame once and
    // routes it to a browser-level waiter, a flat-session waiter, or an event
    // handler. Per-command listeners on the shared socket hit Node's
    // MaxListenersExceededWarning and re-parsed every frame per command (#155).
    ws.on("message", (raw) => {
      let message: JsonObject;
      try {
        message = JSON.parse(raw.toString()) as JsonObject;
      } catch {
        return;
      }
      if (!message || typeof message !== "object") return;

      // Response to a browser-level or session-level command
      if (typeof message.id === "number") {
        this.handleCommandResponse(ws, message);
        return;
      }

      // Flat-mode attach
      if (message.method === "Target.attachedToTarget") {
        const params = message.params as JsonObject;
        const sessionId = params.sessionId;
        const targetInfo = params.targetInfo as JsonObject;
        if (typeof sessionId === "string" && typeof targetInfo?.targetId === "string") {
          const targetId = targetInfo.targetId;
          const targetType = typeof targetInfo.type === "string" ? targetInfo.type : "page";
          const parentSessionId =
            typeof message.sessionId === "string" ? message.sessionId : undefined;

          if (targetType === "iframe") {
            this.handleChildSessionAttached(sessionId, targetInfo, parentSessionId);
            return;
          }

          // Ignore non-page targets (workers, service_workers, etc.) so they
          // never leak into tabManager or `tab list`.
          if (targetType !== "page") {
            return;
          }

          const previousSessionId = this.sessions.get(targetId);
          if (previousSessionId && previousSessionId !== sessionId) {
            this.sessionFrameContexts.delete(previousSessionId);
            this.sessionInitScriptIdentifiers.delete(previousSessionId);
          }
          this.sessions.set(targetId, sessionId);
          this.attachedTargets.set(sessionId, targetId);

          // Re-enable CDP domains on the new session. This handles same-tab
          // navigation where Chrome detaches the old session and creates a new
          // one — CDP domains (Network, Runtime, etc.) must be re-enabled.
          const existingTab = this.tabManager.getTab(targetId);
          if (existingTab) {
            if (previousSessionId && previousSessionId !== sessionId) {
              existingTab.removeSessionsBySessionId(previousSessionId);
            }
            // A new session replaces the old one; context ids from the old
            // session are dead and will be re-emitted by Runtime.enable below.
            this.sessionFrameContexts.delete(sessionId);
            this.sessionInitScriptIdentifiers.delete(sessionId);
            // A new session replaces the old one; requests still marked
            // in-flight from it will never emit loadingFinished here.
            existingTab.clearPendingNetworkRequests();
            this.sessionCommand(targetId, "Page.enable").catch(() => {});
            this.sessionCommand(targetId, "Runtime.enable").catch(() => {});
            this.sessionCommand(targetId, "Network.enable").catch(() => {});
            this.sessionCommand(targetId, "DOM.enable").catch(() => {});
            this.sendSessionCommand(sessionId, "Target.setAutoAttach", {
              autoAttach: true,
              waitForDebuggerOnStart: false,
              flatten: true,
            }).catch(() => {});

            // Fetch rules and offline emulation do not survive the session, so re-install them
            void this.reapplyNetworkRoutes(targetId, sessionId);
            this.reapplyNetworkConditions(targetId, sessionId);
            this.reapplyEmulation(targetId, sessionId);
            void this.reapplyInitScripts(sessionId);

            // Re-inject human capture if this tab is being traced
            if (this.tabManager.isTraced(targetId)) {
              this.enableHumanCapture(targetId).catch(() => {});
            }
          } else {
            // New target — register tab state
            this.tabManager.addTab(targetId);
          }
        }
        return;
      }

      if (message.method === "Target.detachedFromTarget") {
        const params = message.params as JsonObject;
        const sessionId = params.sessionId;
        if (typeof sessionId === "string") {
          const child = this.childSessions.get(sessionId);
          if (child) {
            this.cleanupChildSession(sessionId, `Session closed: ${sessionId}`);
            return;
          }

          const targetId = this.attachedTargets.get(sessionId);
          if (targetId) {
            this.attachedTargets.delete(sessionId);
            this.sessionFrameContexts.delete(sessionId);
            this.sessionInitScriptIdentifiers.delete(sessionId);
            if (this.sessions.get(targetId) === sessionId) {
              this.sessions.delete(targetId);
            }
            this.tabManager.getTab(targetId)?.removeSessionsBySessionId(sessionId);
          } else {
            this.sessionInitScriptIdentifiers.delete(sessionId);
          }
          // Do NOT call tabManager.removeTab() here — detach can happen
          // during same-tab navigation (cross-origin). The tab target still
          // exists; only Target.targetDestroyed should remove tab state.
          // Session maps are cleaned so the old sessionId won't route events,
          // but the tab's event buffers (network, console, etc.) are preserved.
          //
          // Chrome does not answer commands left in flight on a detached
          // session. Settle them now instead of letting callers sit until
          // COMMAND_TIMEOUT (#151).
          this.rejectSessionCommandsForSession(sessionId, `Session closed: ${sessionId}`);
        }
        return;
      }

      // New target auto-attach
      if (message.method === "Target.targetCreated") {
        const params = message.params as JsonObject;
        const targetInfo = params.targetInfo as JsonObject;
        if (targetInfo?.type === "page" && typeof targetInfo.targetId === "string") {
          const newTargetId = targetInfo.targetId;
          const openerId = typeof targetInfo.openerId === "string" ? targetInfo.openerId : undefined;
          const browserContextId =
            typeof targetInfo.browserContextId === "string" ? targetInfo.browserContextId : undefined;
          if (browserContextId) {
            const ownerSession = this.tabManager.getSessionByContextId(browserContextId);
            if (ownerSession) {
              this.tabManager.assignTargetToSession(newTargetId, ownerSession.name);
            }
          }
          this.attachAndEnable(newTargetId).catch(() => {});

          // Auto-join trace session only when the opener belongs to the same session.
          const newSessionName = this.tabManager.getSessionForTarget(newTargetId);
          const openerSessionName = openerId
            ? this.tabManager.getSessionForTarget(openerId)
            : undefined;
          if (openerId && newSessionName === openerSessionName) {
            const trace = this.tabManager.getTraceSession(newSessionName);
            if (trace?.active && trace.tracedTabs.has(openerId)) {
              trace.tracedTabs.add(newTargetId);
              // Enable human capture on the new tab (delay to let attach complete)
              setTimeout(() => {
                this.enableHumanCapture(newTargetId).catch(() => {});
              }, 500);
            }
          }
        }
        return;
      }

      if (message.method === "Target.targetDestroyed") {
        const params = message.params as JsonObject;
        const targetId = params.targetId;
        if (typeof targetId === "string") {
          const childSessionId = this.childSessionByTarget.get(targetId);
          if (childSessionId) {
            this.cleanupChildSession(childSessionId, `Target closed: ${targetId}`);
            return;
          }

          const sessionId = this.sessions.get(targetId);
          if (sessionId) {
            this.sessions.delete(targetId);
            this.attachedTargets.delete(sessionId);
            this.sessionFrameContexts.delete(sessionId);
            this.sessionInitScriptIdentifiers.delete(sessionId);
            // No reply will ever arrive for commands sent to the closed tab.
            this.rejectSessionCommandsForSession(sessionId, `Target closed: ${targetId}`);
          }
          // Clean up any child OOPIF sessions owned by the destroyed page tab.
          for (const [childSid, childInfo] of [...this.childSessions.entries()]) {
            if (childInfo.parentTabTargetId === targetId) {
              this.cleanupChildSession(childSid, `Parent target closed: ${targetId}`);
            }
          }
          this.tabManager.removeTab(targetId);
          void this.recorder.abortForTab(targetId);
          if (this.currentTargetId === targetId) {
            this.currentTargetId = undefined;
          }
        }
        return;
      }

      // Browser-level download events (Browser.setDownloadBehavior eventsEnabled: true)
      if (message.method === "Browser.downloadWillBegin") {
        const params = (message.params ?? {}) as JsonObject;
        const guid = typeof params.guid === "string" ? params.guid : "";
        if (guid) {
          const url = typeof params.url === "string" ? params.url : "";
          const suggestedFilename =
            typeof params.suggestedFilename === "string" ? params.suggestedFilename : "";
          const frameId = typeof params.frameId === "string" ? params.frameId : undefined;
          const ownerTargetId = frameId ? this.resolveTargetIdForFrame(frameId) : undefined;
          const fallbackDefaultTargetId =
            !frameId &&
            this.tabManager.allSessions().length === 0 &&
            this.currentTargetId &&
            !this.tabManager.getSessionForTarget(this.currentTargetId)
              ? this.currentTargetId
              : undefined;
          const attributedTargetId = ownerTargetId ?? fallbackDefaultTargetId;
          // Fail closed: unattributable downloads (unknown frameId, or missing
          // frameId when named sessions are active) are never recorded into any
          // session's or the default profile's download store.
          if (!attributedTargetId) {
            return;
          }
          const ownerSession = this.tabManager.getSessionForTarget(attributedTargetId);
          const stagingBase = ownerSession
            ? this.downloadStagingDir
              ? this.ensureSessionDownloadStagingDir(ownerSession)
              : undefined
            : this.downloadStagingDir ?? undefined;
          const stagingPath = stagingBase ? path.join(stagingBase, guid) : undefined;
          const tabShortId = this.tabManager.getTabShortId(attributedTargetId);
          this.tabManager.recordDownloadWillBegin({
            guid,
            url,
            suggestedFilename,
            tab: tabShortId,
            stagingPath,
            session: ownerSession,
          });
        }
        return;
      }

      if (message.method === "Browser.downloadProgress") {
        const params = (message.params ?? {}) as JsonObject;
        const guid = typeof params.guid === "string" ? params.guid : "";
        const rawState = typeof params.state === "string" ? params.state : "";
        if (
          guid &&
          (rawState === "inProgress" || rawState === "completed" || rawState === "canceled")
        ) {
          const entry = this.tabManager.updateDownloadProgress({
            guid,
            state: rawState,
            receivedBytes:
              typeof params.receivedBytes === "number" ? params.receivedBytes : undefined,
            totalBytes: typeof params.totalBytes === "number" ? params.totalBytes : undefined,
          });
          if (rawState === "canceled") {
            const staged =
              entry?.stagingPath ??
              (this.downloadStagingDir ? path.join(this.downloadStagingDir, guid) : undefined);
            if (staged) {
              try {
                unlinkSync(staged);
              } catch {
                // file may never have been created
              }
            }
          }
        }
        return;
      }

      // Browser-level Fetch interception (--allowed-domains / proxy auth)
      if (message.method === "Fetch.requestPaused" && typeof message.sessionId !== "string") {
        const params = (message.params ?? {}) as JsonObject;
        const requestId = typeof params.requestId === "string" ? params.requestId : "";
        const requestObj = (params.request ?? {}) as JsonObject;
        const url = typeof requestObj.url === "string" ? requestObj.url : "";
        if (requestId) {
          this.handleBrowserFetchPaused(requestId, url).catch(() => {});
        }
        return;
      }

      if (message.method === "Fetch.authRequired" && typeof message.sessionId !== "string") {
        const params = (message.params ?? {}) as JsonObject;
        const requestId = typeof params.requestId === "string" ? params.requestId : "";
        const authChallenge = (params.authChallenge ?? {}) as JsonObject;
        const source = typeof authChallenge.source === "string" ? authChallenge.source : "";
        if (requestId) {
          this.handleBrowserFetchAuthRequired(requestId, source).catch(() => {});
        }
        return;
      }

      // Flat protocol: session events carry sessionId directly
      if (typeof message.sessionId === "string" && typeof message.method === "string") {
        const child = this.childSessions.get(message.sessionId);
        if (child) {
          this.handleChildSessionEvent(child, message).catch(() => {});
          return;
        }
        const targetId = this.attachedTargets.get(message.sessionId);
        if (targetId) {
          this.handleSessionEvent(targetId, message, message.sessionId).catch(() => {});
        }
      }
    });

    ws.on("close", () => {
      // A socket that has already been replaced (reconnect raced the close) must
      // not tear down the newer connection's state or schedule another retry.
      // teardownSocket() nulls this.socket before closing, so the close it causes
      // also lands here and is ignored. Waiters bound to the dead socket can
      // never be answered, so settle them before returning.
      if (ws !== this.socket) {
        this.rejectBrowserCommands(ws);
        this.rejectSessionCommands(ws);
        return;
      }

      this.lastError = "CDP WebSocket closed unexpectedly";
      this.teardownSocket();

      if (this.stopped) {
        this.rejectWaiters(this.lastError);
        return;
      }
      if (!this.hasEverConnected) {
        // Never worked: fail fast so the caller gets a clear error, but keep
        // retrying in the background in case Chrome starts later.
        this.rejectWaiters(this.lastError);
      }
      this.scheduleReconnect();
    });

    ws.on("error", () => {});
  }

  /**
   * Route one CDP response frame (numeric `id`) to its waiter.
   *
   * Browser-level commands live in `pending`; flat-session commands live in
   * `sessionPending`. Session waiters are bound to the socket that sent the
   * command, and only accept a reply whose `sessionId` is absent or matches.
   * Chrome omits `sessionId` on error replies for an unknown session (e.g.
   * after Target.detachedFromTarget); ids are unique per connection, so such
   * an error still belongs to that command.
   */
  private settleCommandResponse(entry: PendingCommand, message: JsonObject): void {
    entry.cleanup();
    if (message.error) {
      entry.reject(
        new Error(
          `${entry.method}: ${(message.error as JsonObject).message ?? "Unknown CDP error"}`,
        ),
      );
    } else {
      entry.resolve(message.result);
    }
  }

  private handleCommandResponse(ws: WebSocket, message: JsonObject): void {
    const id = message.id as number;
    const p = this.pending.get(id);
    if (p) {
      if (p.socket !== ws) return;
      this.settleCommandResponse(p, message);
      return;
    }

    const entry = this.sessionPending.get(id);
    if (!entry) return;
    if (entry.socket !== ws) return;
    if (message.sessionId !== undefined && message.sessionId !== entry.sessionId) return;

    this.settleCommandResponse(entry, message);
  }

  // ---------------------------------------------------------------------------
  // Session event routing (network, console, errors, dialog)
  // ---------------------------------------------------------------------------

  /**
   * Answer a `Fetch.authRequired` challenge from browser-level `Fetch.enable`.
   * Supplies configured credentials only when `authChallenge.source === "Proxy"`,
   * guarding against repeated 407 loops on the same requestId. Non-proxy
   * challenges are safely cancelled so proxy credentials are never sent to
   * origin servers and Chrome never hangs waiting for a response.
   */
  private async handleBrowserFetchAuthRequired(requestId: string, source: string): Promise<void> {
    try {
      if (source === "Proxy" && this.proxyAuth && !this.proxyAuthAttempted.has(requestId)) {
        if (this.proxyAuthAttempted.size > 200) {
          this.proxyAuthAttempted.clear();
        }
        this.proxyAuthAttempted.add(requestId);
        await this.browserCommand("Fetch.continueWithAuth", {
          requestId,
          authChallengeResponse: {
            response: "ProvideCredentials",
            username: this.proxyAuth.username,
            password: this.proxyAuth.password,
          },
        });
        return;
      }
      this.proxyAuthAttempted.delete(requestId);
      await this.browserCommand("Fetch.continueWithAuth", {
        requestId,
        authChallengeResponse: {
          response: "CancelAuth",
        },
      });
    } catch {
      // Request or socket may already be gone.
    }
  }

  /**
   * Answer a request paused by browser-level `Fetch.enable` (`--allowed-domains`).
   *
   * Every paused request must be answered so Chrome does not hang; fail closed
   * with `Fetch.failRequest` unless the URL is proven allowed.
   */
  private async handleBrowserFetchPaused(requestId: string, url: string): Promise<void> {
    let allowed = false;
    try {
      let privateOk = true;
      if (this.blockPrivateNetwork) {
        const scheme = parseUrlScheme(url.trim());
        if (scheme === "file:") {
          privateOk = false;
        } else {
          await assertRemoteUrlPublic(url, {}, this.cachedResolveAddresses);
        }
      }
      allowed =
        privateOk &&
        (this.allowedDomains.length === 0 ||
          isSubresourceUrlAllowed(url, this.allowedDomains));
      if (!allowed) {
        await this.browserCommand("Fetch.failRequest", {
          requestId,
          errorReason: "BlockedByClient",
        });
      } else {
        await this.browserCommand("Fetch.continueRequest", { requestId });
      }
    } catch {
      try {
        if (!allowed) {
          await this.browserCommand("Fetch.failRequest", {
            requestId,
            errorReason: "BlockedByClient",
          });
        } else {
          await this.browserCommand("Fetch.continueRequest", { requestId });
        }
      } catch {
        // Request or socket may already be gone.
      }
    }
  }

  /**
   * Answer a request paused by the Fetch domain (`network route`).
   *
   * Delegates the decision to network-routes so the behaviour is unit-testable;
   * an unanswered pause would hang the page, so a tab without state still gets a
   * `Fetch.continueRequest` (or `Fetch.failRequest` when private-network
   * blocking rejects the URL).
   */
  private async handleFetchPaused(
    targetId: string,
    requestId: string,
    url: string,
    method?: string,
    resourceType?: string,
    sessionId?: string,
  ): Promise<void> {
    const tab = this.tabManager.getTab(targetId);
    const send = sessionId
      ? (cdpMethod: string, params: JsonObject) =>
          this.sendSessionCommand(sessionId, cdpMethod, params)
      : (cdpMethod: string, params: JsonObject) =>
          this.sessionCommand(targetId, cdpMethod, params);
    await respondToPausedRequest(
      send,
      tab?.networkRoutes ?? [],
      requestId,
      url,
      method,
      resourceType,
      this.allowedDomains,
      {
        blockPrivateNetwork: this.blockPrivateNetwork,
        resolveAddresses: this.cachedResolveAddresses,
      },
    );
  }

  /**
   * Re-apply offline network emulation on a freshly created session when
   * `tab.offline` is enabled.
   */
  private reapplyNetworkConditions(targetId: string, sessionId?: string): void {
    const tab = this.tabManager.getTab(targetId);
    if (!tab || !tab.offline) return;
    const send = sessionId
      ? (method: string, params: JsonObject) => this.sendSessionCommand(sessionId, method, params)
      : (method: string, params: JsonObject) => this.sessionCommand(targetId, method, params);
    void send("Network.emulateNetworkConditions", {
      offline: true,
      latency: 0,
      downloadThroughput: -1,
      uploadThroughput: -1,
    }).catch(() => {});
  }

  /**
   * Re-apply explicit device/media emulation overrides on a freshly created
   * session when `tab.emulation` is set. Tabs that never used `resize`/
   * `emulate` have `emulation === null` and issue zero `Emulation.*` calls, so
   * the default browser behavior is unchanged on attach/re-attach.
   */
  private reapplyEmulation(targetId: string, sessionId?: string): void {
    const tab = this.tabManager.getTab(targetId);
    if (!tab || !tab.emulation) return;
    const send = sessionId
      ? (method: string, params: JsonObject) => this.sendSessionCommand(sessionId, method, params)
      : (method: string, params: JsonObject) => this.sessionCommand(targetId, method, params);
    void applyEmulationState(send, tab.emulation).catch(() => {});
  }

  /**
   * Re-install `network route` rules on a freshly created session.
   *
   * Chrome detaches the session on cross-origin navigation and drops every
   * enabled domain with it — including Fetch — while `TabState.networkRoutes`
   * survives. Without this, interception silently stops working after an OAuth
   * redirect or any cross-site jump.
   *
   * Runs under the same per-tab lock as `route`/`unroute` so it cannot race with
   * a concurrent `unroute` into "Fetch on, zero rules".
   */
  private async syncTabFetchInterceptionUnlocked(
    targetId: string,
    tab: TabState,
    mainSessionId: string,
    allowedDomains: readonly string[],
  ): Promise<{ error?: string }> {
    const options = {
      browserFetchActive: this._browserFetchEnabled,
      blockPrivateNetwork: this.blockPrivateNetwork,
    };
    const mainResult = await syncFetchInterception(
      (method, params) => this.sendSessionCommand(mainSessionId, method, params),
      tab,
      allowedDomains,
      options,
    );
    if (mainResult.error) return mainResult;

    const children = this.getChildSessionsForTab(targetId);
    if (children.length > 0) {
      const patterns = toFetchPatterns(tab.networkRoutes, allowedDomains, options);
      await Promise.allSettled(
        children.map((child) =>
          patterns.length > 0
            ? this.sendSessionCommand(child.sessionId, "Fetch.enable", { patterns }).catch(() => {})
            : this.sendSessionCommand(child.sessionId, "Fetch.disable", {}).catch(() => {}),
        ),
      );
    }
    return {};
  }

  /**
   * Synchronize Fetch interception across the main tab session and all
   * attached OOPIF child sessions. Enforces attach-before-route lock order:
   * attaches before acquiring `withRouteLock`, and only uses direct
   * session-scoped sends inside `withRouteLock`.
   */
  async syncTabFetchInterception(
    targetId: string,
    options?: {
      sessionId?: string;
      allowedDomains?: readonly string[];
      locked?: boolean;
    },
  ): Promise<{ error?: string }> {
    const tab = this.tabManager.getTab(targetId);
    if (!tab) return {};
    const allowedDomains = options?.allowedDomains ?? this.allowedDomains;
    if (options?.locked) {
      const mainSessionId = options.sessionId ?? this.sessions.get(targetId);
      if (!mainSessionId) return { error: "No active CDP session for tab" };
      return this.syncTabFetchInterceptionUnlocked(targetId, tab, mainSessionId, allowedDomains);
    }
    const mainSessionId = options?.sessionId ?? (await this.attachAndEnable(targetId));
    return withRouteLock(tab, () =>
      this.syncTabFetchInterceptionUnlocked(targetId, tab, mainSessionId, allowedDomains),
    );
  }

  /**
   * Apply offline network emulation across the main tab session and all
   * attached OOPIF child sessions under `withRouteLock`, attaching before
   * acquiring the lock and ignoring transient detach errors on closing child
   * sessions.
   */
  async setTabOffline(targetId: string, offline: boolean): Promise<void> {
    const sessionId = await this.attachAndEnable(targetId);
    const tab = this.tabManager.getTab(targetId);
    const params = {
      offline,
      latency: 0,
      downloadThroughput: -1,
      uploadThroughput: -1,
    };
    if (!tab) {
      await this.sendSessionCommand(sessionId, "Network.emulateNetworkConditions", params);
      return;
    }
    await withRouteLock(tab, async () => {
      await this.sendSessionCommand(sessionId, "Network.emulateNetworkConditions", params);
      tab.offline = offline;
      const children = this.getChildSessionsForTab(targetId);
      if (children.length > 0) {
        await Promise.allSettled(
          children.map((child) =>
            this.sendSessionCommand(child.sessionId, "Network.emulateNetworkConditions", params).catch(
              () => {},
            ),
          ),
        );
      }
    });
  }

  private reapplyNetworkRoutes(targetId: string, sessionId?: string): Promise<void> {
    const tab = this.tabManager.getTab(targetId);
    if (!tab) return Promise.resolve();
    const resolvedSessionId = sessionId ?? this.sessions.get(targetId);
    if (!resolvedSessionId) return Promise.resolve();
    return withRouteLock(tab, async () => {
      // A brand-new session never has Fetch enabled.
      tab.fetchEnabled = false;
      const applied = await this.syncTabFetchInterceptionUnlocked(
        targetId,
        tab,
        resolvedSessionId,
        this.allowedDomains,
      );
      if (applied.error) tab.fetchEnabled = false;
    });
  }

  // ---------------------------------------------------------------------------
  // OOPIF child session management
  // ---------------------------------------------------------------------------

  private handleChildSessionAttached(
    sessionId: string,
    targetInfo: JsonObject,
    parentSessionId?: string,
  ): void {
    const targetId = String(targetInfo.targetId);
    let parentTabTargetId: string | undefined;
    if (parentSessionId) {
      parentTabTargetId =
        this.attachedTargets.get(parentSessionId) ??
        this.childSessions.get(parentSessionId)?.parentTabTargetId;
    }
    if (!parentTabTargetId) {
      // Fallback: if Chrome emitted without a parent sessionId, avoid creating
      // a bogus tab and drop unowned iframe targets.
      return;
    }

    const url = typeof targetInfo.url === "string" ? targetInfo.url : "";
    const title = typeof targetInfo.title === "string" ? targetInfo.title : "";
    const info: ChildSessionInfo = {
      sessionId,
      targetId,
      parentTabTargetId,
      parentSessionId,
      url,
      title,
      rootFrameId: targetId,
      frameIds: new Set([targetId]),
    };

    this.childSessions.set(sessionId, info);
    this.childSessionByTarget.set(targetId, sessionId);

    const parentTab = this.tabManager.getTab(parentTabTargetId);
    parentTab?.setFrameSession({
      frameId: targetId,
      sessionId,
      targetId,
      isOopif: true,
      url,
      name: "",
    });

    // Enable required domains on the OOPIF session with bounded timeouts so a
    // slow or hung third-party iframe never blocks page attachment.
    const enableCalls: Promise<void>[] = [
      this.enableSessionDomain(sessionId, "Page.enable"),
      this.enableSessionDomain(sessionId, "Runtime.enable"),
      this.enableSessionDomain(sessionId, "Network.enable"),
      this.enableSessionDomain(sessionId, "DOM.enable"),
      this.enableSessionDomain(sessionId, "Target.setAutoAttach", {
        autoAttach: true,
        waitForDebuggerOnStart: false,
        flatten: true,
      }),
    ];
    if (parentTab?.offline) {
      enableCalls.push(
        this.enableSessionDomain(sessionId, "Network.emulateNetworkConditions", {
          offline: true,
          latency: 0,
          downloadThroughput: -1,
          uploadThroughput: -1,
        }),
      );
    }
    const fetchPatterns = toFetchPatterns(
      parentTab?.networkRoutes ?? [],
      this.allowedDomains,
      {
        browserFetchActive: this._browserFetchEnabled,
        blockPrivateNetwork: this.blockPrivateNetwork,
      },
    );
    if (fetchPatterns.length > 0) {
      enableCalls.push(
        this.enableSessionDomain(sessionId, "Fetch.enable", {
          patterns: fetchPatterns,
        }),
      );
    }
    const enablePromise = Promise.allSettled(enableCalls)
      .then(() => {})
      .finally(() => {
        if (this.childSessionEnabling.get(sessionId) === enablePromise) {
          this.childSessionEnabling.delete(sessionId);
        }
      });
    this.childSessionEnabling.set(sessionId, enablePromise);
  }

  private cleanupChildSession(sessionId: string, reason: string): void {
    const child = this.childSessions.get(sessionId);
    if (child) {
      this.childSessions.delete(sessionId);
      if (this.childSessionByTarget.get(child.targetId) === sessionId) {
        this.childSessionByTarget.delete(child.targetId);
      }
      const parentTab = this.tabManager.getTab(child.parentTabTargetId);
      if (parentTab) {
        parentTab.removeSessionsBySessionId(sessionId);
        parentTab.clearPendingNetworkRequests(sessionId);
        if (parentTab.pendingDialog?.sessionId === sessionId) {
          parentTab.pendingDialog = null;
        }
        if (
          parentTab.activeFrameId &&
          (parentTab.activeFrameId === child.rootFrameId ||
            parentTab.activeFrameId === child.targetId ||
            child.frameIds.has(parentTab.activeFrameId))
        ) {
          parentTab.detachedFrameId = parentTab.activeFrameId;
          parentTab.activeFrameId = null;
        }
      }
    }
    this.childSessionEnabling.delete(sessionId);
    this.sessionFrameContexts.delete(sessionId);
    this.rejectSessionCommandsForSession(sessionId, reason);
  }

  private recordDefaultExecutionContext(sessionId: string, params: JsonObject): string | null {
    const context = params.context as JsonObject | undefined;
    const auxData = context?.auxData as JsonObject | undefined;
    const contextId = context?.id;
    const frameId = auxData?.frameId;
    if (
      typeof contextId !== "number" ||
      auxData?.isDefault !== true ||
      typeof frameId !== "string"
    ) {
      return null;
    }
    let byFrame = this.sessionFrameContexts.get(sessionId);
    if (!byFrame) {
      byFrame = new Map();
      this.sessionFrameContexts.set(sessionId, byFrame);
    }
    byFrame.set(frameId, contextId);
    return frameId;
  }

  private removeExecutionContext(sessionId: string, contextId: unknown): void {
    const byFrame = this.sessionFrameContexts.get(sessionId);
    if (!byFrame || typeof contextId !== "number") return;
    for (const [frameId, id] of byFrame) {
      if (id === contextId) byFrame.delete(frameId);
    }
    if (byFrame.size === 0) this.sessionFrameContexts.delete(sessionId);
  }

  private recordNavigationTrace(
    targetId: string,
    tab: TabState,
    nextUrl: string | undefined,
  ): void {
    const prevUrl = tab.lastUrl;
    if (nextUrl) tab.lastUrl = nextUrl;
    if (nextUrl && this.tabManager.isTraced(targetId)) {
      this.tabManager.tracePush(
        {
          seq: this.tabManager.nextSeq(),
          ts: Date.now(),
          tab: tab.shortId,
          type: "navigation",
          url: nextUrl,
          ...(prevUrl ? { from: prevUrl } : {}),
        },
        this.tabManager.getSessionForTarget(targetId),
      );
    }
  }

  private async handleChildSessionEvent(
    child: ChildSessionInfo,
    event: JsonObject,
  ): Promise<void> {
    const method = event.method;
    const params = (event.params ?? {}) as JsonObject;
    if (typeof method !== "string") return;

    const parentTab = this.tabManager.getTab(child.parentTabTargetId);

    if (method === "Fetch.requestPaused") {
      const requestId = typeof params.requestId === "string" ? params.requestId : "";
      if (!requestId) return;
      const request = params.request as JsonObject | undefined;
      const url = typeof request?.url === "string" ? request.url : "";
      const requestMethod = typeof request?.method === "string" ? request.method : undefined;
      const resourceType =
        typeof params.resourceType === "string" ? params.resourceType : undefined;
      await respondToPausedRequest(
        (cdpMethod, cdpParams) => this.sendSessionCommand(child.sessionId, cdpMethod, cdpParams),
        parentTab?.networkRoutes ?? [],
        requestId,
        url,
        requestMethod,
        resourceType,
        this.allowedDomains,
        {
          blockPrivateNetwork: this.blockPrivateNetwork,
          resolveAddresses: this.cachedResolveAddresses,
        },
      );
      return;
    }

    if (method === "Runtime.executionContextCreated") {
      const frameId = this.recordDefaultExecutionContext(child.sessionId, params);
      if (frameId) {
        child.frameIds.add(frameId);
        parentTab?.setFrameSession({
          frameId,
          sessionId: child.sessionId,
          targetId: child.targetId,
          isOopif: true,
        });
      }
      return;
    }

    if (method === "Runtime.executionContextDestroyed") {
      this.removeExecutionContext(child.sessionId, params.executionContextId);
      return;
    }

    if (method === "Runtime.executionContextsCleared") {
      this.sessionFrameContexts.delete(child.sessionId);
      return;
    }

    if (method === "Page.frameNavigated") {
      const frame = params.frame as JsonObject | undefined;
      if (typeof frame?.id === "string") {
        child.frameIds.add(frame.id);
        if (!frame.parentId) {
          child.rootFrameId = frame.id;
          if (typeof frame.url === "string") child.url = frame.url;
        }
        parentTab?.setFrameSession({
          frameId: frame.id,
          sessionId: child.sessionId,
          targetId: child.targetId,
          isOopif: true,
          parentFrameId: typeof frame.parentId === "string" ? frame.parentId : undefined,
          url: typeof frame.url === "string" ? frame.url : undefined,
          name: typeof frame.name === "string" ? frame.name : undefined,
        });
      }
      return;
    }

    if (method === "Page.frameAttached") {
      const frameId = params.frameId;
      if (typeof frameId === "string") {
        child.frameIds.add(frameId);
        parentTab?.setFrameSession({
          frameId,
          sessionId: child.sessionId,
          targetId: child.targetId,
          isOopif: true,
          parentFrameId:
            typeof params.parentFrameId === "string" ? params.parentFrameId : undefined,
        });
      }
      return;
    }

    if (method === "Page.frameDetached") {
      const frameId = params.frameId;
      if (params.reason !== "swap" && typeof frameId === "string") {
        child.frameIds.delete(frameId);
        this.sessionFrameContexts.get(child.sessionId)?.delete(frameId);
        const existing = parentTab?.getFrameSession(frameId);
        if (!existing || existing.sessionId === child.sessionId) {
          parentTab?.removeFrameSession(frameId);
        }
      }
      return;
    }

    if (!parentTab) return;
    await this.handleSharedSessionEvent(
      child.parentTabTargetId,
      parentTab,
      method,
      params,
      child.sessionId,
      true,
    );
  }

  /**
   * Shared CDP event processor for both top-level page sessions and attached
   * OOPIF child sessions: dialogs, network lifecycle, console logs, and JS errors.
   */
  private async handleSharedSessionEvent(
    targetId: string,
    tab: TabState,
    method: string,
    params: JsonObject,
    sessionId?: string,
    isChildSession = false,
  ): Promise<boolean> {
    // Dialog handling
    if (method === "Page.javascriptDialogOpening") {
      recordDialogOpening(tab, params, sessionId);
      const sendDialog = (dialogParams: JsonObject) =>
        isChildSession && sessionId
          ? this.sendSessionCommand(sessionId, "Page.handleJavaScriptDialog", dialogParams)
          : this.sessionCommand(targetId, "Page.handleJavaScriptDialog", dialogParams);
      if (tab.dialogHandler) {
        // 处理失败会抛出，pendingDialog 保持不变，后续 `dialog` 命令还能重试。
        await sendDialog({
          accept: tab.dialogHandler.accept,
          ...(tab.dialogHandler.promptText !== undefined
            ? { promptText: tab.dialogHandler.promptText }
            : {}),
        });
        tab.pendingDialog = null;
      } else if (
        this.autoDialog &&
        (tab.pendingDialog?.type === "alert" || tab.pendingDialog?.type === "beforeunload")
      ) {
        const dialog = tab.pendingDialog;
        try {
          await sendDialog({ accept: true });
          tab.pendingDialog = null;
          tab.recordAutoHandledDialog(dialog.type, dialog.message);
        } catch {
          // Keep tab.pendingDialog intact so fail-fast guard and `dialog` command can recover.
        }
      }
      return true;
    }

    // Chrome 在对话框关闭（无论是被处理还是被页面自己关掉）后发这个事件，
    // 是 pendingDialog 的权威清除点。
    if (method === "Page.javascriptDialogClosed") {
      if (!tab.pendingDialog?.sessionId || !sessionId || tab.pendingDialog.sessionId === sessionId) {
        tab.pendingDialog = null;
      }
      return true;
    }

    // Network events
    if (method === "Network.requestWillBeSent") {
      const requestId = typeof params.requestId === "string" ? params.requestId : undefined;
      const request = params.request as JsonObject | undefined;
      if (!requestId || !request) return true;
      const url = String(request.url ?? "");
      const reqMethod = String(request.method ?? "GET");
      const resourceType = String(params.type ?? "Other");
      const headers = normalizeHeaders(request.headers);
      const body = typeof request.postData === "string" ? request.postData : undefined;
      tab.addNetworkRequest(
        requestId,
        {
          url,
          method: reqMethod,
          type: resourceType,
          timestamp: Math.round(Number(params.timestamp ?? Date.now()) * 1000),
          requestHeaders: headers,
          requestBody: body,
        },
        sessionId,
      );
      // Push to trace timeline
      if (this.tabManager.isTraced(targetId)) {
        const now = Date.now();
        const ownerSession = this.tabManager.getSessionForTarget(targetId);
        this.tabManager.tracePush(
          {
            seq: this.tabManager.nextSeq(),
            ts: now,
            tab: tab.shortId,
            type: "request",
            requestId,
            method: reqMethod,
            url,
            resourceType,
            headers,
            body,
            triggerSeq: this.tabManager.inferTriggerSeq(now, ownerSession),
          },
          ownerSession,
        );
      }
      return true;
    }

    if (method === "Network.responseReceived") {
      const requestId = typeof params.requestId === "string" ? params.requestId : undefined;
      const response = params.response as JsonObject | undefined;
      if (!requestId || !response) return true;
      const status = typeof response.status === "number" ? response.status : 0;
      const mimeType = typeof response.mimeType === "string" ? response.mimeType : undefined;
      tab.updateNetworkResponse(
        requestId,
        {
          status: typeof response.status === "number" ? response.status : undefined,
          statusText: typeof response.statusText === "string" ? response.statusText : undefined,
          responseHeaders: normalizeHeaders(response.headers),
          mimeType,
        },
        sessionId,
      );
      // Push to trace timeline
      if (this.tabManager.isTraced(targetId)) {
        this.tabManager.tracePush(
          {
            seq: this.tabManager.nextSeq(),
            ts: Date.now(),
            tab: tab.shortId,
            type: "response",
            requestId,
            status,
            mimeType,
          },
          this.tabManager.getSessionForTarget(targetId),
        );
      }
      return true;
    }

    if (method === "Network.loadingFailed") {
      const requestId = typeof params.requestId === "string" ? params.requestId : undefined;
      if (!requestId) return true;
      tab.updateNetworkFailure(
        requestId,
        typeof params.errorText === "string" ? params.errorText : "Unknown error",
        sessionId,
      );
      return true;
    }

    if (method === "Network.loadingFinished") {
      const requestId = typeof params.requestId === "string" ? params.requestId : undefined;
      if (requestId) tab.finishNetworkRequest(requestId, sessionId);
      return true;
    }

    // Console events
    if (method === "Runtime.consoleAPICalled") {
      const type = String(params.type ?? "log");
      const args = Array.isArray(params.args) ? (params.args as JsonObject[]) : [];
      const text = args
        .map((arg) => {
          if (typeof arg.value === "string") return arg.value;
          if (arg.value !== undefined) return String(arg.value);
          if (typeof arg.description === "string") return arg.description;
          return "";
        })
        .filter(Boolean)
        .join(" ");
      const stack = params.stackTrace as JsonObject | undefined;
      const firstCallFrame = Array.isArray(stack?.callFrames)
        ? (stack?.callFrames[0] as JsonObject | undefined)
        : undefined;
      // Chrome CDP sends "warning" for console.warn(); normalize it
      const consoleTypeMap: Record<string, string> = { warning: "warn" };
      const normalizedType = consoleTypeMap[type] || type;
      const level = ["log", "info", "warn", "error", "debug"].includes(normalizedType)
        ? (normalizedType as "log" | "info" | "warn" | "error" | "debug")
        : "log";
      const consoleUrl =
        typeof firstCallFrame?.url === "string" ? firstCallFrame.url : undefined;
      const consoleLine =
        typeof firstCallFrame?.lineNumber === "number"
          ? firstCallFrame.lineNumber
          : undefined;
      tab.addConsoleMessage({
        type: level,
        text,
        timestamp: Math.round(Number(params.timestamp ?? Date.now())),
        url: consoleUrl,
        lineNumber: consoleLine,
      });
      if (this.tabManager.isTraced(targetId)) {
        this.tabManager.tracePush(
          {
            seq: this.tabManager.nextSeq(),
            ts: Date.now(),
            tab: tab.shortId,
            type: "console",
            level,
            text,
            ...(consoleUrl ? { url: consoleUrl } : {}),
            ...(consoleLine !== undefined ? { lineNumber: consoleLine } : {}),
          },
          this.tabManager.getSessionForTarget(targetId),
        );
      }
      return true;
    }

    // JS Error events
    if (method === "Runtime.exceptionThrown") {
      const details = params.exceptionDetails as JsonObject | undefined;
      if (!details) return true;
      const exception = details.exception as JsonObject | undefined;
      const stackTrace = details.stackTrace as JsonObject | undefined;
      const callFrames = Array.isArray(stackTrace?.callFrames)
        ? (stackTrace.callFrames as JsonObject[])
        : [];
      const errMessage =
        typeof exception?.description === "string"
          ? exception.description
          : String(details.text ?? "JavaScript exception");
      const errUrl =
        typeof details.url === "string"
          ? details.url
          : typeof callFrames[0]?.url === "string"
            ? String(callFrames[0].url)
            : undefined;
      const errLine =
        typeof details.lineNumber === "number" ? details.lineNumber : undefined;
      const errCol =
        typeof details.columnNumber === "number" ? details.columnNumber : undefined;
      const errStack =
        callFrames.length > 0
          ? callFrames
              .map(
                (frame) =>
                  `${String(frame.functionName ?? "<anonymous>")} (${String(frame.url ?? "")}:${String(frame.lineNumber ?? 0)}:${String(frame.columnNumber ?? 0)})`,
              )
              .join("\n")
          : undefined;
      tab.addJSError({
        message: errMessage,
        url: errUrl,
        lineNumber: errLine,
        columnNumber: errCol,
        stackTrace: errStack,
        timestamp: Date.now(),
      });
      if (this.tabManager.isTraced(targetId)) {
        this.tabManager.tracePush(
          {
            seq: this.tabManager.nextSeq(),
            ts: Date.now(),
            tab: tab.shortId,
            type: "error",
            message: errMessage,
            ...(errUrl ? { url: errUrl } : {}),
            ...(errLine !== undefined ? { lineNumber: errLine } : {}),
            ...(errCol !== undefined ? { columnNumber: errCol } : {}),
            ...(errStack ? { stackTrace: errStack } : {}),
          },
          this.tabManager.getSessionForTarget(targetId),
        );
      }
      return true;
    }

    return false;
  }

  private async handleSessionEvent(
    targetId: string,
    event: JsonObject,
    sessionId?: string,
  ): Promise<void> {
    const resolvedSessionId = sessionId ?? this.sessions.get(targetId) ?? targetId;
    const method = event.method;
    const params = (event.params ?? {}) as JsonObject;
    if (typeof method !== "string") return;

    // Execution-context bookkeeping for `eval` inside a selected frame.
    // Runtime.enable re-emits every existing context before its reply, and a
    // replaced session re-enables Runtime, so the map is complete from attach on.
    if (method === "Runtime.executionContextCreated") {
      const frameId = this.recordDefaultExecutionContext(resolvedSessionId, params);
      if (frameId) {
        const tab = this.tabManager.getTab(targetId);
        if (tab && !tab.getFrameSession(frameId)?.isOopif) {
          tab.setFrameSession({
            frameId,
            sessionId: resolvedSessionId,
            targetId,
            isOopif: false,
          });
        }
      }
      return;
    }
    if (method === "Runtime.executionContextDestroyed") {
      this.removeExecutionContext(resolvedSessionId, params.executionContextId);
      return;
    }
    if (method === "Runtime.executionContextsCleared") {
      this.sessionFrameContexts.delete(resolvedSessionId);
      const tab = this.tabManager.getTab(targetId);
      if (tab) {
        tab.removeSessionsBySessionId(resolvedSessionId);
        tab.activeFrameId = null;
        tab.detachedFrameId = null;
        tab.refs = {};
        tab.invalidateChallengeCache();
      }
      return;
    }

    // Network interception (Fetch domain) — `network route`.
    // Handled before the tab guard: a paused request that is never answered
    // hangs the page, so a missing tab state must still continue it.
    if (method === "Fetch.requestPaused") {
      const requestId = typeof params.requestId === "string" ? params.requestId : "";
      if (!requestId) return;
      const request = params.request as JsonObject | undefined;
      const url = typeof request?.url === "string" ? request.url : "";
      const requestMethod = typeof request?.method === "string" ? request.method : undefined;
      const resourceType =
        typeof params.resourceType === "string" ? params.resourceType : undefined;
      await this.handleFetchPaused(
        targetId,
        requestId,
        url,
        requestMethod,
        resourceType,
        sessionId,
      );
      return;
    }

    // Screencast frames for `record` command
    if (method === "Page.screencastFrame") {
      this.recorder.handleFrame(this, targetId, {
        data: typeof params.data === "string" ? params.data : undefined,
        sessionId: typeof params.sessionId === "number" ? params.sessionId : undefined,
      });
      return;
    }

    const tab = this.tabManager.getTab(targetId);
    if (!tab) return;

    // Navigation events invalidate per-tab challenge cache, reset active frame state, and emit TraceNavigation
    if (method === "Page.frameNavigated") {
      const frame = params.frame as JsonObject | undefined;
      if (!frame?.parentId) {
        tab.removeSessionsBySessionId(resolvedSessionId);
      }
      if (typeof frame?.id === "string" && !tab.getFrameSession(frame.id)?.isOopif) {
        tab.setFrameSession({
          frameId: frame.id,
          sessionId: resolvedSessionId,
          targetId,
          isOopif: false,
          parentFrameId: typeof frame.parentId === "string" ? frame.parentId : undefined,
          url: typeof frame.url === "string" ? frame.url : undefined,
          name: typeof frame.name === "string" ? frame.name : undefined,
        });
      }
      if (!frame?.parentId) {
        tab.activeFrameId = null;
        tab.detachedFrameId = null;
        tab.refs = {};
        tab.invalidateChallengeCache();
        const nextUrl = typeof frame?.url === "string" ? frame.url : undefined;
        this.recordNavigationTrace(targetId, tab, nextUrl);
      }
      return;
    }

    if (method === "Page.frameDetached") {
      const frameId = typeof params.frameId === "string" ? params.frameId : undefined;
      if (params.reason !== "swap" && frameId) {
        const byFrame = this.sessionFrameContexts.get(resolvedSessionId);
        if (byFrame) {
          byFrame.delete(frameId);
          if (byFrame.size === 0) this.sessionFrameContexts.delete(resolvedSessionId);
        }
        const existing = tab.getFrameSession(frameId);
        const wasActive = tab.activeFrameId === frameId;
        if (!existing || existing.sessionId === resolvedSessionId) {
          tab.removeFrameSession(frameId);
        }
        if (wasActive) {
          tab.detachedFrameId = frameId;
          tab.activeFrameId = null;
          tab.refs = {};
        }
      }
      return;
    }

    if (method === "Page.navigatedWithinDocument") {
      tab.invalidateChallengeCache();
      const nextUrl = typeof params.url === "string" ? params.url : undefined;
      this.recordNavigationTrace(targetId, tab, nextUrl);
      return;
    }

    if (method === "Page.loadEventFired") {
      tab.invalidateChallengeCache();
      return;
    }

    if (await this.handleSharedSessionEvent(targetId, tab, method, params, sessionId, false)) {
      return;
    }

    // Human action capture via Runtime.bindingCalled
    if (method === "Runtime.bindingCalled") {
      const name = params.name;
      const payload = params.payload;
      if (name === "__bb_trace" && typeof payload === "string" && this.tabManager.isTraced(targetId)) {
        try {
          const data = JSON.parse(payload) as Record<string, unknown>;
          this.tabManager.tracePush(
            {
              seq: this.tabManager.nextSeq(),
              ts: Date.now(),
              tab: tab.shortId,
              type: 'action',
              source: 'human',
              action: String(data.action ?? 'unknown'),
              selector: typeof data.selector === 'string' ? data.selector : undefined,
              text: typeof data.text === 'string' ? data.text : undefined,
              role: typeof data.role === 'string' ? data.role : undefined,
              tag: typeof data.tag === 'string' ? data.tag : undefined,
              value: typeof data.value === 'string' ? data.value : undefined,
              key: typeof data.key === 'string' ? data.key : undefined,
            },
            this.tabManager.getSessionForTarget(targetId),
          );
        } catch {}
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Target management
  // ---------------------------------------------------------------------------

  /** Attach to a target and enable required CDP domains. */
  async attachAndEnable(targetId: string): Promise<string> {
    // A concurrent caller (e.g. Target.targetCreated auto-attach racing with
    // open's explicit ensurePageTarget) may already be enabling domains. Wait
    // for it: returning while Network.enable is still in flight lets the
    // caller navigate before requests are observable (#150).
    const inflight = this.attaching.get(targetId);
    if (inflight) return inflight;
    if (this.sessions.has(targetId)) {
      // Already attached — register tab state if not present
      this.tabManager.addTab(targetId);
      return this.sessions.get(targetId)!;
    }

    const pending = this.attachAndEnableNow(targetId).finally(() => {
      if (this.attaching.get(targetId) === pending) {
        this.attaching.delete(targetId);
      }
    });
    this.attaching.set(targetId, pending);
    return pending;
  }

  /**
   * Enable one CDP domain on the attach session, bounded by the short attach
   * budget. A renderer blocked by an already-open JS dialog never answers
   * enables until the dialog is answered (#142); the timeout lets attach
   * proceed to the next domain instead of hanging on the full command budget.
   *
   * Timeout and command failure are both swallowed: other domains are still
   * enabled, and the next `dialog` command can answer the open dialog directly.
   * The underlying command's promise gets a no-op catch up front so a late
   * rejection cannot surface as an unhandled rejection. A late reply only
   * settles the abandoned command promise; it never touches the session maps or
   * event state, and `isCurrent()` is still checked after these enables.
   */
  private async enableSessionDomain(
    sessionId: string,
    method: string,
    params: JsonObject = {},
  ): Promise<void> {
    const command = this.sendSessionCommand(sessionId, method, params);
    command.catch(() => {});
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () =>
          reject(
            new Error(
              `${method}: attach enable timed out after ${this.attachEnableTimeoutMs}ms`,
            ),
          ),
        this.attachEnableTimeoutMs,
      );
      timer.unref?.();
    });
    try {
      await Promise.race([command, timeout]).catch(() => {});
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async attachAndEnableNow(targetId: string): Promise<string> {
    const result = await this.browserCommand<{ sessionId: string }>(
      "Target.attachToTarget",
      { targetId, flatten: true },
    );
    const hadTab = this.tabManager.getTab(targetId) !== undefined;
    const sessionId = result.sessionId;
    const previousSessionId = this.sessions.get(targetId);
    if (previousSessionId && previousSessionId !== sessionId) {
      this.sessionFrameContexts.delete(previousSessionId);
      this.sessionInitScriptIdentifiers.delete(previousSessionId);
    }
    this.attachedTargets.set(sessionId, targetId);
    // A new session re-emits every existing execution context once Runtime is
    // enabled below; drop ids from the old session so a stale frame entry
    // cannot resolve to a dead context.
    this.sessionFrameContexts.delete(sessionId);
    this.sessionInitScriptIdentifiers.delete(sessionId);

    // Register in tab state manager
    const tab = this.tabManager.addTab(targetId);
    if (hadTab) {
      // Re-attaching after a same-tab navigation detach: old-session requests
      // and frame bindings can no longer finish on this session.
      tab.clearFrameSessions();
      tab.activeFrameId = null;
      tab.detachedFrameId = null;
      tab.refs = {};
      tab.clearPendingNetworkRequests();
      tab.invalidateChallengeCache();
    }

    const isCurrent = () => {
      const activeSession = this.sessions.get(targetId);
      return (
        this.attachedTargets.get(sessionId) === targetId &&
        (activeSession === undefined || activeSession === sessionId)
      );
    };

    // Enable on the explicit session id: if a detach clears
    // `attachedTargets[sessionId]` during these awaits, sessionCommand() would
    // wait on this very in-flight promise.
    await Promise.allSettled([
      this.enableSessionDomain(sessionId, "Page.enable"),
      this.enableSessionDomain(sessionId, "Runtime.enable"),
      this.enableSessionDomain(sessionId, "Network.enable"),
      this.enableSessionDomain(sessionId, "DOM.enable"),
      this.enableSessionDomain(sessionId, "Target.setAutoAttach", {
        autoAttach: true,
        waitForDebuggerOnStart: false,
        flatten: true,
      }),
    ]);
    if (!isCurrent()) {
      throw new Error(`Session detached while attaching: ${sessionId}`);
    }
    this.sessions.set(targetId, sessionId);

    // Re-attaching creates a new session — restore any `network route` rules, offline state,
    // emulation overrides, and registered pre-navigation init scripts.
    await this.reapplyNetworkRoutes(targetId, sessionId);
    this.reapplyNetworkConditions(targetId, sessionId);
    this.reapplyEmulation(targetId, sessionId);
    await this.reapplyInitScripts(sessionId);

    return sessionId;
  }

  // ---------------------------------------------------------------------------
  // Pre-navigation init scripts registry (isolated from HUMAN_CAPTURE_SCRIPT)
  // ---------------------------------------------------------------------------

  private registerInitScriptEntry(entry: {
    path: string;
    label: string;
    source: string;
    origin: "startup" | "runtime";
  }): RegisteredInitScript {
    const registered: RegisteredInitScript = {
      id: `init-${this.nextInitScriptSeq++}`,
      path: entry.path,
      label: entry.label,
      source: entry.source,
      origin: entry.origin,
    };
    this.initScripts.push(registered);
    return registered;
  }

  private toInitScriptInfo(entry: RegisteredInitScript): InitScriptInfo {
    return {
      id: entry.id,
      path: entry.path,
      label: entry.label,
      origin: entry.origin,
    };
  }

  /** Apply all registered init scripts to a single attached page session in registration order. */
  private async reapplyInitScripts(sessionId: string): Promise<void> {
    if (this.initScripts.length === 0) return;
    let idMap = this.sessionInitScriptIdentifiers.get(sessionId);
    if (!idMap) {
      idMap = new Map<string, string>();
      this.sessionInitScriptIdentifiers.set(sessionId, idMap);
    }
    // Snapshot the ordered list so concurrent mutations cannot corrupt iteration;
    // execute sequentially so script execution order matches registration order.
    const scripts = [...this.initScripts];
    for (const script of scripts) {
      if (!this.attachedTargets.has(sessionId)) {
        this.sessionInitScriptIdentifiers.delete(sessionId);
        return;
      }
      if (idMap.has(script.id)) continue;
      try {
        const res = await this.sendSessionCommand<{ identifier?: string }>(
          sessionId,
          "Page.addScriptToEvaluateOnNewDocument",
          { source: script.source },
        );
        if (!this.attachedTargets.has(sessionId)) {
          this.sessionInitScriptIdentifiers.delete(sessionId);
          return;
        }
        // Only record if the script is still registered (it may have been removed mid-await).
        const stillRegistered = this.initScripts.some((s) => s.id === script.id);
        if (res?.identifier) {
          if (stillRegistered) {
            idMap.set(script.id, res.identifier);
          } else {
            await this.sendSessionCommand(
              sessionId,
              "Page.removeScriptToEvaluateOnNewDocument",
              { identifier: res.identifier },
            ).catch(() => {});
          }
        }
      } catch {
        // Session may have detached mid-attach; cleanup happens on detach/teardown.
      }
    }
    if (!this.attachedTargets.has(sessionId) || idMap.size === 0) {
      if (!this.attachedTargets.has(sessionId)) {
        this.sessionInitScriptIdentifiers.delete(sessionId);
      }
    }
  }

  /** Return ordered metadata for all active user init scripts. */
  listInitScripts(): InitScriptInfo[] {
    return this.initScripts.map((entry) => this.toInitScriptInfo(entry));
  }

  /**
   * Register a pre-navigation init script and immediately install it on all
   * currently attached top-level page sessions.
   */
  async addInitScript(input: InitScriptInput): Promise<InitScriptInfo> {
    const entry = this.registerInitScriptEntry({
      path: input.path,
      label: input.label ?? input.path,
      source: input.source,
      origin: input.origin ?? "runtime",
    });
    const sessionIds = Array.from(new Set(this.sessions.values()));
    for (const sessionId of sessionIds) {
      if (!this.attachedTargets.has(sessionId)) continue;
      let idMap = this.sessionInitScriptIdentifiers.get(sessionId);
      if (!idMap) {
        idMap = new Map<string, string>();
        this.sessionInitScriptIdentifiers.set(sessionId, idMap);
      }
      if (idMap.has(entry.id)) continue;
      try {
        const res = await this.sendSessionCommand<{ identifier?: string }>(
          sessionId,
          "Page.addScriptToEvaluateOnNewDocument",
          { source: entry.source },
        );
        if (res?.identifier && this.attachedTargets.has(sessionId)) {
          idMap.set(entry.id, res.identifier);
        }
      } catch {
        // Session may have detached concurrently.
      }
    }
    return this.toInitScriptInfo(entry);
  }

  /**
   * Remove a single init script by ID from the registry and call
   * `Page.removeScriptToEvaluateOnNewDocument` on every attached session.
   */
  async removeInitScript(id: string): Promise<boolean> {
    const index = this.initScripts.findIndex((entry) => entry.id === id);
    if (index < 0) return false;
    this.initScripts.splice(index, 1);

    for (const [sessionId, idMap] of [...this.sessionInitScriptIdentifiers.entries()]) {
      const cdpIdentifier = idMap.get(id);
      if (cdpIdentifier === undefined) continue;
      idMap.delete(id);
      if (idMap.size === 0) {
        this.sessionInitScriptIdentifiers.delete(sessionId);
      }
      if (this.attachedTargets.has(sessionId)) {
        await this.sendSessionCommand(
          sessionId,
          "Page.removeScriptToEvaluateOnNewDocument",
          { identifier: cdpIdentifier },
        ).catch(() => {});
      }
    }
    return true;
  }

  /**
   * Remove all user-registered init scripts from the registry and every
   * attached session. Never removes internal `HUMAN_CAPTURE_SCRIPT`.
   */
  async clearInitScripts(): Promise<string[]> {
    const removedIds = this.initScripts.map((entry) => entry.id);
    this.initScripts = [];

    for (const [sessionId, idMap] of [...this.sessionInitScriptIdentifiers.entries()]) {
      this.sessionInitScriptIdentifiers.delete(sessionId);
      if (!this.attachedTargets.has(sessionId)) continue;
      for (const cdpIdentifier of idMap.values()) {
        await this.sendSessionCommand(
          sessionId,
          "Page.removeScriptToEvaluateOnNewDocument",
          { identifier: cdpIdentifier },
        ).catch(() => {});
      }
    }
    return removedIds;
  }

  // ---------------------------------------------------------------------------
  // Human action capture for trace
  // ---------------------------------------------------------------------------

  private static readonly HUMAN_CAPTURE_SCRIPT = `(function() {
    if (window.__bb_trace_installed) return;
    window.__bb_trace_installed = true;
    function report(data) {
      try { window.__bb_trace(JSON.stringify(data)); } catch(e) {}
    }
    function meta(el) {
      if (!el || !el.tagName) return {};
      return {
        tag: el.tagName,
        text: (el.innerText || '').slice(0, 80).trim(),
        role: el.getAttribute ? el.getAttribute('role') : undefined,
        selector: el.id ? '#' + el.id
          : el.className && typeof el.className === 'string' ? el.tagName.toLowerCase() + '.' + el.className.split(' ')[0]
          : el.tagName.toLowerCase(),
      };
    }
    document.addEventListener('click', function(e) {
      report({ action: 'click', ...meta(e.target), x: e.clientX, y: e.clientY });
    }, true);
    document.addEventListener('input', function(e) {
      report({ action: 'input', ...meta(e.target), value: e.target.value });
    }, true);
    document.addEventListener('keydown', function(e) {
      if (['Enter','Tab','Escape','Backspace','Delete'].indexOf(e.key) >= 0 || e.ctrlKey || e.metaKey) {
        report({ action: 'press', key: e.key, ...meta(e.target) });
      }
    }, true);
    document.addEventListener('submit', function(e) {
      report({ action: 'submit', ...meta(e.target) });
    }, true);
  })();`;

  /** Inject human action capture listeners into a tab via CDP binding. */
  async enableHumanCapture(targetId: string): Promise<void> {
    try {
      await this.sessionCommand(targetId, "Runtime.addBinding", { name: "__bb_trace" });
    } catch {
      // Binding may already exist
    }
    await this.sessionCommand(targetId, "Page.addScriptToEvaluateOnNewDocument", {
      source: CdpConnection.HUMAN_CAPTURE_SCRIPT,
    }).catch(() => {});
    // Also evaluate immediately for the current page
    await this.evaluate(targetId, CdpConnection.HUMAN_CAPTURE_SCRIPT, false).catch(() => {});
  }

  /** Get all targets via CDP Target.getTargets. */
  async getTargets(): Promise<CdpTargetInfo[]> {
    const result = await this.browserCommand<{
      targetInfos: Array<{
        targetId: string;
        type: string;
        title: string;
        url: string;
        browserContextId?: string;
      }>;
    }>("Target.getTargets");

    return (result.targetInfos || []).map((t) => ({
      id: t.targetId,
      type: t.type,
      title: t.title,
      url: t.url,
      ...(t.browserContextId ? { browserContextId: t.browserContextId } : {}),
    }));
  }

  /**
   * Resolve a CDP `frameId` (main frame, same-origin subframe, or OOPIF child frame)
   * to the owning page `targetId`.
   */
  resolveTargetIdForFrame(frameId: string): string | undefined {
    for (const [targetId, sessionId] of this.sessions) {
      if (this.sessionFrameContexts.get(sessionId)?.has(frameId)) {
        return targetId;
      }
    }
    for (const child of this.childSessions.values()) {
      if (
        child.frameIds.has(frameId) ||
        this.sessionFrameContexts.get(child.sessionId)?.has(frameId)
      ) {
        return child.parentTabTargetId;
      }
    }
    for (const tab of this.tabManager.allTabs()) {
      if (tab.targetId === frameId || tab.getFrameSession(frameId)) {
        return tab.targetId;
      }
    }
    return undefined;
  }

  private static isMissingBrowserContextError(error: unknown): boolean {
    const message = error instanceof Error ? error.message : String(error ?? "");
    return /browser\s*context.*not\s*found|failed\s+to\s+find\s+(?:browser\s+)?context|invalid\s+browser\s*context|no\s+browser\s*context|cannot\s+find\s+(?:browser\s+)?context|context\s+was\s+already\s+disposed/i.test(
      message,
    );
  }

  /**
   * Ensure a named isolated CDP browser context exists, creating it on demand
   * with `disposeOnDetach: true`. Concurrent calls for the same session name
   * share one creation promise, bound to the active socket generation.
   */
  async ensureSessionContext(sessionName: string): Promise<NamedSession> {
    const validName = validateSessionName(sessionName);
    const existing = this.tabManager.getSession(validName);
    if (existing) return existing;

    const inflight = this.creatingSessions.get(validName);
    if (inflight) return inflight;

    const generation = this.socketGeneration;
    const promise = (async () => {
      const created = await this.browserCommand<{ browserContextId: string }>(
        "Target.createBrowserContext",
        { disposeOnDetach: true },
      );
      if (this.socketGeneration !== generation) {
        throw new Error(`CDP connection closed while creating session "${validName}"`);
      }

      const sessionStagingDir = this.ensureSessionDownloadStagingDir(validName);
      await this.browserCommand("Browser.setDownloadBehavior", {
        behavior: "allowAndName",
        browserContextId: created.browserContextId,
        downloadPath: sessionStagingDir,
        eventsEnabled: true,
      }).catch(() => {});

      if (this.socketGeneration !== generation) {
        throw new Error(`CDP connection closed while configuring session "${validName}"`);
      }

      return this.tabManager.registerSession(validName, created.browserContextId);
    })();
    this.creatingSessions.set(validName, promise);
    try {
      return await promise;
    } finally {
      if (this.creatingSessions.get(validName) === promise) {
        this.creatingSessions.delete(validName);
      }
    }
  }

  /**
   * Dispose a named session's CDP browser context and clean up all tracked
   * tabs, trace files, download staging, and recordings owned by it.
   */
  async disposeSession(sessionName: string): Promise<{ existed: boolean; closedTabs: number }> {
    const validName = validateSessionName(sessionName);
    const inflight = this.creatingSessions.get(validName);
    if (inflight) {
      await inflight.catch(() => {});
    }

    const session = this.tabManager.getSession(validName);
    if (!session) {
      return { existed: false, closedTabs: 0 };
    }
    const ownedTargetIds = Array.from(session.targetIds);
    this.tabManager.removeSession(validName);

    try {
      await this.browserCommand("Target.disposeBrowserContext", {
        browserContextId: session.browserContextId,
      });
    } catch (error) {
      if (!CdpConnection.isMissingBrowserContextError(error)) {
        throw error;
      }
    } finally {
      for (const targetId of ownedTargetIds) {
        const sid = this.sessions.get(targetId);
        if (sid) {
          this.sessions.delete(targetId);
          this.attachedTargets.delete(sid);
          this.sessionFrameContexts?.delete(sid);
          this.rejectSessionCommandsForSession(sid, `Session closed: ${validName}`);
        }
        // Clean up any child OOPIF sessions owned by the disposed tab.
        if (this.childSessions) {
          for (const [childSid, childInfo] of [...this.childSessions.entries()]) {
            if (childInfo.parentTabTargetId === targetId) {
              this.cleanupChildSession(childSid, `Session closed: ${validName}`);
            }
          }
        }
        this.tabManager.removeTab(targetId);
        if (this.currentTargetId === targetId) {
          this.currentTargetId = undefined;
        }
      }
      this.tabManager.cleanupTraceSession(validName);
      this.tabManager.cleanupSessionDownloads(validName, `Session "${validName}" closed`);
      this.cleanupSessionDownloadStagingDir(validName);
      await this.recorder?.stopForSession(validName, this).catch(() => {});
    }

    return { existed: true, closedTabs: ownedTargetIds.length };
  }

  /** Determine which named session (if any) owns a target. */
  resolveTargetSession(target: CdpTargetInfo): string | undefined {
    const mapped = this.tabManager.getSessionForTarget(target.id);
    if (mapped) return mapped;
    if (target.browserContextId) {
      const byCtx = this.tabManager.getSessionByContextId(target.browserContextId);
      if (byCtx) {
        this.tabManager.assignTargetToSession(target.id, byCtx.name);
        return byCtx.name;
      }
    }
    return undefined;
  }

  /**
   * Ensure we have a valid page target and return it. Supports resolution by:
   *   - short ID string
   *   - full target ID string
   *   - numeric index
   *   - undefined (use session/global currentTargetId or first page in scope)
   *
   * When `sessionName` is provided, only targets belonging to that session are
   * accessible; referencing a tab owned by another session (or the default
   * session) fails with a clear cross-session error.
   */
  async ensurePageTarget(
    tabRef?: string | number,
    sessionName?: string,
  ): Promise<CdpTargetInfo> {
    const allPageTargets = (await this.getTargets()).filter((t) => t.type === "page");
    if (allPageTargets.length === 0) throw new Error("No page target found");

    // Check cross-session access when an explicit tabRef (shortId or targetId) is given.
    if (typeof tabRef === "string") {
      const resolvedGlobalId = this.tabManager.resolveShortId(tabRef);
      const matchedGlobal =
        (resolvedGlobalId ? allPageTargets.find((t) => t.id === resolvedGlobalId) : undefined) ??
        allPageTargets.find((t) => t.id === tabRef);
      if (matchedGlobal) {
        const owner = this.resolveTargetSession(matchedGlobal);
        if (sessionName && owner !== sessionName) {
          throw new Error(
            `Tab "${tabRef}" belongs to ${owner ? `session "${owner}"` : "the default session"}, ` +
              `not session "${sessionName}". Cross-session tab access is not allowed.`,
          );
        }
        if (!sessionName && owner) {
          throw new Error(
            `Tab "${tabRef}" belongs to session "${owner}", not the default session. ` +
              `Pass --session ${owner} to operate on it.`,
          );
        }
      }
    }

    const targets = sessionName
      ? allPageTargets.filter((t) => this.resolveTargetSession(t) === sessionName)
      : allPageTargets.filter((t) => this.resolveTargetSession(t) === undefined);

    if (targets.length === 0) {
      if (sessionName) {
        throw new Error(
          `No page target found in session "${sessionName}". ` +
            `Run 'bb-browser --session ${sessionName} open <url>' first.`,
        );
      }
      throw new Error("No page target found");
    }

    const activeSession = sessionName ? this.tabManager.getSession(sessionName) : undefined;
    const preferredTargetId = sessionName ? activeSession?.currentTargetId : this.currentTargetId;

    let target: CdpTargetInfo | undefined;

    if (typeof tabRef === "string") {
      // Try short ID first
      const resolvedTargetId = this.tabManager.resolveShortId(tabRef);
      if (resolvedTargetId) {
        target = targets.find((t) => t.id === resolvedTargetId);
      }
      // Then try full target ID
      if (!target) {
        target = targets.find((t) => t.id === tabRef);
      }
      // Then try as numeric index
      if (!target) {
        const num = Number(tabRef);
        if (!Number.isNaN(num)) {
          target = targets[num];
        }
      }
    } else if (typeof tabRef === "number") {
      target = targets[tabRef];
    } else if (preferredTargetId) {
      target = targets.find((t) => t.id === preferredTargetId);
    }

    if (typeof tabRef === "string" && !target) {
      const listCmd = sessionName
        ? `bb-browser --session ${sessionName} tab list`
        : "bb-browser tab list";
      throw new Error(
        `Tab not found: ${tabRef}\n` +
          `Run '${listCmd}' to see current tabs. ` +
          "If the tab list changed, the daemon may have restarted (on Windows, sandboxed shells can kill background daemons); " +
          "run 'bb-browser daemon --foreground' in a separate shell to keep it alive.",
      );
    }

    target ??= targets[0];
    if (sessionName) {
      this.tabManager.setSessionCurrentTarget(sessionName, target.id);
    } else {
      this.currentTargetId = target.id;
    }
    await this.attachAndEnable(target.id);
    return target;
  }

  /** Check if a session exists for a given targetId. */
  hasSession(targetId: string): boolean {
    return this.sessions.has(targetId);
  }

  // ---------------------------------------------------------------------------
  // CDP command sending
  // ---------------------------------------------------------------------------

  private dispatchRpcCommand<T>(
    socket: WebSocket,
    method: string,
    params: JsonObject,
    budget: number,
    sessionId?: string,
  ): Promise<T> {
    const id = this.nextId++;
    const payload =
      sessionId !== undefined
        ? JSON.stringify({ id, method, params, sessionId })
        : JSON.stringify({ id, method, params });
    return new Promise<T>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const cleanup = () => {
        if (timer) clearTimeout(timer);
        timer = undefined;
        if (sessionId !== undefined) {
          this.sessionPending.delete(id);
        } else {
          this.pending.delete(id);
        }
      };

      if (sessionId !== undefined) {
        // The connection's single `message` listener routes the reply here by
        // id (and sessionId/socket); no per-command socket listener is attached.
        this.sessionPending.set(id, {
          socket,
          sessionId,
          method,
          resolve: resolve as (value: unknown) => void,
          reject,
          cleanup,
        });
      } else {
        this.pending.set(id, {
          socket,
          resolve: resolve as (v: unknown) => void,
          reject,
          method,
          cleanup,
        });
      }

      // An abnormal socket that never emits close still gets a bounded wait.
      // The timer is cleared on every other settling path and unref'd so a
      // daemon shutdown is not held open by a command budget.
      timer = setTimeout(() => {
        cleanup();
        reject(new Error(`${method}: timed out after ${budget}ms`));
      }, budget);
      timer.unref?.();

      try {
        socket.send(payload);
      } catch (error) {
        cleanup();
        reject(error);
      }
    });
  }

  /** Send a browser-level CDP command. */
  async browserCommand<T = unknown>(method: string, params: JsonObject = {}): Promise<T> {
    const socket = this.socket;
    if (!socket) throw new Error("CDP not connected");
    if (socket.readyState !== WebSocket.OPEN) {
      throw new Error("CDP connection closed");
    }
    return this.dispatchRpcCommand<T>(socket, method, params, this.commandTimeoutMs);
  }

  /**
   * Send a session-level CDP command (flat protocol).
   *
   * `timeoutMs` overrides the connection-wide command budget for this call
   * (eval --timeout, #183). Omitted, `commandTimeoutMs` applies.
   */
  async sessionCommand<T = unknown>(
    targetId: string,
    method: string,
    params: JsonObject = {},
    timeoutMs?: number,
  ): Promise<T> {
    if (!this.socket) throw new Error("CDP not connected");
    const inflight = this.attaching.get(targetId);
    if (inflight) {
      await inflight;
    }
    const sessionId =
      this.sessions.get(targetId) ?? (await this.attachAndEnable(targetId));
    return this.sendSessionCommand<T>(sessionId, method, params, timeoutMs);
  }

  /**
   * Send a command on an explicit flat session id without sessionCommand()'s
   * attach fallback. attachAndEnableNow() uses this while its own promise is
   * registered in `attaching`: if Target.detachedFromTarget clears
   * `sessions[targetId]` mid-enable, falling back to attachAndEnable() would
   * await the in-flight promise from inside itself (#150).
   */
  private sendSessionCommand<T = unknown>(
    sessionId: string,
    method: string,
    params: JsonObject = {},
    timeoutMs?: number,
  ): Promise<T> {
    // An attach can await; take the socket that will actually carry this command.
    // Responses and teardown are then matched against that instance, not
    // whatever `this.socket` happens to be when the reply arrives.
    const socket = this.socket;
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error("CDP connection closed"));
    }
    return this.dispatchRpcCommand<T>(
      socket,
      method,
      params,
      timeoutMs ?? this.commandTimeoutMs,
      sessionId,
    );
  }

  /**
   * Send a page-scoped command on the target's CDP session.
   */
  async pageCommand<T = unknown>(
    targetId: string,
    method: string,
    params: JsonObject = {},
  ): Promise<T> {
    return this.sessionCommand<T>(targetId, method, params);
  }

  /**
   * Return all live child OOPIF sessions attached under `targetId`.
   */
  getChildSessionsForTab(targetId: string): ChildSessionInfo[] {
    const result: ChildSessionInfo[] = [];
    for (const child of this.childSessions.values()) {
      if (child.parentTabTargetId === targetId) {
        result.push(child);
      }
    }
    return result;
  }

  /**
   * Resolve which CDP session owns `frameId` in `targetId`.
   * Returns `{ sessionId, targetId, isOopif }` or `null` if the frame's OOPIF
   * session is no longer attached.
   */
  resolveFrameSession(
    targetId: string,
    frameId?: string | null,
  ): { sessionId: string; targetId: string; isOopif: boolean } | null {
    if (frameId) {
      const tab = this.tabManager.getTab(targetId);
      const mapped = tab?.getFrameSession(frameId);
      if (mapped?.isOopif) {
        const liveChild = this.childSessions.get(mapped.sessionId);
        if (!liveChild) return null;
        return {
          sessionId: liveChild.sessionId,
          targetId: liveChild.targetId,
          isOopif: true,
        };
      }
      // Also search live child sessions directly in case frameSessions was not yet refreshed.
      for (const child of this.childSessions.values()) {
        if (
          child.parentTabTargetId === targetId &&
          (child.rootFrameId === frameId ||
            child.targetId === frameId ||
            child.frameIds.has(frameId))
        ) {
          return {
            sessionId: child.sessionId,
            targetId: child.targetId,
            isOopif: true,
          };
        }
      }
    }
    const pageSessionId = this.sessions.get(targetId);
    if (!pageSessionId) return null;
    return { sessionId: pageSessionId, targetId, isOopif: false };
  }

  /** Wait for an OOPIF child session's bounded domain-enable batch to settle. */
  async waitForSessionReady(sessionId: string): Promise<void> {
    const enabling = this.childSessionEnabling.get(sessionId);
    if (enabling) {
      await enabling;
    }
  }

  /**
   * Send a CDP command directly to a specific flat sessionId (page or OOPIF).
   */
  async sendToSession<T = unknown>(
    sessionId: string,
    method: string,
    params: JsonObject = {},
    timeoutMs?: number,
  ): Promise<T> {
    await this.waitForSessionReady(sessionId);
    return this.sendSessionCommand<T>(sessionId, method, params, timeoutMs);
  }

  private async runRuntimeEvaluate<TResult>(
    transport: (
      params: JsonObject,
    ) => Promise<{
      result: TResult;
      exceptionDetails?: { text?: string; exception?: { description?: string } };
    }>,
    expression: string,
    returnByValue: boolean,
    contextId?: number,
  ): Promise<TResult> {
    const params: JsonObject = {
      expression,
      awaitPromise: true,
      returnByValue,
    };
    if (contextId !== undefined) params.contextId = contextId;
    const result = await transport(params);
    if (result.exceptionDetails) {
      throw new Error(
        result.exceptionDetails.exception?.description ||
          result.exceptionDetails.text ||
          "Runtime.evaluate failed",
      );
    }
    return result.result;
  }

  /**
   * Evaluate JavaScript expression on a target.
   *
   * `contextId` targets a specific execution context (e.g. the active iframe);
   * when omitted, evaluation runs in the page's default main-frame context.
   */
  async evaluate<T>(
    targetId: string,
    expression: string,
    returnByValue = true,
    contextId?: number,
  ): Promise<T> {
    const remote = await this.runRuntimeEvaluate<{ type?: string; value?: T; objectId?: string }>(
      (params) => this.sessionCommand(targetId, "Runtime.evaluate", params),
      expression,
      returnByValue,
      contextId,
    );
    return (remote.value ?? remote) as T;
  }

  /**
   * Evaluate JavaScript expression on a specific CDP session (page or OOPIF).
   */
  async evaluateInSession<T>(
    sessionId: string,
    expression: string,
    returnByValue = true,
    contextId?: number,
    timeoutMs?: number,
  ): Promise<T> {
    const remote = await this.runRuntimeEvaluate<{ type?: string; value?: T; objectId?: string }>(
      (params) => this.sendToSession(sessionId, "Runtime.evaluate", params, timeoutMs),
      expression,
      returnByValue,
      contextId,
    );
    return (remote.value ?? remote) as T;
  }

  /**
   * Default execution context id of `frameId` in `targetId`, or undefined when
   * the frame is not (or no longer) backed by a live default context.
   * Checks both the page session and any attached OOPIF child session.
   */
  getFrameExecutionContextId(targetId: string, frameId: string): number | undefined {
    const resolved = this.resolveFrameSession(targetId, frameId);
    if (resolved) {
      const ctx = this.sessionFrameContexts.get(resolved.sessionId)?.get(frameId);
      if (ctx !== undefined) return ctx;
    }
    const pageSessionId = this.sessions.get(targetId);
    if (pageSessionId) {
      const ctx = this.sessionFrameContexts.get(pageSessionId)?.get(frameId);
      if (ctx !== undefined) return ctx;
    }
    for (const child of this.childSessions.values()) {
      if (child.parentTabTargetId !== targetId) continue;
      const ctx = this.sessionFrameContexts.get(child.sessionId)?.get(frameId);
      if (ctx !== undefined) return ctx;
    }
    return undefined;
  }

  /**
   * Evaluate an expression and return a JSON-safe serialized result for the
   * `eval` command. Unlike `evaluate()`, non-JSON values are mapped to an
   * envelope (see eval-serialize.ts) instead of leaking the raw RemoteObject.
   *
   * `contextId` targets a non-default execution context (the active frame set
   * by `frame`); omitted, the command runs in the page's default context.
   */
  async evaluateJsonSafe(
    targetId: string,
    expression: string,
    contextId?: number,
    timeoutMs?: number,
  ): Promise<unknown> {
    const remote = await this.runRuntimeEvaluate<RawRemoteObject>(
      (params) => this.sessionCommand(targetId, "Runtime.evaluate", params, timeoutMs),
      expression,
      true,
      contextId,
    );
    return serializeRemoteObject(remote);
  }

  /**
   * Evaluate an expression on an explicit CDP session (e.g. an OOPIF child
   * session) and return a JSON-safe serialized result for `eval`.
   */
  async evaluateJsonSafeInSession(
    sessionId: string,
    expression: string,
    contextId?: number,
    timeoutMs?: number,
  ): Promise<unknown> {
    const remote = await this.runRuntimeEvaluate<RawRemoteObject>(
      (params) => this.sendToSession(sessionId, "Runtime.evaluate", params, timeoutMs),
      expression,
      true,
      contextId,
    );
    return serializeRemoteObject(remote);
  }
}
