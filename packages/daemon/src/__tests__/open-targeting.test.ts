import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { Request } from "@bb-browser/shared";
import { dispatchRequest } from "../command-dispatch.js";
import type { CdpConnection, CdpTargetInfo } from "../cdp-connection.js";
import { TabStateManager } from "../tab-state.js";

class FakeCdp {
  readonly tabManager = new TabStateManager();
  readonly existingTargetId = "D9E4E599BD8F29EA64E59C80EEB70234";
  readonly createdTargetId = "A1E4E599BD8F29EA64E59C80EEB75678";
  readonly target: CdpTargetInfo = {
    id: this.existingTargetId,
    type: "page",
    title: "Existing",
    url: "https://old.example",
  };
  readonly createdTarget: CdpTargetInfo = {
    id: this.createdTargetId,
    type: "page",
    title: "Created",
    url: "https://new.example",
  };
  currentTargetId: string | undefined = this.target.id;
  targets: CdpTargetInfo[] = [this.target];
  ensureCalls: Array<string | number | undefined> = [];
  attachCalls: string[] = [];
  getTargetsCalls = 0;
  pageCommands: Array<{ targetId: string; method: string; params: Record<string, unknown> }> = [];
  browserCommands: Array<{ method: string; params: Record<string, unknown> }> = [];
  /** Ordered cross-method log, so tests can assert create → attach → navigate. */
  timeline: string[] = [];
  evaluateCalls: Array<{ targetId: string; expression: string }> = [];

  constructor() {
    this.tabManager.addTab(this.target.id);
  }

  async getTargets(): Promise<CdpTargetInfo[]> {
    this.getTargetsCalls += 1;
    this.timeline.push("getTargets");
    return [...this.targets];
  }

  async attachAndEnable(targetId: string): Promise<string> {
    this.attachCalls.push(targetId);
    this.timeline.push(`attach:${targetId}`);
    this.tabManager.addTab(targetId);
    return `session-${targetId}`;
  }

  async ensurePageTarget(tabRef?: string | number): Promise<CdpTargetInfo> {
    this.ensureCalls.push(tabRef);
    this.timeline.push(`ensure:${String(tabRef)}`);
    let target: CdpTargetInfo | undefined;

    if (typeof tabRef === "string") {
      const resolvedTargetId = this.tabManager.resolveShortId(tabRef);
      target = this.targets.find((t) => t.id === resolvedTargetId);
      target ??= this.targets.find((t) => t.id === tabRef);
      if (!target) {
        const index = Number(tabRef);
        if (!Number.isNaN(index)) target = this.targets[index];
      }
    } else if (typeof tabRef === "number") {
      target = this.targets[tabRef];
    } else if (this.currentTargetId) {
      target = this.targets.find((t) => t.id === this.currentTargetId);
    }

    target ??= this.targets[0];
    this.currentTargetId = target.id;
    this.tabManager.addTab(target.id);
    return target;
  }

  async pageCommand<T = unknown>(
    targetId: string,
    method: string,
    params: Record<string, unknown> = {},
  ): Promise<T> {
    this.pageCommands.push({ targetId, method, params });
    this.timeline.push(`page:${method}:${targetId}`);
    return {} as T;
  }

  async browserCommand<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    this.browserCommands.push({ method, params });
    this.timeline.push(`browser:${method}`);
    if (method === "Target.createTarget") {
      this.targets.push(this.createdTarget);
      return { targetId: this.createdTarget.id } as T;
    }
    return {} as T;
  }

  async evaluate<T = unknown>(targetId: string, expression: string): Promise<T> {
    this.evaluateCalls.push({ targetId, expression });
    const target = this.targets.find((t) => t.id === targetId);
    if (expression === "document.title") {
      return target?.title as T;
    }
    return undefined as T;
  }

  async evaluateJsonSafe<T = unknown>(targetId: string, expression: string): Promise<T> {
    return this.evaluate(targetId, expression);
  }
}

