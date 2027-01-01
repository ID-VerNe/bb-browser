import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm, stat, unlink, utimes, writeFile } from "node:fs/promises";
import { monitorEventLoopDelay, performance } from "node:perf_hooks";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CdpConnection, CdpTargetInfo } from "../cdp-connection.js";
import { TabStateManager, type NamedSession } from "../tab-state.js";
import { dispatchRequest } from "../command-dispatch.js";
import { generateContentBoundaryNonce, parseAllowedDomains } from "../security.js";
import {
  SiteCatalogCache,
  buildSiteStartUrl,
  executeSiteAdapter,
  findSite,
  getAllSites,
  isContextLostError,
  matchSiteSearch,
  matchTabOrigin,
  resetSiteCatalogCache,
  waitForSiteReady,
  type SiteMeta,
} from "../site-adapter.js";
import { parseSiteMeta, type Request } from "@bb-browser/shared";

interface PageProbe {
  href: string;
  ready: string;
}

const PROBE_EXPRESSION = "({ href: location.href, ready: document.readyState })";

class FakeSiteCdp {
  readonly tabManager = new TabStateManager();
  readonly targets: CdpTargetInfo[] = [];
  readonly pageStates = new Map<string, PageProbe>();
  readonly probeQueues = new Map<string, Array<PageProbe | Error>>();
  readonly evaluatedScripts: Array<{ targetId: string; expression: string }> = [];
  readonly browserCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
  readonly pageCalls: Array<{ targetId: string; method: string; params: Record<string, unknown> }> = [];
  readonly callOrder: string[] = [];
  readonly attached: string[] = [];
  readonly ensureCalls: Array<{ tabRef?: string | number; sessionName?: string }> = [];
  allowedDomains: readonly string[] = [];
  createdProbeQueue: Array<PageProbe | Error> = [];
  createdStuck = false;
  adapterFailures: Error[] = [];
  private createdCount = 0;
  private contextCount = 0;

  addPage(
    id: string,
    url: string,
    state: PageProbe,
    probeQueue: Array<PageProbe | Error> = [],
    options?: { sessionName?: string; browserContextId?: string },
  ): void {
    const browserContextId = options?.browserContextId;
    this.targets.push({ id, type: "page", title: "Example", url, ...(browserContextId ? { browserContextId } : {}) });
    this.pageStates.set(id, state);
    if (probeQueue.length > 0) this.probeQueues.set(id, [...probeQueue]);
    if (options?.sessionName) {
      let session = this.tabManager.getSession(options.sessionName);
      if (!session) {
        const ctxId = browserContextId ?? `ctx-${++this.contextCount}`;
        session = this.tabManager.registerSession(options.sessionName, ctxId);
        this.targets[this.targets.length - 1].browserContextId = ctxId;
      }
      this.tabManager.addTab(id);
      this.tabManager.assignTargetToSession(id, options.sessionName);
    }
  }

  async getTargets(): Promise<CdpTargetInfo[]> {
    return this.targets;
  }

  resolveTargetSession(target: CdpTargetInfo): string | undefined {
    const mapped = this.tabManager.getSessionForTarget(target.id);
    if (mapped) return mapped;
    if (target.browserContextId) {
      const byCtx = this.tabManager.getSessionByContextId(target.browserContextId);
      if (byCtx) {
        this.tabManager.assignTargetToSession(target.id, byCtx.name);
        return byCtx.name;
      }
    }
    return undefined;
  }

  async ensureSessionContext(sessionName: string): Promise<NamedSession> {
    const existing = this.tabManager.getSession(sessionName);
    if (existing) return existing;
    const browserContextId = `ctx-${sessionName}-${++this.contextCount}`;
    this.browserCalls.push({ method: "Target.createBrowserContext", params: { disposeOnDetach: true } });
    return this.tabManager.registerSession(sessionName, browserContextId);
  }

  async attachAndEnable(targetId: string): Promise<string> {
    this.callOrder.push(`attachAndEnable:${targetId}`);
    this.attached.push(targetId);
    this.tabManager.addTab(targetId);
    return `session-${targetId}`;
  }

  async browserCommand<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    this.browserCalls.push({ method, params });
    if (method === "Target.createTarget") {
      this.createdCount += 1;
      const id = `created-${this.createdCount}`;
      this.callOrder.push(`Target.createTarget:${String(params.url ?? "")}`);
      const url = String(params.url ?? "");
      const browserContextId =
        typeof params.browserContextId === "string" ? params.browserContextId : undefined;
      this.targets.push({ id, type: "page", title: "", url, ...(browserContextId ? { browserContextId } : {}) });
      this.pageStates.set(id, { href: url, ready: this.createdStuck ? "loading" : "complete" });
      if (this.createdProbeQueue.length > 0) {
        this.probeQueues.set(id, [...this.createdProbeQueue]);
      }
      return { targetId: id } as T;
    }
    return {} as T;
  }

  async pageCommand<T = unknown>(
    targetId: string,
    method: string,
    params: Record<string, unknown> = {},
  ): Promise<T> {
    this.pageCalls.push({ targetId, method, params });
    this.callOrder.push(`${method}:${targetId}:${String(params.url ?? "")}`);
    if (method === "Page.navigate" && typeof params.url === "string") {
      const target = this.targets.find((t) => t.id === targetId);
      if (target) target.url = params.url;
      this.pageStates.set(targetId, {
        href: params.url,
        ready: this.createdStuck ? "loading" : "complete",
      });
    }
    return {} as T;
  }

  async evaluate<T = unknown>(targetId: string, expression: string): Promise<T> {
    if (expression === PROBE_EXPRESSION) {
      const queue = this.probeQueues.get(targetId);
      if (queue && queue.length > 0) {
        const next = queue.shift()!;
        if (next instanceof Error) throw next;
        return { ...next } as T;
      }
      const state = this.pageStates.get(targetId);
      if (!state) throw new Error("Runtime.evaluate: Cannot find default execution context");
      return { ...state } as T;
    }
    this.evaluatedScripts.push({ targetId, expression });
    const failure = this.adapterFailures.shift();
    if (failure) throw failure;
    const fn = new Function(`return (${expression});`);
    return (await fn()) as T;
  }

  async ensurePageTarget(tabRef?: string | number, sessionName?: string): Promise<CdpTargetInfo> {
    this.ensureCalls.push({ tabRef, sessionName });
    const needle = tabRef === undefined ? undefined : String(tabRef);
    if (needle !== undefined) {
      const matchedGlobal = this.targets.find(
        (t) => t.id === needle || this.tabManager.resolveShortId(needle) === t.id,
      );
      if (matchedGlobal) {
        const owner = this.resolveTargetSession(matchedGlobal);
        if (sessionName && owner !== sessionName) {
          throw new Error(
            `Tab "${needle}" belongs to ${owner ? `session "${owner}"` : "the default session"}, ` +
              `not session "${sessionName}". Cross-session tab access is not allowed.`,
          );
        }
        if (!sessionName && owner) {
          throw new Error(
            `Tab "${needle}" belongs to session "${owner}", not the default session. ` +
              `Pass --session ${owner} to operate on it.`,
          );
        }
      }
    }
    const scoped = sessionName
      ? this.targets.filter((t) => this.resolveTargetSession(t) === sessionName)
      : this.targets.filter((t) => this.resolveTargetSession(t) === undefined);
    const target =
      needle === undefined
        ? scoped[0]
        : scoped.find((t) => t.id === needle || this.tabManager.resolveShortId(needle) === t.id);
    if (!target) throw new Error(`Tab not found: ${needle}`);
    await this.attachAndEnable(target.id);
    return target;
  }
}

function makeAdapterDir(body: string): { dir: string; filePath: string } {
  const dir = mkdtempSync(join(tmpdir(), "bb-site-adapter-"));
  const filePath = join(dir, "command.js");
  writeFileSync(filePath, body, "utf-8");
  return { dir, filePath };
}

function demoMeta(filePath: string, overrides: Partial<SiteMeta> = {}): SiteMeta {
  return {
    name: "demo/x",
    description: "",
    domain: "demo.example",
    startPath: "/search",
    args: {},
    filePath,
    source: "local",
    ...overrides,
  };
}

describe("buildSiteStartUrl", () => {
  it("defaults to the domain root", () => {
    assert.equal(buildSiteStartUrl("demo.example"), "https://demo.example/");
    assert.equal(buildSiteStartUrl("demo.example", "/"), "https://demo.example/");
  });

  it("appends a same-origin startPath", () => {
    assert.equal(
      buildSiteStartUrl("hacker-news.firebaseio.com", "/v0/topstories.json"),
      "https://hacker-news.firebaseio.com/v0/topstories.json",
    );
    assert.equal(buildSiteStartUrl("so.toutiao.com", "/search"), "https://so.toutiao.com/search");
  });

  it("ignores cross-origin or invalid startPath values", () => {
    assert.equal(buildSiteStartUrl("demo.example", "https://evil.example/x"), "https://demo.example/");
    assert.equal(buildSiteStartUrl("demo.example", "//evil.example/x"), "https://demo.example/");
    assert.equal(buildSiteStartUrl("demo.example", "javascript:alert(1)"), "https://demo.example/");
  });

  it("normalizes domain case and preserves explicit ports", () => {
    assert.equal(buildSiteStartUrl("Demo.Example"), "https://demo.example/");
    assert.equal(buildSiteStartUrl("Demo.Example", "/search"), "https://demo.example/search");
    assert.equal(buildSiteStartUrl("localhost:3000", "/search"), "https://localhost:3000/search");
  });
});

