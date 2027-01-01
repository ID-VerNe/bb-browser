import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Request } from "@bb-browser/shared";
import { dispatchRequest } from "../command-dispatch.js";
import type { CdpConnection, CdpTargetInfo } from "../cdp-connection.js";
import { TabStateManager } from "../tab-state.js";
import {
  buildStateSnapshot,
  getStateSnapshotDir,
  isCookieDomainAllowed,
  normalizeCookieExpires,
  parseStateSnapshot,
  resolveCookieScope,
  resolveStateSnapshotPath,
  resolveStorageTarget,
  validateCookieWrite,
  writeStateSnapshot,
} from "../browser-state.js";
import {
  COOKIE_BATCH_SIZE,
  DEFAULT_CDP_CONCURRENCY,
  runWithBoundedConcurrency,
} from "../cdp-browser-state.js";
import { assertHubCommandAllowed, REMOTE_SENSITIVE_COMMANDS } from "../security.js";

class FakeCdp {
  readonly tabManager = new TabStateManager();
  readonly target: CdpTargetInfo = {
    id: "target-1",
    type: "page",
    title: "Example",
    url: "https://example.com/",
  };
  readonly commands: Array<{ method: string; params: Record<string, unknown> }> = [];
  readonly pageCommands: Array<{ method: string; params: Record<string, unknown> }> = [];
  readonly handlers = new Map<string, (params: Record<string, unknown>) => unknown | Promise<unknown>>();

  constructor() {
    this.tabManager.addTab(this.target.id);
  }

  async ensurePageTarget(): Promise<CdpTargetInfo> {
    return this.target;
  }

  async browserCommand(): Promise<unknown> {
    return {};
  }

  async pageCommand(
    _targetId: string,
    method: string,
    params: Record<string, unknown> = {},
  ): Promise<unknown> {
    this.pageCommands.push({ method, params });
    return {};
  }

  async sessionCommand<T = unknown>(
    _targetId: string,
    method: string,
    params: Record<string, unknown> = {},
  ): Promise<T> {
    // Strictly enforce Chrome's real DOMStorage CDP contract: never allow invalid Storage.* DOM storage calls.
    if (method.startsWith("Storage.")) {
      throw new Error(`Invalid CDP method ${method}: Chrome DOM storage methods belong to DOMStorage.*`);
    }
    if (
      method === "DOMStorage.getDOMStorageItems" ||
      method === "DOMStorage.setDOMStorageItem" ||
      method === "DOMStorage.removeDOMStorageItem" ||
      method === "DOMStorage.clear"
    ) {
      const storageId = params.storageId as Record<string, unknown> | undefined;
      if (!storageId || typeof storageId.securityOrigin !== "string" || typeof storageId.isLocalStorage !== "boolean") {
        throw new Error(`Invalid ${method} storageId: expected { securityOrigin, isLocalStorage }`);
      }
      if ("origin" in storageId) {
        throw new Error(`Invalid ${method} storageId: unexpected "origin" field (use "securityOrigin")`);
      }
    }

    this.commands.push({ method, params });
    const handler = this.handlers.get(method);
    if (handler) return (await handler(params)) as T;
    if (method === "Network.getCookies") return { cookies: [] } as T;
    if (method === "DOMStorage.getDOMStorageItems") return { entries: [] } as T;
    return {} as T;
  }
}

let originalBrowserHome: string | undefined;
let originalPinixHome: string | undefined;
let tempBrowserHome: string;
let tempPinixHome: string;

before(() => {
  originalBrowserHome = process.env.BB_BROWSER_HOME;
  originalPinixHome = process.env.PINIX_HOME;
  tempBrowserHome = mkdtempSync(path.join(tmpdir(), "bb-browser-home-"));
  tempPinixHome = mkdtempSync(path.join(tmpdir(), "bb-pinix-home-"));
  process.env.BB_BROWSER_HOME = tempBrowserHome;
  process.env.PINIX_HOME = tempPinixHome;
});

