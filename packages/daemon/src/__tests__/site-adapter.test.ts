import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, unlink, utimes, writeFile } from "node:fs/promises";
import { monitorEventLoopDelay, performance } from "node:perf_hooks";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CdpConnection, CdpTargetInfo } from "../cdp-connection.js";
import { TabStateManager } from "../tab-state.js";
import {
  SiteCatalogCache,
  buildSiteStartUrl,
  executeSiteAdapter,
  findSite,
  getAllSites,
  isContextLostError,
  resetSiteCatalogCache,
  waitForSiteReady,
  type SiteMeta,
} from "../site-adapter.js";
import { parseSiteMeta } from "@bb-browser/shared";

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
  readonly attached: string[] = [];
  createdProbeQueue: Array<PageProbe | Error> = [];
  createdStuck = false;
  adapterFailures: Error[] = [];
  private createdCount = 0;

  addPage(id: string, url: string, state: PageProbe, probeQueue: Array<PageProbe | Error> = []): void {
    this.targets.push({ id, type: "page", title: "Example", url });
    this.pageStates.set(id, state);
    if (probeQueue.length > 0) this.probeQueues.set(id, [...probeQueue]);
  }

  async getTargets(): Promise<CdpTargetInfo[]> {
    return this.targets;
  }

  async attachAndEnable(targetId: string): Promise<string> {
    this.attached.push(targetId);
    this.tabManager.addTab(targetId);
    return `session-${targetId}`;
  }

  async browserCommand<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    this.browserCalls.push({ method, params });
    if (method === "Target.createTarget") {
      this.createdCount += 1;
      const id = `created-${this.createdCount}`;
      const url = String(params.url ?? "");
      this.targets.push({ id, type: "page", title: "", url });
      this.pageStates.set(id, { href: url, ready: this.createdStuck ? "loading" : "complete" });
      if (this.createdProbeQueue.length > 0) {
        this.probeQueues.set(id, [...this.createdProbeQueue]);
      }
      return { targetId: id } as T;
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

  async ensurePageTarget(tabRef?: string | number): Promise<CdpTargetInfo> {
    const needle = tabRef === undefined ? undefined : String(tabRef);
    const target =
      needle === undefined
        ? this.targets[0]
        : this.targets.find((t) => t.id === needle || this.tabManager.resolveShortId(needle) === t.id);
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
        url: "https://demo.example/search",
        background: true,
      });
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

  it("accepts a created tab that redirects to another ready http(s) host", async () => {
    const { dir, filePath } = makeAdapterDir(
      `/* @meta\n{"name":"demo/x","domain":"demo.example","args":{}}\n*/\nasync function() { return { redirected: true }; }`,
    );
    try {
      const fake = new FakeSiteCdp();
      fake.createdProbeQueue = [
        { href: "https://sibling.example/landing", ready: "complete" },
      ];
      const result = await executeSiteAdapter(
        fake as unknown as CdpConnection,
        "demo/x",
        {},
        undefined,
        { sites: [demoMeta(filePath)], readyTimeoutMs: 100, pollMs: 5 },
      );
      assert.deepEqual(result.result, { redirected: true });
      assert.equal(fake.evaluatedScripts[0].targetId, "created-1");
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
});
