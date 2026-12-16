import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CdpConnection, CdpTargetInfo } from "../cdp-connection.js";
import { TabStateManager } from "../tab-state.js";
import {
  buildSiteStartUrl,
  executeSiteAdapter,
  isContextLostError,
  waitForSiteReady,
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
      this.pageStates.set(id, { href: url, ready: "complete" });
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

  it("retries Runtime.evaluate once the navigation settles", async () => {
    const { dir, filePath } = makeAdapterDir(
      `/* @meta\n{"name":"demo/x","domain":"demo.example","args":{}}\n*/\nasync function() { return { recovered: true }; }`,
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
        { sites: [demoMeta(filePath, { startPath: undefined })], readyTimeoutMs: 100, pollMs: 5 },
      );

      assert.deepEqual(result.result, { recovered: true });
      assert.equal(fake.evaluatedScripts.length, 2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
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
