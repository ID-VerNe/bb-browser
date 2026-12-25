/**
 * Helpers for cookies, web storage (localStorage/sessionStorage), and
 * Playwright-compatible storage state snapshots.
 */

import { randomBytes } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import type {
  CookieInfo,
  CookieSameSite,
  StorageScope,
  StorageStateOrigin,
  StorageStateSnapshot,
} from "@bb-browser/shared";

/** Maximum accepted state snapshot file size on `state load` (10 MiB). */
export const MAX_STATE_FILE_BYTES = 10 * 1024 * 1024;
/** Maximum cookies allowed in a single state snapshot. */
export const MAX_STATE_COOKIES = 10_000;
/** Maximum origins allowed in a single state snapshot. */
export const MAX_STATE_ORIGINS = 1_000;

export const STATE_SAVE_SECURITY_WARNING =
  "Snapshot contains live session credentials (cookies and localStorage). Do not commit or share this file.";

const SAME_SITE_MAP: Record<string, CookieSameSite> = {
  strict: "Strict",
  lax: "Lax",
  none: "None",
};

/**
 * Validate and normalize a SameSite value (`Strict`, `Lax`, or `None`,
 * case-insensitive). Throws an actionable error on invalid input.
 */
export function normalizeSameSite(raw: unknown): CookieSameSite {
  if (typeof raw !== "string") {
    throw new Error(`Invalid sameSite value: expected Strict, Lax, or None, got ${JSON.stringify(raw)}`);
  }
  const normalized = SAME_SITE_MAP[raw.trim().toLowerCase()];
  if (!normalized) {
    throw new Error(`Invalid sameSite value ${JSON.stringify(raw)}: expected Strict, Lax, or None`);
  }
  return normalized;
}

/**
 * Map a raw CDP `Network.Cookie` object into the shared `CookieInfo` shape,
 * preserving `sameSite` when provided by Chrome.
 */
export function mapCdpCookie(c: Record<string, unknown>): CookieInfo {
  const info: CookieInfo = {
    name: String(c.name ?? ""),
    value: String(c.value ?? ""),
    domain: String(c.domain ?? ""),
    path: String(c.path ?? "/"),
    expires: typeof c.expires === "number" && Number.isFinite(c.expires) ? c.expires : -1,
    httpOnly: Boolean(c.httpOnly),
    secure: Boolean(c.secure),
  };
  if (typeof c.sameSite === "string" && SAME_SITE_MAP[c.sameSite.toLowerCase()]) {
    info.sameSite = SAME_SITE_MAP[c.sameSite.toLowerCase()];
  }
  return info;
}

/**
 * Return `{ url, origin }` if `rawUrl` is an `http:` or `https:` URL, else null.
 */
export function parseHttpOrigin(rawUrl: string | undefined): { url: string; origin: string } | null {
  if (!rawUrl) return null;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return { url: parsed.href, origin: parsed.origin };
  } catch {
    return null;
  }
}

/**
 * Build an in-page JS expression that safely reads or mutates `localStorage` or
 * `sessionStorage`, catching `SecurityError` on opaque/restricted origins.
 */
export function buildStorageEvalExpression(
  scope: StorageScope,
  action: "list" | "get" | "set" | "delete" | "clear",
  key?: string,
  value?: string,
): string {
  const storageProp = scope === "local" ? "localStorage" : "sessionStorage";
  const keyJson = JSON.stringify(key ?? "");
  const valueJson = JSON.stringify(value ?? "");

  return `(() => {
    const origin = String(window.location.origin || "null");
    const href = String(window.location.href || "");
    let store;
    try {
      store = window[${JSON.stringify(storageProp)}];
      // Trigger access check (about:blank / sandboxed frames throw SecurityError here)
      void store.length;
    } catch (err) {
      return {
        ok: false,
        origin,
        href,
        error: err && err.message ? String(err.message) : String(err),
      };
    }
    try {
      const action = ${JSON.stringify(action)};
      if (action === "list") {
        const entries = {};
        for (let i = 0; i < store.length; i++) {
          const k = store.key(i);
          if (k !== null) entries[k] = store.getItem(k) ?? "";
        }
        return { ok: true, origin, entries, count: Object.keys(entries).length };
      }
      if (action === "get") {
        const k = ${keyJson};
        const v = store.getItem(k);
        return { ok: true, origin, key: k, value: v, exists: v !== null };
      }
      if (action === "set") {
        const k = ${keyJson};
        const v = ${valueJson};
        store.setItem(k, v);
        return { ok: true, origin, key: k, value: v };
      }
      if (action === "delete") {
        const k = ${keyJson};
        const existed = store.getItem(k) !== null;
        store.removeItem(k);
        return { ok: true, origin, key: k, deleted: existed };
      }
      if (action === "clear") {
        const clearedCount = store.length;
        store.clear();
        return { ok: true, origin, clearedCount };
      }
      return { ok: false, origin, href, error: "Unknown storage action: " + action };
    } catch (err) {
      return {
        ok: false,
        origin,
        href,
        error: err && err.message ? String(err.message) : String(err),
      };
    }
  })()`;
}

/**
 * Atomically write a storage state JSON file with `0600` owner-only permissions
 * on POSIX systems.
 */
