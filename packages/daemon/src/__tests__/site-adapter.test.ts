import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { readFile, readdir, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CdpConnection, CdpTargetInfo } from "../cdp-connection.js";
import { TabStateManager } from "../tab-state.js";
import {
  buildSiteStartUrl,
  executeSiteAdapter,
  getAllSites,
  invalidateSiteCache,
  isContextLostError,
  waitForSiteReady,
  type SiteFsOps,
  type SiteMeta,
} from "../site-adapter.js";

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

  it("loads _helper.js asynchronously when present alongside the adapter", async () => {
    const { dir, filePath } = makeAdapterDir(
      `/* @meta\n{"name":"demo/with-helper","domain":"demo.example","args":{}}\n*/\nasync function() { return { greeting: helperGreet("world") }; }`,
    );
    writeFileSync(
      join(dir, "_helper.js"),
      `function helperGreet(name) { return "hello " + name; }`,
      "utf-8",
    );
    try {
      const fake = new FakeSiteCdp();
      fake.addPage("ready-tab", "https://demo.example/page", {
        href: "https://demo.example/page",
        ready: "complete",
      });

      const result = await executeSiteAdapter(
        fake as unknown as CdpConnection,
        "demo/with-helper",
        {},
        undefined,
        {
          sites: [demoMeta(filePath, { name: "demo/with-helper", startPath: undefined })],
          readyTimeoutMs: 100,
          pollMs: 5,
        },
      );

      assert.deepEqual(result.result, { greeting: "hello world" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("getAllSites cache and async discovery", () => {
  function createCountingFs(): {
    fsOps: SiteFsOps;
    counts: { readFile: number; readdir: number; stat: number };
    readFiles: string[];
    readDirs: string[];
    resetCounts: () => void;
  } {
    const counts = { readFile: 0, readdir: 0, stat: 0 };
    const readFiles: string[] = [];
    const readDirs: string[] = [];
    const fsOps: SiteFsOps = {
      readFile: async (filePath, encoding) => {
        counts.readFile += 1;
        readFiles.push(filePath);
        return readFile(filePath, encoding);
      },
      readdir: async (dirPath, options) => {
        counts.readdir += 1;
        readDirs.push(dirPath);
        return readdir(dirPath, options);
      },
      stat: async (targetPath) => {
        counts.stat += 1;
        return stat(targetPath);
      },
    };
    return {
      fsOps,
      counts,
      readFiles,
      readDirs,
      resetCounts: () => {
        counts.readFile = 0;
        counts.readdir = 0;
        counts.stat = 0;
        readFiles.length = 0;
        readDirs.length = 0;
      },
    };
  }

  function writeAdapter(
    rootDir: string,
    relPath: string,
    content: string,
    mtimeSec?: number,
  ): string {
    const fullPath = join(rootDir, relPath);
    mkdirSync(join(fullPath, ".."), { recursive: true });
    writeFileSync(fullPath, content, "utf-8");
    if (mtimeSec !== undefined) {
      utimesSync(fullPath, mtimeSec, mtimeSec);
    }
    return fullPath;
  }

  it("serves metadata from cache on unchanged directories without re-reading files", async () => {
    invalidateSiteCache();
    const root = mkdtempSync(join(tmpdir(), "bb-site-cache-hit-"));
    const communityDir = join(root, "bb-sites");
    const localDir = join(root, "sites");
    try {
      writeAdapter(
        communityDir,
        "alpha/search.js",
        `/* @meta\n{"name":"alpha/search","description":"Search Alpha","domain":"alpha.example","args":{}}\n*/\nasync function() {}`,
      );
      writeAdapter(
        localDir,
        "beta/info.js",
        `/* @meta\n{"name":"beta/info","description":"Info Beta","domain":"beta.example","args":{}}\n*/\nasync function() {}`,
      );

      const spy = createCountingFs();
      const first = await getAllSites({ communityDir, localDir, fs: spy.fsOps });
      assert.deepEqual(first.map((s) => s.name), ["alpha/search", "beta/info"]);
      assert.equal(spy.counts.readFile, 2);
      assert.ok(spy.counts.readdir >= 4);

      spy.resetCounts();
      const second = await getAllSites({ communityDir, localDir, fs: spy.fsOps });
      assert.deepEqual(second, first);
      assert.equal(spy.counts.readFile, 0, "should not re-read unchanged adapter files");
      assert.equal(spy.counts.readdir, 0, "should not re-list unchanged directories");
    } finally {
      invalidateSiteCache();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("refreshes only edited files when mtimeMs changes and picks up added or removed files", async () => {
    invalidateSiteCache();
    const root = mkdtempSync(join(tmpdir(), "bb-site-cache-edit-"));
    const communityDir = join(root, "bb-sites");
    const localDir = join(root, "sites");
    try {
      const unchangedPath = writeAdapter(
        localDir,
        "demo/keep.js",
        `/* @meta\n{"name":"demo/keep","description":"Keep v1","domain":"keep.example","args":{}}\n*/\nasync function() {}`,
        1_700_000_000,
      );
      const editedPath = writeAdapter(
        localDir,
        "demo/edit.js",
        `/* @meta\n{"name":"demo/edit","description":"Edit v1","domain":"edit.example","args":{}}\n*/\nasync function() {}`,
        1_700_000_000,
      );

      const spy = createCountingFs();
      const first = await getAllSites({ communityDir, localDir, fs: spy.fsOps });
      assert.equal(first.find((s) => s.name === "demo/edit")?.description, "Edit v1");

      // Edit only demo/edit.js and bump its mtime
      writeFileSync(
        editedPath,
        `/* @meta\n{"name":"demo/edit","description":"Edit v2","domain":"edit.example","args":{}}\n*/\nasync function() {}`,
        "utf-8",
      );
      utimesSync(editedPath, 1_700_000_010, 1_700_000_010);

      spy.resetCounts();
      const second = await getAllSites({ communityDir, localDir, fs: spy.fsOps });
      assert.equal(second.find((s) => s.name === "demo/edit")?.description, "Edit v2");
      assert.equal(second.find((s) => s.name === "demo/keep")?.description, "Keep v1");
      assert.deepEqual(spy.readFiles, [editedPath], "should re-read only the edited file");
      assert.ok(!spy.readFiles.includes(unchangedPath));

      // Add a new adapter file and bump the directory mtime explicitly
      const addedPath = writeAdapter(
        localDir,
        "demo/added.js",
        `/* @meta\n{"name":"demo/added","description":"Added","domain":"added.example","args":{}}\n*/\nasync function() {}`,
        1_700_000_020,
      );
      utimesSync(join(localDir, "demo"), 1_700_000_020, 1_700_000_020);

      spy.resetCounts();
      const third = await getAllSites({ communityDir, localDir, fs: spy.fsOps });
      assert.deepEqual(third.map((s) => s.name), ["demo/added", "demo/edit", "demo/keep"]);
      assert.deepEqual(spy.readFiles, [addedPath], "should read only the newly added file");

      // Remove the added adapter and bump the directory mtime
      rmSync(addedPath);
      utimesSync(join(localDir, "demo"), 1_700_000_030, 1_700_000_030);

      spy.resetCounts();
      const fourth = await getAllSites({ communityDir, localDir, fs: spy.fsOps });
      assert.deepEqual(fourth.map((s) => s.name), ["demo/edit", "demo/keep"]);
      assert.equal(spy.counts.readFile, 0, "removing a file should not re-read unchanged files");
    } finally {
      invalidateSiteCache();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("preserves local-over-community override precedence", async () => {
    invalidateSiteCache();
    const root = mkdtempSync(join(tmpdir(), "bb-site-precedence-"));
    const communityDir = join(root, "bb-sites");
    const localDir = join(root, "sites");
    try {
      const communityFile = writeAdapter(
        communityDir,
        "news/top.js",
        `/* @meta\n{"name":"news/top","description":"Community version","domain":"news.example","args":{}}\n*/\nasync function() {}`,
      );
      const localFile = writeAdapter(
        localDir,
        "news/top.js",
        `/* @meta\n{"name":"news/top","description":"Local override","domain":"news.example","args":{}}\n*/\nasync function() {}`,
      );

      const sites = await getAllSites({ communityDir, localDir });
      assert.equal(sites.length, 1);
      assert.equal(sites[0].source, "local");
      assert.equal(sites[0].description, "Local override");
      assert.equal(sites[0].filePath, localFile);

      // Removing the local override falls back to the community adapter
      rmSync(localFile);
      utimesSync(join(localDir, "news"), 1_700_000_050, 1_700_000_050);
      const afterRemove = await getAllSites({ communityDir, localDir });
      assert.equal(afterRemove.length, 1);
      assert.equal(afterRemove[0].source, "community");
      assert.equal(afterRemove[0].description, "Community version");
      assert.equal(afterRemove[0].filePath, communityFile);
    } finally {
      invalidateSiteCache();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("forces a fresh disk scan after explicit invalidateSiteCache()", async () => {
    invalidateSiteCache();
    const root = mkdtempSync(join(tmpdir(), "bb-site-invalidate-"));
    const communityDir = join(root, "bb-sites");
    const localDir = join(root, "sites");
    try {
      writeAdapter(
        communityDir,
        "svc/list.js",
        `/* @meta\n{"name":"svc/list","description":"List","domain":"svc.example","args":{}}\n*/\nasync function() {}`,
      );

      const spy = createCountingFs();
      await getAllSites({ communityDir, localDir, fs: spy.fsOps });
      assert.equal(spy.counts.readFile, 1);

      spy.resetCounts();
      await getAllSites({ communityDir, localDir, fs: spy.fsOps });
      assert.equal(spy.counts.readFile, 0);
      assert.equal(spy.counts.readdir, 0);

      invalidateSiteCache();

      spy.resetCounts();
      const refreshed = await getAllSites({ communityDir, localDir, fs: spy.fsOps });
      assert.equal(refreshed.length, 1);
      assert.equal(spy.counts.readFile, 1, "invalidateSiteCache() must force re-reading files");
      assert.ok(spy.counts.readdir >= 2, "invalidateSiteCache() must force re-listing directories");
    } finally {
      invalidateSiteCache();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("deduplicates concurrent cache refreshes into a single in-flight scan", async () => {
    invalidateSiteCache();
    const root = mkdtempSync(join(tmpdir(), "bb-site-dedup-"));
    const communityDir = join(root, "bb-sites");
    const localDir = join(root, "sites");
    try {
      writeAdapter(
        communityDir,
        "dup/one.js",
        `/* @meta\n{"name":"dup/one","description":"One","domain":"dup.example","args":{}}\n*/\nasync function() {}`,
      );

      let releaseRead!: () => void;
      const readGate = new Promise<void>((resolve) => {
        releaseRead = resolve;
      });
      let readFileCalls = 0;

      const fsOps: Partial<SiteFsOps> = {
        readFile: async (filePath, encoding) => {
          readFileCalls += 1;
          await readGate;
          return readFile(filePath, encoding);
        },
      };

      const p1 = getAllSites({ communityDir, localDir, fs: fsOps });
      const p2 = getAllSites({ communityDir, localDir, fs: fsOps });
      const p3 = getAllSites({ communityDir, localDir, fs: fsOps });

      // Yield to let the first scan reach readFile
      await new Promise((resolve) => setTimeout(resolve, 20));
      assert.equal(readFileCalls, 1, "concurrent callers must share one in-flight scan");

      releaseRead();
      const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
      assert.equal(readFileCalls, 1);
      assert.deepEqual(r1.map((s) => s.name), ["dup/one"]);
      assert.deepEqual(r2, r1);
      assert.deepEqual(r3, r1);
      assert.notEqual(r1, r2, "callers should receive independent arrays");
    } finally {
      invalidateSiteCache();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("handles missing directories, unreadable files, and malformed @meta gracefully", async () => {
    invalidateSiteCache();
    const root = mkdtempSync(join(tmpdir(), "bb-site-edge-"));
    const missingCommunity = join(root, "does-not-exist-community");
    const missingLocal = join(root, "does-not-exist-local");
    try {
      const empty = await getAllSites({ communityDir: missingCommunity, localDir: missingLocal });
      assert.deepEqual(empty, []);

      const localDir = join(root, "sites");
      const brokenFile = writeAdapter(
        localDir,
        "bad/unreadable.js",
        `/* @meta\n{"name":"bad/unreadable"}\n*/`,
      );
      writeAdapter(
        localDir,
        "legacy/fallback.js",
        `/* @meta\n{not valid json\n*/\n// @name legacy/custom\n// @description Legacy desc\n// @domain legacy.example\n// @args q, limit\nasync function() {}`,
      );

      const sites = await getAllSites({
        communityDir: missingCommunity,
        localDir,
        fs: {
          readFile: async (filePath, encoding) => {
            if (filePath === brokenFile) {
              throw Object.assign(new Error("EACCES"), { code: "EACCES" });
            }
            return readFile(filePath, encoding);
          },
        },
      });

      assert.equal(sites.length, 1);
      assert.equal(sites[0].name, "legacy/custom");
      assert.equal(sites[0].description, "Legacy desc");
      assert.equal(sites[0].domain, "legacy.example");
      assert.deepEqual(sites[0].args, { q: { required: true }, limit: { required: true } });
    } finally {
      invalidateSiteCache();
      rmSync(root, { recursive: true, force: true });
    }
  });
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
