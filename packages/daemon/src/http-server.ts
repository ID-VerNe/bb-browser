/**
 * HTTP Server for the CDP-direct daemon.
 *
 * Endpoints:
 *   POST /command   — receive Request, dispatch via CDP, return Response
 *   POST /batch     — receive BatchRequest, execute steps sequentially, return BatchResponse
 *   GET  /status    — daemon health + per-tab stats
 *   POST /shutdown  — graceful shutdown
 *
 * Bearer token authentication (optional, but enforced when token is set).
 * Two-phase startup: HTTP server starts immediately, CDP connects async.
 * Commands received before CDP is ready queue and wait.
 */

import { createServer, type Server, type IncomingMessage, type ServerResponse } from "node:http";
import type {
  BatchResponse,
  BatchStepResult,
  DaemonStartupStatus,
  Request,
  Response,
  ResponseError,
} from "@bb-browser/shared";
import {
  BUILD_VERSION,
  DAEMON_PORT,
  MAX_TIMEOUT_MS,
  PROTOCOL_VERSION,
  formatEvalTimeoutMessage,
} from "@bb-browser/shared";
import { CdpConnection } from "./cdp-connection.js";
import type { ManagedChromeStatus } from "./chrome-supervisor.js";
import { dispatchRequest, resolveRequestTimeoutMs } from "./command-dispatch.js";
import { isPortConflict, selectDaemonPort, type PortSelection } from "./port-selection.js";
import { timingSafeStringEqual } from "./security.js";

const LOOPBACK_HOSTNAMES = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

/**
 * Normalize `req.url` to a bare pathname for routing. Query strings are ignored
 * and a single trailing slash is stripped, so `/status?x=1` and `/status/`
 * match the same route as `/status`.
 */
function routePath(url: string): string {
  let pathname: string;
  try {
    pathname = new URL(url, "http://localhost").pathname;
  } catch {
    pathname = url.split("?")[0] ?? "/";
  }
  if (pathname.length > 1 && pathname.endsWith("/")) {
    pathname = pathname.slice(0, -1);
  }
  return pathname || "/";
}

/**
 * Maximum accepted request body for `POST /command` (1 MiB). Bounds how much a
 * single request can make the daemon buffer; raise this (or make it
 * configurable) if a command legitimately needs to send larger payloads.
 */
export const MAX_COMMAND_BODY_BYTES = 1 * 1024 * 1024;

/** Maximum number of steps allowed in a single `POST /batch` request. */
export const MAX_BATCH_STEPS = 100;

/** Default upper bound (ms) for a batch when `timeoutMs` is omitted. */
export const DEFAULT_BATCH_MAX_TIMEOUT_MS = 300_000;

/** Commands forbidden inside a batch payload. */
const DISALLOWED_BATCH_METHODS = new Set(["batch", "daemon", "shutdown"]);

/** Commands that must not inherit a propagated `tabId` from an earlier tab-creating step. */
const NO_TAB_PROPAGATION_METHODS = new Set([
  "open",
  "tab_new",
  "tab_list",
  "tab_select",
  "session_list",
  "session_close",
  "session_close_all",
]);

/**
 * How much past the limit an over-sized request may be drained (without
 * buffering) so the client can finish its upload and actually read the 413.
 * Closing a socket with unread body bytes in the kernel makes TCP send RST,
 * which surfaces on the client as ECONNRESET instead of a 413.
 */
const MAX_OVERSIZE_DRAIN_BYTES = 32 * 1024 * 1024;

/** Upper bound on how long an over-sized request may keep draining. */
const OVERSIZE_DRAIN_TIMEOUT_MS = 10_000;

/** Rejection for a request body that crossed MAX_COMMAND_BODY_BYTES mid-stream. */
class BodyTooLargeError extends Error {
  constructor(limit: number) {
    super(`Request body too large (limit ${limit} bytes)`);
    this.name = "BodyTooLargeError";
  }
}

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** True when the Origin header points at the local machine. */
/**
 * Only a page served from the daemon's own host may talk to it from a browser.
 * A wildcard ACAO would let any visited page drive the local daemon.
 */