after(() => {
  if (originalBrowserHome === undefined) delete process.env.BB_BROWSER_HOME;
  else process.env.BB_BROWSER_HOME = originalBrowserHome;
  if (originalPinixHome === undefined) delete process.env.PINIX_HOME;
  else process.env.PINIX_HOME = originalPinixHome;
  rmSync(tempBrowserHome, { recursive: true, force: true });
  rmSync(tempPinixHome, { recursive: true, force: true });
});

function cdp(): FakeCdp & CdpConnection {
  return new FakeCdp() as unknown as FakeCdp & CdpConnection;
}

async function dispatch(
  connection: FakeCdp & CdpConnection,
  request: Request,
  allowedDomains?: string[],
) {
  return dispatchRequest(connection, request, {
    source: "cli",
    ...(allowedDomains ? { allowedDomains } : {}),
  });
}

describe("cookie validation, allowlist, and scoping", () => {
  it("accepts a complete secure SameSite=None write", () => {
    const cookie = validateCookieWrite({
      name: "sid",
      value: "abc",
      url: "https://example.com/login",
      path: "/login",
      expires: 1893456000,
      sameSite: "none",
      secure: true,
      httpOnly: true,
      currentUrl: "https://example.com/",
    });
    assert.equal(cookie.domain, undefined);
    assert.equal(cookie.path, "/login");
    assert.equal(cookie.sameSite, "None");
  });

  it("normalizes session (-1/0) and fractional cookie expires timestamps", () => {
    assert.equal(normalizeCookieExpires(-1), 0);
    assert.equal(normalizeCookieExpires(0), 0);
    assert.equal(normalizeCookieExpires(1893456000.987), 1893456000);
    assert.equal(normalizeCookieExpires(undefined), undefined);
    assert.throws(() => normalizeCookieExpires(Number.NaN), /finite/);
  });

  it("enforces exact, wildcard, leading-dot, and malformed domains in isCookieDomainAllowed", () => {
    assert.equal(isCookieDomainAllowed("example.com", undefined), true);
    assert.equal(isCookieDomainAllowed("example.com", []), true);

    assert.equal(isCookieDomainAllowed("example.com", ["example.com"]), true);
    assert.equal(isCookieDomainAllowed(".example.com", ["example.com"]), true);
    assert.equal(isCookieDomainAllowed("sub.example.com", ["example.com"]), false);
    assert.equal(isCookieDomainAllowed("bank.other", ["example.com"]), false);

    assert.equal(isCookieDomainAllowed("app.example.com", ["*.example.com"]), true);
    assert.equal(isCookieDomainAllowed(".app.example.com", ["*.example.com"]), true);
    assert.equal(isCookieDomainAllowed("example.com", ["*.example.com"]), false);
    assert.equal(isCookieDomainAllowed(".example.com", ["*.example.com"]), false);

    // Fails closed on malformed or empty domains when an allowlist is active.
    assert.equal(isCookieDomainAllowed("", ["example.com"]), false);
    assert.equal(isCookieDomainAllowed(".", ["example.com"]), false);
    assert.equal(isCookieDomainAllowed("bad domain", ["example.com"]), false);
    assert.equal(isCookieDomainAllowed(null, ["example.com"]), false);
  });

  it("rejects SameSite=None without Secure and dangerous schemes", () => {
    assert.throws(
      () => validateCookieWrite({
        name: "sid", value: "x", sameSite: "none", secure: false,
        currentUrl: "https://example.com/",
      }),
      /SameSite=None/,
    );
    assert.throws(
      () => validateCookieWrite({
        name: "sid", value: "x", url: "javascript:alert(1)",
        currentUrl: "https://example.com/",
      }),
      /Only http\/https/,
    );
  });

  it("defaults delete scope to the full current URL and rejects mismatched domains", () => {
    const scope = resolveCookieScope({ currentUrl: "https://example.com/app/dashboard" });
    assert.equal(scope.url, "https://example.com/app/dashboard");
    assert.equal(scope.origin, "https://example.com");
    assert.equal(scope.path, undefined);

    const rootWriteScope = resolveCookieScope({
      currentUrl: "https://example.com/app",
      defaultPath: true,
    });
    assert.equal(rootWriteScope.path, "/");

    assert.throws(
      () => resolveCookieScope({
        url: "https://example.com/",
        domain: "evil.com",
      }),
      /does not match/,
    );
  });

  it("rejects cookie writes outside allowed domains before CDP", async () => {
    const connection = cdp();
    await assert.rejects(
      dispatch(connection, {
        method: "cookies",
        action: "set",
        name: "sid",
        value: "secret",
        url: "https://evil.example/",
      } satisfies Request, ["example.com"]),
      /allowed|domain/i,
    );
    assert.equal(connection.commands.some((c) => c.method === "Network.setCookie"), false);
  });

  it("maps set/delete/clear CDP calls, resolves set domain from url, and counts clear --all", async () => {
    const connection = cdp();
    (connection.target as { url: string }).url = "https://example.com/app/dashboard";
    connection.handlers.set("Network.getCookies", () => ({
      cookies: [
        { name: "root", domain: "example.com", path: "/" },
        { name: "app", domain: "example.com", path: "/app" },
        { name: "api", domain: ".example.com", path: "/api" },
        { name: "other", domain: "other.example", path: "/" },
      ],
    }));

    const set = await dispatch(connection, {
      method: "cookies", action: "set", name: "a", value: "v",
      url: "https://example.com/", secure: true, httpOnly: true, sameSite: "lax",
    } satisfies Request);
    assert.equal(set.error, undefined);
    assert.equal((set.result as { domain?: string }).domain, "example.com");
    assert.deepEqual(connection.commands.at(-1)?.params, {
      name: "a", value: "v", url: "https://example.com/", path: "/",
      sameSite: "Lax", secure: true, httpOnly: true,
    });

    const deleteCookie = await dispatch(connection, {
      method: "cookies", action: "delete", name: "app",
    } satisfies Request);
    assert.equal(deleteCookie.error, undefined);
    assert.deepEqual(connection.commands.at(-1)?.params, {
      name: "app",
      url: "https://example.com/app/dashboard",
    });

    connection.commands.length = 0;
    const clear = await dispatch(connection, {
      method: "cookies", action: "clear",
    } satisfies Request);
    assert.equal(clear.error, undefined);
    assert.equal((clear.result as { count: number }).count, 3);
    const deletes = connection.commands.filter((c) => c.method === "Network.deleteCookies");
    assert.deepEqual(deletes.map((c) => c.params), [
      { name: "root", domain: "example.com", path: "/" },
      { name: "app", domain: "example.com", path: "/app" },
      { name: "api", domain: ".example.com", path: "/api" },
    ]);
    assert.ok(!deletes.some((c) => c.params.url === "https://example.com/app/dashboard"));

    connection.commands.length = 0;
    const all = await dispatch(connection, {
      method: "cookies", action: "clear", all: true,
    } satisfies Request);
    assert.equal(all.error, undefined);
    assert.equal((all.result as { count: number }).count, 4);
    assert.ok(connection.commands.some((c) => c.method === "Network.clearBrowserCookies"));
  });

  it("filters cookies clear --all by allowedDomains without calling Network.clearBrowserCookies", async () => {
    const connection = cdp();
    connection.handlers.set("Network.getCookies", () => ({
      cookies: [
        { name: "a", domain: "example.com", path: "/" },
        { name: "b", domain: ".example.com", path: "/api" },
        { name: "c", domain: "bank.other", path: "/" },
        { name: "d", domain: "", path: "/" },
      ],
    }));

    const res = await dispatch(connection, {
      method: "cookies", action: "clear", all: true,
    } satisfies Request, ["example.com"]);
    assert.equal(res.error, undefined);
    assert.equal((res.result as { count: number }).count, 2);
    assert.equal(connection.commands.some((c) => c.method === "Network.clearBrowserCookies"), false);
    const deletes = connection.commands.filter((c) => c.method === "Network.deleteCookies");
    assert.deepEqual(deletes.map((c) => c.params), [
      { name: "a", domain: "example.com", path: "/" },
      { name: "b", domain: ".example.com", path: "/api" },
    ]);
  });

  it("uses the full current URL and explicit domain/path filters for list/get", async () => {
    const connection = cdp();
    (connection.target as { url: string }).url = "https://example.com/app/dashboard";
    let listParams: Record<string, unknown> | undefined;
    const allCookies = [
      { name: "sid", value: "current", domain: "example.com", path: "/app" },
      { name: "sid", value: "root", domain: "example.com", path: "/" },
      { name: "sid", value: "other-domain", domain: "other.example", path: "/app" },
      { name: "api", value: "api", domain: "example.com", path: "/api" },
    ];
    connection.handlers.set("Network.getCookies", (params) => {
      listParams = params;
      const urls = Array.isArray(params.urls) ? params.urls as string[] : undefined;
      if (!urls) return { cookies: allCookies };
      return {
        cookies: allCookies.filter((cookie) => urls.some((url) => {
          const parsed = new URL(url);
          const domain = cookie.domain.replace(/^\./, "");
          const domainMatches = parsed.hostname === domain
            || parsed.hostname.endsWith(`.${domain}`);
          return domainMatches && parsed.pathname.startsWith(cookie.path);
        })),
      };
    });

    const list = await dispatch(connection, {
      method: "cookies", action: "list",
    } satisfies Request);
    assert.equal(list.error, undefined);
    assert.deepEqual(listParams, { urls: ["https://example.com/app/dashboard"] });
    assert.deepEqual(
      (list.result as { cookies: Array<{ value: string }> }).cookies.map((c) => c.value),
      ["current", "root"],
    );

    const domainFiltered = await dispatch(connection, {
      method: "cookies", action: "list", name: "sid", domain: "example.com",
    } satisfies Request);
    assert.equal(domainFiltered.error, undefined);
    assert.deepEqual(
      (domainFiltered.result as { cookies: Array<{ value: string }> }).cookies.map((c) => c.value),
      ["current", "root"],
    );

    const pathFiltered = await dispatch(connection, {
      method: "cookies", action: "get", name: "sid",
      domain: "example.com", cookiePath: "/app",
    } satisfies Request);
    assert.equal(pathFiltered.error, undefined);
    assert.deepEqual(
      (pathFiltered.result as { cookies: Array<{ value: string }> }).cookies.map((c) => c.value),
      ["current"],
    );
  });
});

