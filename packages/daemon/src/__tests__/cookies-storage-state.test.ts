/**
 * Unit tests for cookies mutations, web storage (local/session), and
 * Playwright-compatible state save/load in daemon dispatchRequest.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { CookieInfo, Request, StorageStateSnapshot } from "@bb-browser/shared";
import { dispatchRequest } from "../command-dispatch.js";
import type { CdpConnection, CdpTargetInfo } from "../cdp-connection.js";
import { TabStateManager } from "../tab-state.js";
import { MAX_STATE_FILE_BYTES, readAndValidateStateSnapshot } from "../state-storage.js";

interface RecordedCdpCall {
  scope: "browser" | "session";
  targetId?: string;
  method: string;
  params: Record<string, unknown>;
}

class StorageFakeCdp {
  readonly tabManager = new TabStateManager();
  readonly calls: RecordedCdpCall[] = [];
  targets: CdpTargetInfo[];
  cookies: CookieInfo[] = [];
  localStorageByOrigin = new Map<string, Map<string, string>>();
  sessionStorageByOrigin = new Map<string, Map<string, string>>();
  rejectSetCookie = false;
  private tempCounter = 0;

  constructor(initialTargets?: CdpTargetInfo[]) {
    this.targets = initialTargets ?? [
      { id: "t-main", type: "page", title: "Example", url: "https://example.com/app" },
    ];
    for (const t of this.targets) {
      this.tabManager.addTab(t.id);
    }
  }

  async getTargets(): Promise<CdpTargetInfo[]> {
    return this.targets;
  }

  async attachAndEnable(targetId: string): Promise<void> {
    this.tabManager.addTab(targetId);
  }

  async ensurePageTarget(tabRef?: string): Promise<CdpTargetInfo> {
    if (tabRef) {
      const resolved = this.tabManager.resolveShortId(tabRef);
      const found = this.targets.find((t) => t.id === resolved || t.id === tabRef);
      if (!found) throw new Error(`Tab not found: ${tabRef}`);
      this.tabManager.addTab(found.id);
      return found;
    }
    if (this.targets.length === 0) throw new Error("No page target found");
    this.tabManager.addTab(this.targets[0].id);
    return this.targets[0];
  }

  async browserCommand<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    this.calls.push({ scope: "browser", method, params });
    if (method === "Target.createTarget") {
      const id = `t-temp-${++this.tempCounter}`;
      const url = String(params.url ?? "about:blank");
      this.targets.push({ id, type: "page", title: "", url });
      this.tabManager.addTab(id);
      return { targetId: id } as T;
    }
    if (method === "Target.closeTarget") {
      this.targets = this.targets.filter((t) => t.id !== params.targetId);
      return { success: true } as T;
    }
    return {} as T;
  }

  async sessionCommand<T = unknown>(
    targetId: string,
    method: string,
    params: Record<string, unknown> = {},
  ): Promise<T> {
    this.calls.push({ scope: "session", targetId, method, params });
    const target = this.targets.find((t) => t.id === targetId);

    if (method === "Network.getAllCookies") {
      return { cookies: this.cookies } as T;
    }

    if (method === "Network.getCookies") {
      const urls = params.urls as string[] | undefined;
      if (urls && urls.length > 0) {
        const hosts = urls.map((u) => {
          try {
            return new URL(u).hostname.toLowerCase();
          } catch {
            return "";
          }
        });
        const matched = this.cookies.filter((c) => {
          const cd = c.domain.replace(/^\./, "").toLowerCase();
          return hosts.some((h) => h === cd || h.endsWith(`.${cd}`));
        });
        return { cookies: matched } as T;
      }
      return { cookies: this.cookies } as T;
    }

    if (method === "Network.setCookie") {
      if (this.rejectSetCookie) {
        return { success: false } as T;
      }
      let domain = typeof params.domain === "string" ? params.domain : "";
      if (!domain && typeof params.url === "string") {
        domain = new URL(params.url).hostname;
      }
      const cookie: CookieInfo = {
        name: String(params.name),
        value: String(params.value),
        domain,
        path: typeof params.path === "string" ? params.path : "/",
        expires: typeof params.expires === "number" ? params.expires : -1,
        httpOnly: Boolean(params.httpOnly),
        secure: Boolean(params.secure),
        ...(typeof params.sameSite === "string" ? { sameSite: params.sameSite as CookieInfo["sameSite"] } : {}),
      };
      this.cookies = this.cookies.filter(
        (c) => !(c.name === cookie.name && c.domain === cookie.domain && c.path === cookie.path),
      );
      this.cookies.push(cookie);
      return { success: true } as T;
    }

    if (method === "Network.deleteCookies") {
      const name = String(params.name);
      const domain = typeof params.domain === "string" ? params.domain.toLowerCase() : undefined;
      const urlHost = typeof params.url === "string" ? new URL(params.url).hostname.toLowerCase() : undefined;
      const cookiePath = typeof params.path === "string" ? params.path : undefined;
      this.cookies = this.cookies.filter((c) => {
        if (c.name !== name) return true;
        if (domain && c.domain.toLowerCase() !== domain && c.domain.replace(/^\./, "").toLowerCase() !== domain.replace(/^\./, "")) {
          return true;
        }
        if (urlHost && c.domain.replace(/^\./, "").toLowerCase() !== urlHost) {
          return true;
        }
        if (cookiePath && c.path !== cookiePath) return true;
        return false;
      });
      return {} as T;
    }

    if (method === "Network.clearBrowserCookies") {
      this.cookies = [];
      return {} as T;
    }

    if (method === "Runtime.evaluate") {
      const expr = String(params.expression ?? "");
      const href = target?.url ?? "about:blank";
      let origin = "null";
      let accessible = false;
      try {
        const u = new URL(href);
        if (u.protocol === "http:" || u.protocol === "https:") {
          origin = u.origin;
          accessible = true;
        }
      } catch {
        // opaque origin
      }

      if (expr === "window.location.href") {
        return { result: { value: href } } as T;
      }
      if (expr === "window.location.origin") {
        return { result: { value: origin } } as T;
      }

      const makeMockStorage = (map: Map<string, string>) => ({
        get length() {
          if (!accessible) throw new Error("SecurityError: Access is denied for this document.");
          return map.size;
        },
        key(i: number) {
          if (!accessible) throw new Error("SecurityError: Access is denied for this document.");
          return Array.from(map.keys())[i] ?? null;
        },
        getItem(k: string) {
          if (!accessible) throw new Error("SecurityError: Access is denied for this document.");
          return map.has(k) ? map.get(k)! : null;
        },
        setItem(k: string, v: string) {
          if (!accessible) throw new Error("SecurityError: Access is denied for this document.");
          map.set(String(k), String(v));
        },
        removeItem(k: string) {
          if (!accessible) throw new Error("SecurityError: Access is denied for this document.");
          map.delete(String(k));
        },
        clear() {
          if (!accessible) throw new Error("SecurityError: Access is denied for this document.");
          map.clear();
        },
      });

      if (!this.localStorageByOrigin.has(origin)) {
        this.localStorageByOrigin.set(origin, new Map());
      }
      if (!this.sessionStorageByOrigin.has(origin)) {
        this.sessionStorageByOrigin.set(origin, new Map());
      }

      const mockWindow = {
        location: { origin, href },
        localStorage: makeMockStorage(this.localStorageByOrigin.get(origin)!),
        sessionStorage: makeMockStorage(this.sessionStorageByOrigin.get(origin)!),
      };

      const fn = new Function("window", `return (${expr});`);
      const value = fn(mockWindow);
      return { result: { value } } as T;
    }

    return {} as T;
  }

  asCdp(): CdpConnection {
    return this as unknown as CdpConnection;
  }
}

describe("cookies mutations and queries", () => {
  it("keeps default cookies list backward-compatible and includes sameSite", async () => {
    const cdp = new StorageFakeCdp();
    cdp.cookies = [
      {
        name: "sid",
        value: "top-secret-123",
        domain: "example.com",
        path: "/",
        expires: 1893456000,
        httpOnly: true,
        secure: true,
        sameSite: "Lax",
      },
      {
        name: "prefs",
        value: "dark",
        domain: "other.com",
        path: "/",
        expires: -1,
        httpOnly: false,
        secure: false,
        sameSite: "Strict",
      },
    ];

    const res = await dispatchRequest(cdp.asCdp(), { method: "cookies", filter: "sid" } as Request);
    assert.equal(res.error, undefined);
    assert.equal(res.result?.cookies?.length, 1);
    assert.deepEqual(res.result?.cookies?.[0], {
      name: "sid",
      value: "top-secret-123",
      domain: "example.com",
      path: "/",
      expires: 1893456000,
      httpOnly: true,
      secure: true,
      sameSite: "Lax",
    });
  });

  it("supports cookies set (including HttpOnly/SameSite/Secure), get, and delete via CDP Network", async () => {
    const cdp = new StorageFakeCdp();
    cdp.tabManager.traceStart();

    const setRes = await dispatchRequest(cdp.asCdp(), {
      method: "cookies",
      action: "set",
      name: "auth_session",
      value: "super-secret-token",
      domain: ".example.com",
      path: "/",
      httpOnly: true,
      secure: true,
      sameSite: "Strict",
      expires: 1893456000,
    } as Request);

    assert.equal(setRes.error, undefined);
    assert.equal(setRes.result?.cookie?.name, "auth_session");
    assert.equal(setRes.result?.cookie?.httpOnly, true);
    assert.equal(setRes.result?.cookie?.secure, true);
    assert.equal(setRes.result?.cookie?.sameSite, "Strict");

    const getRes = await dispatchRequest(cdp.asCdp(), {
      method: "cookies",
      action: "get",
      name: "auth_session",
    } as Request);
    assert.equal(getRes.error, undefined);
    assert.equal(getRes.result?.cookie?.value, "super-secret-token");
    assert.equal(getRes.result?.cookie?.httpOnly, true);

    const delRes = await dispatchRequest(cdp.asCdp(), {
      method: "cookies",
      action: "delete",
      name: "auth_session",
      domain: ".example.com",
    } as Request);
    assert.equal(delRes.error, undefined);
    assert.equal(cdp.cookies.length, 0);

    // Trace safety: raw cookie value must NEVER appear in trace timeline
    const timeline = JSON.stringify(cdp.tabManager.traceSession?.timeline ?? []);
    assert.ok(!timeline.includes("super-secret-token"), "trace timeline must never log raw cookie values");
  });

  it("scopes cookies clear to the active tab origin by default and requires --all for full jar", async () => {
    const cdp = new StorageFakeCdp();
    cdp.cookies = [
      {
        name: "a",
        value: "1",
        domain: "example.com",
        path: "/",
        expires: -1,
        httpOnly: false,
        secure: true,
      },
      {
        name: "b",
        value: "2",
        domain: "other.org",
        path: "/",
        expires: -1,
        httpOnly: false,
        secure: true,
      },
    ];

    const originClear = await dispatchRequest(cdp.asCdp(), {
      method: "cookies",
      action: "clear",
    } as Request);
    assert.equal(originClear.error, undefined);
    assert.equal(originClear.result?.cookieCleared?.all, false);
    assert.equal(originClear.result?.cookieCleared?.count, 1);
    assert.equal(originClear.result?.cookieCleared?.origin, "https://example.com");
    assert.equal(cdp.cookies.length, 1);
    assert.equal(cdp.cookies[0].domain, "other.org");
    assert.ok(
      !cdp.calls.some((c) => c.method === "Network.clearBrowserCookies"),
      "default clear must not call Network.clearBrowserCookies",
    );

    const allClear = await dispatchRequest(cdp.asCdp(), {
      method: "cookies",
      action: "clear",
      all: true,
    } as Request);
    assert.equal(allClear.error, undefined);
    assert.equal(allClear.result?.cookieCleared?.all, true);
    assert.equal(cdp.cookies.length, 0);
    assert.ok(cdp.calls.some((c) => c.method === "Network.clearBrowserCookies"));
  });
});

describe("web storage (localStorage & sessionStorage)", () => {
  it("supports list, get, set, delete, and clear for local and session scopes without logging values", async () => {
    const cdp = new StorageFakeCdp();
    cdp.tabManager.traceStart();

    for (const scope of ["local", "session"] as const) {
      const setRes = await dispatchRequest(cdp.asCdp(), {
        method: "storage",
        scope,
        action: "set",
        key: "api_key",
        value: `secret-${scope}-val`,
      } as Request);
      assert.equal(setRes.error, undefined);
      assert.equal(setRes.result?.storage?.key, "api_key");
      assert.equal(setRes.result?.storage?.value, `secret-${scope}-val`);

      const getRes = await dispatchRequest(cdp.asCdp(), {
        method: "storage",
        scope,
        action: "get",
        key: "api_key",
      } as Request);
      assert.equal(getRes.error, undefined);
      assert.equal(getRes.result?.storage?.exists, true);
      assert.equal(getRes.result?.storage?.value, `secret-${scope}-val`);

      const listRes = await dispatchRequest(cdp.asCdp(), {
        method: "storage",
        scope,
        action: "list",
      } as Request);
      assert.equal(listRes.error, undefined);
      assert.deepEqual(listRes.result?.storage?.entries, { api_key: `secret-${scope}-val` });

      const delRes = await dispatchRequest(cdp.asCdp(), {
        method: "storage",
        scope,
        action: "delete",
        key: "api_key",
      } as Request);
      assert.equal(delRes.error, undefined);
      assert.equal(delRes.result?.storage?.deleted, true);

      await dispatchRequest(cdp.asCdp(), {
        method: "storage",
        scope,
        action: "set",
        key: "k2",
        value: "v2",
      } as Request);
      const clearRes = await dispatchRequest(cdp.asCdp(), {
        method: "storage",
        scope,
        action: "clear",
      } as Request);
      assert.equal(clearRes.error, undefined);
      assert.equal(clearRes.result?.storage?.clearedCount, 1);
    }

    const timeline = JSON.stringify(cdp.tabManager.traceSession?.timeline ?? []);
    assert.ok(!timeline.includes("secret-local-val"), "trace timeline must never log localStorage values");
    assert.ok(!timeline.includes("secret-session-val"), "trace timeline must never log sessionStorage values");
  });

  it("returns an actionable error when the tab origin cannot access web storage (about:blank)", async () => {
    const cdp = new StorageFakeCdp([
      { id: "t-blank", type: "page", title: "", url: "about:blank" },
    ]);

    const res = await dispatchRequest(cdp.asCdp(), {
      method: "storage",
      scope: "local",
      action: "list",
    } as Request);

    assert.ok(res.error);
    assert.match(res.error.message, /Cannot access localStorage/);
    assert.match(res.error.message, /http:\/\/ or https:\/\//);
  });
});

describe("state save and state load", () => {
  it("saves Playwright-compatible JSON atomically with 0600 permissions and restores in a fresh session", async () => {
    const tmpDir = mkdtempSync(path.join(tmpdir(), "bb-state-test-"));
    const statePath = path.join(tmpDir, "session-state.json");
    try {
      const sourceCdp = new StorageFakeCdp();
      sourceCdp.tabManager.traceStart();
      sourceCdp.cookies = [
        {
          name: "sid",
          value: "live-session-secret",
          domain: ".example.com",
          path: "/",
          expires: 1893456000,
          httpOnly: true,
          secure: true,
          sameSite: "Lax",
        },
      ];
      sourceCdp.localStorageByOrigin.set(
        "https://example.com",
        new Map([["jwt", "secret-jwt-value"]]),
      );

      const saveRes = await dispatchRequest(sourceCdp.asCdp(), {
        method: "state",
        action: "save",
        path: statePath,
      } as Request);

      assert.equal(saveRes.error, undefined);
      assert.equal(saveRes.result?.state?.cookieCount, 1);
      assert.equal(saveRes.result?.state?.originCount, 1);
      assert.ok(saveRes.result?.warning, "state save must include security warning");

      if (process.platform !== "win32") {
        const mode = statSync(statePath).mode & 0o777;
        assert.equal(mode, 0o600, `expected 0600 permissions, got 0${mode.toString(8)}`);
      }

      const saved = JSON.parse(readFileSync(statePath, "utf8")) as StorageStateSnapshot;
      assert.deepEqual(saved, {
        cookies: [
          {
            name: "sid",
            value: "live-session-secret",
            domain: ".example.com",
            path: "/",
            expires: 1893456000,
            httpOnly: true,
            secure: true,
            sameSite: "Lax",
          },
        ],
        origins: [
          {
            origin: "https://example.com",
            localStorage: [{ name: "jwt", value: "secret-jwt-value" }],
          },
        ],
      });

      // Verify trace safety on save
      const saveTrace = JSON.stringify(sourceCdp.tabManager.traceSession?.timeline ?? []);
      assert.ok(!saveTrace.includes("live-session-secret"));
      assert.ok(!saveTrace.includes("secret-jwt-value"));

      // Restore into a completely fresh browser session (only about:blank open)
      const freshCdp = new StorageFakeCdp([
        { id: "t-fresh", type: "page", title: "", url: "about:blank" },
      ]);
      freshCdp.tabManager.traceStart();

      const loadRes = await dispatchRequest(freshCdp.asCdp(), {
        method: "state",
        action: "load",
        path: statePath,
      } as Request);

      assert.equal(loadRes.error, undefined);
      assert.equal(loadRes.result?.state?.cookieCount, 1);
      assert.equal(loadRes.result?.state?.originCount, 1);
      assert.equal(loadRes.result?.state?.storageEntriesRestored, 1);
      assert.equal(freshCdp.cookies.length, 1);
      assert.equal(freshCdp.cookies[0].name, "sid");
      assert.equal(freshCdp.cookies[0].httpOnly, true);
      assert.equal(freshCdp.localStorageByOrigin.get("https://example.com")?.get("jwt"), "secret-jwt-value");
      // Temporary tab should have been closed
      assert.equal(freshCdp.targets.length, 1);

      const loadTrace = JSON.stringify(freshCdp.tabManager.traceSession?.timeline ?? []);
      assert.ok(!loadTrace.includes("live-session-secret"));
      assert.ok(!loadTrace.includes("secret-jwt-value"));
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("rejects malformed snapshots and oversized files before mutating Chrome", async () => {
    const tmpDir = mkdtempSync(path.join(tmpdir(), "bb-state-invalid-"));
    try {
      const badJsonPath = path.join(tmpDir, "bad.json");
      writeFileSync(badJsonPath, JSON.stringify({ cookies: "not-an-array", origins: [] }));

      const cdp = new StorageFakeCdp();
      const res = await dispatchRequest(cdp.asCdp(), {
        method: "state",
        action: "load",
        path: badJsonPath,
      } as Request);

      assert.ok(res.error);
      assert.match(res.error.message, /cookies.*must be an array/i);
      assert.equal(cdp.calls.length, 0, "must not call CDP when snapshot validation fails");

      // Size ceiling check (using custom small limit on helper directly)
      const largePath = path.join(tmpDir, "large.json");
      writeFileSync(largePath, JSON.stringify({ cookies: [], origins: [] }));
      assert.throws(
        () => readAndValidateStateSnapshot(largePath, 5),
        /exceeds maximum allowed size/,
      );
      assert.equal(MAX_STATE_FILE_BYTES, 10 * 1024 * 1024);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