export function isLoopbackOrigin(origin: string): boolean {
  try {
    const { hostname, protocol } = new URL(origin);
    if (protocol !== "http:" && protocol !== "https:") return false;
    return LOOPBACK_HOSTNAMES.has(hostname.toLowerCase());
  } catch {
    return false;
  }
}

export interface HttpServerOptions {
  host?: string;
  port?: number;
  token?: string;
  cdp: CdpConnection;
  cdpHost?: string;
  cdpPort?: number;
  chromeStatus?: () => ManagedChromeStatus | null;
  /** Two-phase boot diagnostics (#295); absent on older daemon builds. */
  startupStatus?: () => DaemonStartupStatus | null;
  onShutdown?: () => void;
  /**
   * Move to a free port when the requested one is taken. Off only when the
   * caller needs the exact port (explicit `--port`, e.g. Docker `-p` mapping),
   * where a silent switch would break the mapping instead of helping.
   */
  portFallback?: boolean;
  /** Optional domain allowlist enforced on navigation and sub-resource fetches. */
  allowedDomains?: readonly string[];
  /** Per-process CSPRNG nonce when `--content-boundaries` is enabled. */
  contentBoundaryNonce?: string;
}

export class HttpServer {
  private server: Server | null = null;
  private readonly host: string;
  private port: number;
  private readonly token: string | null;
  private readonly cdp: CdpConnection;
  private cdpHost: string | null;
  private cdpPort: number | null;
  private readonly chromeStatus?: () => ManagedChromeStatus | null;
  private readonly startupStatus?: () => DaemonStartupStatus | null;
  private readonly onShutdown?: () => void;
  private readonly portFallback: boolean;
  private readonly allowedDomains?: readonly string[];
  private readonly contentBoundaryNonce?: string;
  private startTime = 0;

  constructor(options: HttpServerOptions) {
    this.host = options.host ?? "127.0.0.1";
    this.port = options.port ?? DAEMON_PORT;
    this.token = options.token ?? null;
    this.cdp = options.cdp;
    this.cdpHost = options.cdpHost ?? null;
    this.cdpPort = options.cdpPort ?? null;
    this.chromeStatus = options.chromeStatus;
    this.startupStatus = options.startupStatus;
    this.onShutdown = options.onShutdown;
    this.portFallback = options.portFallback ?? true;
    this.allowedDomains = options.allowedDomains;
    this.contentBoundaryNonce = options.contentBoundaryNonce;
  }

  /**
   * Update the CDP endpoint reported by `/status` after delayed managed-Chrome
   * provisioning resolves the real port (#295). The CdpConnection endpoint is
   * updated separately via `CdpConnection.updateEndpoint`.
   */
  updateEndpoint(host: string, port: number): void {
    this.cdpHost = host;
    this.cdpPort = port;
  }

  /** Extra 503 fields describing a failed boot so the CLI can point at the log. */
  private startupErrorFields(): Record<string, unknown> {
    const s = this.startupStatus?.();
    if (!s) return {};
    return {
      startupPhase: s.phase,
      startupError: s.lastError,
      logFile: s.logFile,
    };
  }

  /** `/status` fields for the two-phase boot state (#295). */
  private startupFields(): Record<string, unknown> {
    const s = this.startupStatus?.();
    if (!s) return {};
    return {
      startupPhase: s.phase,
      lastError: s.lastError,
      logFile: s.logFile,
      startupPhaseEnteredAt: s.phaseEnteredAt,
    };
  }

  // ---------------------------------------------------------------------------
  // Lifecycle
  // ---------------------------------------------------------------------------

