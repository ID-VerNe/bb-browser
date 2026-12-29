/**
 * Daemon-owned two-phase startup state (#295).
 *
 * The HTTP server and daemon.json are bound before Chrome for Testing is
 * downloaded/launched and CDP is connected. This small mutable state object is
 * the single source of the `startupPhase` / `lastError` / `logFile` fields
 * reported by `GET /status`.
 *
 * Phase semantics:
 * - `downloading`: `ensureBinary()` is in flight (Chrome for Testing).
 * - `launching`: the managed Chrome process is being started and its CDP
 *   readiness is awaited.
 * - `connecting`: the browser endpoint is known and the CDP WebSocket is being
 *   connected.
 * - `ready`: the first CDP connection succeeded. Later disconnects are
 *   reported via `cdpConnected`/`cdpReconnecting` and do not move the phase
 *   backwards.
 * - `failed`: the current boot hit a terminal error (fatal Chrome launch error
 *   or an explicit non-managed endpoint that cannot be reached). Transient
 *   recovery keeps the phase in `connecting` and relies on the existing
 *   CDP/supervisor retry loops.
 */

import { DAEMON_LOG, type DaemonStartupPhase } from "@bb-browser/shared";

export interface StartupStateSnapshot {
  phase: DaemonStartupPhase | null;
  lastError: string | null;
  logFile: string | null;
  phaseEnteredAt: number | null;
}

export class DaemonStartupState {
  private phase: DaemonStartupPhase | null = null;
  private lastError: string | null = null;
  private phaseEnteredAt: number | null = null;

  constructor(
    private readonly logFile: string | null = DAEMON_LOG,
    private readonly now: () => number = Date.now,
  ) {}

  /** Transition to a boot phase. `error` optionally records a non-fatal issue. */
  setPhase(phase: DaemonStartupPhase, error?: string | null): void {
    if (this.phase !== phase) {
      this.phase = phase;
      this.phaseEnteredAt = this.now();
    }
    if (error !== undefined) {
      this.lastError = error;
    }
    if (phase === "ready") {
      this.lastError = null;
    }
  }

  /** Mark the current boot as terminally failed. */
  fail(error: unknown): void {
    this.phase = "failed";
    this.phaseEnteredAt = this.now();
    this.lastError = error instanceof Error ? error.message : String(error);
  }

  markReady(): void {
    this.setPhase("ready");
  }

  get snapshot(): StartupStateSnapshot {
    return {
      phase: this.phase,
      lastError: this.lastError,
      logFile: this.logFile,
      phaseEnteredAt: this.phaseEnteredAt,
    };
  }
}
