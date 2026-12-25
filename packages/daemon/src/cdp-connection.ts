/**
 * CdpConnection — manages the browser-level WebSocket to Chrome DevTools
 * Protocol. Handles target discovery, auto-attach, session multiplexing,
 * and routes per-target session events to the TabStateManager.
 *
 * Merged from cli/cdp-client.ts (connection management) and
 * cli/cdp-monitor.ts (persistent connection + event listening).
 */

import { request as httpRequest } from "node:http";
import WebSocket from "ws";
import { COMMAND_TIMEOUT } from "@bb-browser/shared";
import { TabStateManager, type TabState } from "./tab-state.js";
import { respondToPausedRequest, syncFetchInterception, withRouteLock } from "./network-routes.js";
import { applyEmulationState } from "./emulation.js";
import { serializeRemoteObject, type RawRemoteObject } from "./eval-serialize.js";
import {
  describeChromeUnavailable,
  type ManagedChromeStatus,
} from "./chrome-supervisor.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

type JsonObject = Record<string, unknown>;

interface PendingCommand {
  resolve: (value: unknown) => void;
  reject: (reason?: unknown) => void;
  method: string;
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
}

// ---------------------------------------------------------------------------
// Stealth — hide headless/automation fingerprints
// ---------------------------------------------------------------------------

