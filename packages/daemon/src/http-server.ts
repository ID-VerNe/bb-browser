/**
 * HTTP Server for the CDP-direct daemon.
 *
 * Endpoints:
 *   POST /command   — receive Request, dispatch via CDP, return Response
 *   GET  /status    — daemon health + per-tab stats
 *   POST /shutdown  — graceful shutdown
 *
 * Bearer token authentication (optional, but enforced when token is set).
 * Two-phase startup: HTTP server starts immediately, CDP connects async.
 * Commands received before CDP is ready queue and wait.
 */

import { createServer, type Server, type IncomingMessage, type ServerResponse } from "node:http";
import type { Request } from "@bb-browser/shared";
import { COMMAND_TIMEOUT, DAEMON_PORT } from "@bb-browser/shared";
import { CdpConnection } from "./cdp-connection.js";
import { dispatchRequest } from "./command-dispatch.js";
import { isPortConflict, selectDaemonPort, type PortSelection } from "./port-selection.js";

const LOOPBACK_HOSTNAMES = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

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
  onShutdown?: () => void;
  /**
   * Move to a free port when the requested one is taken. Off only when the
   * caller needs the exact port (explicit `--port`, e.g. Docker `-p` mapping),
   * where a silent switch would break the mapping instead of helping.
   */
  portFallback?: boolean;
}

export class HttpServer {
  private server: Server | null = null;
  private readonly host: string;
  private port: number;
  private readonly token: string | null;
  private readonly cdp: CdpConnection;
  private readonly cdpHost: string | null;
  private readonly cdpPort: number | null;
  private readonly onShutdown?: () => void;
  private readonly portFallback: boolean;
  private startTime = 0;

  constructor(options: HttpServerOptions) {
    this.host = options.host ?? "127.0.0.1";
    this.port = options.port ?? DAEMON_PORT;
    this.token = options.token ?? null;
    this.cdp = options.cdp;
    this.cdpHost = options.cdpHost ?? null;
    this.cdpPort = options.cdpPort ?? null;
    this.onShutdown = options.onShutdown;
    this.portFallback = options.portFallback ?? true;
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
    if (auth === `Bearer ${this.token}`) return true;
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

    const url = req.url ?? "/";

    if (req.method === "POST" && url === "/command") {
      this.handleCommand(req, res);
    } else if (req.method === "GET" && url === "/status") {
      this.handleStatus(req, res);
    } else if (req.method === "POST" && url === "/shutdown") {
      this.handleShutdown(req, res);
    } else {
      this.sendJson(res, 404, { error: "Not found" });
    }
  }

  // ---------------------------------------------------------------------------
  // POST /command
  // ---------------------------------------------------------------------------

  private async handleCommand(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const body = await this.readBody(req);
      const request = JSON.parse(body) as Request;

      // Wait for CDP to be ready (two-phase startup). A reconnect only gets a
      // short grace window — see CdpConnection.waitForCommandWindow.
      if (!this.cdp.connected) {
        try {
          await this.cdp.waitForCommandWindow();
        } catch {
          const cdpTarget = `${this.cdp.host}:${this.cdp.port}`;
          const reason = this.cdp.lastError ? `, reason: ${this.cdp.lastError}` : "";
          const attempts = this.cdp.reconnectAttempts;
          const hint = this.cdp.reconnecting
            ? `Chrome restart detected; the daemon keeps reconnecting (attempt ${attempts}). ` +
              "Retry in a moment, or check 'bb-browser daemon status'."
            : "Make sure Chrome is running. Try: bb-browser daemon shutdown && bb-browser tab list";
          this.sendJson(res, 503, {
            error: {
              message: `Chrome not connected (CDP at ${cdpTarget}${reason})`,
              hint,
            },
          });
          return;
        }
      }

      // Dispatch with timeout
      const timeout = new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("Command timeout")), COMMAND_TIMEOUT),
      );
      const response = await Promise.race([
        dispatchRequest(this.cdp, request, { source: "cli" }),
        timeout,
      ]);
      this.sendJson(res, 200, response);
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

  private handleStatus(_req: IncomingMessage, res: ServerResponse): void {
    const tabs = this.cdp.tabManager.allTabs().map((tab) => ({
      shortId: tab.shortId,
      targetId: tab.targetId,
      networkRequests: tab.networkRequests.size,
      consoleMessages: tab.consoleMessages.size,
      jsErrors: tab.jsErrors.size,
      lastActionSeq: tab.lastActionSeq,
    }));

    this.sendJson(res, 200, {
      running: true,
      cdpConnected: this.cdp.connected,
      // A lost connection is not the same as a broken one: the daemon keeps
      // retrying, and the attempt counter is the only visible sign of it (#180).
      cdpReconnecting: this.cdp.reconnecting,
      cdpReconnectAttempts: this.cdp.reconnectAttempts,
      lastCdpError: this.cdp.lastError,
      cdpHost: this.cdpHost,
      cdpPort: this.cdpPort,
      uptime: this.uptime,
      currentSeq: this.cdp.tabManager.currentSeq(),
      currentTargetId: this.cdp.currentTargetId,
      tabs,
    });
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

  private readBody(req: IncomingMessage): Promise<string> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => resolve(Buffer.concat(chunks).toString("utf-8")));
      req.on("error", reject);
    });
  }

  private sendJson(res: ServerResponse, status: number, data: unknown): void {
    const body = JSON.stringify(data);
    res.writeHead(status, {
      "Content-Type": "application/json",
      "Content-Length": Buffer.byteLength(body),
    });
    res.end(body);
  }
}
