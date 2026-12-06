/**
 * Daemon HTTP port selection.
 *
 * The daemon used to bind a fixed port and die on EADDRINUSE. On Windows the
 * default (19824) is regularly taken by the IP Helper service (`iphlpsvc`), so
 * `bb-browser daemon start` failed with "Daemon did not start in time" and no
 * daemon.json — nothing the user could act on. Upstream #217.
 *
 * Selection is a probe loop rather than a retry-on-failure loop so the common
 * case does not log a scary EADDRINUSE trace. A single probe can still lose a
 * race (another process binds between probe and listen), so the caller retries
 * once on a real EADDRINUSE — see `HttpServer.start`.
 */

import { createServer } from "node:net";

/** How many consecutive ports to try before letting the OS assign one. */
export const DEFAULT_PORT_ATTEMPTS = 10;

export interface PortSelection {
  /** Port to bind. `0` means "let the OS pick" (see `boundPort`). */
  port: number;
  /** True when `port` differs from the preferred one. */
  fallback: boolean;
  /** Ports that were probed and found unavailable, in order. */
  skipped: number[];
}

/**
 * Probe a single port. Resolves false when anything (EADDRINUSE, EACCES,
 * non-local bind) prevents listening — the caller only cares that it is not
 * available. Invalid ports resolve false instead of throwing so a bad candidate
 * cannot abort the search.
 */
export async function isPortAvailable(host: string, port: number): Promise<boolean> {
  if (!isValidPort(port)) return false;
  return new Promise((resolve) => {
    const probe = createServer();
    probe.once("error", () => resolve(false));
    probe.once("listening", () => {
      probe.close(() => resolve(true));
    });
    probe.listen(port, host);
  });
}

/** Ports `0` (OS-assigned) and 1..65535 are bindable; anything else is a bug. */
export function isValidPort(port: number): boolean {
  return Number.isInteger(port) && port >= 0 && port <= 65535;
}

/**
 * Find a bindable port starting at `preferred`.
 *
 * Tries `preferred .. preferred + attempts - 1`, then falls back to port 0 so
 * the OS assigns an ephemeral port. Port 0 is always returned rather than an
 * error: a daemon on a random port that the CLI can discover from daemon.json
 * is strictly better than no daemon.
 *
 * Throws on an out-of-range `preferred` — that is a caller bug, and silently
 * binding a random port would hide it.
 */
export async function selectDaemonPort(
  host: string,
  preferred: number,
  options?: { attempts?: number },
): Promise<PortSelection> {
  if (!isValidPort(preferred) || preferred === 0) {
    throw new RangeError(`selectDaemonPort: preferred port out of range: ${preferred}`);
  }

  const attempts = options?.attempts ?? DEFAULT_PORT_ATTEMPTS;
  const skipped: number[] = [];

  for (let offset = 0; offset < attempts; offset += 1) {
    const candidate = preferred + offset;
    if (candidate > 65535) break;
    if (await isPortAvailable(host, candidate)) {
      return { port: candidate, fallback: offset > 0, skipped };
    }
    skipped.push(candidate);
  }

  return { port: 0, fallback: true, skipped };
}

/** True for the errors that mean "this port is taken", not "the daemon is broken". */
export function isPortConflict(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "EADDRINUSE" || code === "EACCES";
}