export function writeStateSnapshotAtomically(
  filePath: string,
  snapshot: StorageStateSnapshot,
): void {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  const payload = `${JSON.stringify(snapshot, null, 2)}\n`;
  try {
    writeFileSync(tmpPath, payload, { encoding: "utf8", mode: 0o600 });
    if (process.platform !== "win32") {
      // Explicit chmod ensures 0600 even if process umask is permissive.
      chmodSync(tmpPath, 0o600);
    }
    renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

/**
 * Read, size-check, and strictly validate a Playwright-compatible storage state
 * JSON file BEFORE any mutations are applied to Chrome.
 */
export function readAndValidateStateSnapshot(
  filePath: string,
  maxBytes: number = MAX_STATE_FILE_BYTES,
): StorageStateSnapshot {
  let stat;
  try {
    stat = statSync(filePath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") {
      throw new Error(`State file not found: ${filePath}`);
    }
    throw new Error(`Cannot access state file ${filePath}: ${err instanceof Error ? err.message : String(err)}`);
  }

  if (!stat.isFile()) {
    throw new Error(`State path is not a regular file: ${filePath}`);
  }
  if (stat.size > maxBytes) {
    throw new Error(
      `State file exceeds maximum allowed size (${stat.size} bytes > ${maxBytes} bytes limit): ${filePath}`,
    );
  }

  let rawText: string;
  try {
    rawText = readFileSync(filePath, "utf8");
  } catch (err) {
    throw new Error(`Failed to read state file ${filePath}: ${err instanceof Error ? err.message : String(err)}`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    throw new Error(`Invalid JSON in state file ${filePath}: ${err instanceof Error ? err.message : String(err)}`);
  }

  return validateStateSnapshotObject(parsed);
}

export function validateStateSnapshotObject(parsed: unknown): StorageStateSnapshot {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Invalid state snapshot: root must be a JSON object with 'cookies' and 'origins' arrays");
  }

  const root = parsed as Record<string, unknown>;
  if (!Array.isArray(root.cookies)) {
    throw new Error("Invalid state snapshot: 'cookies' must be an array");
  }
  if (!Array.isArray(root.origins)) {
    throw new Error("Invalid state snapshot: 'origins' must be an array");
  }
  if (root.cookies.length > MAX_STATE_COOKIES) {
    throw new Error(
      `Invalid state snapshot: too many cookies (${root.cookies.length} > ${MAX_STATE_COOKIES})`,
    );
  }
  if (root.origins.length > MAX_STATE_ORIGINS) {
    throw new Error(
      `Invalid state snapshot: too many origins (${root.origins.length} > ${MAX_STATE_ORIGINS})`,
    );
  }

  const cookies: CookieInfo[] = [];
  for (let i = 0; i < root.cookies.length; i++) {
    const item = root.cookies[i];
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new Error(`Invalid state snapshot: cookies[${i}] must be an object`);
    }
    const c = item as Record<string, unknown>;
    if (typeof c.name !== "string" || c.name.length === 0) {
      throw new Error(`Invalid state snapshot: cookies[${i}].name must be a non-empty string`);
    }
    if (typeof c.value !== "string") {
      throw new Error(`Invalid state snapshot: cookies[${i}].value must be a string`);
    }
    if (typeof c.domain !== "string" || c.domain.length === 0) {
      throw new Error(`Invalid state snapshot: cookies[${i}].domain must be a non-empty string`);
    }
    if (c.path !== undefined && typeof c.path !== "string") {
      throw new Error(`Invalid state snapshot: cookies[${i}].path must be a string`);
    }
    if (c.expires !== undefined && (typeof c.expires !== "number" || !Number.isFinite(c.expires))) {
      throw new Error(`Invalid state snapshot: cookies[${i}].expires must be a finite number`);
    }
    if (c.httpOnly !== undefined && typeof c.httpOnly !== "boolean") {
      throw new Error(`Invalid state snapshot: cookies[${i}].httpOnly must be a boolean`);
    }
    if (c.secure !== undefined && typeof c.secure !== "boolean") {
      throw new Error(`Invalid state snapshot: cookies[${i}].secure must be a boolean`);
    }
    let sameSite: CookieSameSite | undefined;
    if (c.sameSite !== undefined) {
      sameSite = normalizeSameSite(c.sameSite);
    }
    cookies.push({
      name: c.name,
      value: c.value,
      domain: c.domain,
      path: typeof c.path === "string" && c.path.length > 0 ? c.path : "/",
      expires: typeof c.expires === "number" ? c.expires : -1,
      httpOnly: Boolean(c.httpOnly),
      secure: Boolean(c.secure),
      ...(sameSite !== undefined ? { sameSite } : {}),
    });
  }

  const origins: StorageStateOrigin[] = [];
  for (let i = 0; i < root.origins.length; i++) {
    const item = root.origins[i];
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new Error(`Invalid state snapshot: origins[${i}] must be an object`);
    }
    const o = item as Record<string, unknown>;
    if (typeof o.origin !== "string" || !parseHttpOrigin(o.origin)) {
      throw new Error(
        `Invalid state snapshot: origins[${i}].origin must be a valid http:// or https:// origin`,
      );
    }
    if (!Array.isArray(o.localStorage)) {
      throw new Error(`Invalid state snapshot: origins[${i}].localStorage must be an array`);
    }
    const entries: Array<{ name: string; value: string }> = [];
    for (let j = 0; j < o.localStorage.length; j++) {
      const entry = o.localStorage[j];
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
        throw new Error(`Invalid state snapshot: origins[${i}].localStorage[${j}] must be an object`);
      }
      const e = entry as Record<string, unknown>;
      if (typeof e.name !== "string") {
        throw new Error(`Invalid state snapshot: origins[${i}].localStorage[${j}].name must be a string`);
      }
      if (typeof e.value !== "string") {
        throw new Error(`Invalid state snapshot: origins[${i}].localStorage[${j}].value must be a string`);
      }
      entries.push({ name: e.name, value: e.value });
    }
    origins.push({
      origin: parseHttpOrigin(o.origin)!.origin,
      localStorage: entries,
    });
  }

  return { cookies, origins };
}
