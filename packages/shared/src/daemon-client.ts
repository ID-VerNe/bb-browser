/**
 * Shared daemon HTTP client utilities.
 *
 * Used by CLI (daemon-manager) and Edge Clip provider
 * to communicate with the bb-browser daemon process.
 */

import { readFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";
import type { CdpProtocol } from "./cdp-discovery.js";

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

export const DAEMON_DIR = process.env.BB_BROWSER_HOME || join(homedir(), ".bb-browser");
export const DAEMON_JSON = join(DAEMON_DIR, "daemon.json");
/**
 * Bounded stderr log for the detached daemon (#295). The CLI rotates it
 * (`daemon.log.1`) and truncates it on each spawn; the daemon also exposes the
 * path via `/status` so `bb-browser daemon status` can surface it.
 */
export const DAEMON_LOG = join(DAEMON_DIR, "daemon.log");

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/**
 * Two-phase daemon boot phase (#295). HTTP/daemon.json are available before
 * Chrome provisioning; `ready` means the first CDP connection succeeded.
 * `failed` is terminal for the current boot (fatal launch error or an
 * explicit non-managed endpoint that cannot be reached); transient CDP
 * reconnects after a successful boot are reported via `cdpReconnecting`
 * instead of moving the phase backwards.
 */
export type DaemonStartupPhase =
  | "downloading"
  | "launching"
  | "connecting"
  | "ready"
  | "failed";

/** Phase values while Chrome is still being provisioned. */
export const DAEMON_STARTUP_IN_PROGRESS: readonly DaemonStartupPhase[] = [
  "downloading",
  "launching",
  "connecting",
];

/** True for phases that still need the CLI to keep polling rather than fail. */
export function isDaemonStartupInProgress(phase: unknown): phase is DaemonStartupPhase {
  return (
    typeof phase === "string" &&
    (DAEMON_STARTUP_IN_PROGRESS as readonly string[]).includes(phase)
  );
}

/** Startup diagnostics exposed by `GET /status` (#295). */
export interface DaemonStartupStatus {
  phase: DaemonStartupPhase | null;
  /** Fatal boot error (terminal); null for transient recovery. */
  lastError: string | null;
  logFile: string | null;
  /** Epoch ms when the current phase was entered. */
  phaseEnteredAt: number | null;
}

export interface DaemonInfo {
  pid: number;
  host: string;
  port: number;
  token: string;
  cdpHost?: string;
  cdpPort?: number;
  cdpProtocol?: CdpProtocol;
  cdpWsUrl?: string;
  /**
   * Non-reversible SHA-256 hash of sensitive CDP auth material (custom headers
   * and/or query tokens in cdpWsUrl) so mismatch checks work without storing
   * secrets in daemon.json.
   */
  cdpAuthHash?: string;
  /**
   * Build version recorded at daemon startup (#293). Lets the CLI reuse a
   * warm daemon without a GET /status probe. Absent on daemons started before
   * this field was written, which the CLI treats as a version mismatch.
   */
  version?: string;
  /** Protocol version recorded at daemon startup (#293). */
  protocolVersion?: number;
  /** Canonical active profile key (`named:<root>::<dir>` or `path:<dir>`), if `--profile` was used. */
  profileKey?: string;
  /** Active Chrome `--user-data-dir` path when launched with a custom or snapshot profile. */
  profileDir?: string;
  /** Active Chrome `--profile-directory` name when launched with a named profile snapshot. */
  profileDirectory?: string;
  /** Whether managed Chrome was launched in headless mode (`--headless=new`). */
  headless?: boolean;
  /** Redacted proxy server URL configured for managed Chrome (credentials stripped). */
  proxy?: string;
  /** Proxy bypass list configured for managed Chrome. */
  proxyBypass?: string;
  /** Explicit Chromium executable path configured for managed Chrome. */
  executablePath?: string;
}

// ---------------------------------------------------------------------------
// daemon.json
// ---------------------------------------------------------------------------

export async function readDaemonJson(): Promise<DaemonInfo | null> {
  try {
    const raw = await readFile(DAEMON_JSON, "utf8");
    const info = JSON.parse(raw) as DaemonInfo;
    if (
      typeof info.pid === "number" &&
      typeof info.host === "string" &&
      typeof info.port === "number" &&
      typeof info.token === "string"
    ) {
      return info;
    }
    return null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Process liveness
// ---------------------------------------------------------------------------

/**
 * Check whether a process is alive.
 *
 * `EPERM` means the process exists but the current context cannot signal it;
 * it must not be treated as a crashed daemon. Only `ESRCH` and invalid PIDs
 * indicate that the process is gone.
 */
export function isProcessAlive(pid: number): boolean {
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) {
    return false;
  }

  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    return code !== "ESRCH";
  }
}

/**
 * httpJson abort reason: the daemon did not answer before the transport
 * timeout. Carries the budget so callers (eval) can report the real limit.
 */
export class DaemonTimeoutError extends Error {
  constructor(readonly timeoutMs: number) {
    super(`Daemon request timed out after ${timeoutMs}ms`);
    this.name = "DaemonTimeoutError";
  }
}

export interface DaemonHttpErrorDetails {
  statusCode: number;
  message: string;
  rawBody: string;
  hint?: string;
  connectionState?: string;
  chromeState?: string;
  launchCommand?: string;
  action?: string;
  reportHint?: string;
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/**
 * Typed HTTP error returned by the daemon for 4xx/5xx responses.
 *
 * Parses structured JSON error envelopes (`{ error: { message, hint, ... } }`)
 * so callers (such as the CLI error renderer) can format human-readable recovery
 * guidance and flat JSON payloads without double-encoding raw HTTP bodies.
 */
export class DaemonHttpError extends Error {
  readonly statusCode: number;
  readonly rawBody: string;
  readonly hint?: string;
  readonly connectionState?: string;
  readonly chromeState?: string;
  readonly launchCommand?: string;
  readonly action?: string;
  readonly reportHint?: string;

  constructor(details: DaemonHttpErrorDetails) {
    super(details.message);
    this.name = "DaemonHttpError";
    this.statusCode = details.statusCode;
    this.rawBody = details.rawBody;
    this.hint = details.hint;
    this.connectionState = details.connectionState;
    this.chromeState = details.chromeState;
    this.launchCommand = details.launchCommand;
    this.action = details.action;
    this.reportHint = details.reportHint;
  }

  static fromResponse(statusCode: number, rawBody: string): DaemonHttpError {
    const trimmed = rawBody.trim();
    if (trimmed) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          const root = parsed as Record<string, unknown>;
          const errObj =
            root.error && typeof root.error === "object" && !Array.isArray(root.error)
              ? (root.error as Record<string, unknown>)
              : undefined;
          const message =
            asNonEmptyString(errObj?.message) ??
            asNonEmptyString(root.error) ??
            asNonEmptyString(root.message);

          if (message) {
            return new DaemonHttpError({
              statusCode,
              message,
              rawBody,
              hint: asNonEmptyString(errObj?.hint) ?? asNonEmptyString(root.hint),
              connectionState:
                asNonEmptyString(errObj?.connectionState) ?? asNonEmptyString(root.connectionState),
              chromeState:
                asNonEmptyString(errObj?.chromeState) ?? asNonEmptyString(root.chromeState),
              launchCommand:
                asNonEmptyString(errObj?.launchCommand) ?? asNonEmptyString(root.launchCommand),
              action: asNonEmptyString(errObj?.action) ?? asNonEmptyString(root.action),
              reportHint:
                asNonEmptyString(errObj?.reportHint) ?? asNonEmptyString(root.reportHint),
            });
          }
        }
      } catch {
        // Non-JSON error body; fall back to raw body text below.
      }
    }

    return new DaemonHttpError({
      statusCode,
      message: trimmed || `Daemon HTTP ${statusCode}`,
      rawBody,
    });
  }
}

