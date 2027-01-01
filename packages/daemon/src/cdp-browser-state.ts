/**
 * Typed CDP adapter for Chrome's DOMStorage and Network cookie domains, plus a
 * bounded-concurrency helper for batched state restoration and clear operations.
 */

import type { CookieInfo, StorageEntry } from "@bb-browser/shared";
import type { CdpConnection } from "./cdp-connection.js";

export const DEFAULT_CDP_CONCURRENCY = 16;
export const COOKIE_BATCH_SIZE = 250;

export interface DomStorageId {
  securityOrigin: string;
  isLocalStorage: boolean;
}

export type CdpDomStorageItem = [string, string];

export interface CdpCookieParam {
  name: string;
  value: string;
  domain: string;
  path: string;
  expires?: number;
  httpOnly: boolean;
  secure: boolean;
  sameSite?: CookieInfo["sameSite"];
}

export interface BoundedConcurrencyOptions {
  concurrency?: number;
  onItemComplete?: () => void;
}

/**
 * Execute an async task over `items` with at most `concurrency` in-flight calls.
 * Stops launching new items upon the first error, waits for already-started
 * tasks to settle, reports each completed item via `onItemComplete`, and
 * rethrows the first error.
 */
export async function runWithBoundedConcurrency<T>(
  items: readonly T[],
  task: (item: T, index: number) => Promise<void>,
  options: BoundedConcurrencyOptions = {},
): Promise<number> {
  if (items.length === 0) return 0;
  const rawLimit = options.concurrency ?? DEFAULT_CDP_CONCURRENCY;
  const concurrency = Math.max(1, Math.min(Math.floor(rawLimit), items.length));

  let nextIndex = 0;
  let completed = 0;
  let hasError = false;
  let firstError: unknown;

  const worker = async (): Promise<void> => {
    while (!hasError) {
      const index = nextIndex++;
      if (index >= items.length) return;
      try {
        await task(items[index], index);
        completed++;
        options.onItemComplete?.();
      } catch (error) {
        if (!hasError) {
          hasError = true;
          firstError = error;
        }
        return;
      }
    }
  };

  await Promise.all(Array.from({ length: concurrency }, () => worker()));

  if (hasError) {
    throw firstError;
  }
  return completed;
}

export function toDomStorageId(origin: string, isLocalStorage: boolean): DomStorageId {
  return {
    securityOrigin: origin,
    isLocalStorage,
  };
}

/**
 * Parse Chrome CDP `DOMStorage.getDOMStorageItems` entries (`Array<[key, value]>`)
 * into `{ name, value }` objects.
 */
export function parseDomStorageEntries(rawEntries: unknown): StorageEntry[] {
  if (!Array.isArray(rawEntries)) return [];
  const entries: StorageEntry[] = [];
  for (const item of rawEntries) {
    if (!Array.isArray(item) || item.length < 2) {
      throw new Error("Invalid DOMStorage.getDOMStorageItems entry: expected [key, value] tuple");
    }
    const [key, value] = item;
    if (typeof key !== "string" || typeof value !== "string") {
      throw new Error("Invalid DOMStorage.getDOMStorageItems entry: key and value must be strings");
    }
    entries.push({ name: key, value });
  }
  return entries;
}

export async function enableDomStorage(
  cdp: CdpConnection,
  targetId: string,
): Promise<void> {
  await cdp.sessionCommand(targetId, "DOMStorage.enable", {});
}

export async function getDomStorageItems(
  cdp: CdpConnection,
  targetId: string,
  storageId: DomStorageId,
): Promise<StorageEntry[]> {
  const result = await cdp.sessionCommand<{ entries?: CdpDomStorageItem[] }>(
    targetId,
    "DOMStorage.getDOMStorageItems",
    { storageId },
  );
  return parseDomStorageEntries(result?.entries);
}

export async function setDomStorageItem(
  cdp: CdpConnection,
  targetId: string,
  storageId: DomStorageId,
  key: string,
  value: string,
): Promise<void> {
  await cdp.sessionCommand(targetId, "DOMStorage.setDOMStorageItem", {
    storageId,
    key,
    value,
  });
}

export async function removeDomStorageItem(
  cdp: CdpConnection,
  targetId: string,
  storageId: DomStorageId,
  key: string,
): Promise<void> {
  await cdp.sessionCommand(targetId, "DOMStorage.removeDOMStorageItem", {
    storageId,
    key,
  });
}

export async function clearDomStorage(
  cdp: CdpConnection,
  targetId: string,
  storageId: DomStorageId,
): Promise<void> {
  await cdp.sessionCommand(targetId, "DOMStorage.clear", {
    storageId,
  });
}

/**
 * Convert a snapshot cookie into a Chrome CDP `Network.setCookie` /
 * `Network.setCookies` CookieParam. Session cookies (`expires <= 0`) must omit
 * `expires` so Chrome does not expire them immediately.
 */
export function toCdpCookieParam(cookie: CookieInfo): CdpCookieParam {
  const param: CdpCookieParam = {
    name: cookie.name,
    value: cookie.value,
    domain: cookie.domain,
    path: cookie.path || "/",
    httpOnly: cookie.httpOnly === true,
    secure: cookie.secure === true,
  };
  if (typeof cookie.expires === "number" && cookie.expires > 0) {
    param.expires = cookie.expires;
  }
  if (cookie.sameSite) {
    param.sameSite = cookie.sameSite;
  }
  return param;
}

export async function setCookiesBatch(
  cdp: CdpConnection,
  targetId: string,
  cookies: readonly CookieInfo[],
): Promise<void> {
  if (cookies.length === 0) return;
  await cdp.sessionCommand(targetId, "Network.setCookies", {
    cookies: cookies.map(toCdpCookieParam),
  });
}

export async function setSingleCookie(
  cdp: CdpConnection,
  targetId: string,
  cookie: CookieInfo,
): Promise<void> {
  await cdp.sessionCommand(
    targetId,
    "Network.setCookie",
    toCdpCookieParam(cookie) as unknown as Record<string, unknown>,
  );
}

export async function deleteSingleCookie(
  cdp: CdpConnection,
  targetId: string,
  cookie: Pick<CookieInfo, "name" | "domain" | "path">,
): Promise<void> {
  await cdp.sessionCommand(targetId, "Network.deleteCookies", {
    name: cookie.name,
    domain: cookie.domain,
    path: cookie.path || "/",
  });
}
