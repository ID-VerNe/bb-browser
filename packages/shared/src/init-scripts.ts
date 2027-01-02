/**
 * Pre-navigation init script parsing, path normalization, and file validation.
 *
 * Shared by the daemon (startup `--init-script` / `BB_BROWSER_INIT_SCRIPTS`
 * and runtime `init_script add`) and the CLI (policy matching and flag
 * forwarding).
 */

import { readFileSync, statSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";

export interface LoadedInitScript {
  /** Resolved absolute path on the local filesystem. */
  path: string;
  /** UTF-8 JavaScript source (with any leading UTF-8 BOM stripped). */
  source: string;
}

/**
 * Parse `BB_BROWSER_INIT_SCRIPTS` into an ordered list of raw script paths.
 *
 * Supports comma, semicolon, and newline delimiters everywhere, plus `:` on
 * POSIX (omitted on Windows so drive letters like `C:\script.js` are preserved).
 */
export function parseInitScriptsEnv(
  raw: string | undefined,
  platform: NodeJS.Platform = process.platform,
): string[] {
  if (!raw) return [];
  const delimiter = platform === "win32" ? /[,;\r\n]+/ : /[,;:\r\n]+/;
  return raw
    .split(delimiter)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

/**
 * Validate that a raw init-script path is non-empty and resolve it to an
 * absolute local filesystem path.
 */
export function normalizeInitScriptPath(
  rawPath: string,
  cwd: string = process.cwd(),
): string {
  if (typeof rawPath !== "string" || rawPath.trim().length === 0) {
    throw new Error("Init script path must be a non-empty local file path.");
  }
  return path.resolve(cwd, rawPath.trim());
}

function stripUtf8Bom(source: string): string {
  return source.startsWith("\uFEFF") ? source.slice(1) : source;
}

function formatInitScriptFsError(
  resolvedPath: string,
  error: unknown,
): Error {
  const err = error as NodeJS.ErrnoException | null;
  const code = err?.code;
  if (code === "ENOENT") {
    return new Error(`Init script file not found: ${resolvedPath}`);
  }
  if (code === "EACCES" || code === "EPERM") {
    return new Error(`Init script file is not readable (${code}): ${resolvedPath}`);
  }
  if (code === "EISDIR") {
    return new Error(
      `Init script path is a directory, expected a JavaScript file: ${resolvedPath}`,
    );
  }
  const detail = error instanceof Error ? error.message : String(error);
  return new Error(`Failed to read init script ${resolvedPath}: ${detail}`);
}

/**
 * Synchronously validate and read a local init-script file (used at daemon startup).
 * Fails fast with an actionable error if the path is missing, a directory, or unreadable.
 */
export function loadInitScriptSync(
  rawPath: string,
  cwd: string = process.cwd(),
): LoadedInitScript {
  const resolvedPath = normalizeInitScriptPath(rawPath, cwd);
  let stats;
  try {
    stats = statSync(resolvedPath);
  } catch (error) {
    throw formatInitScriptFsError(resolvedPath, error);
  }
  if (stats.isDirectory()) {
    throw new Error(
      `Init script path is a directory, expected a JavaScript file: ${resolvedPath}`,
    );
  }
  if (!stats.isFile()) {
    throw new Error(
      `Init script path is not a regular file: ${resolvedPath}`,
    );
  }
  try {
    const source = stripUtf8Bom(readFileSync(resolvedPath, "utf8"));
    return { path: resolvedPath, source };
  } catch (error) {
    throw formatInitScriptFsError(resolvedPath, error);
  }
}

/**
 * Asynchronously validate and read a local init-script file (used at runtime in daemon dispatch).
 * Fails fast with an actionable error if the path is missing, a directory, or unreadable.
 */
export async function loadInitScriptAsync(
  rawPath: string,
  cwd: string = process.cwd(),
): Promise<LoadedInitScript> {
  const resolvedPath = normalizeInitScriptPath(rawPath, cwd);
  let stats;
  try {
    stats = await stat(resolvedPath);
  } catch (error) {
    throw formatInitScriptFsError(resolvedPath, error);
  }
  if (stats.isDirectory()) {
    throw new Error(
      `Init script path is a directory, expected a JavaScript file: ${resolvedPath}`,
    );
  }
  if (!stats.isFile()) {
    throw new Error(
      `Init script path is not a regular file: ${resolvedPath}`,
    );
  }
  try {
    const source = stripUtf8Bom(await readFile(resolvedPath, "utf8"));
    return { path: resolvedPath, source };
  } catch (error) {
    throw formatInitScriptFsError(resolvedPath, error);
  }
}