// ---------------------------------------------------------------------------
// HTTP client
// ---------------------------------------------------------------------------

export function httpJson<T>(
  method: "GET" | "POST",
  urlPath: string,
  info: { host: string; port: number; token: string },
  body?: unknown,
  timeout = 5000,
): Promise<T> {
  return new Promise((resolveP, reject) => {
    const payload = body !== undefined ? JSON.stringify(body) : undefined;
    const req = httpRequest(
      {
        hostname: info.host,
        port: info.port,
        path: urlPath,
        method,
        headers: {
          Authorization: `Bearer ${info.token}`,
          ...(payload
            ? {
                "Content-Type": "application/json",
                "Content-Length": Buffer.byteLength(payload),
              }
            : {}),
        },
        timeout,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
        res.on("end", () => {
          const raw = Buffer.concat(chunks).toString("utf8");
          const statusCode = res.statusCode ?? 500;
          if (statusCode >= 400) {
            reject(DaemonHttpError.fromResponse(statusCode, raw));
            return;
          }
          try {
            resolveP(JSON.parse(raw) as T);
          } catch {
            reject(new Error(`Invalid JSON from daemon: ${raw}`));
          }
        });
      },
    );
    req.on("error", reject);
    req.on("timeout", () => {
      req.destroy();
      reject(new DaemonTimeoutError(timeout));
    });
    if (payload) req.write(payload);
    req.end();
  });
}