  async start(): Promise<void> {
    // Port 0 already means "let the OS pick" — nothing to probe or move to.
    if (this.portFallback && this.port !== 0) {
      const selection = await selectDaemonPort(this.host, this.port);
      this.reportFallback(selection);
      this.port = selection.port;
    }

    try {
      await this.listen(this.port);
    } catch (error) {
      // The probe can lose a race to another process between check and bind.
      // Retry once from the next port instead of dying on EADDRINUSE.
      if (!this.portFallback || !isPortConflict(error)) throw error;
      const failedPort = this.port;
      // Wrap at the top of the range: `65535 + 1` is not a valid port and would
      // make selectDaemonPort throw instead of retrying.
      const nextPort = failedPort >= 65535 ? 1 : failedPort + 1;
      const retry = await selectDaemonPort(this.host, nextPort);
      // `retry.fallback` is false when `failedPort + 1` happened to be free —
      // that is still a move, and it must be logged.
      this.reportFallback({ ...retry, fallback: true, skipped: [failedPort, ...retry.skipped] });
      this.port = retry.port;
      await this.listen(this.port);
    }
  }

  private reportFallback(selection: PortSelection): void {
    if (!selection.fallback) return;
    const where = selection.port === 0
      ? "an OS-assigned port"
      : `${selection.port}`;
    const [first = this.port, ...rest] = selection.skipped;
    const alsoBlocked = rest.length ? ` (${rest.join(", ")} also unavailable)` : "";
    console.error(`[Daemon] Port ${first} is unavailable${alsoBlocked}, using ${where}`);
  }

  private listen(port: number): Promise<void> {
    return new Promise((resolve, reject) => {
      // A failed listen leaves the previous server unusable, so every attempt
      // gets a fresh one.
      this.server = createServer((req, res) => {
        this.handleRequest(req, res);
      });

      this.server.once("error", reject);

      this.server.listen(port, this.host, () => {
        this.startTime = Date.now();
        resolve();
      });
    });
  }

  /**
   * Port actually bound. Differs from the requested one after a fallback, and
   * carries the real value when the OS assigned an ephemeral port (bind 0).
   */
  get boundPort(): number {
    const address = this.server?.address();
    if (address && typeof address === "object") return address.port;
    return this.port;
  }

  async stop(): Promise<void> {
    if (this.server) {
      return new Promise((resolve) => {
        this.server!.close(() => resolve());
      });
    }
  }

  get uptime(): number {
    if (this.startTime === 0) return 0;
    return Math.floor((Date.now() - this.startTime) / 1000);
  }

  // ---------------------------------------------------------------------------
  // Auth
  // ---------------------------------------------------------------------------

  private checkAuth(req: IncomingMessage, res: ServerResponse): boolean {
    if (!this.token) return true;
    const auth = req.headers.authorization ?? "";
    if (timingSafeStringEqual(auth, `Bearer ${this.token}`)) return true;
    this.sendJson(res, 401, { error: "Unauthorized" });
    return false;
  }

  // ---------------------------------------------------------------------------
  // Routing
  // ---------------------------------------------------------------------------

  private handleRequest(req: IncomingMessage, res: ServerResponse): void {
    // CORS: only loopback origins may talk to the daemon from a browser. A
    // wildcard ACAO would let any visited page drive the local daemon.
    const origin = typeof req.headers.origin === "string" ? req.headers.origin : "";
    if (origin && !isLoopbackOrigin(origin)) {
      this.sendJson(res, 403, { error: "Cross-origin requests are not allowed" });
      return;
    }
    if (origin) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Vary", "Origin");
      res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
      res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
    }

    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    if (!this.checkAuth(req, res)) return;

    const path = routePath(req.url ?? "/");
    const method = req.method ?? "GET";