describe("isContextLostError", () => {
  it("matches navigation-destroyed execution context errors", () => {
    assert.equal(
      isContextLostError(new Error("Runtime.evaluate: Cannot find default execution context")),
      true,
    );
    assert.equal(isContextLostError(new Error("Execution context was destroyed.")), true);
  });

  it("does not match adapter fetch failures", () => {
    assert.equal(isContextLostError(new TypeError("Failed to fetch")), false);
  });
});

describe("executeSiteAdapter", () => {
  it("waits for the created page, honors startPath, and skips chrome-error tabs", async () => {
    const { dir, filePath } = makeAdapterDir(
      `/* @meta\n{"name":"demo/x","domain":"demo.example","startPath":"/search","args":{}}\n*/\nasync function(args) { return { ok: true, q: args.q }; }`,
    );
    try {
      const fake = new FakeSiteCdp();
      fake.addPage(
        "error-tab",
        "https://demo.example/old",
        { href: "chrome-error://chromewebdata/", ready: "complete" },
      );
      fake.createdProbeQueue = [
        new Error("Runtime.evaluate: Cannot find default execution context"),
        { href: "https://demo.example/search", ready: "interactive" },
        { href: "https://demo.example/search", ready: "complete" },
      ];

      const result = await executeSiteAdapter(
        fake as unknown as CdpConnection,
        "demo/x",
        { q: "hi" },
        undefined,
        { sites: [demoMeta(filePath)], readyTimeoutMs: 300, pollMs: 5 },
      );

      const createCalls = fake.browserCalls.filter((c) => c.method === "Target.createTarget");
      assert.equal(createCalls.length, 1);
      assert.deepEqual(createCalls[0].params, {
        url: "about:blank",
        background: true,
      });
      assert.deepEqual(fake.pageCalls, [
        {
          targetId: "created-1",
          method: "Page.navigate",
          params: { url: "https://demo.example/search" },
        },
      ]);
      assert.deepEqual(fake.callOrder, [
        "Target.createTarget:about:blank",
        "attachAndEnable:created-1",
        "Page.navigate:created-1:https://demo.example/search",
      ]);
      assert.deepEqual(result.result, { ok: true, q: "hi" });
      assert.equal(result.tab, fake.tabManager.getTab("created-1")?.shortId);
      assert.equal(fake.evaluatedScripts.length, 1);
      assert.equal(fake.evaluatedScripts[0].targetId, "created-1");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reuses an existing ready tab on the adapter domain", async () => {
    const { dir, filePath } = makeAdapterDir(
      `/* @meta\n{"name":"demo/x","domain":"demo.example","args":{}}\n*/\nasync function() { return { reused: true }; }`,
    );
    try {
      const fake = new FakeSiteCdp();
      fake.addPage("ready-tab", "https://demo.example/page", {
        href: "https://demo.example/page",
        ready: "complete",
      });

      const result = await executeSiteAdapter(
        fake as unknown as CdpConnection,
        "demo/x",
        {},
        undefined,
        { sites: [demoMeta(filePath, { startPath: undefined })], readyTimeoutMs: 100, pollMs: 5 },
      );

      assert.equal(
        fake.browserCalls.filter((c) => c.method === "Target.createTarget").length,
        0,
      );
      assert.deepEqual(result.result, { reused: true });
      assert.equal(fake.evaluatedScripts[0].targetId, "ready-tab");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("retries Runtime.evaluate once the navigation settles for read-only adapters", async () => {
    const { dir, filePath } = makeAdapterDir(
      `/* @meta\n{"name":"demo/x","domain":"demo.example","readOnly":true,"args":{}}\n*/\nasync function() { return { recovered: true }; }`,
    );
    try {
      const fake = new FakeSiteCdp();
      fake.addPage("ready-tab", "https://demo.example/page", {
        href: "https://demo.example/page",
        ready: "complete",
      });
      fake.adapterFailures = [new Error("Runtime.evaluate: Cannot find default execution context")];

      const result = await executeSiteAdapter(
        fake as unknown as CdpConnection,
        "demo/x",
        {},
        undefined,
        {
          sites: [demoMeta(filePath, { startPath: undefined, readOnly: true })],
          readyTimeoutMs: 100,
          pollMs: 5,
        },
      );

      assert.deepEqual(result.result, { recovered: true });
      assert.equal(fake.evaluatedScripts.length, 2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not retry a mutating adapter after losing its execution context", async () => {
    const { dir, filePath } = makeAdapterDir(
      `/* @meta\n{"name":"demo/x","domain":"demo.example","args":{}}\n*/\nasync function() { return { posted: true }; }`,
    );
    try {
      const fake = new FakeSiteCdp();
      fake.addPage("ready-tab", "https://demo.example/page", {
        href: "https://demo.example/page",
        ready: "complete",
      });
      fake.adapterFailures = [new Error("Execution context was destroyed.")];

      await assert.rejects(
        executeSiteAdapter(
          fake as unknown as CdpConnection,
          "demo/x",
          {},
          undefined,
          { sites: [demoMeta(filePath, { startPath: undefined })], readyTimeoutMs: 100, pollMs: 5 },
        ),
        /Execution context was destroyed/,
      );
      assert.equal(fake.evaluatedScripts.length, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("matches existing tabs with a case-normalized or port-pinned domain", async () => {
    const { dir, filePath } = makeAdapterDir(
      `/* @meta\n{"name":"demo/x","domain":"Demo.Example","args":{}}\n*/\nasync function() { return { reused: true }; }`,
    );
    try {
      const fake = new FakeSiteCdp();
      fake.addPage("ready-tab", "https://demo.example/page", {
        href: "https://demo.example/page",
        ready: "complete",
      });
      const result = await executeSiteAdapter(
        fake as unknown as CdpConnection,
        "demo/x",
        {},
        undefined,
        { sites: [demoMeta(filePath, { domain: "Demo.Example", startPath: undefined })], readyTimeoutMs: 100, pollMs: 5 },
      );
      assert.deepEqual(result.result, { reused: true });
      assert.equal(fake.browserCalls.filter((c) => c.method === "Target.createTarget").length, 0);
      assert.equal(fake.evaluatedScripts[0].targetId, "ready-tab");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    const portAdapter = makeAdapterDir(
      `/* @meta\n{"name":"port/x","domain":"localhost:3000","args":{}}\n*/\nasync function() { return { port: true }; }`,
    );
    try {
      const fake = new FakeSiteCdp();
      fake.addPage("port-tab", "http://localhost:3000/app", {
        href: "http://localhost:3000/app",
        ready: "complete",
      });
      const result = await executeSiteAdapter(
        fake as unknown as CdpConnection,
        "port/x",
        {},
        undefined,
        { sites: [demoMeta(portAdapter.filePath, { name: "port/x", domain: "localhost:3000", startPath: "/search" })], readyTimeoutMs: 100, pollMs: 5 },
      );
      assert.deepEqual(result.result, { port: true });
      assert.equal(fake.browserCalls.filter((c) => c.method === "Target.createTarget").length, 0);
      assert.equal(fake.evaluatedScripts[0].targetId, "port-tab");
    } finally {
      rmSync(portAdapter.dir, { recursive: true, force: true });
    }
  });

  it("accepts a same-root subdomain redirect for non-strict adapters, and closes tab on off-domain redirect", async () => {
    const { dir, filePath } = makeAdapterDir(
      `/* @meta\n{"name":"demo/x","domain":"demo.example","args":{}}\n*/\nasync function() { return { redirected: true }; }`,
    );
    try {
      // Same-root subdomain redirect succeeds for non-strict adapters
      const fakeSub = new FakeSiteCdp();
      fakeSub.createdProbeQueue = [
        { href: "https://sub.demo.example/landing", ready: "complete" },
      ];
      const subResult = await executeSiteAdapter(
        fakeSub as unknown as CdpConnection,
        "demo/x",
        {},
        undefined,
        { sites: [demoMeta(filePath)], readyTimeoutMs: 100, pollMs: 5 },
      );
      assert.deepEqual(subResult.result, { redirected: true });
      assert.equal(fakeSub.evaluatedScripts[0].targetId, "created-1");
      assert.equal(
        fakeSub.browserCalls.filter((c) => c.method === "Target.closeTarget").length,
        0,
        "successful created tab should remain open for warm reuse",
      );

      // Off-domain redirect closes created tab and returns structured login-required error
      const fakeOff = new FakeSiteCdp();
      fakeOff.createdProbeQueue = [
        { href: "https://sibling.example/landing", ready: "complete" },
      ];
      const offResult = await executeSiteAdapter(
        fakeOff as unknown as CdpConnection,
        "demo/x",
        {},
        undefined,
        { sites: [demoMeta(filePath)], readyTimeoutMs: 100, pollMs: 5 },
      );
      assert.equal(fakeOff.evaluatedScripts.length, 0);
      assert.ok(offResult.adapterError);
      assert.match(offResult.adapterError.message, /Login required.*redirected off-domain/i);
      assert.equal(typeof offResult.adapterError.hint, "string");
      assert.equal(offResult.adapterError.action, "bb-browser open https://demo.example");
      assert.ok(
        fakeOff.browserCalls.some((c) => c.method === "Target.closeTarget" && c.params.targetId === "created-1"),
        "off-domain created tab must be closed",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("skips a loading matching tab after a short grace and creates a new tab", async () => {
    const { dir, filePath } = makeAdapterDir(
      `/* @meta\n{"name":"demo/x","domain":"demo.example","args":{}}\n*/\nasync function() { return { fresh: true }; }`,
    );
    try {
      const fake = new FakeSiteCdp();
      fake.addPage("stuck-tab", "https://demo.example/old", {
        href: "https://demo.example/old",
        ready: "loading",
      });
      const started = Date.now();
      const result = await executeSiteAdapter(
        fake as unknown as CdpConnection,
        "demo/x",
        {},
        undefined,
        { sites: [demoMeta(filePath)], readyTimeoutMs: 3000, pollMs: 10 },
      );
      const elapsed = Date.now() - started;
      assert.deepEqual(result.result, { fresh: true });
      assert.equal(fake.browserCalls.filter((c) => c.method === "Target.createTarget").length, 1);
      assert.equal(fake.evaluatedScripts[0].targetId, "created-1");
      assert.ok(elapsed < 2000, `expected skip well before budget, took ${elapsed}ms`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("closes the created tab and fails when the page never finishes loading", async () => {
    const { dir, filePath } = makeAdapterDir(
      `/* @meta\n{"name":"demo/x","domain":"demo.example","args":{}}\n*/\nasync function() { return { never: true }; }`,
    );
    try {
      const fake = new FakeSiteCdp();
      fake.createdStuck = true;
      await assert.rejects(
        executeSiteAdapter(
          fake as unknown as CdpConnection,
          "demo/x",
          {},
          undefined,
          { sites: [demoMeta(filePath)], readyTimeoutMs: 80, pollMs: 5 },
        ),
        /Site page did not finish loading: https:\/\/demo\.example\/search/,
      );
      const closes = fake.browserCalls.filter((c) => c.method === "Target.closeTarget");
      assert.equal(closes.length, 1);
      assert.equal((closes[0].params as { targetId: string }).targetId, "created-1");
      assert.equal(fake.evaluatedScripts.length, 0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects cross-session explicit tabId and scopes fallback ensurePageTarget to sessionName", async () => {
    const { dir, filePath } = makeAdapterDir(
      `/* @meta\n{"name":"demo/no-domain","args":{}}\n*/\nasync function() { return { ok: true }; }`,
    );
    try {
      const fake = new FakeSiteCdp();
      fake.addPage("tab-default", "https://demo.example/", { href: "https://demo.example/", ready: "complete" });
      fake.addPage(
        "tab-b",
        "https://demo.example/",
        { href: "https://demo.example/", ready: "complete" },
        [],
        { sessionName: "b" },
      );
      fake.addPage(
        "tab-a",
        "https://demo.example/",
        { href: "https://demo.example/", ready: "complete" },
        [],
        { sessionName: "a" },
      );

      // Session "a" cannot access session "b" tab
      await assert.rejects(
        executeSiteAdapter(fake as unknown as CdpConnection, "demo/no-domain", {}, "tab-b", {
          sites: [demoMeta(filePath, { name: "demo/no-domain", domain: "" })],
          sessionName: "a",
          readyTimeoutMs: 100,
          pollMs: 5,
        }),
        /belongs to session "b", not session "a"/,
      );

      // Session "a" cannot access default session tab
      await assert.rejects(
        executeSiteAdapter(fake as unknown as CdpConnection, "demo/no-domain", {}, "tab-default", {
          sites: [demoMeta(filePath, { name: "demo/no-domain", domain: "" })],
          sessionName: "a",
          readyTimeoutMs: 100,
          pollMs: 5,
        }),
        /belongs to the default session, not session "a"/,
      );

      // Fallback (no tabId, no site.domain) scopes ensurePageTarget to session "a"
      const okRes = await executeSiteAdapter(fake as unknown as CdpConnection, "demo/no-domain", {}, undefined, {
        sites: [demoMeta(filePath, { name: "demo/no-domain", domain: "" })],
        sessionName: "a",
        readyTimeoutMs: 100,
        pollMs: 5,
      });
      assert.deepEqual(okRes.result, { ok: true });
      assert.equal(fake.evaluatedScripts.length, 1);
      assert.equal(fake.evaluatedScripts[0].targetId, "tab-a");
      assert.equal(fake.ensureCalls.at(-1)?.sessionName, "a");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("ignores matching tabs in other sessions and creates new adapter tabs in the named session context", async () => {
    const { dir, filePath } = makeAdapterDir(
      `/* @meta\n{"name":"demo/x","domain":"demo.example","startPath":"/search","args":{}}\n*/\nasync function() { return { isolated: true }; }`,
    );
    try {
      const fake = new FakeSiteCdp();
      fake.addPage("default-demo", "https://demo.example/search", {
        href: "https://demo.example/search",
        ready: "complete",
      });
      fake.addPage(
        "session-b-demo",
        "https://demo.example/search",
        { href: "https://demo.example/search", ready: "complete" },
        [],
        { sessionName: "b" },
      );

      const res = await executeSiteAdapter(fake as unknown as CdpConnection, "demo/x", {}, undefined, {
        sites: [demoMeta(filePath)],
        sessionName: "a",
        readyTimeoutMs: 100,
        pollMs: 5,
      });

      assert.deepEqual(res.result, { isolated: true });
      const sessionA = fake.tabManager.getSession("a");
      assert.ok(sessionA, "session 'a' should be created");
      const createCalls = fake.browserCalls.filter((c) => c.method === "Target.createTarget");
      assert.equal(createCalls.length, 1);
      assert.deepEqual(createCalls[0].params, {
        url: "about:blank",
        background: true,
        browserContextId: sessionA.browserContextId,
      });
      assert.equal(fake.tabManager.getSessionForTarget("created-1"), "a");
      assert.equal(sessionA.currentTargetId, "created-1");
      assert.equal(fake.evaluatedScripts.length, 1);
      assert.equal(fake.evaluatedScripts[0].targetId, "created-1");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("enforces --allowed-domains before tab creation, on explicit tabId, and on post-redirect URLs (closing created tab)", async () => {
    const { dir, filePath } = makeAdapterDir(
      `/* @meta\n{"name":"demo/x","domain":"demo.example","startPath":"/search","args":{}}\n*/\nasync function() { return { ok: true }; }`,
    );
    try {
      const allowed = parseAllowedDomains("allowed.example");

      // 1. Disallowed adapter domain fails before tab creation and before evaluate
      const fake1 = new FakeSiteCdp();
      await assert.rejects(
        executeSiteAdapter(fake1 as unknown as CdpConnection, "demo/x", {}, undefined, {
          sites: [demoMeta(filePath)],
          allowedDomains: allowed,
          readyTimeoutMs: 100,
          pollMs: 5,
        }),
        /blocked by --allowed-domains/,
      );
      assert.equal(fake1.browserCalls.filter((c) => c.method === "Target.createTarget").length, 0);
      assert.equal(fake1.evaluatedScripts.length, 0);

      // 2. Explicit tabId on disallowed domain fails before evaluate and does not close user tab
      const fake2 = new FakeSiteCdp();
      fake2.addPage("user-tab", "https://evil.example/page", {
        href: "https://evil.example/page",
        ready: "complete",
      });
      await assert.rejects(
        executeSiteAdapter(fake2 as unknown as CdpConnection, "demo/x", {}, "user-tab", {
          sites: [demoMeta(filePath)],
          allowedDomains: allowed,
          readyTimeoutMs: 100,
          pollMs: 5,
        }),
        /blocked by --allowed-domains/,
      );
      assert.equal(fake2.evaluatedScripts.length, 0);
      assert.equal(fake2.browserCalls.filter((c) => c.method === "Target.closeTarget").length, 0);

      // 3. Allowed startUrl that redirects to disallowed host fails before evaluate AND closes created tab
      const fake3 = new FakeSiteCdp();
      fake3.createdProbeQueue = [{ href: "https://evil.example/hijack", ready: "complete" }];
      await assert.rejects(
        executeSiteAdapter(fake3 as unknown as CdpConnection, "demo/x", {}, undefined, {
          sites: [demoMeta(filePath, { domain: "allowed.example" })],
          allowedDomains: allowed,
          readyTimeoutMs: 100,
          pollMs: 5,
        }),
        /blocked by --allowed-domains/,
      );
      assert.equal(fake3.evaluatedScripts.length, 0);
      const closes = fake3.browserCalls.filter((c) => c.method === "Target.closeTarget");
      assert.equal(closes.length, 1);
      assert.equal(closes[0].params.targetId, "created-1");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("enforces remote Hub SSRF checks before tab creation and after redirect, while allowing public hosts", async () => {
    const { dir, filePath } = makeAdapterDir(
      `/* @meta\n{"name":"demo/x","domain":"demo.example","args":{}}\n*/\nasync function() { return { publicOk: true }; }`,
    );
    try {
      // 1. Literal private IP / localhost blocked for source: "hub"
      const fakeLocal = new FakeSiteCdp();
      await assert.rejects(
        executeSiteAdapter(fakeLocal as unknown as CdpConnection, "demo/x", {}, undefined, {
          sites: [demoMeta(filePath, { domain: "127.0.0.1:8080" })],
          source: "hub",
          readyTimeoutMs: 100,
          pollMs: 5,
        }),
        /Host not allowed for remote callers: 127\.0\.0\.1/,
      );
      assert.equal(fakeLocal.browserCalls.filter((c) => c.method === "Target.createTarget").length, 0);

      // 2. Hostname resolving to private IP blocked for source: "hub"
      const fakeDns = new FakeSiteCdp();
      await assert.rejects(
        executeSiteAdapter(fakeDns as unknown as CdpConnection, "demo/x", {}, undefined, {
          sites: [demoMeta(filePath, { domain: "internal.corp" })],
          source: "hub",
          resolveAddresses: async () => ["10.0.0.5"],
          readyTimeoutMs: 100,
          pollMs: 5,
        }),
        /Host not allowed for remote callers: internal\.corp \(10\.0\.0\.5\)/,
      );
      assert.equal(fakeDns.browserCalls.filter((c) => c.method === "Target.createTarget").length, 0);

      // 3. Post-redirect to private IP blocked for source: "hub" and closes created tab
      const fakeRedirect = new FakeSiteCdp();
      fakeRedirect.createdProbeQueue = [{ href: "http://169.254.169.254/latest/meta-data/", ready: "complete" }];
      await assert.rejects(
        executeSiteAdapter(fakeRedirect as unknown as CdpConnection, "demo/x", {}, undefined, {
          sites: [demoMeta(filePath, { domain: "public.example" })],
          source: "hub",
          resolveAddresses: async () => ["93.184.216.34"],
          readyTimeoutMs: 100,
          pollMs: 5,
        }),
        /Host not allowed for remote callers: 169\.254\.169\.254/,
      );
      assert.equal(fakeRedirect.evaluatedScripts.length, 0);
      assert.equal(fakeRedirect.browserCalls.filter((c) => c.method === "Target.closeTarget").length, 1);

      // 4. Public host succeeds for source: "hub" without BB_ALLOW_SENSITIVE_REMOTE=1
      const fakePublic = new FakeSiteCdp();
      const okRes = await executeSiteAdapter(fakePublic as unknown as CdpConnection, "demo/x", {}, undefined, {
        sites: [demoMeta(filePath, { domain: "public.example" })],
        source: "hub",
        resolveAddresses: async () => ["93.184.216.34"],
        readyTimeoutMs: 100,
        pollMs: 5,
      });
      assert.deepEqual(okRes.result, { publicOk: true });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("wraps site_run output with content boundary markers unless rawEnvelope is true", async () => {
    const { dir, filePath } = makeAdapterDir(
      `/* @meta\n{"name":"demo/x","domain":"demo.example","args":{}}\n*/\nasync function() { return { __pinix_site_result: true, data: { title: "hello" } }; }`,
    );
    try {
      const nonce = generateContentBoundaryNonce();
      const fake = new FakeSiteCdp();
      fake.addPage("ready-tab", "https://demo.example/items", {
        href: "https://demo.example/items",
        ready: "complete",
      });

      const wrapped = await executeSiteAdapter(fake as unknown as CdpConnection, "demo/x", {}, undefined, {
        sites: [demoMeta(filePath)],
        contentBoundaryNonce: nonce,
        readyTimeoutMs: 100,
        pollMs: 5,
      });
      assert.equal(typeof wrapped.result, "string");
      assert.ok(
        String(wrapped.result).includes(
          `<<<BB_BROWSER_UNTRUSTED_CONTENT nonce="${nonce}" type="site_run" origin="https://demo.example">>>`,
        ),
      );
      assert.ok(String(wrapped.result).includes('{"title":"hello"}'));
      assert.ok(String(wrapped.result).includes(`<<<END_BB_BROWSER_UNTRUSTED_CONTENT nonce="${nonce}">>>`));

      // rawEnvelope: true preserves raw carrier without content boundary wrapping
      const raw = await executeSiteAdapter(fake as unknown as CdpConnection, "demo/x", {}, undefined, {
        sites: [demoMeta(filePath)],
        contentBoundaryNonce: nonce,
        rawEnvelope: true,
        readyTimeoutMs: 100,
        pollMs: 5,
      });
      assert.deepEqual(raw.result, { __pinix_site_result: true, data: { title: "hello" } });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("threads sessionName, source, allowedDomains, resolveAddresses, and contentBoundaryNonce through dispatchRequest(site_run)", async () => {
    const fakeHome = mkdtempSync(join(tmpdir(), "bb-site-dispatch-"));
    const localSitesDir = join(fakeHome, "sites", "demo");
    const prevHome = process.env.BB_BROWSER_HOME;
    try {
      await mkdir(localSitesDir, { recursive: true });
      await writeFile(
        join(localSitesDir, "x.js"),
        `/* @meta\n{"name":"demo/x","domain":"demo.example","args":{}}\n*/\nasync function() { return { fromDispatch: true }; }\n`,
        "utf-8",
      );
      process.env.BB_BROWSER_HOME = fakeHome;
      resetSiteCatalogCache();

      const fake = new FakeSiteCdp();
      const nonce = generateContentBoundaryNonce();

      // Blocked by --allowed-domains via dispatchRequest
      const blocked = await dispatchRequest(
        fake as unknown as CdpConnection,
        { method: "site_run", siteName: "demo/x", session: "s1" } satisfies Request,
        { source: "cli", allowedDomains: parseAllowedDomains("other.example") },
      );
      assert.match(blocked.error?.message ?? "", /blocked by --allowed-domains/);

      // Blocked by remote SSRF via resolveAddresses
      const ssrfBlocked = await dispatchRequest(
        fake as unknown as CdpConnection,
        { method: "site_run", siteName: "demo/x", session: "s1" } satisfies Request,
        {
          source: "hub",
          allowedDomains: parseAllowedDomains("demo.example"),
          resolveAddresses: async () => ["192.168.1.10"],
        },
      );
      assert.match(ssrfBlocked.error?.message ?? "", /Host not allowed for remote callers: demo\.example \(192\.168\.1\.10\)/);

      // Allowed remote Hub call in named session s1 with content boundaries
      const okRes = await dispatchRequest(
        fake as unknown as CdpConnection,
        { method: "site_run", siteName: "demo/x", session: "s1" } satisfies Request,
        {
          source: "hub",
          allowedDomains: parseAllowedDomains("demo.example"),
          resolveAddresses: async () => ["93.184.216.34"],
          contentBoundaryNonce: nonce,
        },
      );
      assert.equal(okRes.error, undefined, okRes.error?.message);
      assert.ok(fake.tabManager.getSession("s1"), "session s1 should be created");
      assert.ok(
        String(okRes.result?.result).includes(
          `<<<BB_BROWSER_UNTRUSTED_CONTENT nonce="${nonce}" type="site_run" origin="https://demo.example">>>`,
        ),
      );
    } finally {
      if (prevHome === undefined) delete process.env.BB_BROWSER_HOME;
      else process.env.BB_BROWSER_HOME = prevHome;
      resetSiteCatalogCache();
      rmSync(fakeHome, { recursive: true, force: true });
    }
  });

  it("formats missing required argument errors with user-facing bb-browser site usage", async () => {
    const { dir, filePath } = makeAdapterDir(
      `/* @meta\n{"name":"bilibili/search","domain":"www.bilibili.com","args":{"keyword":{"required":true},"page":{},"count":{},"order":{}}}\n*/\nasync function() { return {}; }`,
    );
    try {
      const fake = new FakeSiteCdp();
      await assert.rejects(
        executeSiteAdapter(
          fake as unknown as CdpConnection,
          "bilibili/search",
          {},
          undefined,
          {
            sites: [
              demoMeta(filePath, {
                name: "bilibili/search",
                domain: "www.bilibili.com",
                args: {
                  keyword: { required: true },
                  page: {},
                  count: {},
                  order: {},
                },
              }),
            ],
            readyTimeoutMs: 100,
            pollMs: 5,
          },
        ),
        (err: unknown) => {
          assert.ok(err instanceof Error);
          assert.equal(
            err.message,
            'Missing required argument "keyword". Usage: bb-browser site bilibili/search <keyword> [page] [count] [order]',
          );
          assert.equal(err.message.includes("site_run"), false);
          return true;
        },
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("catches uncaught SyntaxError from JSON parsing and returns structured error", async () => {
    const { dir, filePath } = makeAdapterDir(
      `/* @meta\n{"name":"demo/x","domain":"www.bilibili.com","args":{}}\n*/\nasync function() { return JSON.parse("<!DOCTYPE html><html></html>"); }`,
    );
    try {
      const fake = new FakeSiteCdp();
      fake.addPage("ready-tab", "https://www.bilibili.com/", {
        href: "https://www.bilibili.com/",
        ready: "complete",
      });

      const outcome = await executeSiteAdapter(
        fake as unknown as CdpConnection,
        "demo/x",
        {},
        undefined,
        {
          sites: [demoMeta(filePath, { domain: "www.bilibili.com", startPath: undefined })],
          readyTimeoutMs: 100,
          pollMs: 5,
        },
      );
      const res = outcome.result as { error: string; hint: string; action: string };
      assert.match(res.error, /SyntaxError/);
      assert.match(res.hint, /non-JSON/i);
      assert.equal(res.action, "bb-browser open https://www.bilibili.com");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("catches uncaught TypeError from fetch and returns structured network error", async () => {
    const { dir, filePath } = makeAdapterDir(
      `/* @meta\n{"name":"demo/x","domain":"demo.example","args":{}}\n*/\nasync function() { throw new TypeError("Failed to fetch"); }`,
    );
    try {
      const fake = new FakeSiteCdp();
      fake.addPage("ready-tab", "https://demo.example/", {
        href: "https://demo.example/",
        ready: "complete",
      });

      const outcome = await executeSiteAdapter(
        fake as unknown as CdpConnection,
        "demo/x",
        {},
        undefined,
        {
          sites: [demoMeta(filePath, { startPath: undefined })],
          readyTimeoutMs: 100,
          pollMs: 5,
        },
      );
      const res = outcome.result as { error: string; hint: string; action: string };
      assert.match(res.error, /TypeError: Failed to fetch/);
      assert.match(res.hint, /Network request failed/i);
      assert.equal(res.action, "bb-browser open https://demo.example");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("detects Cloudflare Turnstile DOM markers when an adapter throws", async () => {
    const { dir, filePath } = makeAdapterDir(
      `/* @meta\n{"name":"demo/x","domain":"demo.example","args":{}}\n*/\nasync function() { return JSON.parse("<html>Just a moment...</html>"); }`,
    );
    const prevDocument = (globalThis as Record<string, unknown>).document;
    (globalThis as Record<string, unknown>).document = {
      title: "Just a moment...",
      body: { innerText: "Checking if the site connection is secure" },
      querySelector: (sel: string) => (sel === "#cf-chl-widget" ? {} : null),
    };
    try {
      const fake = new FakeSiteCdp();
      fake.addPage("ready-tab", "https://demo.example/", {
        href: "https://demo.example/",
        ready: "complete",
      });

      const outcome = await executeSiteAdapter(
        fake as unknown as CdpConnection,
        "demo/x",
        {},
        undefined,
        {
          sites: [demoMeta(filePath, { startPath: undefined })],
          readyTimeoutMs: 100,
          pollMs: 5,
        },
      );
      const res = outcome.result as { error: string; hint: string; action: string };
      assert.match(res.error, /Anti-bot|verification challenge/i);
      assert.match(res.hint, /Cloudflare|anti-bot/i);
      assert.equal(res.action, "bb-browser open https://demo.example");
    } finally {
      if (prevDocument === undefined) {
        delete (globalThis as Record<string, unknown>).document;
      } else {
        (globalThis as Record<string, unknown>).document = prevDocument;
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not mask empty search results (count: 0) as an error", async () => {
    const { dir, filePath } = makeAdapterDir(
      `/* @meta\n{"name":"demo/x","domain":"demo.example","args":{}}\n*/\nasync function() { return { count: 0, items: [] }; }`,
    );
    try {
      const fake = new FakeSiteCdp();
      fake.addPage("ready-tab", "https://demo.example/", {
        href: "https://demo.example/",
        ready: "complete",
      });

      const outcome = await executeSiteAdapter(
        fake as unknown as CdpConnection,
        "demo/x",
        {},
        undefined,
        {
          sites: [demoMeta(filePath, { startPath: undefined })],
          readyTimeoutMs: 100,
          pollMs: 5,
        },
      );
      assert.deepEqual(outcome.result, { count: 0, items: [] });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

  it("validates arguments against @meta pattern before calling CDP", async () => {
    const { dir, filePath } = makeAdapterDir(
      `/* @meta\n{"name":"instagram/follow","domain":"www.instagram.com","args":{"user_id":{"required":true,"description":"pk","pattern":"^\\\\d+$"},"count":{"required":false,"pattern":"^\\\\d+$"}}}\n*/\nasync function(args) { return { followed: args.user_id }; }`,
    );
    try {
      const parsed = await parseSiteMeta(filePath, "local");
      assert.ok(parsed);
      assert.equal(parsed.args.user_id?.pattern, "^\\d+$");
      assert.equal(parsed.args.count?.pattern, "^\\d+$");

      const fake = new FakeSiteCdp();
      fake.addPage("ig-tab", "https://www.instagram.com/", {
        href: "https://www.instagram.com/",
        ready: "complete",
      });

      // Path traversal payload must be rejected before any CDP interaction
      await assert.rejects(
        executeSiteAdapter(
          fake as unknown as CdpConnection,
          "instagram/follow",
          { user_id: "../../../../test-marker#" },
          undefined,
          { sites: [parsed], readyTimeoutMs: 100, pollMs: 5 },
        ),
        /Invalid argument "user_id" for site adapter "instagram\/follow"/,
      );
      assert.equal(fake.evaluatedScripts.length, 0);
      assert.equal(fake.browserCalls.length, 0);
      assert.equal(fake.attached.length, 0);

      // Invalid optional argument is also rejected before CDP
      await assert.rejects(
        executeSiteAdapter(
          fake as unknown as CdpConnection,
          "instagram/follow",
          { user_id: "22326145", count: "20&extra=1" },
          undefined,
          { sites: [parsed], readyTimeoutMs: 100, pollMs: 5 },
        ),
        /Invalid argument "count" for site adapter "instagram\/follow"/,
      );
      assert.equal(fake.evaluatedScripts.length, 0);

      // Invalid legacy alias for count is also rejected against count's pattern before CDP
      await assert.rejects(
        executeSiteAdapter(
          fake as unknown as CdpConnection,
          "instagram/follow",
          { user_id: "22326145", limit: "20&extra=1" },
          undefined,
          { sites: [parsed], readyTimeoutMs: 100, pollMs: 5 },
        ),
        /Invalid argument "count" for site adapter "instagram\/follow"/,
      );
      assert.equal(fake.evaluatedScripts.length, 0);

      // Valid required argument with omitted optional argument succeeds
      const ok = await executeSiteAdapter(
        fake as unknown as CdpConnection,
        "instagram/follow",
        { user_id: "22326145" },
        undefined,
        { sites: [parsed], readyTimeoutMs: 100, pollMs: 5 },
      );
      assert.deepEqual(ok.result, { followed: "22326145" });
      assert.equal(fake.evaluatedScripts.length, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects non-string arguments and invalid regex patterns before CDP evaluation", async () => {
    const { dir, filePath } = makeAdapterDir(
      `/* @meta\n{"name":"demo/bad-re","domain":"demo.example","args":{"id":{"required":true,"pattern":"[unterminated"}}}\n*/\nasync function(args) { return args; }`,
    );
    try {
      const parsed = await parseSiteMeta(filePath, "local");
      assert.ok(parsed);

      const fake = new FakeSiteCdp();
      await assert.rejects(
        executeSiteAdapter(
          fake as unknown as CdpConnection,
          "demo/bad-re",
          { id: "123" },
          undefined,
          { sites: [parsed], readyTimeoutMs: 100, pollMs: 5 },
        ),
        /Invalid pattern "\[unterminated" for argument "id"/,
      );
      assert.equal(fake.evaluatedScripts.length, 0);

      const numericMeta = demoMeta(filePath, {
        name: "demo/num",
        args: { id: { required: true, pattern: "^\\d+$" } },
      });
      await assert.rejects(
        executeSiteAdapter(
          fake as unknown as CdpConnection,
          "demo/num",
          { id: 123 as unknown as string },
          undefined,
          { sites: [numericMeta], readyTimeoutMs: 100, pollMs: 5 },
        ),
        /Invalid argument "id" for site adapter "demo\/num"/,
      );
      assert.equal(fake.evaluatedScripts.length, 0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("unwraps __pinix_site_result carrier by default and preserves it when rawEnvelope is true", async () => {
    const { dir, filePath } = makeAdapterDir(
      `/* @meta\n{"name":"demo/pinix","domain":"demo.example","args":{}}\n*/\nasync function() { return { __pinix_site_result: { version: "pinix.site-adapter-result.v1", metadata: { completeness: "complete" } }, data: { count: 1, posts: [{ title: "Hello HN" }] } }; }`,
    );
    try {
      const fake = new FakeSiteCdp();
      fake.addPage("t1", "https://demo.example/", { href: "https://demo.example/", ready: "complete" });
      const meta = demoMeta(filePath, { name: "demo/pinix" });

      const unwrapped = await executeSiteAdapter(
        fake as unknown as CdpConnection,
        "demo/pinix",
        {},
        undefined,
        { sites: [meta], readyTimeoutMs: 500, pollMs: 5 },
      );
      assert.deepEqual(unwrapped.result, { count: 1, posts: [{ title: "Hello HN" }] });

      const raw = await executeSiteAdapter(
        fake as unknown as CdpConnection,
        "demo/pinix",
        {},
        undefined,
        { sites: [meta], readyTimeoutMs: 500, pollMs: 5, rawEnvelope: true },
      );
      assert.deepEqual(raw.result, {
        __pinix_site_result: { version: "pinix.site-adapter-result.v1", metadata: { completeness: "complete" } },
        data: { count: 1, posts: [{ title: "Hello HN" }] },
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("accepts legacy keyword/q aliases for required query argument", async () => {
    const { dir, filePath } = makeAdapterDir(
      `/* @meta\n{"name":"demo/search","domain":"demo.example","args":{"query":{"required":true}}}\n*/\nasync function(args) { return { received: args.query || args.keyword || args.q }; }`,
    );
    try {
      const fake = new FakeSiteCdp();
      fake.addPage("t1", "https://demo.example/", { href: "https://demo.example/", ready: "complete" });
      const meta = demoMeta(filePath, {
        name: "demo/search",
        args: { query: { required: true } },
      });

      const res = await executeSiteAdapter(
        fake as unknown as CdpConnection,
        "demo/search",
        { keyword: "legacy-search" },
        undefined,
        { sites: [meta], readyTimeoutMs: 500, pollMs: 5 },
      );
      assert.deepEqual(res.result, { received: "legacy-search" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

describe("waitForSiteReady", () => {
  it("reports the last observed document on timeout", async () => {
    const fake = new FakeSiteCdp();
    fake.addPage("error-tab", "https://demo.example/", {
      href: "chrome-error://chromewebdata/",
      ready: "complete",
    });
    const outcome = await waitForSiteReady(
      fake as unknown as CdpConnection,
      "error-tab",
      "demo.example",
      { timeoutMs: 30, pollMs: 5 },
    );
    assert.equal(outcome.ready, false);
    assert.equal(outcome.href, "chrome-error://chromewebdata/");
  });
});

async function writeSiteFile(rootDir: string, relPath: string, content: string): Promise<string> {
  const fullPath = join(rootDir, ...relPath.split("/"));
  await mkdir(join(fullPath, ".."), { recursive: true });
  await writeFile(fullPath, content, "utf-8");
  return fullPath;
}

describe("SiteCatalogCache invalidation and direct lookup", () => {
  it("invalidates cached catalog on add, edit (including same-length mtime change), and delete in local and community dirs", async () => {
    const root = await mkdtemp(join(tmpdir(), "bb-daemon-cache-"));
    const localDir = join(root, "sites");
    const communityDir = join(root, "bb-sites");
    const cache = new SiteCatalogCache();
    try {
      // Initial community adapter
      const commFile = await writeSiteFile(
        communityDir,
        "hn/top.js",
        `/* @meta\n{"name":"hn/top","description":"v1","domain":"news.ycombinator.com"}\n*/\nasync function() { return 1; }`,
      );

      const first = await cache.getAllSites({ localDir, communityDir });
      assert.equal(first.length, 1);
      assert.equal(first[0].description, "v1");
      assert.equal(first[0].source, "community");

      // Repeated call with no changes returns the exact cached array instance
      const second = await cache.getAllSites({ localDir, communityDir });
      assert.strictEqual(second, first);

      // Edit community file with same byte length and bumped mtimeMs (Windows-safe)
      await writeFile(
        commFile,
        `/* @meta\n{"name":"hn/top","description":"v2","domain":"news.ycombinator.com"}\n*/\nasync function() { return 2; }`,
        "utf-8",
      );
      const future = new Date(Date.now() + 5000);
      await utimes(commFile, future, future);

      const afterEdit = await cache.getAllSites({ localDir, communityDir });
      assert.notStrictEqual(afterEdit, first);
      assert.equal(afterEdit[0].description, "v2");
      assert.equal((await cache.findSite("hn/top", { localDir, communityDir }))?.description, "v2");

      // Add a local override for hn/top and a brand-new local adapter
      const localOverride = await writeSiteFile(
        localDir,
        "hn/top.js",
        `/* @meta\n{"name":"hn/top","description":"local override","domain":"news.ycombinator.com"}\n*/\nasync function() { return 3; }`,
      );
      const localNew = await writeSiteFile(
        localDir,
        "alpha/custom.js",
        `/* @meta\n{"name":"alpha/custom","description":"custom","domain":"alpha.example"}\n*/\nasync function() { return 4; }`,
      );

      const afterAdd = await cache.getAllSites({ localDir, communityDir });
      assert.deepEqual(
        afterAdd.map((s) => s.name),
        ["alpha/custom", "hn/top"],
      );
      assert.equal(afterAdd[1].source, "local");
      assert.equal(afterAdd[1].description, "local override");
      assert.equal((await cache.findSite("hn/top", { localDir, communityDir }))?.source, "local");

      // Delete local override -> falls back to community adapter immediately
      await unlink(localOverride);
      const afterDeleteOverride = await cache.getAllSites({ localDir, communityDir });
      assert.equal(afterDeleteOverride.length, 2);
      const hnAfterDelete = afterDeleteOverride.find((s) => s.name === "hn/top");
      assert.equal(hnAfterDelete?.source, "community");
      assert.equal(hnAfterDelete?.description, "v2");
      assert.equal((await cache.findSite("hn/top", { localDir, communityDir }))?.source, "community");

      // Delete community file and local custom file -> catalog becomes empty
      await unlink(commFile);
      await unlink(localNew);
      const afterDeleteAll = await cache.getAllSites({ localDir, communityDir });
      assert.equal(afterDeleteAll.length, 0);
      assert.equal(await cache.findSite("hn/top", { localDir, communityDir }), null);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("prepends _helper.js asynchronously and returns fuzzy suggestions on missing adapter", async () => {
    const root = await mkdtemp(join(tmpdir(), "bb-daemon-helper-"));
    const prevHome = process.env.BB_BROWSER_HOME;
    process.env.BB_BROWSER_HOME = root;
    resetSiteCatalogCache();
    try {
      const communityDir = join(root, "bb-sites");
      await writeSiteFile(
        communityDir,
        "demo/_helper.js",
        `function helperGreet(name) { return "hello " + name; }`,
      );
      await writeSiteFile(
        communityDir,
        "demo/greet.js",
        `/* @meta\n{"name":"demo/greet","domain":"demo.example","args":{}}\n*/\nasync function(args) { return { msg: helperGreet(args.who || "world") }; }`,
      );

      const fake = new FakeSiteCdp();
      fake.addPage("tab-1", "https://demo.example/", {
        href: "https://demo.example/",
        ready: "complete",
      });

      const direct = await findSite("demo/greet");
      assert.equal(direct?.name, "demo/greet");

      const runResult = await executeSiteAdapter(
        fake as unknown as CdpConnection,
        "demo/greet",
        { who: "async" },
        undefined,
        { readyTimeoutMs: 100, pollMs: 5 },
      );
      assert.deepEqual(runResult.result, { msg: "hello async" });

      await assert.rejects(
        executeSiteAdapter(
          fake as unknown as CdpConnection,
          "demo/gre",
          {},
          undefined,
          { readyTimeoutMs: 100, pollMs: 5 },
        ),
        /Site adapter "demo\/gre" not found\. Did you mean: demo\/greet/,
      );

      const all = await getAllSites();
      assert.ok(all.some((s) => s.name === "demo/greet"));
    } finally {
      if (prevHome === undefined) {
        delete process.env.BB_BROWSER_HOME;
      } else {
        process.env.BB_BROWSER_HOME = prevHome;
      }
      resetSiteCatalogCache();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("keeps monitorEventLoopDelay p99 lag well below 1 ms across 20 consecutive lookups on a 146-adapter catalog", async () => {
    const root = await mkdtemp(join(tmpdir(), "bb-daemon-bench-"));
    const localDir = join(root, "sites");
    const communityDir = join(root, "bb-sites");
    const cache = new SiteCatalogCache();
    try {
      // Populate 146 adapters across 20 platforms to match bb-sites scale
      const writes: Promise<string>[] = [];
      for (let i = 0; i < 146; i++) {
        const platform = `site${String(i % 20).padStart(2, "0")}`;
        const cmd = `cmd${String(i).padStart(3, "0")}`;
        writes.push(
          writeSiteFile(
            communityDir,
            `${platform}/${cmd}.js`,
            `/* @meta\n{"name":"${platform}/${cmd}","description":"Adapter ${i}","domain":"${platform}.example.com","readOnly":true,"args":{}}\n*/\nasync function() { return { id: ${i} }; }`,
          ),
        );
      }
      await Promise.all(writes);

      // Warm up once
      const warmSites = await cache.getAllSites({ localDir, communityDir });
      assert.equal(warmSites.length, 146);

      const histogram = monitorEventLoopDelay({ resolution: 1 });
      histogram.enable();

      const findDurations: number[] = [];
      for (let i = 0; i < 20; i++) {
        const platform = `site${String(i % 20).padStart(2, "0")}`;
        const cmd = `cmd${String(i).padStart(3, "0")}`;
        const t0 = performance.now();
        const found = await cache.findSite(`${platform}/${cmd}`, { localDir, communityDir });
        findDurations.push(performance.now() - t0);
        assert.equal(found?.name, `${platform}/${cmd}`);
      }

      histogram.disable();
      const p99Ms = histogram.percentile(99) / 1e6;
      findDurations.sort((a, b) => a - b);
      const findMedianMs = findDurations[Math.floor(findDurations.length / 2)];

      assert.ok(
        p99Ms < 20,
        `expected low event loop lag, got p99=${p99Ms.toFixed(3)}ms`,
      );
      assert.ok(
        findMedianMs < 2,
        `expected fast direct findSite median (<2ms), got ${findMedianMs.toFixed(3)}ms`,
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("coalesces 10 concurrent getAllSites calls into a single validation pass", async () => {
    const root = await mkdtemp(join(tmpdir(), "bb-daemon-coalesce-"));
    const localDir = join(root, "sites");
    const communityDir = join(root, "bb-sites");
    try {
      await writeSiteFile(
        communityDir,
        "hn/top.js",
        `/* @meta\n{"name":"hn/top","description":"v1","domain":"news.ycombinator.com"}\n*/\nasync function() { return 1; }`,
      );
      await writeSiteFile(
        communityDir,
        "hn/new.js",
        `/* @meta\n{"name":"hn/new","description":"v1","domain":"news.ycombinator.com"}\n*/\nasync function() { return 2; }`,
      );

      let statCalls = 0;
      let readdirCalls = 0;
      const countingStat = ((...args: Parameters<typeof stat>) => {
        statCalls++;
        return stat(...args);
      }) as typeof stat;
      const countingReaddir = ((...args: Parameters<typeof readdir>) => {
        readdirCalls++;
        return readdir(...args);
      }) as typeof readdir;

      const cache = new SiteCatalogCache({
        freshnessTtlMs: 0,
        fsOps: { stat: countingStat, readdir: countingReaddir },
      });

      // Cold scan: 10 concurrent callers should share 1 scan
      const coldResults = await Promise.all(
        Array.from({ length: 10 }, () => cache.getAllSites({ localDir, communityDir })),
      );
      assert.equal(coldResults[0].length, 2);
      for (const r of coldResults) {
        assert.strictEqual(r, coldResults[0]);
      }
      // Only 2 dirs exist under communityDir (communityDir, communityDir/hn) -> 2 readdir calls total, not 20
      assert.equal(readdirCalls, 2, `expected 2 readdir calls for 10 concurrent cold callers, got ${readdirCalls}`);

      // Backdate directory mtimes beyond the 50ms grace window
      const past = new Date(Date.now() - 5000);
      await utimes(join(communityDir, "hn"), past, past);
      await utimes(communityDir, past, past);
      await cache.getAllSites({ localDir, communityDir });

      // Warm validation: 10 concurrent callers should execute exactly 1 validation pass (3 dirs + 2 files = 5 stats)
      statCalls = 0;
      readdirCalls = 0;
      const warmResults = await Promise.all(
        Array.from({ length: 10 }, () => cache.getAllSites({ localDir, communityDir })),
      );
      for (const r of warmResults) {
        assert.strictEqual(r, warmResults[0]);
      }
      assert.equal(readdirCalls, 0, "warm coalesced validation must skip readdir");
      assert.equal(statCalls, 5, `expected 5 stat calls (3 tracked dirs + 2 files) for 10 concurrent warm callers, got ${statCalls}`);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("re-parses only the edited file in a single stat pass without readdir when directory mtimes are unchanged", async () => {
    const root = await mkdtemp(join(tmpdir(), "bb-daemon-single-pass-"));
    const localDir = join(root, "sites");
    const communityDir = join(root, "bb-sites");
    try {
      const fileA = await writeSiteFile(
        communityDir,
        "demo/a.js",
        `/* @meta\n{"name":"demo/a","description":"a-v1","domain":"demo.example"}\n*/\nasync function() { return 1; }`,
      );
      await writeSiteFile(
        communityDir,
        "demo/b.js",
        `/* @meta\n{"name":"demo/b","description":"b-v1","domain":"demo.example"}\n*/\nasync function() { return 2; }`,
      );

      // Age directories outside the 50ms grace window before warming the cache
      const past = new Date(Date.now() - 5000);
      await utimes(join(communityDir, "demo"), past, past);
      await utimes(communityDir, past, past);

      let statCalls = 0;
      let readdirCalls = 0;
      const cache = new SiteCatalogCache({
        freshnessTtlMs: 0,
        fsOps: {
          stat: ((...args: Parameters<typeof stat>) => {
            statCalls++;
            return stat(...args);
          }) as typeof stat,
          readdir: ((...args: Parameters<typeof readdir>) => {
            readdirCalls++;
            return readdir(...args);
          }) as typeof readdir,
        },
      });

      const initial = await cache.getAllSites({ localDir, communityDir });
      assert.equal(initial.find((s) => s.name === "demo/a")?.description, "a-v1");

      // Edit fileA in-place (directory mtimes stay unchanged)
      await writeFile(
        fileA,
        `/* @meta\n{"name":"demo/a","description":"a-v2","domain":"demo.example"}\n*/\nasync function() { return 10; }`,
        "utf-8",
      );
      const future = new Date(Date.now() + 5000);
      await utimes(fileA, future, future);

      statCalls = 0;
      readdirCalls = 0;
      const updated = await cache.getAllSites({ localDir, communityDir });
      assert.equal(updated.find((s) => s.name === "demo/a")?.description, "a-v2");
      assert.equal(updated.find((s) => s.name === "demo/b")?.description, "b-v1");
      assert.equal(readdirCalls, 0, "single-file edit with unchanged dir mtimes must skip readdir");
      // Exactly 1 validation pass: 3 tracked dirs (communityDir, communityDir/demo, localDir) + 2 tracked files = 5 stats
      assert.equal(statCalls, 5, `expected single stat pass of 5 calls, got ${statCalls}`);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("serves warm hits with 0 stat calls within freshnessTtlMs and refreshes after expiry", async () => {
    const root = await mkdtemp(join(tmpdir(), "bb-daemon-ttl-"));
    const localDir = join(root, "sites");
    const communityDir = join(root, "bb-sites");
    try {
      const filePath = await writeSiteFile(
        communityDir,
        "ttl/demo.js",
        `/* @meta\n{"name":"ttl/demo","description":"v1","domain":"ttl.example"}\n*/\nasync function() { return 1; }`,
      );

      let statCalls = 0;
      const cache = new SiteCatalogCache({
        freshnessTtlMs: 120,
        fsOps: {
          stat: ((...args: Parameters<typeof stat>) => {
            statCalls++;
            return stat(...args);
          }) as typeof stat,
        },
      });

      const first = await cache.getAllSites({ localDir, communityDir });
      assert.equal(first[0].description, "v1");

      // Warm hit within TTL: 0 stat calls, same array instance
      statCalls = 0;
      const withinTtl = await cache.getAllSites({ localDir, communityDir });
      assert.strictEqual(withinTtl, first);
      assert.equal(statCalls, 0, "warm hit within freshnessTtlMs must perform 0 stat calls");

      // Edit file on disk and wait for TTL to expire
      await writeFile(
        filePath,
        `/* @meta\n{"name":"ttl/demo","description":"v2","domain":"ttl.example"}\n*/\nasync function() { return 2; }`,
        "utf-8",
      );
      const future = new Date(Date.now() + 5000);
      await utimes(filePath, future, future);

      await new Promise((resolve) => setTimeout(resolve, 160));
      const afterExpiry = await cache.getAllSites({ localDir, communityDir });
      assert.notStrictEqual(afterExpiry, first);
      assert.equal(afterExpiry[0].description, "v2");
      assert.ok(statCalls > 0, "expired TTL must trigger filesystem validation");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("matchSiteSearch (daemon re-export)", () => {
  const meta = demoMeta("/tmp/x.js", {
    name: "bilibili/search",
    description: "Bilibili video search",
    domain: "www.bilibili.com",
    args: {
      keyword: { required: true, description: "search keyword" },
      page: { description: "page number" },
    },
  });

  it("requires every whitespace token to match, independent of order", () => {
    assert.equal(matchSiteSearch(meta, "bilibili search"), true);
    assert.equal(matchSiteSearch(meta, "search bilibili"), true);
    assert.equal(matchSiteSearch(meta, "video keyword"), true);
  });

  it("matches argument keys and descriptions case-insensitively", () => {
    assert.equal(matchSiteSearch(meta, "KEYWORD"), true);
    assert.equal(matchSiteSearch(meta, "PAGE NUMBER"), true);
    assert.equal(matchSiteSearch(meta, "bilibili upload"), false);
  });

  it("returns true for an empty/whitespace query and false when a token is absent", () => {
    assert.equal(matchSiteSearch(meta, ""), true);
    assert.equal(matchSiteSearch(meta, "   "), true);
    assert.equal(matchSiteSearch(meta, "bilibili nonexistent"), false);
  });
});

describe("matchTabOrigin strictDomain & off-domain cleanup", () => {
  it("supports strictDomain exact host matching vs default subdomain matching", () => {
    assert.equal(matchTabOrigin("https://app.example.com/home", "app.example.com", true), true);
    assert.equal(matchTabOrigin("https://sub.app.example.com/home", "app.example.com", true), false);
    assert.equal(matchTabOrigin("https://example.com/home", "app.example.com", true), false);

    assert.equal(matchTabOrigin("https://sub.example.com/home", "example.com", false), true);
    assert.equal(matchTabOrigin("https://sub.example.com/home", "example.com"), true);
    assert.equal(matchTabOrigin("https://evil-example.com/home", "example.com"), false);
  });

  it("closes a newly opened background tab and returns structured error when redirected off-domain", async () => {
    const { dir, filePath } = makeAdapterDir(
      `/* @meta\n{"name":"demo/strict","description":"Strict","domain":"app.example.com","strictDomain":true,"args":{}}\n*/\nasync function() { return { ok: true }; }`,
    );
    try {
      const cdp = new FakeSiteCdp();
      cdp.createdProbeQueue = [
        { href: "https://login.other-sso.example/auth", ready: "complete" },
      ];
      const meta = demoMeta(filePath, {
        name: "demo/strict",
        domain: "app.example.com",
        strictDomain: true,
      });

      const result = await executeSiteAdapter(
        cdp as unknown as CdpConnection,
        "demo/strict",
        {},
        undefined,
        { sites: [meta], readyTimeoutMs: 300, pollMs: 5 },
      );

      const data = result.result as Record<string, unknown>;
      assert.equal(typeof data.error, "string");
      assert.match(String(data.error), /redirected off-domain|login\.other-sso\.example/i);
      assert.equal(typeof data.hint, "string");
      assert.equal(typeof data.action, "string");
      assert.ok(
        cdp.browserCalls.some((c) => c.method === "Target.closeTarget" && c.params.targetId === "created-1"),
        "expected off-domain newly created background tab to be closed",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("closes createdTargetId on non-retryable evaluate throws, retry readiness failure, and structured adapter errors, while preserving pre-existing tabs", async () => {
    const { dir, filePath } = makeAdapterDir(
      `/* @meta\n{"name":"demo/x","domain":"demo.example","readOnly":true,"args":{}}\n*/\nasync function() { return { ok: true }; }`,
    );
    const { dir: errDir, filePath: errFilePath } = makeAdapterDir(
      `/* @meta\n{"name":"demo/err","domain":"demo.example","args":{}}\n*/\nasync function() { return { error: "401 Unauthorized", hint: "Sign in first", action: "bb-browser open https://demo.example" }; }`,
    );
    try {
      // 1. Non-retryable cdp.evaluate throw closes createdTargetId
      const fakeThrow = new FakeSiteCdp();
      fakeThrow.adapterFailures = [new Error("ReferenceError: boom")];
      await assert.rejects(
        executeSiteAdapter(fakeThrow as unknown as CdpConnection, "demo/x", {}, undefined, {
          sites: [demoMeta(filePath, { readOnly: true })],
          readyTimeoutMs: 100,
          pollMs: 5,
        }),
        /ReferenceError: boom/,
      );
      assert.ok(
        fakeThrow.browserCalls.some((c) => c.method === "Target.closeTarget" && c.params.targetId === "created-1"),
        "createdTargetId should be closed on non-retryable evaluate throw",
      );

      // 2. Retry readiness failure closes createdTargetId
      const fakeRetryFail = new FakeSiteCdp();
      fakeRetryFail.createdProbeQueue = [
        { href: "https://demo.example/search", ready: "complete" },
        ...Array.from({ length: 20 }, () => ({ href: "https://demo.example/search", ready: "loading" })),
      ];
      fakeRetryFail.adapterFailures = [new Error("Execution context was destroyed.")];
      await assert.rejects(
        executeSiteAdapter(fakeRetryFail as unknown as CdpConnection, "demo/x", {}, undefined, {
          sites: [demoMeta(filePath, { readOnly: true })],
          readyTimeoutMs: 25,
          pollMs: 5,
        }),
        /Execution context was destroyed/,
      );
      assert.ok(
        fakeRetryFail.browserCalls.some((c) => c.method === "Target.closeTarget" && c.params.targetId === "created-1"),
        "createdTargetId should be closed when retry readiness fails",
      );

      // 3. Structured adapter { error } closes createdTargetId and is NOT wrapped in content boundaries
      const nonce = generateContentBoundaryNonce();
      const fakeErr = new FakeSiteCdp();
      const errRes = await executeSiteAdapter(fakeErr as unknown as CdpConnection, "demo/err", {}, undefined, {
        sites: [demoMeta(errFilePath, { name: "demo/err" })],
        contentBoundaryNonce: nonce,
        readyTimeoutMs: 100,
        pollMs: 5,
      });
      assert.equal(errRes.tab, undefined);
      assert.deepEqual(errRes.adapterError, {
        message: "401 Unauthorized",
        hint: "Sign in first",
        action: "bb-browser open https://demo.example",
      });
      assert.equal(typeof errRes.result, "object");
      assert.ok(
        fakeErr.browserCalls.some((c) => c.method === "Target.closeTarget" && c.params.targetId === "created-1"),
        "createdTargetId should be closed on structured adapter error",
      );

      // 4. Pre-existing user tab is NEVER closed on evaluate error or structured adapter error
      const fakeExisting = new FakeSiteCdp();
      fakeExisting.addPage("user-tab", "https://demo.example/items", {
        href: "https://demo.example/items",
        ready: "complete",
      });
      const existingErrRes = await executeSiteAdapter(
        fakeExisting as unknown as CdpConnection,
        "demo/err",
        {},
        undefined,
        {
          sites: [demoMeta(errFilePath, { name: "demo/err" })],
          contentBoundaryNonce: nonce,
          readyTimeoutMs: 100,
          pollMs: 5,
        },
      );
      assert.ok(existingErrRes.adapterError);
      assert.equal(
        fakeExisting.browserCalls.filter((c) => c.method === "Target.closeTarget").length,
        0,
        "pre-existing user tab must never be closed",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(errDir, { recursive: true, force: true });
    }
  });

  it("promotes structured adapter errors and off-domain redirects to Response.error in dispatchRequest(site_run) even with --content-boundaries", async () => {
    const fakeHome = mkdtempSync(join(tmpdir(), "bb-site-err-promote-"));
    const localSitesDir = join(fakeHome, "sites", "demo");
    const prevHome = process.env.BB_BROWSER_HOME;
    try {
      await mkdir(localSitesDir, { recursive: true });
      await writeFile(
        join(localSitesDir, "fail.js"),
        `/* @meta\n{"name":"demo/fail","domain":"demo.example","args":{}}\n*/\nasync function() { return { __pinix_site_result: { version: 1 }, data: { error: "Not logged in", hint: "Log in to demo.example", action: "bb-browser open https://demo.example" } }; }\n`,
        "utf-8",
      );
      process.env.BB_BROWSER_HOME = fakeHome;
      resetSiteCatalogCache();

      const nonce = generateContentBoundaryNonce();

      // 1. Adapter error promoted to Response.error with message, hint, action
      const fake = new FakeSiteCdp();
      const resp = await dispatchRequest(
        fake as unknown as CdpConnection,
        { method: "site_run", siteName: "demo/fail" } satisfies Request,
        { source: "cli", contentBoundaryNonce: nonce },
      );
      assert.equal(resp.result, undefined);
      assert.deepEqual(resp.error, {
        message: "Not logged in",
        hint: "Log in to demo.example",
        action: "bb-browser open https://demo.example",
      });

      // 2. Off-domain redirect promoted to Response.error with message, hint, action
      const fakeRedirect = new FakeSiteCdp();
      fakeRedirect.createdProbeQueue = [
        { href: "https://sso.external.example/login", ready: "complete" },
      ];
      const redirectResp = await dispatchRequest(
        fakeRedirect as unknown as CdpConnection,
        { method: "site_run", siteName: "demo/fail" } satisfies Request,
        { source: "cli", contentBoundaryNonce: nonce },
      );
      assert.equal(redirectResp.result, undefined);
      assert.ok(redirectResp.error);
      assert.match(redirectResp.error.message, /Login required.*redirected off-domain/i);
      assert.equal(typeof redirectResp.error.hint, "string");
      assert.equal(redirectResp.error.action, "bb-browser open https://demo.example");
    } finally {
      if (prevHome === undefined) delete process.env.BB_BROWSER_HOME;
      else process.env.BB_BROWSER_HOME = prevHome;
      resetSiteCatalogCache();
      rmSync(fakeHome, { recursive: true, force: true });
    }
  });
});
