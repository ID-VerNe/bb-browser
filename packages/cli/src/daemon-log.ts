/**
 * Bounded daemon stderr log handling for the detached spawn (#295).
 *
 * The CLI rotates `~/.bb-browser/daemon.log` to a single `daemon.log.1`
 * before each spawn and truncates the active file (`w`), so a long-lived
 * daemon cannot grow the log without bound across restarts. When the home
 * directory is not writable the spawn falls back to `stdio: "ignore"` and
 * `logFile` is reported as null.
 *
 * Log lines are redacted before they are printed to the user or embedded in
 * errors: the daemon writes its auth token and possibly cookie-ish material
 * to stderr.
 */

import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync } from "node:fs";
import { dirname } from "node:path";
import { DAEMON_LOG, redactSensitiveText } from "@bb-browser/shared";

/** Rotate once at this size (~1 MiB); the previous file becomes `.1`. */
export const DAEMON_LOG_MAX_BYTES = 1_000_000;

const SECRET_PATTERNS: Array<[RegExp, string]> = [
  [/Bearer\s+[A-Za-z0-9._-]{8,}/gi, "Bearer <redacted>"],
  // Skip a bare `Bearer` scheme value: the Bearer rule above already redacted
  // the token, and matching `Authorization: Bearer` here would leave a
  // confusing double placeholder.
  [
    /(authorization|token|password|passwd|secret|api[_-]?key|cookie)(\s*[:=]\s*)(?!bearer\b)["']?[^\s"';,}]+/gi,
    "$1$2<redacted>",
  ],
];

/** Redact a single log line. Never throws on odd input. */
export function redactLogLine(line: string): string {
  let out = redactSensitiveText(line);
  for (const [pattern, replacement] of SECRET_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

export function redactLogText(text: string): string {
  return text
    .split(/\r?\n/)
    .map((line) => redactLogLine(line))
    .join("\n");
}

/**
 * Rotate `logFile` to `logFile.1` when it exceeds the size cap. The old `.1`
 * is overwritten (single-file rotation). Best-effort: any FS error means the
 * active file is simply appended/truncated by the caller.
 */
export function rotateDaemonLog(
  logFile: string = DAEMON_LOG,
  maxBytes: number = DAEMON_LOG_MAX_BYTES,
): void {
  try {
    if (!existsSync(logFile) || statSync(logFile).size < maxBytes) return;
    const rotated = `${logFile}.1`;
    try {
      unlinkSync(rotated);
    } catch {
      // No prior .1 to remove; rename overwrites on most platforms anyway.
    }
    renameSync(logFile, rotated);
  } catch {
    // Rotation is best-effort; opening the file still works (or fails loudly).
  }
}

/**
 * Prepare and open the daemon log for the child's stderr. Returns a writable
 * fd (parent closes its copy after spawn), or `null` when the log path cannot
 * be created/opened so the caller can fall back to ignored stdio.
 */
export function openDaemonLogFd(logFile: string = DAEMON_LOG): number | null {
  try {
    mkdirSync(dirname(logFile), { recursive: true });
    rotateDaemonLog(logFile);
    return openSync(logFile, "w", 0o600);
  } catch {
    return null;
  }
}

/** Close the parent's copy of the inherited log fd after spawn. */
export function closeLogFd(fd: number): void {
  try {
    closeSync(fd);
  } catch {
    // Already closed.
  }
}

export interface LogTailOptions {
  maxLines?: number;
  maxChars?: number;
}

/** Return the last non-empty lines of the log, redacted. */
export function readDaemonLogTail(
  logFile: string = DAEMON_LOG,
  options: LogTailOptions = {},
): string[] {
  const maxLines = options.maxLines ?? 20;
  const maxChars = options.maxChars ?? 4000;
  let raw = "";
  try {
    if (existsSync(logFile)) raw = readFileSync(logFile, "utf8");
  } catch {
    return [];
  }
  const lines = raw
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => line.trim().length > 0)
    .slice(-maxLines)
    .map(redactLogLine);
  let joined = lines.join("\n");
  if (joined.length > maxChars) {
    joined = `…${joined.slice(joined.length - maxChars)}`;
  }
  // "".split("\n") is [""]; an empty tail must be [].
  return joined.length === 0 ? [] : joined.split("\n");
}

const ERROR_LINE_RE =
  /\b(error|fatal|exception|failed|cannot|unable|denied|eaddrinuse|enoent|timed out|unreachable|refused)\b/i;

/**
 * Return recent error-like log lines (redacted). When no line matches, fall
 * back to the tail so a process killed by a signal still leaves something.
 */
export function readRecentDaemonErrors(
  logFile: string = DAEMON_LOG,
  options: LogTailOptions = {},
): string[] {
  const maxLines = options.maxLines ?? 15;
  const tail = readDaemonLogTail(logFile, { ...options, maxLines: 200 });
  const matches = tail.filter((line) => ERROR_LINE_RE.test(line));
  const source = matches.length > 0 ? matches : tail;
  return source.slice(-maxLines);
}