describe("web storage validation and real DOMStorage CDP operations", () => {
  it("resolves local/session origins and rejects invalid types", () => {
    const local = resolveStorageTarget({ currentUrl: "https://example.com/app" });
    assert.equal(local.storageType, "local");
    assert.equal(local.isLocalStorage, true);
    assert.equal(local.origin, "https://example.com");

    const session = resolveStorageTarget({
      type: "session", origin: "https://example.com",
    });
    assert.equal(session.storageType, "session");
    assert.equal(session.isLocalStorage, false);

    assert.throws(() => resolveStorageTarget({ type: "indexeddb" }), /local or session/);
  });

  it("lists, sets, deletes and clears storage through real DOMStorage.* CDP methods and tuples", async () => {
    const connection = cdp();
    connection.handlers.set("DOMStorage.getDOMStorageItems", () => ({
      entries: [["a", "1"], ["b", "2"]],
    }));

    const list = await dispatch(connection, {
      method: "storage", action: "list",
    } satisfies Request);
    assert.equal(list.error, undefined);
    assert.deepEqual((list.result as any).storageEntries, [
      { name: "a", value: "1" },
      { name: "b", value: "2" },
    ]);

    const set = await dispatch(connection, {
      method: "storage", action: "set", name: "token", value: "abc",
      storageType: "session",
    } satisfies Request);
    assert.equal(set.error, undefined);
    assert.equal(connection.commands.at(-1)?.method, "DOMStorage.setDOMStorageItem");
    assert.deepEqual(connection.commands.at(-1)?.params, {
      storageId: { securityOrigin: "https://example.com", isLocalStorage: false },
      key: "token",
      value: "abc",
    });

    connection.commands.length = 0;
    const clear = await dispatch(connection, {
      method: "storage", action: "clear",
    } satisfies Request);
    assert.equal(clear.error, undefined);
    assert.equal((clear.result as any).storageResult.count, 2);
    assert.equal(
      connection.commands.filter((c) => c.method === "DOMStorage.clear").length,
      1,
    );
    assert.equal(
      connection.commands.filter((c) => c.method === "DOMStorage.removeDOMStorageItem").length,
      0,
    );

    // Empty storage clear skips DOMStorage.clear.
    connection.commands.length = 0;
    connection.handlers.set("DOMStorage.getDOMStorageItems", () => ({ entries: [] }));
    const emptyClear = await dispatch(connection, {
      method: "storage", action: "clear",
    } satisfies Request);
    assert.equal(emptyClear.error, undefined);
    assert.equal((emptyClear.result as any).storageResult.count, 0);
    assert.equal(connection.commands.some((c) => c.method === "DOMStorage.clear"), false);
  });

  it("falls back to bounded-concurrency DOMStorage.removeDOMStorageItem when DOMStorage.clear fails", async () => {
    const connection = cdp();
    const totalItems = 24;
    connection.handlers.set("DOMStorage.getDOMStorageItems", () => ({
      entries: Array.from({ length: totalItems }, (_, i) => [`k${i}`, `v${i}`]),
    }));
    connection.handlers.set("DOMStorage.clear", () => {
      throw new Error("DOMStorage.clear not supported");
    });

    let inFlight = 0;
    let maxInFlight = 0;
    connection.handlers.set("DOMStorage.removeDOMStorageItem", async () => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 10));
      inFlight--;
      return {};
    });

    const clear = await dispatch(connection, {
      method: "storage", action: "clear",
    } satisfies Request);
    assert.equal(clear.error, undefined);
    assert.equal((clear.result as any).storageResult.count, totalItems);
    assert.equal(
      connection.commands.filter((c) => c.method === "DOMStorage.removeDOMStorageItem").length,
      totalItems,
    );
    assert.ok(maxInFlight > 1, `expected concurrent removals, got maxInFlight=${maxInFlight}`);
    assert.ok(maxInFlight <= DEFAULT_CDP_CONCURRENCY, `exceeded limit: ${maxInFlight}`);
  });

  it("rejects storage origin outside allowed domains", async () => {
    const connection = cdp();
    await assert.rejects(
      dispatch(connection, {
        method: "storage", action: "set", name: "k", value: "v",
        origin: "https://evil.example",
      } satisfies Request, ["example.com"]),
      /allowed|domain/i,
    );
    assert.equal(connection.commands.some((c) => c.method.startsWith("DOMStorage.")), false);
  });
});

