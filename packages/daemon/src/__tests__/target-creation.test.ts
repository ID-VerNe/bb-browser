import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { CdpConnection } from "../cdp-connection.js";
import { createAttachedBlankTarget } from "../target-creation.js";

function createFakeCdp(options: {
  failAttach?: Error;
  failNavigate?: Error;
  failClose?: Error;
} = {}) {
  const calls: string[] = [];
  const assignedSessions: Array<{ targetId: string; session: string }> = [];
  const sessionCurrentTargets: Array<{ session: string; targetId: string }> = [];

  const cdp = {
    currentTargetId: "existing-target" as string | null,
    tabManager: {
      assignTargetToSession(targetId: string, session: string) {
        calls.push(`assignTargetToSession:${targetId}:${session}`);
        assignedSessions.push({ targetId, session });
      },
      setSessionCurrentTarget(session: string, targetId: string) {
        calls.push(`setSessionCurrentTarget:${session}:${targetId}`);
        sessionCurrentTargets.push({ session, targetId });
      },
    },
    async ensureSessionContext(name: string) {
      calls.push(`ensureSessionContext:${name}`);
      return { name, browserContextId: `ctx-${name}` };
    },
    async browserCommand<T>(method: string, params?: Record<string, unknown>): Promise<T> {
      calls.push(`browser:${method}:${JSON.stringify(params ?? {})}`);
      if (method === "Target.createTarget") {
        return { targetId: "new-target-1" } as T;
      }
      if (method === "Target.closeTarget" && options.failClose) {
        throw options.failClose;
      }
      return {} as T;
    },
    async attachAndEnable(targetId: string) {
      calls.push(`attachAndEnable:${targetId}`);
      if (options.failAttach) throw options.failAttach;
    },
    async pageCommand<T>(targetId: string, method: string, params?: Record<string, unknown>): Promise<T> {
      calls.push(`page:${targetId}:${method}:${JSON.stringify(params ?? {})}`);
      if (method === "Page.navigate" && options.failNavigate) {
        throw options.failNavigate;
      }
      return {} as T;
    },
  };

  return {
    cdp: cdp as unknown as CdpConnection,
    raw: cdp,
    calls,
    assignedSessions,
    sessionCurrentTargets,
  };
}

describe("createAttachedBlankTarget", () => {
  it("creates blank target, attaches, and navigates without touching currentTargetId by default", async () => {
    const { cdp, raw, calls } = createFakeCdp();

    const result = await createAttachedBlankTarget(cdp, {
      navigateUrl: "https://example.com/",
    });

    assert.equal(result.targetId, "new-target-1");
    assert.equal(raw.currentTargetId, "existing-target");
    assert.deepEqual(calls, [
      'browser:Target.createTarget:{"url":"about:blank","background":true}',
      "attachAndEnable:new-target-1",
      'page:new-target-1:Page.navigate:{"url":"https://example.com/"}',
    ]);
  });

  it("updates currentTargetId before attachAndEnable when unscoped and runs onAttached before Page.navigate", async () => {
    const { cdp, raw, calls } = createFakeCdp();

    const result = await createAttachedBlankTarget(cdp, {
      updateCurrentTargetWhenUnscoped: true,
      navigateUrl: "https://example.com/page",
      onAttached: (targetId) => {
        assert.equal(raw.currentTargetId, targetId);
        calls.push(`onAttached:${targetId}`);
      },
    });

    assert.equal(result.targetId, "new-target-1");
    assert.equal(raw.currentTargetId, "new-target-1");
    assert.deepEqual(calls, [
      'browser:Target.createTarget:{"url":"about:blank","background":true}',
      "attachAndEnable:new-target-1",
      "onAttached:new-target-1",
      'page:new-target-1:Page.navigate:{"url":"https://example.com/page"}',
    ]);
  });

  it("assigns named session context and leaves unscoped currentTargetId untouched", async () => {
    const { cdp, raw, calls } = createFakeCdp();

    await createAttachedBlankTarget(cdp, {
      sessionName: "work",
      updateCurrentTargetWhenUnscoped: true,
      navigateUrl: "https://example.com/",
    });

    assert.equal(raw.currentTargetId, "existing-target");
    assert.deepEqual(calls, [
      "ensureSessionContext:work",
      'browser:Target.createTarget:{"url":"about:blank","background":true,"browserContextId":"ctx-work"}',
      "assignTargetToSession:new-target-1:work",
      "setSessionCurrentTarget:work:new-target-1",
      "attachAndEnable:new-target-1",
      'page:new-target-1:Page.navigate:{"url":"https://example.com/"}',
    ]);
  });

  it("skips Page.navigate for empty or about:blank URLs when skipBlankNavigate is true", async () => {
    for (const url of ["", "about:blank", "ABOUT:BLANK?foo=1", "about:blank#hash"]) {
      const { cdp, calls } = createFakeCdp();
      await createAttachedBlankTarget(cdp, {
        navigateUrl: url,
        skipBlankNavigate: true,
      });
      assert.deepEqual(calls, [
        'browser:Target.createTarget:{"url":"about:blank","background":true}',
        "attachAndEnable:new-target-1",
      ]);
    }
  });

  it("skips Page.navigate when navigateUrl is omitted", async () => {
    const { cdp, calls } = createFakeCdp();
    await createAttachedBlankTarget(cdp, {
      updateCurrentTargetWhenUnscoped: true,
    });
    assert.deepEqual(calls, [
      'browser:Target.createTarget:{"url":"about:blank","background":true}',
      "attachAndEnable:new-target-1",
    ]);
  });

  it("invokes onCreated and closes target quietly when closeOnError is true and attach or navigate fails", async () => {
    const createdIds: string[] = [];
    const { cdp, calls } = createFakeCdp({
      failAttach: new Error("attach boom"),
    });

    await assert.rejects(
      () =>
        createAttachedBlankTarget(cdp, {
          navigateUrl: "https://example.com/",
          closeOnError: true,
          onCreated: (id) => createdIds.push(id),
        }),
      /attach boom/,
    );

    assert.deepEqual(createdIds, ["new-target-1"]);
    assert.deepEqual(calls, [
      'browser:Target.createTarget:{"url":"about:blank","background":true}',
      "attachAndEnable:new-target-1",
      'browser:Target.closeTarget:{"targetId":"new-target-1"}',
    ]);

    const navFail = createFakeCdp({
      failNavigate: new Error("navigate boom"),
      failClose: new Error("already closed"),
    });
    await assert.rejects(
      () =>
        createAttachedBlankTarget(navFail.cdp, {
          navigateUrl: "https://example.com/",
          closeOnError: true,
        }),
      /navigate boom/,
    );
    assert.equal(
      navFail.calls.includes('browser:Target.closeTarget:{"targetId":"new-target-1"}'),
      true,
    );
  });

  it("does not close target on error when closeOnError is omitted", async () => {
    const { cdp, calls } = createFakeCdp({
      failNavigate: new Error("navigate boom"),
    });

    await assert.rejects(
      () =>
        createAttachedBlankTarget(cdp, {
          navigateUrl: "https://example.com/",
        }),
      /navigate boom/,
    );

    assert.equal(
      calls.some((c) => c.includes("Target.closeTarget")),
      false,
    );
  });
});