    if (method === "POST" && path === "/command") {
      this.handleCommand(req, res);
    } else if (method === "POST" && path === "/batch") {
      this.handleBatch(req, res);
    } else if ((method === "GET" || method === "HEAD") && path === "/status") {
      this.handleStatus(req, res);
    } else if (method === "POST" && path === "/shutdown") {
      this.handleShutdown(req, res);
    } else {
      this.sendJson(res, 404, { error: "Not found" });
    }
  }

  // ---------------------------------------------------------------------------
  // POST /command
  // ---------------------------------------------------------------------------

  private async handleCommand(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // Declared oversized: discard the upload without buffering, then answer
    // 413 once the client has finished sending. Replying and closing while
    // bytes are still in flight sends RST on Windows/Node 22 and the client
    // sees ECONNRESET instead of the 413.
    if (this.declaredContentLength(req) > MAX_COMMAND_BODY_BYTES) {
      await this.drainOversizeAndReject(req, res);
      return;
    }

    let body: string;
    try {
      body = await this.readBody(req);
    } catch (error) {
      if (error instanceof BodyTooLargeError) {
        // readBody already drained the request before rejecting.
        this.sendBodyTooLarge(res);
        return;
      }
      this.sendJson(res, 400, {
        error: {
          message: error instanceof Error ? error.message : "Invalid request",
        },
      });
      return;
    }

    let request: unknown;
    try {
      request = JSON.parse(body);
    } catch {
      this.sendJson(res, 400, { error: { message: "Invalid JSON" } });
      return;
    }
    if (!isJsonObject(request)) {
      this.sendJson(res, 400, { error: { message: "Request body must be a JSON object" } });
      return;
    }

    // Validate the per-request budget before waiting on CDP so an invalid
    // `timeoutMs` fails immediately instead of after Chrome connects (#183).
    let commandTimeoutMs: number;
    try {
      commandTimeoutMs = resolveRequestTimeoutMs(request as unknown as Request);
    } catch (error) {
      this.sendJson(res, 400, {
        error: { message: error instanceof Error ? error.message : "Invalid timeoutMs" },
      });
      return;
    }

    try {
      // Wait for CDP to be ready (two-phase startup). A reconnect only gets a
      // short grace window — see CdpConnection.waitForCommandWindow.
      if (!this.cdp.connected) {
        try {
          await this.cdp.waitForCommandWindow();
        } catch {
          const unavailable = this.cdp.describeUnavailable();
          const message = unavailable.hint
            ? `Chrome not connected (CDP at ${unavailable.context})\n${unavailable.hint}`
            : `Chrome not connected (CDP at ${unavailable.context})`;
          this.sendJson(res, 503, {
            error: {
              message,
              hint: unavailable.hint,
              connectionState: unavailable.connectionState,
              chromeState: unavailable.chromeState,
              launchCommand: unavailable.launchCommand,
              ...this.startupErrorFields(),
            },
          });
          return;
        }
      }

      // Dispatch with this request's timeout (#183). A timeout is reported as
      // a normal error response so the CLI prints the actionable message
      // instead of `Daemon HTTP 400: {...}`. The timer is cleared in finally
      // so a long --timeout cannot leave a live handle behind.
      let commandTimer: ReturnType<typeof setTimeout> | undefined;
      const httpRaceTimeoutMs =
        request.method === "download"
          ? Math.min(commandTimeoutMs + 5_000, 2_147_483_647)
          : commandTimeoutMs;
      try {
        const timeout = new Promise<Response>((resolve) => {
          commandTimer = setTimeout(() => {
            resolve({
              error: {
                message:
                  request.method === "eval"
                    ? formatEvalTimeoutMessage(commandTimeoutMs)
                    : "Command timeout",
              },
            });
          }, httpRaceTimeoutMs);
        });
        const response = await Promise.race([
          dispatchRequest(this.cdp, request as unknown as Request, {
            source: "cli",
            allowedDomains: this.allowedDomains,
            contentBoundaryNonce: this.contentBoundaryNonce,
          }),
          timeout,
        ]);
        this.sendJson(res, 200, response);
      } finally {
        if (commandTimer) clearTimeout(commandTimer);
      }
    } catch (error) {
      this.sendJson(res, 400, {
        error: {
          message: error instanceof Error ? error.message : "Invalid request",
        },
      });
    }
  }

  // ---------------------------------------------------------------------------
  // POST /batch
  // ---------------------------------------------------------------------------

  private async handleBatch(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (this.declaredContentLength(req) > MAX_COMMAND_BODY_BYTES) {
      await this.drainOversizeAndReject(req, res);
      return;
    }

    let body: string;
    try {
      body = await this.readBody(req);
    } catch (error) {
      if (error instanceof BodyTooLargeError) {
        this.sendBodyTooLarge(res);
        return;
      }
      this.sendJson(res, 400, {
        error: {
          message: error instanceof Error ? error.message : "Invalid request",
        },
      });
      return;
    }

    let payload: unknown;
    try {
      payload = JSON.parse(body);
    } catch {
      this.sendJson(res, 400, { error: { message: "Invalid JSON" } });
      return;
    }
    if (!isJsonObject(payload)) {
      this.sendJson(res, 400, { error: { message: "Request body must be a JSON object" } });
      return;
    }

    const rawCommands = payload.commands;
    if (!Array.isArray(rawCommands) || rawCommands.length === 0) {
      this.sendJson(res, 400, {
        error: { message: "Batch 'commands' must be a non-empty array" },
      });
      return;
    }
    if (rawCommands.length > MAX_BATCH_STEPS) {
      this.sendJson(res, 400, {
        error: { message: `Batch exceeds maximum of ${MAX_BATCH_STEPS} steps` },
      });
      return;
    }

    if (payload.continueOnError !== undefined && typeof payload.continueOnError !== "boolean") {
      this.sendJson(res, 400, {
        error: { message: "Batch 'continueOnError' must be a boolean" },
      });
      return;
    }
    const continueOnError = payload.continueOnError === true;

    if (payload.timeoutMs !== undefined) {
      const t = payload.timeoutMs;
      if (typeof t !== "number" || !Number.isSafeInteger(t) || t < 0 || t > MAX_TIMEOUT_MS) {
        this.sendJson(res, 400, {
          error: {
            message: `Batch 'timeoutMs' must be a safe integer between 0 and ${MAX_TIMEOUT_MS}ms`,
          },
        });
        return;
      }
    }

    const commands: Request[] = [];
    const stepTimeouts: number[] = [];
    for (let i = 0; i < rawCommands.length; i++) {
      const step = rawCommands[i];
      if (!isJsonObject(step)) {
        this.sendJson(res, 400, {
          error: { message: `Batch step ${i} must be a JSON object` },
        });
        return;
      }
      if (typeof step.method !== "string" || step.method.trim().length === 0) {
        this.sendJson(res, 400, {
          error: { message: `Batch step ${i} is missing a valid 'method'` },
        });
        return;
      }
      if (DISALLOWED_BATCH_METHODS.has(step.method)) {
        this.sendJson(res, 400, {
          error: { message: `Command "${step.method}" is not allowed inside a batch (step ${i})` },
        });
        return;
      }
      let stepTimeoutMs: number;
      try {
        stepTimeoutMs = resolveRequestTimeoutMs(step as unknown as Request);
      } catch (error) {
        this.sendJson(res, 400, {
          error: {
            message: `Batch step ${i}: ${error instanceof Error ? error.message : "Invalid timeoutMs"}`,
          },
        });
        return;
      }
      commands.push(step as unknown as Request);
      stepTimeouts.push(stepTimeoutMs);
    }

    const totalStepBudget = stepTimeouts.reduce((sum, ms) => sum + ms, 0);
    const batchTimeoutMs: number =
      typeof payload.timeoutMs === "number"
        ? payload.timeoutMs
        : Math.min(totalStepBudget, DEFAULT_BATCH_MAX_TIMEOUT_MS);

    try {
      // Single CDP readiness check for the entire batch.
      if (!this.cdp.connected) {
        try {
          await this.cdp.waitForCommandWindow();
        } catch {
          const unavailable = this.cdp.describeUnavailable();
          const message = unavailable.hint
            ? `Chrome not connected (CDP at ${unavailable.context})\n${unavailable.hint}`
            : `Chrome not connected (CDP at ${unavailable.context})`;
          this.sendJson(res, 503, {
            error: {
              message,
              hint: unavailable.hint,
              connectionState: unavailable.connectionState,
              chromeState: unavailable.chromeState,
              launchCommand: unavailable.launchCommand,
              ...this.startupErrorFields(),
            },
          });
          return;
        }
      }

      const batchDeadline = Date.now() + batchTimeoutMs;
      const results: BatchStepResult[] = [];
      let succeeded = 0;
      let failed = 0;
      let stoppedEarly = false;
      let batchError: ResponseError | undefined;
      const propagatedTabBySession = new Map<string, string>();

      for (let i = 0; i < commands.length; i++) {
        const remainingMs = batchDeadline - Date.now();
        if (remainingMs <= 0) {
          stoppedEarly = true;
          batchError = { message: `Batch timed out after ${batchTimeoutMs}ms` };
          break;
        }

        const stepRequest: Request = { ...commands[i] };
        const sessionKey = stepRequest.session ?? "";
        const propagatedTabId = propagatedTabBySession.get(sessionKey);
        if (
          propagatedTabId !== undefined &&
          stepRequest.tabId === undefined &&
          !NO_TAB_PROPAGATION_METHODS.has(stepRequest.method) &&
          !(stepRequest.method === "eval" && stepRequest.domain !== undefined) &&
          !(stepRequest.method === "auth" && stepRequest.action !== "login")
        ) {
          stepRequest.tabId = propagatedTabId;
        }

        const stepBudgetMs = stepTimeouts[i];
        const hitBatchCeiling = remainingMs < stepBudgetMs;
        const effectiveTimeoutMs = Math.min(stepBudgetMs, remainingMs);
        const stepStart = Date.now();

        let stepTimer: ReturnType<typeof setTimeout> | undefined;
        let timedOut = false;
        let response: Response;
        try {
          const timeoutPromise = new Promise<Response>((resolve) => {
            stepTimer = setTimeout(() => {
              timedOut = true;
              resolve({
                error: {
                  message: hitBatchCeiling
                    ? `Batch timed out after ${batchTimeoutMs}ms`
                    : stepRequest.method === "eval"
                      ? formatEvalTimeoutMessage(stepBudgetMs)
                      : "Command timeout",
                },
              });
            }, effectiveTimeoutMs);
          });
          response = await Promise.race([
            dispatchRequest(this.cdp, stepRequest, {
              source: "cli",
              allowedDomains: this.allowedDomains,
              contentBoundaryNonce: this.contentBoundaryNonce,
            }).catch((err: unknown): Response => ({
              error: { message: err instanceof Error ? err.message : String(err) },
            })),
            timeoutPromise,
          ]);
        } finally {
          if (stepTimer) clearTimeout(stepTimer);
        }

        const stepOk = !response.error && response.result !== undefined;
        results.push({
          index: i,
          method: stepRequest.method,
          ok: stepOk,
          ...(response.result !== undefined ? { result: response.result } : {}),
          ...(response.error !== undefined ? { error: response.error } : {}),
          durationMs: Date.now() - stepStart,
        });

        if (stepOk) {
          succeeded++;
          if (
            stepRequest.method === "open" ||
            stepRequest.method === "tab_new" ||
            stepRequest.method === "tab_select"
          ) {
            const nextTab =
              response.result?.tab ??
              (response.result?.tabId !== undefined ? String(response.result.tabId) : undefined);
            if (nextTab) {
              propagatedTabBySession.set(sessionKey, nextTab);
            }
          } else if (stepRequest.method === "close" || stepRequest.method === "session_close") {
            propagatedTabBySession.delete(sessionKey);
          } else if (stepRequest.method === "session_close_all") {
            propagatedTabBySession.clear();
          }
        } else {
          failed++;
          if (timedOut && hitBatchCeiling) {
            stoppedEarly = true;
            batchError = { message: `Batch timed out after ${batchTimeoutMs}ms` };
            break;
          }
          if (!continueOnError) {
            stoppedEarly = i < commands.length - 1;
            break;
          }
        }
      }

      const batchResponse: BatchResponse = {
        ok: failed === 0 && !batchError,
        results,
        total: commands.length,
        succeeded,
        failed,
        ...(stoppedEarly ? { stoppedEarly: true } : {}),
        ...(batchError ? { error: batchError } : {}),
      };
      this.sendJson(res, 200, batchResponse);
    } catch (error) {
      this.sendJson(res, 400, {
        error: {
          message: error instanceof Error ? error.message : "Invalid request",
        },
      });
    }
  }

  // ---------------------------------------------------------------------------
  // GET /status
  // ---------------------------------------------------------------------------

  private handleStatus(req: IncomingMessage, res: ServerResponse): void {
    const tabs = this.cdp.tabManager.allTabs().map((tab) => ({
      shortId: tab.shortId,
      targetId: tab.targetId,
      networkRequests: tab.networkRequests.size,
      consoleMessages: tab.consoleMessages.size,
      jsErrors: tab.jsErrors.size,
      lastActionSeq: tab.lastActionSeq,
    }));

    const payload = {
      running: true,
      // CLI compares this against PROTOCOL_VERSION from the same build. An
      // older daemon omits it, which is exactly the stale-daemon case (#38).
      // `version` identifies the installed build so a CLI upgraded by npm
      // auto-update can replace a daemon still running old code (#194).
      protocolVersion: PROTOCOL_VERSION,
      version: BUILD_VERSION,
      cdpConnected: this.cdp.connected,
      // A lost connection is not the same as a broken one: the daemon keeps
      // retrying, and the attempt counter is the only visible sign of it (#180).
      cdpReconnecting: this.cdp.reconnecting,
      cdpReconnectAttempts: this.cdp.reconnectAttempts,
      lastCdpError: this.cdp.lastError,
      // Distinguishes "Chrome restarted under us" from "never got in": the
      // daemon's own 503 hint already makes that call, and the CLI would
      // otherwise contradict it.
      cdpEverConnected: this.cdp.everConnected,
      cdpHost: this.cdpHost,
      cdpPort: this.cdpPort,
      chrome: this.chromeStatus?.() ?? null,
      // Two-phase boot diagnostics (#295). Absent on daemons started before
      // this field existed; the CLI treats a missing phase as "unknown".
      ...this.startupFields(),
      uptime: this.uptime,
      currentSeq: this.cdp.tabManager.currentSeq(),
      currentTargetId: this.cdp.currentTargetId,
      allowedDomains: this.allowedDomains ? [...this.allowedDomains] : [],
      contentBoundaries: Boolean(this.contentBoundaryNonce),
      tabs,
    };

    // HTTP HEAD: send the same headers (including Content-Length for what the
    // GET body would be) but no body.
    if (req.method === "HEAD") {
      const body = JSON.stringify(payload);
      res.writeHead(200, {
        "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength(body),
      });
      res.end();
      return;
    }
    this.sendJson(res, 200, payload);
  }

  // ---------------------------------------------------------------------------
  // POST /shutdown
  // ---------------------------------------------------------------------------

  private handleShutdown(_req: IncomingMessage, res: ServerResponse): void {
    this.sendJson(res, 200, { code: 0, message: "Shutting down" });

    setTimeout(() => {
      if (this.onShutdown) {
        this.onShutdown();
      }
    }, 100);
  }

  // ---------------------------------------------------------------------------
  // Utility
  // ---------------------------------------------------------------------------

  /** Declared Content-Length in bytes, or 0 when absent/unparseable. */
  private declaredContentLength(req: IncomingMessage): number {
    const raw = req.headers["content-length"];
    if (typeof raw !== "string") return 0;
    const trimmed = raw.trim();
    if (!/^\d+$/.test(trimmed)) return 0;
    return Number(trimmed);
  }

  /** Send the 413 response; safe to call only once. */
  private sendBodyTooLarge(res: ServerResponse): void {
    if (res.headersSent || res.writableEnded || res.destroyed) return;
    const body = JSON.stringify({
      error: { message: `Request body too large (limit ${MAX_COMMAND_BODY_BYTES} bytes)` },
    });
    res.writeHead(413, {
      "Content-Type": "application/json",
      "Content-Length": Buffer.byteLength(body),
      Connection: "close",
    });
    res.end(body);
  }

  /**
   * Drain an over-sized upload (dropping the bytes) and then send 413. Bounded
   * by both extra bytes and wall clock so a hostile or stalled upload cannot
   * keep the connection open indefinitely.
   */
  private drainOversizeAndReject(req: IncomingMessage, res: ServerResponse): Promise<void> {
    return new Promise((resolve) => {
      let settled = false;
      let drained = 0;

      const finish = (answered: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        req.off("data", onData);
        req.off("end", onEnd);
        req.off("close", onClose);
        req.off("error", onError);
        if (answered) {
          this.sendBodyTooLarge(res);
        } else if (!res.destroyed) {
          // Peer stalled or exceeded the drain budget: drop the socket rather
          // than buffering forever.
          res.destroy();
        }
        resolve();
      };
      const onData = (chunk: Buffer) => {
        drained += chunk.length;
        if (drained > MAX_OVERSIZE_DRAIN_BYTES) finish(false);
      };
      const onEnd = () => finish(true);
      // Request closed without a clean end: client is gone, nothing to answer.
      const onClose = () => finish(false);
      const onError = () => finish(false);
      const timer = setTimeout(() => finish(false), OVERSIZE_DRAIN_TIMEOUT_MS);
      timer.unref?.();

      req.on("data", onData);
      req.on("end", onEnd);
      req.on("close", onClose);
      req.on("error", onError);
      req.resume();
      if (req.readableEnded) finish(true);
    });
  }

  private readBody(req: IncomingMessage): Promise<string> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      let total = 0;
      let tooLarge = false;
      let settled = false;

      const onData = (chunk: Buffer) => {
        if (settled) return;
        total += chunk.length;
        if (total > MAX_COMMAND_BODY_BYTES) {
          // Discard the body without buffering, but keep reading until the
          // request ends so the 413 can be delivered without a TCP reset.
          tooLarge = true;
          chunks.length = 0;
          if (total > MAX_COMMAND_BODY_BYTES + MAX_OVERSIZE_DRAIN_BYTES) {
            settled = true;
            cleanup();
            req.destroy();
            reject(new BodyTooLargeError(MAX_COMMAND_BODY_BYTES));
          }
          return;
        }
        chunks.push(chunk);
      };
      const onEnd = () => {
        if (settled) return;
        settled = true;
        cleanup();
        if (tooLarge) {
          reject(new BodyTooLargeError(MAX_COMMAND_BODY_BYTES));
        } else {
          resolve(Buffer.concat(chunks).toString("utf-8"));
        }
      };
      // Kept attached after settling so a late socket error never becomes an
      // unhandled 'error' event; only the data/end listeners are detached.
      const onError = (error: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      };
      const cleanup = () => {
        req.off("data", onData);
        req.off("end", onEnd);
      };

      req.on("data", onData);
      req.on("end", onEnd);
      req.on("error", onError);
    });
  }

  private sendJson(res: ServerResponse, status: number, data: unknown): void {
    if (res.headersSent || res.writableEnded || res.destroyed) return;
    const body = JSON.stringify(data);
    res.writeHead(status, {
      "Content-Type": "application/json",
      "Content-Length": Buffer.byteLength(body),
    });
    res.end(body);
  }
}