describe("state snapshots", () => {
  it("validates snapshot schema and allowlists origins and cookies in buildStateSnapshot", () => {
    const snapshot = buildStateSnapshot({
      origin: "https://example.com",
      cookies: [{
        name: "sid", value: "secret", domain: "example.com", path: "/",
        expires: -1, httpOnly: true, secure: true, sameSite: "Lax",
      }, {
        name: "pref", value: "dark", domain: ".example.com", path: "/",
        expires: 1893456000.75, httpOnly: false, secure: true,
      }],
      localStorage: [{ name: "token", value: "abc" }],
      allowedDomains: ["example.com"],
    });
    assert.equal(snapshot.cookies[0]?.expires, 0);
    assert.equal(snapshot.cookies[1]?.expires, 1893456000);

    const parsed = parseStateSnapshot(JSON.stringify(snapshot), ["example.com"]);
    assert.equal(parsed.cookies[0]?.name, "sid");
    assert.equal(parsed.origins[0]?.localStorage[0]?.name, "token");

    assert.throws(
      () => buildStateSnapshot({
        origin: "https://example.com",
        cookies: [{
          name: "leak", value: "x", domain: "bank.other", path: "/",
          expires: 0, httpOnly: true, secure: true,
        }],
        localStorage: [],
        allowedDomains: ["example.com"],
      }),
      /blocked by --allowed-domains/i,
    );

    assert.throws(
      () => parseStateSnapshot(JSON.stringify({ ...snapshot, version: 2 })),
      /Unsupported state snapshot version/,
    );
    assert.throws(
      () => parseStateSnapshot(
        JSON.stringify({ ...snapshot, origins: [{ origin: "https://evil.com", localStorage: [] }] }),
        ["example.com"],
      ),
      /allowed|domain/i,
    );

    const insecureSameSite = {
      ...snapshot,
      cookies: [{
        name: "sid", value: "secret", domain: "example.com", path: "/",
        expires: 0, httpOnly: false, secure: false, sameSite: "None",
      }],
    };
    assert.throws(
      () => parseStateSnapshot(JSON.stringify(insecureSameSite), ["example.com"]),
      /sameSite=None requires secure/i,
    );
  });

  it("saves under $BB_BROWSER_HOME/state-snapshots with 0700/0600 perms, scopes cookies, and omits pinix:// URI", async () => {
    const connection = cdp();
    connection.handlers.set("Network.getCookies", () => ({
      cookies: [
        {
          name: "sid", value: "super-secret", domain: "example.com", path: "/",
          expires: -1, httpOnly: true, secure: true, sameSite: "Lax",
        },
        {
          name: "dot", value: "sub-secret", domain: ".example.com", path: "/",
          expires: 1893456000.42, httpOnly: true, secure: true,
        },
        {
          name: "bank", value: "bank-secret", domain: "bank.other", path: "/",
          expires: 0, httpOnly: true, secure: true,
        },
      ],
    }));
    connection.handlers.set("DOMStorage.getDOMStorageItems", () => ({
      entries: [["token", "storage-secret"]],
    }));

    const response = await dispatch(connection, {
      method: "state", action: "save", path: "unit-save.json",
    } satisfies Request, ["example.com"]);
    assert.equal(response.error, undefined);
    const result = (response.result as any).stateResult;
    assert.equal(result.cookieCount, 2);
    assert.equal(result.storageCount, 1);
    assert.equal(result.uri, undefined, "state response must not advertise pinix:// URI");
    assert.equal(result.path, path.join(getStateSnapshotDir(), "unit-save.json"));
    assert.ok(result.path.startsWith(tempBrowserHome), "snapshot must live under BB_BROWSER_HOME");
    assert.ok(!result.path.startsWith(tempPinixHome), "snapshot must not live under PINIX_HOME");
    assert.ok(!JSON.stringify(response.result).includes("super-secret"));
    assert.ok(!JSON.stringify(response.result).includes("storage-secret"));

    if (process.platform !== "win32") {
      assert.equal(statSync(getStateSnapshotDir()).mode & 0o777, 0o700);
      assert.equal(statSync(result.path).mode & 0o777, 0o600);
    }

    const raw = readFileSync(result.path, "utf8");
    const saved = JSON.parse(raw);
    assert.equal(saved.version, 1);
    assert.equal(saved.cookies.length, 2);
    assert.equal(saved.cookies[0].expires, 0);
    assert.equal(saved.cookies[1].expires, 1893456000);
    assert.ok(!raw.includes("bank-secret"), "unrelated domain cookies must be excluded");

    // Round-trip load under the same allowlist succeeds and omits expires for session cookies.
    connection.commands.length = 0;
    const loadRes = await dispatch(connection, {
      method: "state", action: "load", path: "unit-save.json",
    } satisfies Request, ["example.com"]);
    assert.equal(loadRes.error, undefined);
    const setCookiesCall = connection.commands.find((c) => c.method === "Network.setCookies");
    assert.ok(setCookiesCall, "expected batched Network.setCookies call");
    const sentCookies = setCookiesCall.params.cookies as Array<Record<string, unknown>>;
    assert.equal(sentCookies.length, 2);
    assert.equal("expires" in sentCookies[0], false, "session cookie must omit expires");
    assert.equal(sentCookies[1].expires, 1893456000);
  });

  it("refuses path traversal and corrupt snapshots", async () => {
    const connection = cdp();
    await assert.rejects(
      dispatch(connection, {
        method: "state", action: "load", path: "../outside.json",
      } satisfies Request),
      /escapes|Path/,
    );

    const root = await resolveStateSnapshotPath("bad.json");
    writeFileSync(root, "{not-json");
    await assert.rejects(
      dispatch(connection, {
        method: "state", action: "load", path: "bad.json",
      } satisfies Request),
      /Invalid state snapshot JSON/,
    );
  });

  it("loads valid snapshots using chunked Network.setCookies and DOMStorage.setDOMStorageItem", async () => {
    const connection = cdp();
    const filePath = await resolveStateSnapshotPath("restore-chunked.json");
    const totalCookies = COOKIE_BATCH_SIZE + 5;
    const cookies = Array.from({ length: totalCookies }, (_, i) => ({
      name: `c${i}`,
      value: `v${i}`,
      domain: "example.com",
      path: "/",
      expires: i === 0 ? 0 : 1893456000,
      httpOnly: true,
      secure: true,
      sameSite: "None" as const,
    }));
    await writeStateSnapshot(filePath, buildStateSnapshot({
      origin: "https://example.com",
      cookies,
      localStorage: [{ name: "token", value: "abc" }],
    }));

    const response = await dispatch(connection, {
      method: "state", action: "load", path: "restore-chunked.json",
    } satisfies Request);
    assert.equal(response.error, undefined);
    const result = (response.result as any).stateResult;
    assert.equal(result.restoredCookieCount, totalCookies);
    assert.equal(result.restoredStorageCount, 1);

    const batchCalls = connection.commands.filter((c) => c.method === "Network.setCookies");
    assert.equal(batchCalls.length, 2, "expected 2 chunked Network.setCookies calls");
    assert.equal((batchCalls[0].params.cookies as unknown[]).length, COOKIE_BATCH_SIZE);
    assert.equal((batchCalls[1].params.cookies as unknown[]).length, 5);
    assert.equal("expires" in ((batchCalls[0].params.cookies as Array<Record<string, unknown>>)[0]), false);

    const setStorage = connection.commands.find((c) => c.method === "DOMStorage.setDOMStorageItem");
    assert.deepEqual(setStorage?.params, {
      storageId: { securityOrigin: "https://example.com", isLocalStorage: true },
      key: "token",
      value: "abc",
    });
  });

  it("falls back to bounded-concurrency Network.setCookie when Network.setCookies fails", async () => {
    const connection = cdp();
    const filePath = await resolveStateSnapshotPath("fallback-cookies.json");
    const totalCookies = 20;
    await writeStateSnapshot(filePath, buildStateSnapshot({
      origin: "https://example.com",
      cookies: Array.from({ length: totalCookies }, (_, i) => ({
        name: `c${i}`,
        value: `v${i}`,
        domain: "example.com",
        path: "/",
        expires: 0,
        httpOnly: false,
        secure: false,
      })),
      localStorage: [],
    }));

    connection.handlers.set("Network.setCookies", () => {
      throw new Error("Network.setCookies unsupported");
    });

    let inFlight = 0;
    let maxInFlight = 0;
    connection.handlers.set("Network.setCookie", async (params) => {
      assert.equal("expires" in params, false, "fallback Network.setCookie must omit expires for session cookie");
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 10));
      inFlight--;
      return { success: true };
    });

    const response = await dispatch(connection, {
      method: "state", action: "load", path: "fallback-cookies.json",
    } satisfies Request);
    assert.equal(response.error, undefined);
    assert.equal((response.result as any).stateResult.restoredCookieCount, totalCookies);
    assert.equal(
      connection.commands.filter((c) => c.method === "Network.setCookie").length,
      totalCookies,
    );
    assert.ok(maxInFlight > 1, `expected concurrent fallback Network.setCookie, got maxInFlight=${maxInFlight}`);
    assert.ok(maxInFlight <= DEFAULT_CDP_CONCURRENCY);
  });

  it("probes item 0 sequentially for missing storage area, navigates once, and fans out remaining items concurrently", async () => {
    const connection = cdp();
    const filePath = await resolveStateSnapshotPath("fresh-origin-fanout.json");
    const totalItems = 25;
    await writeStateSnapshot(filePath, buildStateSnapshot({
      origin: "https://example.com",
      cookies: [],
      localStorage: Array.from({ length: totalItems }, (_, i) => ({
        name: `k${i}`,
        value: `v${i}`,
      })),
    }));

    let inFlight = 0;
    let maxInFlight = 0;
    connection.handlers.set("DOMStorage.setDOMStorageItem", async (params) => {
      if (connection.pageCommands.length === 0) {
        assert.equal(params.key, "k0", "only item 0 should run before navigation recovery");
        throw new Error("Storage area not found for origin");
      }
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 10));
      inFlight--;
      return {};
    });

    const response = await dispatch(connection, {
      method: "state", action: "load", path: "fresh-origin-fanout.json",
    } satisfies Request);
    assert.equal(response.error, undefined);
    assert.equal((response.result as any).stateResult.restoredStorageCount, totalItems);
    assert.deepEqual(connection.pageCommands, [{
      method: "Page.navigate",
      params: { url: "https://example.com" },
    }]);
    assert.equal(
      connection.commands.filter((c) => c.method === "DOMStorage.setDOMStorageItem").length,
      totalItems + 1,
    );
    assert.ok(maxInFlight > 1, `expected concurrent storage writes after probe, got maxInFlight=${maxInFlight}`);
    assert.ok(maxInFlight <= DEFAULT_CDP_CONCURRENCY);
  });

  it("runs scoped cookies clear with bounded concurrency > 1 and <= 16", async () => {
    const connection = cdp();
    const totalCookies = 24;
    connection.handlers.set("Network.getCookies", () => ({
      cookies: Array.from({ length: totalCookies }, (_, i) => ({
        name: `c${i}`,
        domain: "example.com",
        path: "/",
      })),
    }));

    let inFlight = 0;
    let maxInFlight = 0;
    connection.handlers.set("Network.deleteCookies", async () => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 10));
      inFlight--;
      return {};
    });

    const clear = await dispatch(connection, {
      method: "cookies", action: "clear",
    } satisfies Request);
    assert.equal(clear.error, undefined);
    assert.equal((clear.result as { count: number }).count, totalCookies);
    assert.ok(maxInFlight > 1, `expected concurrent cookie deletes, got maxInFlight=${maxInFlight}`);
    assert.ok(maxInFlight <= DEFAULT_CDP_CONCURRENCY);
  });

  it("stops launching new tasks on first error in runWithBoundedConcurrency and preserves partial failure format", async () => {
    let started = 0;
    let completed = 0;
    await assert.rejects(
      runWithBoundedConcurrency(
        [0, 1, 2, 3, 4, 5, 6, 7],
        async (item) => {
          started++;
          if (item === 0) throw new Error("boom");
          await new Promise((r) => setTimeout(r, 15));
        },
        {
          concurrency: 2,
          onItemComplete: () => { completed++; },
        },
      ),
      /boom/,
    );
    assert.ok(started <= 3, `expected early stop, started=${started}`);
    assert.ok(completed < 8);
  });

  it("blocks restore origins not covered by allowed domains", async () => {
    const connection = cdp();
    const filePath = await resolveStateSnapshotPath("evil-restore.json");
    await writeStateSnapshot(filePath, buildStateSnapshot({
      origin: "https://example.com",
      cookies: [{
        name: "sid", value: "x", domain: "evil.com", path: "/",
        expires: 0, httpOnly: false, secure: false,
      }],
      localStorage: [],
    }));

    await assert.rejects(
      dispatch(connection, {
        method: "state", action: "load", path: "evil-restore.json",
      } satisfies Request, ["example.com"]),
      /allowed|domain/i,
    );
    assert.equal(connection.commands.some((c) => c.method === "Network.setCookies"), false);
    assert.equal(connection.commands.some((c) => c.method === "Network.setCookie"), false);
  });
});

describe("remote security classification", () => {
  it("classifies storage and state as sensitive and honors opt-in", () => {
    for (const method of ["cookies", "storage", "state"]) {
      assert.ok(REMOTE_SENSITIVE_COMMANDS.includes(method as any));
      assert.throws(() => assertHubCommandAllowed(method, {}), /not available to remote/);
      assert.doesNotThrow(() => assertHubCommandAllowed(method, {
        BB_ALLOW_SENSITIVE_REMOTE: "1",
      }));
    }
  });
});