const STEALTH_SCRIPT = `
(() => {
  if (window.__bbStealthApplied) return;
  try { Object.defineProperty(window, '__bbStealthApplied', { value: true, configurable: false }); }
  catch (e) { window.__bbStealthApplied = true; }

  const define = (obj, name, value) => {
    try {
      Object.defineProperty(obj, name, { get: () => value, configurable: true });
    } catch (e) {}
  };

  try {
    define(Navigator.prototype, 'webdriver', false);
  } catch (e) {}
  define(navigator, 'webdriver', false);
  define(navigator, 'languages', ['zh-CN', 'zh', 'en-US', 'en']);
  define(navigator, 'language', 'zh-CN');
  define(navigator, 'platform', 'MacIntel');
  define(navigator, 'hardwareConcurrency', 8);
  define(navigator, 'deviceMemory', 8);

  const fakePlugin = (name, filename, description) => {
    const plugin = { name, filename, description, length: 1 };
    plugin[0] = { type: 'application/pdf', suffixes: 'pdf', description, enabledPlugin: plugin };
    return plugin;
  };
  try {
    const plugins = [
      fakePlugin('PDF Viewer', 'internal-pdf-viewer', 'Portable Document Format'),
      fakePlugin('Chrome PDF Viewer', 'internal-pdf-viewer', 'Portable Document Format'),
      fakePlugin('Chromium PDF Viewer', 'internal-pdf-viewer', 'Portable Document Format'),
      fakePlugin('Microsoft Edge PDF Viewer', 'internal-pdf-viewer', 'Portable Document Format'),
      fakePlugin('WebKit built-in PDF', 'internal-pdf-viewer', 'Portable Document Format'),
    ];
    plugins.item = (i) => plugins[i] || null;
    plugins.namedItem = (name) => plugins.find((p) => p.name === name) || null;
    plugins.refresh = () => {};
    Object.setPrototypeOf(plugins, PluginArray.prototype);
    define(navigator, 'plugins', plugins);

    const mimeTypes = [{
      type: 'application/pdf',
      suffixes: 'pdf',
      description: 'Portable Document Format',
      enabledPlugin: plugins[0],
    }];
    mimeTypes.item = (i) => mimeTypes[i] || null;
    mimeTypes.namedItem = (name) => mimeTypes.find((m) => m.type === name) || null;
    Object.setPrototypeOf(mimeTypes, MimeTypeArray.prototype);
    define(navigator, 'mimeTypes', mimeTypes);
  } catch (e) {}

  try {
    window.chrome = window.chrome || {};
    window.chrome.runtime = window.chrome.runtime || {};
    window.chrome.app = window.chrome.app || {
      isInstalled: false,
      InstallState: { DISABLED: 'disabled', INSTALLED: 'installed', NOT_INSTALLED: 'not_installed' },
      RunningState: { CANNOT_RUN: 'cannot_run', READY_TO_RUN: 'ready_to_run', RUNNING: 'running' },
    };
    window.chrome.csi = window.chrome.csi || function () { return { onloadT: Date.now(), startE: Date.now() }; };
    window.chrome.loadTimes = window.chrome.loadTimes || function () { return {}; };
  } catch (e) {}

  try {
    const origQuery = navigator.permissions && navigator.permissions.query;
    if (origQuery) {
      navigator.permissions.query = (params) =>
        params && params.name === 'notifications'
          ? Promise.resolve({ state: Notification.permission || 'prompt', onchange: null })
          : origQuery.call(navigator.permissions, params);
    }
  } catch (e) {}

  const overrideGetParameter = (proto) => {
    if (!proto || !proto.getParameter) return;
    const original = proto.getParameter;
    proto.getParameter = function (param) {
      if (param === 37445) return 'Intel Inc.';
      if (param === 37446) return 'Intel Iris OpenGL Engine';
      return original.apply(this, [param]);
    };
  };
  try { overrideGetParameter(WebGLRenderingContext.prototype); } catch (e) {}
  try { overrideGetParameter(WebGL2RenderingContext.prototype); } catch (e) {}

  try {
    if (typeof Notification !== 'undefined') {
      define(Notification, 'permission', 'default');
      Notification.requestPermission = function () {
        return new Promise((resolve) => setTimeout(() => resolve('default'), 120));
      };
    }
  } catch (e) {}

  // Per-session stable seed for canvas/WebGL/audio fingerprint noise
  const seed = (() => {
    if (window.__bbSeed !== undefined) return window.__bbSeed;
    const value = Math.floor(Math.random() * 251) + 1;
    try { Object.defineProperty(window, '__bbSeed', { value, configurable: false }); } catch (e) { window.__bbSeed = value; }
    return value;
  })();

  try {
    const stamped = new WeakSet();
    const stampNoise = (canvas) => {
      if (!canvas || canvas.width <= 0 || canvas.height <= 0) return;
      if (stamped.has(canvas)) return;
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      try {
        const x = canvas.width - 1;
        const y = canvas.height - 1;
        ctx.save();
        ctx.globalCompositeOperation = 'source-over';
        ctx.fillStyle = 'rgba(' + seed + ',' + ((seed * 37) & 255) + ',' + ((seed * 53) & 255) + ',0.005)';
        ctx.fillRect(x, y, 1, 1);
        ctx.restore();
        stamped.add(canvas);
      } catch (e) {}
    };
    const origToDataURL = HTMLCanvasElement.prototype.toDataURL;
    HTMLCanvasElement.prototype.toDataURL = function () {
      stampNoise(this);
      return origToDataURL.apply(this, arguments);
    };
    const origToBlob = HTMLCanvasElement.prototype.toBlob;
    if (origToBlob) {
      HTMLCanvasElement.prototype.toBlob = function () {
        stampNoise(this);
        return origToBlob.apply(this, arguments);
      };
    }
    const origGetImageData = CanvasRenderingContext2D.prototype.getImageData;
    CanvasRenderingContext2D.prototype.getImageData = function () {
      const data = origGetImageData.apply(this, arguments);
      if (data && data.data && data.data.length >= 4) {
        const i = data.data.length - 4;
        data.data[i] = (data.data[i] + seed) & 0xff;
        data.data[i + 1] = (data.data[i + 1] + ((seed * 37) & 0xff)) & 0xff;
        data.data[i + 2] = (data.data[i + 2] + ((seed * 53) & 0xff)) & 0xff;
      }
      return data;
    };
  } catch (e) {}

  try {
    const audioMutated = new WeakSet();
    const origGetChannelData = AudioBuffer.prototype.getChannelData;
    AudioBuffer.prototype.getChannelData = function (channel) {
      const data = origGetChannelData.call(this, channel);
      if (data && data.length >= 1 && !audioMutated.has(this)) {
        data[0] = data[0] + ((seed - 128) * 1e-7);
        audioMutated.add(this);
      }
      return data;
    };
  } catch (e) {}

  try {
    const wrapReadPixels = (proto) => {
      if (!proto || !proto.readPixels) return;
      const original = proto.readPixels;
      proto.readPixels = function () {
        original.apply(this, arguments);
        const pixels = arguments[6];
        if (pixels && pixels.length >= 4) {
          pixels[0] = (pixels[0] + seed) & 0xff;
          pixels[1] = (pixels[1] + ((seed * 37) & 0xff)) & 0xff;
          pixels[2] = (pixels[2] + ((seed * 53) & 0xff)) & 0xff;
        }
      };
    };
    wrapReadPixels(WebGLRenderingContext.prototype);
    wrapReadPixels(WebGL2RenderingContext.prototype);
  } catch (e) {}
})();
`;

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

function fetchJson(url: string, timeoutMs: number = CONNECT_ATTEMPT_TIMEOUT_MS): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(url, { method: "GET" }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
      res.on("end", () => {
        const raw = Buffer.concat(chunks).toString("utf8");
        if ((res.statusCode ?? 500) >= 400) {
          reject(new Error(`HTTP ${res.statusCode ?? 500}: ${raw}`));
          return;
        }
        try {
          resolve(JSON.parse(raw));
        } catch (error) {
          reject(error);
        }
      });
    });
    // Server accepted the connection but never finished responding.
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`Timed out after ${timeoutMs}ms talking to ${url}`));
    });
    req.on("error", reject);
    req.end();
  });
}

