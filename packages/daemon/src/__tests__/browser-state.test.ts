import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Request } from "@bb-browser/shared";
import { dispatchRequest } from "../command-dispatch.js";
import type { CdpConnection, CdpTargetInfo } from "../cdp-connection.js";
import { TabStateManager } from "../tab-state.js";
import {
  buildStateSnapshot,
  parseStateSnapshot,
  resolveCookieScope,
  resolveStateSnapshotPath,
  resolveStorageTarget,
  validateCookieWrite,
  writeStateSnapshot,
} from "../browser-state.js";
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
  readonly handlers = new Map<string, (params: Record<string, unknown>) => unknown>();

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
    this.commands.push({ method, params });
    const handler = this.handlers.get(method);
    if (handler) return handler(params) as T;
    if (method === "Network.getCookies") return { cookies: [] } as T;
    if (method === "Storage.getDOMStorageItems") return { entries: [] } as T;
    return {} as T;
  }
}

let originalPinixHome: string | undefined;
let tempHome: string;

before(() => {
  originalPinixHome = process.env.PINIX_HOME;
  tempHome = mkdtempSync(path.join(tmpdir(), "bb-state-"));
  process.env.PINIX_HOME = tempHome;
});

after(() => {
  if (originalPinixHome === undefined) delete process.env.PINIX_HOME;
  else process.env.PINIX_HOME = originalPinixHome;
  rmSync(tempHome, { recursive: true, force: true });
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

describe("cookie validation and scoping", () => {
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

  it("maps set/delete/clear CDP calls and clears every current-origin path", async () => {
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

    const all = await dispatch(connection, {
      method: "cookies", action: "clear", all: true,
    } satisfies Request);
    assert.equal(all.error, undefined);
    assert.ok(connection.commands.some((c) => c.method === "Network.clearBrowserCookies"));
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

describe("web storage validation and CDP operations", () => {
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

  it("lists, sets, deletes and clears storage through CDP", async () => {
    const connection = cdp();
    connection.handlers.set("Storage.getDOMStorageItems", () => ({
      entries: [{ name: "a", value: "1" }, { name: "b", value: "2" }],
    }));

    const list = await dispatch(connection, {
      method: "storage", action: "list",
    } satisfies Request);
    assert.equal(list.error, undefined);
    assert.equal((list.result as any).storageEntries.length, 2);

    const set = await dispatch(connection, {
      method: "storage", action: "set", name: "token", value: "abc",
      storageType: "session",
    } satisfies Request);
    assert.equal(set.error, undefined);
    assert.deepEqual(connection.commands.at(-1)?.params, {
      storageId: { origin: "https://example.com", isLocalStorage: false },
      key: "token",
      value: "abc",
    });

    const clear = await dispatch(connection, {
      method: "storage", action: "clear",
    } satisfies Request);
    assert.equal(clear.error, undefined);
    assert.equal(
      connection.commands.filter((c) => c.method === "Storage.removeDOMStorageItem").length,
      2,
    );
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
    assert.equal(connection.commands.some((c) => c.method.startsWith("Storage.")), false);
  });
});

describe("state snapshots", () => {
  it("validates snapshot schema and allowlists origins", () => {
    const snapshot = buildStateSnapshot({
      origin: "https://example.com",
      cookies: [{
        name: "sid", value: "secret", domain: "example.com", path: "/",
        expires: 0, httpOnly: true, secure: true, sameSite: "Lax",
      }],
      localStorage: [{ name: "token", value: "abc" }],
    });
    const parsed = parseStateSnapshot(JSON.stringify(snapshot), ["example.com"]);
    assert.equal(parsed.cookies[0]?.name, "sid");
    assert.equal(parsed.origins[0]?.localStorage[0]?.name, "token");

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

  it("saves to the managed directory and returns no values", async () => {
    const connection = cdp();
    connection.handlers.set("Network.getCookies", () => ({
      cookies: [{
        name: "sid", value: "super-secret", domain: "example.com", path: "/",
        expires: 0, httpOnly: true, secure: true, sameSite: "Lax",
      }],
    }));
    connection.handlers.set("Storage.getDOMStorageItems", () => ({
      entries: [{ name: "token", value: "storage-secret" }],
    }));

    const response = await dispatch(connection, {
      method: "state", action: "save", path: "unit-save.json",
    } satisfies Request);
    assert.equal(response.error, undefined);
    const result = (response.result as any).stateResult;
    assert.equal(result.cookieCount, 1);
    assert.equal(result.storageCount, 1);
    assert.equal(result.path.includes(path.join("state-snapshots", "unit-save.json")), true);
    assert.ok(!JSON.stringify(response.result).includes("super-secret"));
    assert.ok(!JSON.stringify(response.result).includes("storage-secret"));

    const raw = readFileSync(result.path, "utf8");
    assert.match(raw, /super-secret/);
    assert.match(raw, /storage-secret/);
    const saved = JSON.parse(raw);
    assert.equal(saved.version, 1);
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

  it("loads valid snapshots and restores cookies/localStorage", async () => {
    const connection = cdp();
    const filePath = await resolveStateSnapshotPath("restore.json");
    await writeStateSnapshot(filePath, buildStateSnapshot({
      origin: "https://example.com",
      cookies: [{
        name: "sid", value: "secret", domain: "example.com", path: "/",
        expires: 1893456000, httpOnly: true, secure: true, sameSite: "None",
      }],
      localStorage: [{ name: "token", value: "abc" }],
    }));

    const response = await dispatch(connection, {
      method: "state", action: "load", path: "restore.json",
    } satisfies Request);
    assert.equal(response.error, undefined);
    const result = (response.result as any).stateResult;
    assert.equal(result.restoredCookieCount, 1);
    assert.equal(result.restoredStorageCount, 1);

    const setCookie = connection.commands.find((c) => c.method === "Network.setCookie");
    assert.equal(setCookie?.params.name, "sid");
    assert.equal(setCookie?.params.value, "secret");
    assert.equal(setCookie?.params.sameSite, "None");
    const setStorage = connection.commands.find((c) => c.method === "Storage.setDOMStorageItem");
    assert.deepEqual(setStorage?.params, {
      storageId: { origin: "https://example.com", isLocalStorage: true },
      key: "token",
      value: "abc",
    });
  });

  it("navigates once to create a missing localStorage area and retries", async () => {
    const connection = cdp();
    const filePath = await resolveStateSnapshotPath("fresh-origin.json");
    await writeStateSnapshot(filePath, buildStateSnapshot({
      origin: "https://example.com",
      cookies: [],
      localStorage: [{ name: "token", value: "abc" }],
    }));

    connection.handlers.set("Storage.setDOMStorageItem", () => {
      if (connection.pageCommands.length === 0) {
        throw new Error("Storage area not found for origin");
      }
      return {};
    });

    const response = await dispatch(connection, {
      method: "state", action: "load", path: "fresh-origin.json",
    } satisfies Request);
    assert.equal(response.error, undefined);
    assert.equal((response.result as any).stateResult.restoredStorageCount, 1);
    assert.deepEqual(connection.pageCommands, [{
      method: "Page.navigate",
      params: { url: "https://example.com" },
    }]);
    assert.equal(
      connection.commands.filter((c) => c.method === "Storage.setDOMStorageItem").length,
      2,
    );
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
