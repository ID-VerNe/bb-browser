/**
 * Pure validation and managed-file helpers for cookies, web storage and
 * storage-state snapshots (#297).
 *
 * The daemon dispatch layer owns CDP calls; this module keeps URL/domain
 * validation, snapshot schema checks and 0600 file writes testable without
 * a browser.
 */

import { randomBytes } from "node:crypto";
import { chmod, mkdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { stripUrlIgnoredChars } from "@bb-browser/shared";
import type {
  BrowserStateSnapshot,
  CookieInfo,
  StateOrigin,
  StorageEntry,
} from "@bb-browser/shared";
import {
  assertDomainAllowed,
  isHostAllowed,
  resolveWithinRootAsync,
} from "./security.js";

export const STATE_SNAPSHOT_VERSION = 1;
export const MAX_STATE_SNAPSHOT_BYTES = 10 * 1024 * 1024;
export const MAX_STATE_COOKIES = 2_000;
export const MAX_STATE_STORAGE_ITEMS = 10_000;
export const MAX_STORAGE_KEY_LENGTH = 4_096;

export type StorageType = "local" | "session";
export type CookieSameSiteInput = "strict" | "lax" | "none";
export type CdpSameSite = "Strict" | "Lax" | "None";

export interface CookieScope {
  url?: string;
  domain?: string;
  path?: string;
  explicitUrl?: boolean;
}

export interface ValidatedCookieWrite extends CookieScope {
  name: string;
  value: string;
  expires?: number;
  sameSite?: CdpSameSite;
  secure: boolean;
  httpOnly: boolean;
}

export interface StorageTarget {
  origin: string;
  storageType: StorageType;
  isLocalStorage: boolean;
}

function invalid(message: string): never {
  throw new Error(message);
}

function normalizeText(value: unknown, field: string): string {
  if (typeof value !== "string") invalid(`${field} must be a string`);
  const trimmed = value.trim();
  if (!trimmed) invalid(`${field} is required`);
  return trimmed;
}

function assertNoControlChars(value: string, field: string): void {
  // Cookie/storage values may contain ordinary unicode, but CR/LF/NUL would
  // break CDP parameter framing and log lines.
  if (/[\r\n\0]/.test(value)) {
    invalid(`${field} contains forbidden control characters`);
  }
}

export function normalizeHttpUrl(rawUrl: unknown): string {
  if (typeof rawUrl !== "string") invalid("url must be a string");
  const cleaned = stripUrlIgnoredChars(rawUrl).trim();
  if (!cleaned) invalid("url is required");

  let url: URL;
  try {
    url = new URL(cleaned);
  } catch {
    invalid(`Invalid URL: ${cleaned}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    invalid(`Only http/https URLs are allowed, got ${url.protocol}`);
  }
  return url.toString();
}

export function currentHttpOrigin(currentUrl: unknown): string {
  const url = normalizeHttpUrl(currentUrl);
  return new URL(url).origin;
}

export function assertAllowedHttpOrigin(
  origin: string,
  allowedDomains?: readonly string[],
): void {
  const normalized = normalizeHttpUrl(origin);
  assertDomainAllowed(normalized, allowedDomains);
}

/**
 * Validate a cookie domain. Leading dots are preserved because CDP and
 * browsers use them to signal a domain cookie. The hostname itself is
 * canonicalized for URL parsing and allowlist matching.
 */
export function normalizeCookieDomain(rawDomain: unknown): string {
  const domain = normalizeText(rawDomain, "domain").toLowerCase();
  if (/[\s/?#]/.test(domain)) invalid(`Invalid cookie domain: ${domain}`);
  const host = domain.startsWith(".") ? domain.slice(1) : domain;
  if (!host) invalid("Invalid cookie domain");

  let parsed: URL;
  try {
    parsed = new URL(`https://${host}`);
  } catch {
    invalid(`Invalid cookie domain: ${domain}`);
  }
  if (parsed.hostname !== host) invalid(`Invalid cookie domain: ${domain}`);
  return domain;
}

export function normalizeCookiePath(
  rawPath: unknown,
  options: { defaultRoot?: boolean } = {},
): string | undefined {
  if (rawPath === undefined || rawPath === null || rawPath === "") {
    return options.defaultRoot === false ? undefined : "/";
  }
  if (typeof rawPath !== "string") invalid("path must be a string");
  const p = rawPath.trim();
  if (!p.startsWith("/") || /[\r\n\0]/.test(p)) {
    invalid("Cookie path must start with / and contain no line breaks");
  }
  return p;
}

export function normalizeCookieExpires(rawExpires: unknown): number | undefined {
  if (rawExpires === undefined || rawExpires === null || rawExpires === "") return undefined;
  const expires = typeof rawExpires === "number" ? rawExpires : Number(rawExpires);
  if (!Number.isFinite(expires)) {
    invalid("expires must be a finite Unix timestamp in seconds");
  }
  if (expires <= 0) return 0;
  const truncated = Math.floor(expires);
  if (!Number.isSafeInteger(truncated)) {
    invalid("expires must be a safe Unix timestamp in seconds");
  }
  return truncated;
}

export function normalizeSameSite(
  rawSameSite: unknown,
): CdpSameSite | undefined {
  if (rawSameSite === undefined || rawSameSite === null || rawSameSite === "") return undefined;
  const value = String(rawSameSite).toLowerCase();
  if (value === "strict") return "Strict";
  if (value === "lax") return "Lax";
  if (value === "none") return "None";
  invalid(`sameSite must be one of strict, lax, none; got ${String(rawSameSite)}`);
}

export function normalizeCookieDomainForMatch(domain: string): string {
  return normalizeCookieDomain(domain).replace(/^\./, "");
}

/**
 * Check whether a cookie domain is permitted by `allowedDomains` using exact
 * host and strict wildcard subdomain rules (`isHostAllowed`). Fails closed on
 * malformed or empty cookie domains when an allowlist is active.
 */
export function isCookieDomainAllowed(
  rawDomain: unknown,
  allowedDomains?: readonly string[],
): boolean {
  if (!allowedDomains || allowedDomains.length === 0) return true;
  try {
    const host = normalizeCookieDomainForMatch(String(rawDomain ?? ""));
    return isHostAllowed(host, allowedDomains);
  } catch {
    return false;
  }
}

export function cookieDomainMatchesHost(cookieDomain: string, host: string): boolean {
  const normalizedDomain = normalizeCookieDomainForMatch(cookieDomain);
  const normalizedHost = host.toLowerCase();
  return normalizedHost === normalizedDomain
    || normalizedHost.endsWith(`.${normalizedDomain}`);
}

export function cookieDomainMatchesExact(cookieDomain: string, expectedDomain: string): boolean {
  return normalizeCookieDomainForMatch(cookieDomain)
    === normalizeCookieDomainForMatch(expectedDomain);
}

function domainMatchesUrlHost(domain: string, host: string): boolean {
  return cookieDomainMatchesHost(domain, host);
}

export function cookieMatchesScope(
  cookie: CookieInfo,
  scope: CookieScope,
  currentHost?: string,
): boolean {
  if (scope.domain) {
    if (!cookieDomainMatchesExact(cookie.domain, scope.domain)) return false;
  } else if (currentHost) {
    if (!cookieDomainMatchesHost(cookie.domain, currentHost)) return false;
  }

  if (scope.path !== undefined && cookie.path !== scope.path) return false;
  return true;
}

/**
 * Resolve the explicit or current-origin scope for cookie delete/clear.
 * `currentUrl` is only used when the caller did not supply a URL/domain.
 * Read/delete operations preserve the full current URL and do not invent a
 * root path; path normalization to "/" is only appropriate when writing.
 */
export function resolveCookieScope(input: {
  url?: unknown;
  domain?: unknown;
  path?: unknown;
  currentUrl?: unknown;
  allowedDomains?: readonly string[];
  defaultPath?: boolean;
}): CookieScope & { origin?: string } {
  let url: string | undefined;
  let domain: string | undefined;
  let cookiePath: string | undefined;
  let origin: string | undefined;
  let explicitUrl = false;

  if (input.url !== undefined && input.url !== "") {
    url = normalizeHttpUrl(input.url);
    assertDomainAllowed(url, input.allowedDomains);
    const parsed = new URL(url);
    origin = parsed.origin;
    explicitUrl = true;
    if (input.domain !== undefined && input.domain !== "") {
      domain = normalizeCookieDomain(input.domain);
      if (!domainMatchesUrlHost(domain, parsed.hostname)) {
        invalid(`Cookie domain ${domain} does not match URL host ${parsed.hostname}`);
      }
    }
    cookiePath = normalizeCookiePath(input.path, {
      defaultRoot: input.defaultPath === true,
    });
  } else if (input.domain !== undefined && input.domain !== "") {
    domain = normalizeCookieDomain(input.domain);
    assertDomainAllowed(`https://${domain.replace(/^\./, "")}`, input.allowedDomains);
    cookiePath = normalizeCookiePath(input.path, {
      defaultRoot: input.defaultPath === true,
    });
  } else {
    // Origin-scoped operations still use the full current page URL. CDP's
    // URL matching includes cookies whose path is a prefix of this URL.
    url = normalizeHttpUrl(input.currentUrl);
    origin = new URL(url).origin;
    assertAllowedHttpOrigin(origin, input.allowedDomains);
    cookiePath = normalizeCookiePath(input.path, {
      defaultRoot: input.defaultPath === true,
    });
  }

  return { url, domain, path: cookiePath, origin, explicitUrl };
}

export function validateCookieWrite(input: {
  name?: unknown;
  value?: unknown;
  url?: unknown;
  domain?: unknown;
  path?: unknown;
  expires?: unknown;
  sameSite?: unknown;
  secure?: unknown;
  httpOnly?: unknown;
  currentUrl?: unknown;
  allowedDomains?: readonly string[];
}): ValidatedCookieWrite {
  const name = normalizeText(input.name, "cookie name");
  assertNoControlChars(name, "cookie name");
  if (name.includes(";") || name.includes("=")) {
    invalid("cookie name must not contain ';' or '='");
  }

  if (input.value === undefined || input.value === null) {
    invalid("cookie value is required");
  }
  if (typeof input.value !== "string") invalid("cookie value must be a string");
  assertNoControlChars(input.value, "cookie value");

  const scope = resolveCookieScope({
    url: input.url,
    domain: input.domain,
    path: input.path,
    currentUrl: input.currentUrl,
    allowedDomains: input.allowedDomains,
    defaultPath: true,
  });

  const sameSite = normalizeSameSite(input.sameSite);
  const secure = input.secure === true;
  if (sameSite === "None" && !secure) {
    invalid("SameSite=None cookies require --secure");
  }

  return {
    name,
    value: input.value,
    url: scope.url,
    domain: scope.domain,
    path: scope.path,
    expires: normalizeCookieExpires(input.expires),
    sameSite,
    secure,
    httpOnly: input.httpOnly === true,
  };
}

export function normalizeStorageType(rawType: unknown): StorageType {
  if (rawType === undefined || rawType === null || rawType === "") return "local";
  const value = String(rawType).toLowerCase();
  if (value === "local" || value === "local_storage") return "local";
  if (value === "session" || value === "session_storage") return "session";
  invalid(`storage type must be local or session; got ${String(rawType)}`);
}

export function resolveStorageTarget(input: {
  origin?: unknown;
  type?: unknown;
  currentUrl?: unknown;
  allowedDomains?: readonly string[];
}): StorageTarget {
  const storageType = normalizeStorageType(input.type);
  const origin = input.origin !== undefined && input.origin !== ""
    ? normalizeHttpUrl(input.origin)
    : currentHttpOrigin(input.currentUrl);
  assertAllowedHttpOrigin(origin, input.allowedDomains);
  return {
    origin: new URL(origin).origin,
    storageType,
    isLocalStorage: storageType === "local",
  };
}

export function validateStorageKey(key: unknown): string {
  const name = normalizeText(key, "storage key");
  if (name.length > MAX_STORAGE_KEY_LENGTH) {
    invalid(`storage key is too long (max ${MAX_STORAGE_KEY_LENGTH} characters)`);
  }
  assertNoControlChars(name, "storage key");
  return name;
}

export function validateStorageValue(value: unknown): string {
  if (value === undefined || value === null) invalid("storage value is required");
  if (typeof value !== "string") invalid("storage value must be a string");
  return value;
}

/**
 * Chromium can reject DOM storage writes when the origin has no live page /
 * storage area yet. A navigation to the origin creates the area; all other
 * storage errors must remain fatal instead of triggering a navigation.
 */
export function isMissingStorageAreaError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /storage area|dom storage|storageid|storage.*(?:not found|does not exist|unavailable)/i.test(message);
}

export function getStateSnapshotDir(env: NodeJS.ProcessEnv = process.env): string {
  const browserHome = env.BB_BROWSER_HOME || path.join(os.homedir(), ".bb-browser");
  return path.join(browserHome, "state-snapshots");
}

export function defaultStateSnapshotName(now: Date = new Date()): string {
  const stamp = now.toISOString().replace(/[:.]/g, "-");
  return `state-${stamp}.json`;
}

export async function resolveStateSnapshotPath(
  rawName: unknown,
  env: NodeJS.ProcessEnv = process.env,
  options: { createParent?: boolean } = {},
): Promise<string> {
  const root = getStateSnapshotDir(env);
  await mkdir(root, { recursive: true, mode: 0o700 });
  await chmod(root, 0o700).catch(() => undefined);

  const name = typeof rawName === "string" && rawName.trim()
    ? rawName.trim()
    : defaultStateSnapshotName();

  // resolveWithinRootAsync rejects absolute paths, drive paths and `..`
  // traversal lexically and via the nearest existing symlink ancestor.
  const filePath = await resolveWithinRootAsync(root, name);
  if (options.createParent) {
    const parent = path.dirname(filePath);
    await mkdir(parent, { recursive: true, mode: 0o700 });
    await chmod(parent, 0o700).catch(() => undefined);
  }
  return filePath;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validateSnapshotCookie(raw: unknown, index: number): CookieInfo {
  if (!isPlainObject(raw)) invalid(`cookies[${index}] must be an object`);
  const name = normalizeText(raw.name, `cookies[${index}].name`);
  if (typeof raw.value !== "string") invalid(`cookies[${index}].value must be a string`);
  const domain = normalizeCookieDomain(raw.domain);
  const cookiePath = normalizeCookiePath(raw.path) ?? "/";
  const expires = normalizeCookieExpires(raw.expires) ?? 0;
  const sameSite = normalizeSameSite(raw.sameSite);
  if (sameSite === "None" && raw.secure !== true) {
    invalid(`cookies[${index}].sameSite=None requires secure=true`);
  }
  return {
    name,
    value: raw.value,
    domain,
    path: cookiePath,
    expires,
    httpOnly: raw.httpOnly === true,
    secure: raw.secure === true,
    ...(sameSite ? { sameSite } : {}),
  };
}

function validateSnapshotStorageEntry(raw: unknown, index: number): StorageEntry {
  if (!isPlainObject(raw)) invalid(`localStorage[${index}] must be an object`);
  const name = normalizeText(raw.name, `localStorage[${index}].name`);
  if (typeof raw.value !== "string") invalid(`localStorage[${index}].value must be a string`);
  return { name, value: raw.value };
}

function validateSnapshotOrigin(raw: unknown, index: number): StateOrigin {
  if (!isPlainObject(raw)) invalid(`origins[${index}] must be an object`);
  const origin = normalizeHttpUrl(raw.origin);
  if (!Array.isArray(raw.localStorage)) {
    invalid(`origins[${index}].localStorage must be an array`);
  }
  if (raw.localStorage.length > MAX_STATE_STORAGE_ITEMS) {
    invalid(`origins[${index}].localStorage exceeds ${MAX_STATE_STORAGE_ITEMS} items`);
  }
  return {
    origin: new URL(origin).origin,
    localStorage: raw.localStorage.map((item, itemIndex) =>
      validateSnapshotStorageEntry(item, itemIndex),
    ),
  };
}

export function parseStateSnapshot(
  text: string,
  allowedDomains?: readonly string[],
): BrowserStateSnapshot {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    invalid(`Invalid state snapshot JSON: ${error instanceof Error ? error.message : String(error)}`);
  }

  if (!isPlainObject(parsed)) invalid("State snapshot must be a JSON object");
  if (parsed.version !== STATE_SNAPSHOT_VERSION) {
    invalid(`Unsupported state snapshot version: ${String(parsed.version)}`);
  }
  if (!Array.isArray(parsed.cookies)) invalid("State snapshot cookies must be an array");
  if (!Array.isArray(parsed.origins)) invalid("State snapshot origins must be an array");
  if (parsed.cookies.length > MAX_STATE_COOKIES) {
    invalid(`State snapshot exceeds ${MAX_STATE_COOKIES} cookies`);
  }

  const cookies = parsed.cookies.map((cookie, index) => {
    const validated = validateSnapshotCookie(cookie, index);
    assertDomainAllowed(`https://${validated.domain.replace(/^\./, "")}`, allowedDomains);
    return validated;
  });

  const origins = parsed.origins.map((origin, index) => {
    const validated = validateSnapshotOrigin(origin, index);
    assertAllowedHttpOrigin(validated.origin, allowedDomains);
    return validated;
  });

  const origin = typeof parsed.origin === "string" ? parsed.origin : undefined;
  if (origin) assertAllowedHttpOrigin(origin, allowedDomains);
  const savedAt = typeof parsed.savedAt === "string" ? parsed.savedAt : new Date().toISOString();

  return {
    version: STATE_SNAPSHOT_VERSION,
    savedAt,
    ...(origin ? { origin: new URL(normalizeHttpUrl(origin)).origin } : {}),
    cookies,
    origins,
  };
}

export function buildStateSnapshot(input: {
  origin: string;
  cookies: CookieInfo[];
  localStorage: StorageEntry[];
  savedAt?: string;
  allowedDomains?: readonly string[];
}): BrowserStateSnapshot {
  const origin = new URL(normalizeHttpUrl(input.origin)).origin;
  assertAllowedHttpOrigin(origin, input.allowedDomains);
  if (input.cookies.length > MAX_STATE_COOKIES) {
    invalid(`Too many cookies to snapshot (max ${MAX_STATE_COOKIES})`);
  }
  if (input.localStorage.length > MAX_STATE_STORAGE_ITEMS) {
    invalid(`Too many storage items to snapshot (max ${MAX_STATE_STORAGE_ITEMS})`);
  }
  const cookies = input.cookies.map((cookie) => {
    if (input.allowedDomains && input.allowedDomains.length > 0) {
      if (!isCookieDomainAllowed(cookie.domain, input.allowedDomains)) {
        invalid(
          `Cookie domain "${String(cookie.domain)}" is blocked by --allowed-domains (${input.allowedDomains.join(", ")})`,
        );
      }
    }
    return {
      name: cookie.name,
      value: cookie.value,
      domain: cookie.domain,
      path: cookie.path || "/",
      expires: normalizeCookieExpires(cookie.expires) ?? 0,
      httpOnly: cookie.httpOnly === true,
      secure: cookie.secure === true,
      ...(cookie.sameSite ? { sameSite: cookie.sameSite } : {}),
    };
  });
  return {
    version: STATE_SNAPSHOT_VERSION,
    savedAt: input.savedAt ?? new Date().toISOString(),
    origin,
    cookies,
    origins: [{
      origin,
      localStorage: input.localStorage.map((item) => ({ name: item.name, value: item.value })),
    }],
  };
}

export async function writeStateSnapshot(
  filePath: string,
  snapshot: BrowserStateSnapshot,
): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tempPath = `${filePath}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`;
  try {
    await writeFile(tempPath, JSON.stringify(snapshot, null, 2), {
      encoding: "utf8",
      mode: 0o600,
    });
    // Best effort on Windows; POSIX systems enforce 0600 via write mode.
    await chmod(tempPath, 0o600).catch(() => undefined);
    await rename(tempPath, filePath);
    await chmod(filePath, 0o600).catch(() => undefined);
  } catch (error) {
    await unlink(tempPath).catch(() => undefined);
    throw error;
  }
}

export async function readStateSnapshotFile(
  filePath: string,
  allowedDomains?: readonly string[],
): Promise<BrowserStateSnapshot> {
  const stats = await stat(filePath);
  if (!stats.isFile()) invalid("State snapshot path is not a file");
  if (stats.size > MAX_STATE_SNAPSHOT_BYTES) {
    invalid(`State snapshot is too large (max ${MAX_STATE_SNAPSHOT_BYTES} bytes)`);
  }
  const text = await readFile(filePath, "utf8");
  return parseStateSnapshot(text, allowedDomains);
}