function connectWebSocket(url: string, timeoutMs: number = CONNECT_ATTEMPT_TIMEOUT_MS): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { handshakeTimeout: timeoutMs });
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
function recordDialogOpening(tab: TabState, params: JsonObject): void {
  tab.pendingDialog = {
    type: String(params.type ?? "alert"),
    message: String(params.message ?? ""),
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

export interface CdpConnectionOptions {
  /** Reconnect automatically after an unexpected socket close. Default true. */
  autoReconnect?: boolean;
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
  /** Current managed-Chrome lifecycle state, used for actionable 503 hints. */
  chromeStatus?: () => ManagedChromeStatus | null;
  /** Called after a successful connect/reconnect. */
  onConnectionSuccess?: () => void;
  /** Called after a failed connect attempt; `everConnected` is pre-failure state. */
  onConnectionFailure?: (error: unknown, everConnected: boolean) => void;
}

export class CdpConnection {
  private socket: WebSocket | null = null;
  private pending = new Map<number, PendingCommand>();
  /** id -> session command, so a dead socket can settle all of them at once. */
  private sessionPending = new Map<number, PendingSessionCommand>();
  private nextId = 1;

  /** targetId -> sessionId (flat-mode) */
  private sessions = new Map<string, string>();
  /** sessionId -> targetId */
  private attachedTargets = new Map<string, string>();
  /**
   * targetId -> in-flight attach+enable. `sessions` is populated as soon as the
   * attach response (or Target.attachedToTarget event) arrives, before the
   * domains are enabled; concurrent callers must await this promise instead of
   * treating an existing session as ready (#150).
   */
  private attaching = new Map<string, Promise<string>>();
  /**
   * targetId -> frameId -> default execution context id (from
   * `Runtime.executionContextCreated`). `Runtime.evaluate` takes a `contextId`,
   * not a `frameId`, so `eval` after `frame <selector>` reads it from here.
   * Cleared/rebuilt with each attach session and on execution-context events.
   */
  private frameExecutionContexts = new Map<string, Map<string, number>>();

  readonly host: string;
  readonly port: number;
  readonly browserWebSocketUrl: string | undefined;
  readonly tabManager: TabStateManager;

  /** Current (most recently selected) target ID. */
  currentTargetId: string | undefined;

  private connectionPromise: Promise<void> | null = null;
  private _connected = false;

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

  constructor(
    host: string,
    port: number,
    tabManager: TabStateManager,
    browserWebSocketUrl?: string,
    options: CdpConnectionOptions = {},
  ) {
    this.host = host;
    this.port = port;
    this.browserWebSocketUrl = browserWebSocketUrl;
    this.tabManager = tabManager;
    this.autoReconnect = options.autoReconnect ?? true;
    this.reconnectDelays = options.reconnectDelaysMs ?? CDP_RECONNECT_DELAYS_MS;
    this.connectAttemptTimeoutMs = options.connectAttemptTimeoutMs ?? CONNECT_ATTEMPT_TIMEOUT_MS;
    this.commandTimeoutMs = options.commandTimeoutMs ?? COMMAND_TIMEOUT;
    this.attachEnableTimeoutMs = options.attachEnableTimeoutMs ?? ATTACH_ENABLE_TIMEOUT_MS;
    this.chromeStatus = options.chromeStatus;
    this.onConnectionSuccess = options.onConnectionSuccess;
    this.onConnectionFailure = options.onConnectionFailure;
  }

  get connected(): boolean {
    return this._connected && this.socket !== null && this.socket.readyState === WebSocket.OPEN;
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
      this.lastError = err instanceof Error ? err.message : String(err);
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
      if (this.shouldReconnect()) this.scheduleReconnect();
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

    for (const p of this.pending.values()) {
      p.reject(new Error("CDP connection closed"));
    }
    this.pending.clear();

    // A session command promised a reply from *this* socket. Once it is gone
    // no reply can arrive, so settle those promises now instead of leaving the
    // caller (and its message listener) waiting forever.
    this.rejectSessionCommands(socket ?? undefined);

    // Sessions died with the socket, and target ids change when Chrome comes
    // back; drop the maps instead of letting them leak into the next
    // connection's bookkeeping.
    this.sessions.clear();
    this.attachedTargets.clear();
    this.attaching.clear();
    this.frameExecutionContexts.clear();
    this.currentTargetId = undefined;

    try {
      socket?.close();
    } catch {}
  }

  /**
   * Settle every session command sent on `socket` (all of them when no socket
   * is given). Each entry's cleanup cancels its timer and drops its registry
   * entry, so a dead socket never accumulates waiters across reconnects.
   */
  private rejectSessionCommands(socket?: WebSocket): void {
    const entries = [...this.sessionPending.values()].filter(
      (entry) => !socket || entry.socket === socket,
    );
    const error = new Error("CDP connection closed");
    for (const entry of entries) {
      entry.cleanup();
      entry.reject(error);
    }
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
  private scheduleReconnect(): void {
    if (!this.shouldReconnect() || this.reconnectTimer !== null || this._connected) return;

    this.attemptsSinceConnect += 1;
    const delay = nextReconnectDelay(this.attemptsSinceConnect, this.reconnectDelays);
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
        `http://${this.host}:${this.port}/json/version`,
        this.connectAttemptTimeoutMs,
      )) as JsonObject;
      wsUrl = versionData.webSocketDebuggerUrl as string | undefined;
    }
    if (typeof wsUrl !== "string" || !wsUrl) {
      throw new Error("CDP endpoint missing webSocketDebuggerUrl");
    }

    const ws = await connectWebSocket(wsUrl, this.connectAttemptTimeoutMs);
    this.assertAttemptActive(attemptId);
    this.socket = ws;
    this._connected = true;
    this.setupListeners(ws);
    try {
      // Discover + auto-attach existing page targets
      await this.browserCommand("Target.setDiscoverTargets", { discover: true });
      this.assertAttemptActive(attemptId);
      const result = await this.browserCommand<{
        targetInfos: Array<{ targetId: string; type: string; title: string; url: string }>;
      }>("Target.getTargets");
      this.assertAttemptActive(attemptId);

      const pages = (result.targetInfos || []).filter((t) => t.type === "page");
      for (const page of pages) {
        await this.attachAndEnable(page.targetId).catch(() => {});
        // Every iteration yields, so the budget can fire here. Without this the
        // abandoned attempt would keep attaching, reconcile tab state and resolve
        // ready-waiters on a socket it no longer owns.
        this.assertAttemptActive(attemptId);
      }

      // Reconcile tab state with what Chrome actually has. After a restart every
      // target id changes, so entries from the previous connection would surface
      // as ghost tabs in `tab list`.
      const liveIds = new Set(pages.map((page) => page.targetId));
      for (const tab of this.tabManager.allTabs()) {
        if (!liveIds.has(tab.targetId)) this.tabManager.removeTab(tab.targetId);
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
          this.sessions.set(targetId, sessionId);
          this.attachedTargets.set(sessionId, targetId);

          // Re-enable CDP domains on the new session. This handles same-tab
          // navigation where Chrome detaches the old session and creates a new
          // one — CDP domains (Network, Runtime, etc.) must be re-enabled.
          const existingTab = this.tabManager.getTab(targetId);
          if (existingTab) {
            // A new session replaces the old one; context ids from the old
            // session are dead and will be re-emitted by Runtime.enable below.
            this.frameExecutionContexts.delete(targetId);
            // A new session replaces the old one; requests still marked
            // in-flight from it will never emit loadingFinished here.
            existingTab.clearPendingNetworkRequests();
            this.sessionCommand(targetId, "Page.enable").catch(() => {});
            this.sessionCommand(targetId, "Runtime.enable").catch(() => {});
            this.sessionCommand(targetId, "Network.enable").catch(() => {});
            this.sessionCommand(targetId, "DOM.enable").catch(() => {});
            this.sessionCommand(targetId, "Accessibility.enable").catch(() => {});

            // Fetch rules do not survive the session, so re-install them
            this.reapplyNetworkRoutes(targetId);
            // Active emulation overrides do not survive session replacement either
            void this.reapplyEmulation(targetId);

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
          const targetId = this.attachedTargets.get(sessionId);
          if (targetId) {
            this.sessions.delete(targetId);
            this.attachedTargets.delete(sessionId);
            this.frameExecutionContexts.delete(targetId);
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
          this.attachAndEnable(newTargetId).catch(() => {});

          // Auto-join trace session if opener is being traced
          const session = this.tabManager.traceSession;
          if (session?.active && openerId && session.tracedTabs.has(openerId)) {
            session.tracedTabs.add(newTargetId);
            // Enable human capture on the new tab (delay to let attach complete)
            setTimeout(() => {
              this.enableHumanCapture(newTargetId).catch(() => {});
            }, 500);
          }
        }
        return;
      }

      if (message.method === "Target.targetDestroyed") {
        const params = message.params as JsonObject;
        const targetId = params.targetId;
        if (typeof targetId === "string") {
          const sessionId = this.sessions.get(targetId);
          if (sessionId) {
            this.sessions.delete(targetId);
            this.attachedTargets.delete(sessionId);
            this.frameExecutionContexts.delete(targetId);
            // No reply will ever arrive for commands sent to the closed tab.
            this.rejectSessionCommandsForSession(sessionId, `Target closed: ${targetId}`);
          }
          this.tabManager.removeTab(targetId);
          if (this.currentTargetId === targetId) {
            this.currentTargetId = undefined;
          }
        }
        return;
      }

      // Flat protocol: session events carry sessionId directly
      if (typeof message.sessionId === "string" && typeof message.method === "string") {
        const targetId = this.attachedTargets.get(message.sessionId as string);
        if (targetId) {
          this.handleSessionEvent(targetId, message).catch(() => {});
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
  private handleCommandResponse(ws: WebSocket, message: JsonObject): void {
    const id = message.id as number;
    const p = this.pending.get(id);
    if (p) {
      this.pending.delete(id);
      if (message.error) {
        p.reject(
          new Error(
            `${p.method}: ${(message.error as JsonObject).message ?? "Unknown CDP error"}`,
          ),
        );
      } else {
        p.resolve(message.result);
      }
      return;
    }

    const entry = this.sessionPending.get(id);
    if (!entry) return;
    if (entry.socket !== ws) return;
    if (message.sessionId !== undefined && message.sessionId !== entry.sessionId) return;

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

  // ---------------------------------------------------------------------------
  // Session event routing (network, console, errors, dialog)
  // ---------------------------------------------------------------------------

  /**
   * Answer a request paused by the Fetch domain (`network route`).
   *
   * Delegates the decision to network-routes so the behaviour is unit-testable;
   * an unanswered pause would hang the page, so a tab without state still gets a
   * `Fetch.continueRequest`.
   */
  private async handleFetchPaused(
    targetId: string,
    requestId: string,
    url: string,
    method?: string,
  ): Promise<void> {
    const tab = this.tabManager.getTab(targetId);
    await respondToPausedRequest(
      (cdpMethod, params) => this.sessionCommand(targetId, cdpMethod, params),
      tab?.networkRoutes ?? [],
      requestId,
      url,
      method,
    );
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
  private reapplyNetworkRoutes(targetId: string, sessionId?: string): void {
    const tab = this.tabManager.getTab(targetId);
    if (!tab) return;
    // When called from attachAndEnableNow, stay on the explicit session so a
    // detach mid-attach cannot bounce back into the in-flight attach promise.
    const send = sessionId
      ? (method: string, params: JsonObject) => this.sendSessionCommand(sessionId, method, params)
      : (method: string, params: JsonObject) => this.sessionCommand(targetId, method, params);
    void withRouteLock(tab, async () => {
      // A brand-new session never has Fetch enabled.
      tab.fetchEnabled = false;
      const applied = await syncFetchInterception(send, tab);
      if (applied.error) tab.fetchEnabled = false;
    });
  }

  /**
   * Re-apply active CDP emulation overrides (viewport, device preset, touch,
   * user agent, CSS media) on a freshly created session. No-op when the tab
   * has no active emulation state so default tabs never emit Emulation.* calls.
   */
  private async reapplyEmulation(targetId: string, sessionId?: string): Promise<void> {
    const tab = this.tabManager.getTab(targetId);
    if (!tab?.emulation) return;
    const send = sessionId
      ? (method: string, params: JsonObject) => this.sendSessionCommand(sessionId, method, params)
      : (method: string, params: JsonObject) => this.sessionCommand(targetId, method, params);
    try {
      await applyEmulationState(send, tab.emulation);
    } catch {
      // Session may detach mid-attach; ignore so attach failure is handled by caller.
    }
  }

  private async handleSessionEvent(targetId: string, event: JsonObject): Promise<void> {
    const method = event.method;
    const params = (event.params ?? {}) as JsonObject;
    if (typeof method !== "string") return;

    // Execution-context bookkeeping for `eval` inside a selected frame.
    // Runtime.enable re-emits every existing context before its reply, and a
    // replaced session re-enables Runtime, so the map is complete from attach on.
    if (method === "Runtime.executionContextCreated") {
      const context = params.context as JsonObject | undefined;
      const auxData = context?.auxData as JsonObject | undefined;
      const contextId = context?.id;
      const frameId = auxData?.frameId;
      if (
        typeof contextId === "number" &&
        auxData?.isDefault === true &&
        typeof frameId === "string"
      ) {
        let byFrame = this.frameExecutionContexts.get(targetId);
        if (!byFrame) {
          byFrame = new Map();
          this.frameExecutionContexts.set(targetId, byFrame);
        }
        byFrame.set(frameId, contextId);
      }
      return;
    }
    if (method === "Runtime.executionContextDestroyed") {
      const contextId = params.executionContextId;
      const byFrame = this.frameExecutionContexts.get(targetId);
      if (byFrame && typeof contextId === "number") {
        for (const [frameId, id] of byFrame) {
          if (id === contextId) byFrame.delete(frameId);
        }
        if (byFrame.size === 0) this.frameExecutionContexts.delete(targetId);
      }
      return;
    }
    if (method === "Runtime.executionContextsCleared") {
      this.frameExecutionContexts.delete(targetId);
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
      await this.handleFetchPaused(targetId, requestId, url, requestMethod);
      return;
    }

    const tab = this.tabManager.getTab(targetId);
    if (!tab) return;

    // Dialog handling
    if (method === "Page.javascriptDialogOpening") {
      recordDialogOpening(tab, params);
      if (tab.dialogHandler) {
        // 处理失败会抛出，pendingDialog 保持不变，后续 `dialog` 命令还能重试。
        await this.sessionCommand(targetId, "Page.handleJavaScriptDialog", {
          accept: tab.dialogHandler.accept,
          ...(tab.dialogHandler.promptText !== undefined
            ? { promptText: tab.dialogHandler.promptText }
            : {}),
        });
        tab.pendingDialog = null;
      }
      return;
    }

    // Chrome 在对话框关闭（无论是被处理还是被页面自己关掉）后发这个事件，
    // 是 pendingDialog 的权威清除点。
    if (method === "Page.javascriptDialogClosed") {
      tab.pendingDialog = null;
      return;
    }

    // Network events
    if (method === "Network.requestWillBeSent") {
      const requestId = typeof params.requestId === "string" ? params.requestId : undefined;
      const request = params.request as JsonObject | undefined;
      if (!requestId || !request) return;
      const url = String(request.url ?? "");
      const reqMethod = String(request.method ?? "GET");
      const resourceType = String(params.type ?? "Other");
      const headers = normalizeHeaders(request.headers);
      const body = typeof request.postData === "string" ? request.postData : undefined;
      tab.addNetworkRequest(requestId, {
        url,
        method: reqMethod,
        type: resourceType,
        timestamp: Math.round(Number(params.timestamp ?? Date.now()) * 1000),
        requestHeaders: headers,
        requestBody: body,
      });
      // Push to trace timeline
      if (this.tabManager.isTraced(targetId)) {
        const now = Date.now();
        this.tabManager.tracePush({
          seq: this.tabManager.nextSeq(),
          ts: now,
          tab: tab.shortId,
          type: 'request',
          requestId,
          method: reqMethod,
          url,
          resourceType,
          headers,
          body,
          triggerSeq: this.tabManager.inferTriggerSeq(now),
        });
      }
      return;
    }

    if (method === "Network.responseReceived") {
      const requestId = typeof params.requestId === "string" ? params.requestId : undefined;
      const response = params.response as JsonObject | undefined;
      if (!requestId || !response) return;
      const status = typeof response.status === "number" ? response.status : 0;
      const mimeType = typeof response.mimeType === "string" ? response.mimeType : undefined;
      tab.updateNetworkResponse(requestId, {
        status: typeof response.status === "number" ? response.status : undefined,
        statusText: typeof response.statusText === "string" ? response.statusText : undefined,
        responseHeaders: normalizeHeaders(response.headers),
        mimeType,
      });
      // Push to trace timeline
      if (this.tabManager.isTraced(targetId)) {
        this.tabManager.tracePush({
          seq: this.tabManager.nextSeq(),
          ts: Date.now(),
          tab: tab.shortId,
          type: 'response',
          requestId,
          status,
          mimeType,
        });
      }
      return;
    }

    if (method === "Network.loadingFailed") {
      const requestId = typeof params.requestId === "string" ? params.requestId : undefined;
      if (!requestId) return;
      tab.updateNetworkFailure(
        requestId,
        typeof params.errorText === "string" ? params.errorText : "Unknown error",
      );
      return;
    }

    if (method === "Network.loadingFinished") {
      const requestId = typeof params.requestId === "string" ? params.requestId : undefined;
      if (requestId) tab.finishNetworkRequest(requestId);
      return;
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
      tab.addConsoleMessage({
        type: ["log", "info", "warn", "error", "debug"].includes(normalizedType)
          ? (normalizedType as "log" | "info" | "warn" | "error" | "debug")
          : "log",
        text,
        timestamp: Math.round(Number(params.timestamp ?? Date.now())),
        url:
          typeof firstCallFrame?.url === "string" ? firstCallFrame.url : undefined,
        lineNumber:
          typeof firstCallFrame?.lineNumber === "number"
            ? firstCallFrame.lineNumber
            : undefined,
      });
      return;
    }

    // JS Error events
    if (method === "Runtime.exceptionThrown") {
      const details = params.exceptionDetails as JsonObject | undefined;
      if (!details) return;
      const exception = details.exception as JsonObject | undefined;
      const stackTrace = details.stackTrace as JsonObject | undefined;
      const callFrames = Array.isArray(stackTrace?.callFrames)
        ? (stackTrace.callFrames as JsonObject[])
        : [];
      tab.addJSError({
        message:
          typeof exception?.description === "string"
            ? exception.description
            : String(details.text ?? "JavaScript exception"),
        url:
          typeof details.url === "string"
            ? details.url
            : typeof callFrames[0]?.url === "string"
              ? String(callFrames[0].url)
              : undefined,
        lineNumber:
          typeof details.lineNumber === "number" ? details.lineNumber : undefined,
        columnNumber:
          typeof details.columnNumber === "number" ? details.columnNumber : undefined,
        stackTrace:
          callFrames.length > 0
            ? callFrames
                .map(
                  (frame) =>
                    `${String(frame.functionName ?? "<anonymous>")} (${String(frame.url ?? "")}:${String(frame.lineNumber ?? 0)}:${String(frame.columnNumber ?? 0)})`,
                )
                .join("\n")
            : undefined,
        timestamp: Date.now(),
      });
    }

    // Human action capture via Runtime.bindingCalled
    if (method === "Runtime.bindingCalled") {
      const name = params.name;
      const payload = params.payload;
      if (name === "__bb_trace" && typeof payload === "string" && this.tabManager.isTraced(targetId)) {
        try {
          const data = JSON.parse(payload) as Record<string, unknown>;
          this.tabManager.tracePush({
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
          });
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
  private async enableSessionDomain(sessionId: string, method: string): Promise<void> {
    const command = this.sendSessionCommand(sessionId, method);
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
    this.sessions.set(targetId, sessionId);
    this.attachedTargets.set(sessionId, targetId);
    // A new session re-emits every existing execution context once Runtime is
    // enabled below; drop ids from the old session so a stale frame entry
    // cannot resolve to a dead context.
    this.frameExecutionContexts.delete(targetId);

    // Register in tab state manager
    const tab = this.tabManager.addTab(targetId);
    if (hadTab) {
      // Re-attaching after a same-tab navigation detach: old-session requests
      // can no longer finish on this session.
      tab.clearPendingNetworkRequests();
    }

    const isCurrent = () =>
      this.attachedTargets.get(sessionId) === targetId &&
      this.sessions.get(targetId) === sessionId;

    // Enable on the explicit session id: if a detach clears
    // `sessions[targetId]` during these awaits, sessionCommand() would fall
    // back into attachAndEnable() and wait on this very in-flight promise.
    await this.enableSessionDomain(sessionId, "Page.enable");
    await this.enableSessionDomain(sessionId, "Runtime.enable");
    await this.enableSessionDomain(sessionId, "Network.enable");
    await this.enableSessionDomain(sessionId, "DOM.enable");
    await this.enableSessionDomain(sessionId, "Accessibility.enable");
    if (!isCurrent()) {
      throw new Error(`Session detached while attaching: ${sessionId}`);
    }

    // Re-attaching creates a new session — restore any `network route` rules
    this.reapplyNetworkRoutes(targetId, sessionId);
    // Restore any explicit per-tab emulation overrides (no-op for default tabs)
    await this.reapplyEmulation(targetId, sessionId);

    // Stealth: only apply to headless Chrome.
    // Full Chrome (headed or --headless=new with system Chrome) should NOT have
    // stealth injected — Emulation overrides and addScriptToEvaluateOnNewDocument
    // are themselves detectable by Google and other anti-bot systems.
    // CDP alone (without stealth) is fine for Google login.
    {
      const versionInfo = await this.browserCommand<{ product?: string; userAgent?: string }>(
        "Browser.getVersion",
      ).catch(() => null);
      const product = String((versionInfo as any)?.product ?? "");
      // Stealth injection disabled: Emulation overrides and addScriptToEvaluateOnNewDocument
      // are themselves detectable by anti-bot systems (Google, Cloudflare).
      // Full Chrome with --headless=new works without stealth.
      // headless-shell is inherently detectable (missing browser APIs) regardless of stealth.
      const isHeadlessShell = false;

      if (isHeadlessShell) {
        // headless-shell exposes "HeadlessChrome" in UA and has 800x600 screen —
        // these need to be fixed.
        const versionMatch = product.match(/(\d+\.\d+\.\d+\.\d+)/);
        const fullVersion = versionMatch ? versionMatch[1] : "149.0.7827.22";
        const majorVersion = fullVersion.split(".")[0];

        const cleanUA = `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${fullVersion} Safari/537.36`;
        await this.sendSessionCommand(sessionId, "Emulation.setUserAgentOverride", {
          userAgent: cleanUA,
          acceptLanguage: "zh-CN,zh;q=0.9,en-US;q=0.8,en;q=0.7",
          platform: "MacIntel",
          userAgentMetadata: {
            brands: [
              { brand: "Chromium", version: majorVersion },
              { brand: "Google Chrome", version: majorVersion },
              { brand: "Not.A/Brand", version: "24" },
            ],
            fullVersionList: [
              { brand: "Chromium", version: fullVersion },
              { brand: "Google Chrome", version: fullVersion },
              { brand: "Not.A/Brand", version: "24.0.0.0" },
            ],
            platform: "macOS",
            platformVersion: "10.15.7",
            architecture: "x86",
            bitness: "64",
            model: "",
            mobile: false,
            wow64: false,
          },
        }).catch(() => {});

        await this.sendSessionCommand(sessionId, "Emulation.setDeviceMetricsOverride", {
          width: 1920,
          height: 1080,
          deviceScaleFactor: 1,
          mobile: false,
          screenWidth: 1920,
          screenHeight: 1080,
        }).catch(() => {});

        await this.sendSessionCommand(sessionId, "Page.addScriptToEvaluateOnNewDocument", {
          source: STEALTH_SCRIPT,
        }).catch(() => {});
        await this.sendSessionCommand(sessionId, "Runtime.evaluate", {
          expression: STEALTH_SCRIPT,
          awaitPromise: true,
          returnByValue: false,
        }).catch(() => {});
      }
    }

    return sessionId;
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
      }>;
    }>("Target.getTargets");

    return (result.targetInfos || []).map((t) => ({
      id: t.targetId,
      type: t.type,
      title: t.title,
      url: t.url,
    }));
  }

  /**
   * Ensure we have a valid page target and return it. Supports resolution by:
   *   - short ID string
   *   - full target ID string
   *   - numeric index
   *   - undefined (use currentTargetId or first page)
   */
  async ensurePageTarget(tabRef?: string | number): Promise<CdpTargetInfo> {
    const targets = (await this.getTargets()).filter((t) => t.type === "page");
    if (targets.length === 0) throw new Error("No page target found");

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
    } else if (this.currentTargetId) {
      target = targets.find((t) => t.id === this.currentTargetId);
    }

    if (typeof tabRef === "string" && !target) {
      throw new Error(
        `Tab not found: ${tabRef}\n` +
          "Run 'bb-browser tab list' to see current tabs. " +
          "If the tab list changed, the daemon may have restarted (on Windows, sandboxed shells can kill background daemons); " +
          "run 'bb-browser daemon --foreground' in a separate shell to keep it alive.",
      );
    }

    target ??= targets[0];
    this.currentTargetId = target.id;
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

  /** Send a browser-level CDP command. */
  async browserCommand<T = unknown>(method: string, params: JsonObject = {}): Promise<T> {
    if (!this.socket) throw new Error("CDP not connected");
    const id = this.nextId++;
    const payload = JSON.stringify({ id, method, params });
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, {
        resolve: resolve as (v: unknown) => void,
        reject,
        method,
      });
      this.socket!.send(payload);
    });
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
    const budget = timeoutMs ?? this.commandTimeoutMs;
    const id = this.nextId++;
    const payload = JSON.stringify({ id, method, params, sessionId });
    return new Promise<T>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const cleanup = () => {
        if (timer) clearTimeout(timer);
        timer = undefined;
        this.sessionPending.delete(id);
      };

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

  /**
   * Send a page-scoped command. If the tab has an active iframe,
   * the frameId is injected into the params.
   */
  async pageCommand<T = unknown>(
    targetId: string,
    method: string,
    params: JsonObject = {},
  ): Promise<T> {
    const tab = this.tabManager.getTab(targetId);
    const frameId = tab?.activeFrameId;
    return this.sessionCommand<T>(
      targetId,
      method,
      frameId ? { ...params, frameId } : params,
    );
  }

  /**
   * Evaluate JavaScript expression on a target.
   */
  async evaluate<T>(
    targetId: string,
    expression: string,
    returnByValue = true,
  ): Promise<T> {
    const result = await this.sessionCommand<{
      result: { type?: string; value?: T; objectId?: string };
      exceptionDetails?: { text?: string; exception?: { description?: string } };
    }>(targetId, "Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue,
    });
    if (result.exceptionDetails) {
      throw new Error(
        result.exceptionDetails.exception?.description ||
          result.exceptionDetails.text ||
          "Runtime.evaluate failed",
      );
    }
    return (result.result.value ?? result.result) as T;
  }

  /**
   * Default execution context id of `frameId` in `targetId`, or undefined when
   * the frame is not (or no longer) backed by a live default context.
   */
  getFrameExecutionContextId(targetId: string, frameId: string): number | undefined {
    return this.frameExecutionContexts.get(targetId)?.get(frameId);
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
    const params: JsonObject = {
      expression,
      awaitPromise: true,
      returnByValue: true,
    };
    if (contextId !== undefined) params.contextId = contextId;
    const result = await this.sessionCommand<{
      result: RawRemoteObject;
      exceptionDetails?: { text?: string; exception?: { description?: string } };
    }>(targetId, "Runtime.evaluate", params, timeoutMs);
    if (result.exceptionDetails) {
      throw new Error(
        result.exceptionDetails.exception?.description ||
          result.exceptionDetails.text ||
          "Runtime.evaluate failed",
      );
    }
    return serializeRemoteObject(result.result);
  }
}