function fakeConnection(): CdpConnection {
  return new FakeCdp() as unknown as CdpConnection;
}

describe("dispatchRequest open tab targeting", () => {
  it("navigates the current tab when tabId is current", async () => {
    const cdp = fakeConnection();

    const response = await dispatchRequest(cdp, {
      method: "open",
      url: "https://example.com",
      tabId: "current",
    } satisfies Request);

    assert.equal(response.error, undefined);
    assert.equal(response.result?.tabId, (cdp as unknown as FakeCdp).existingTargetId);

    const fake = cdp as unknown as FakeCdp;
    assert.deepEqual(fake.ensureCalls, [undefined]);
    assert.equal(fake.browserCommands.length, 0);
    assert.deepEqual(fake.pageCommands, [
      {
        targetId: fake.existingTargetId,
        method: "Page.navigate",
        params: { url: "https://example.com" },
      },
    ]);
  });

  it("passes short and full string tab ids through daemon target resolution", async () => {
    for (const tabId of ["0234", "D9E4E599BD8F29EA64E59C80EEB70234"]) {
      const cdp = fakeConnection();

      const response = await dispatchRequest(cdp, {
        method: "open",
        url: "https://example.com",
        tabId,
      } satisfies Request);

      assert.equal(response.error, undefined);
      assert.deepEqual((cdp as unknown as FakeCdp).ensureCalls, [tabId]);
    }
  });

  it("returns ids that target the opened tab in follow-up commands", async () => {
    const cdp = fakeConnection();

    const openResponse = await dispatchRequest(cdp, {
      method: "open",
      url: "https://new.example",
    } satisfies Request);

    assert.equal(openResponse.error, undefined);
    assert.equal(openResponse.result?.tabId, (cdp as unknown as FakeCdp).createdTargetId);
    assert.equal(openResponse.result?.tab, "5678");

    const fake = cdp as unknown as FakeCdp;
    assert.deepEqual(fake.browserCommands, [
      {
        method: "Target.createTarget",
        params: { url: "about:blank", background: true },
      },
    ]);
    // #150 + target-free routing: open without tabId must bypass ensurePageTarget,
    // call attachAndEnable on the newly created target before Page.navigate, and
    // update currentTargetId to the created target.
    assert.deepEqual(fake.ensureCalls, []);
    assert.deepEqual(fake.attachCalls, [fake.createdTargetId]);
    assert.equal(fake.currentTargetId, fake.createdTargetId);
    assert.deepEqual(fake.pageCommands, [
      {
        targetId: fake.createdTargetId,
        method: "Page.navigate",
        params: { url: "https://new.example" },
      },
    ]);
    const createAt = fake.timeline.indexOf("browser:Target.createTarget");
    const attachAt = fake.timeline.indexOf(`attach:${fake.createdTargetId}`);
    const navigateAt = fake.timeline.indexOf(`page:Page.navigate:${fake.createdTargetId}`);
    assert.ok(createAt >= 0, "createTarget must be sent");
    assert.ok(attachAt > createAt, "the created tab must be attached after createTarget");
    assert.ok(
      navigateAt > attachAt,
      "Page.navigate must be sent only after attachAndEnable attached the created tab",
    );

    const byShortId = await dispatchRequest(cdp, {
      method: "eval",
      script: "document.title",
      tabId: openResponse.result?.tab,
    } satisfies Request);

    assert.equal(byShortId.error, undefined);
    assert.equal(byShortId.result?.result, "Created");

    const byFullId = await dispatchRequest(cdp, {
      method: "eval",
      script: "document.title",
      tabId: openResponse.result?.tabId,
    } satisfies Request);

    assert.equal(byFullId.error, undefined);
    assert.equal(byFullId.result?.result, "Created");
    assert.deepEqual(
      fake.evaluateCalls
        .filter((call) => call.expression === "document.title")
        .map((call) => call.targetId),
      [fake.createdTargetId, fake.createdTargetId],
    );
  });

  it("routes tab_list before ensurePageTarget and handles zero open page targets", async () => {
    const cdp = fakeConnection();
    const fake = cdp as unknown as FakeCdp;

    const listRes = await dispatchRequest(cdp, { method: "tab_list" } satisfies Request);
    assert.equal(listRes.error, undefined);
    assert.deepEqual(fake.ensureCalls, []);
    assert.equal(fake.getTargetsCalls, 1);
    assert.equal(listRes.result?.tabs?.length, 1);
    assert.equal(listRes.result?.activeIndex, 0);

    fake.targets = [];
    fake.currentTargetId = undefined;
    const emptyRes = await dispatchRequest(cdp, { method: "tab_list" } satisfies Request);
    assert.equal(emptyRes.error, undefined);
    assert.deepEqual(fake.ensureCalls, []);
    assert.equal(fake.getTargetsCalls, 2);
    assert.deepEqual(emptyRes.result?.tabs, []);
    assert.equal(emptyRes.result?.activeIndex, -1);
  });

  it("routes open without tabId before ensurePageTarget even with zero existing tabs", async () => {
    const cdp = fakeConnection();
    const fake = cdp as unknown as FakeCdp;
    fake.targets = [];
    fake.currentTargetId = undefined;

    const res = await dispatchRequest(cdp, {
      method: "open",
      url: "https://new.example",
    } satisfies Request);

    assert.equal(res.error, undefined);
    assert.deepEqual(fake.ensureCalls, []);
    assert.deepEqual(fake.attachCalls, [fake.createdTargetId]);
    assert.equal(fake.currentTargetId, fake.createdTargetId);
    assert.equal(res.result?.tabId, fake.createdTargetId);
  });

  it("routes site_list, site_info, site_search, and site_run before ensurePageTarget", async () => {
    const cdp = fakeConnection();
    const fake = cdp as unknown as FakeCdp;

    const listRes = await dispatchRequest(cdp, { method: "site_list" } satisfies Request);
    assert.equal(listRes.error, undefined);

    const searchRes = await dispatchRequest(cdp, {
      method: "site_search",
      query: "nonexistent-adapter-query",
    } satisfies Request);
    assert.equal(searchRes.error, undefined);

    const infoRes = await dispatchRequest(cdp, {
      method: "site_info",
      siteName: "nonexistent-adapter-name",
    } satisfies Request);
    assert.match(infoRes.error?.message ?? "", /not found/);

    const runRes = await dispatchRequest(cdp, {
      method: "site_run",
      siteName: "nonexistent-adapter-name",
    } satisfies Request);
    assert.ok(runRes.error);

    assert.deepEqual(fake.ensureCalls, []);
    assert.equal(fake.getTargetsCalls, 0);
  });

  it("opens a blank about:blank tab without Page.navigate when url and tabId are omitted", async () => {
    const cdp = fakeConnection();
    const fake = cdp as unknown as FakeCdp;
    fake.targets = [];
    fake.currentTargetId = undefined;

    const res = await dispatchRequest(cdp, {
      method: "open",
    } satisfies Request);

    assert.equal(res.error, undefined);
    assert.equal(res.result?.url, "about:blank");
    assert.equal(res.result?.tabId, fake.createdTargetId);
    assert.equal(res.result?.tab, "5678");
    assert.deepEqual(fake.browserCommands, [
      {
        method: "Target.createTarget",
        params: { url: "about:blank", background: true },
      },
    ]);
    assert.deepEqual(fake.attachCalls, [fake.createdTargetId]);
    assert.deepEqual(fake.pageCommands, []);
    assert.equal(fake.currentTargetId, fake.createdTargetId);
  });

  it("still rejects open without url when tabId is explicitly provided", async () => {
    const cdp = fakeConnection();

    const res = await dispatchRequest(cdp, {
      method: "open",
      tabId: "current",
    } satisfies Request);

    assert.match(res.error?.message ?? "", /Missing url parameter/);
  });
});
