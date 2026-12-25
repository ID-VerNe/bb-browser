import { describe, it } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { CdpConnection, type CdpTargetInfo } from "../cdp-connection.js";
import {
  COLLECT_CHALLENGE_SIGNALS_SCRIPT,
  classifyChallengePage,
  collectChallengeSignals,
  detectChallengeWarning,
  type ChallengeSignals,
} from "../challenge-detection.js";
import { dispatchRequest } from "../command-dispatch.js";
import {
  POSITIVE_CHALLENGE_CACHE_TTL_MS,
  TabStateManager,
} from "../tab-state.js";

function signals(partial: Partial<ChallengeSignals>): ChallengeSignals {
  return { title: "", bodyText: "", domMarkers: [], ...partial };
}

function fakeCdp(evaluate: (...args: unknown[]) => Promise<unknown>): CdpConnection {
  return { evaluate } as unknown as CdpConnection;
}

describe("classifyChallengePage", () => {
  it("detects the Chinese Cloudflare interstitial seen on semanticscholar", () => {
    const warning = classifyChallengePage(signals({
      title: "请稍候…",
      bodyText:
        "我们需要确认您是人类\n在继续操作之前，请完成安全检查。此步骤将验证您不是机器人，这有助于保护您的账户并阻止垃圾邮件。",
      domMarkers: ["#cf-chl"],
    }));
    assert.match(String(warning), /人机验证\/风控插屏/);
    assert.match(String(warning), /页面文本匹配/);
    assert.match(String(warning), /--json|官方 API/);
  });

  it("detects the English Cloudflare title and 3x3 image prompt", () => {
    const warning = classifyChallengePage(signals({
      title: "Just a moment...",
      bodyText: "Let's confirm you are human\nChoose all the clocks",
    }));
    assert.match(String(warning), /title 匹配/);
  });

  it("detects a short Turnstile verification page without legacy CF ids", () => {
    const warning = classifyChallengePage(signals({
      title: "Verify you are human",
      bodyText: "Please complete the security check to continue.",
      domMarkers: [],
    }));
    assert.ok(warning);
  });

  it("detects interstitial DOM ids combined with a generic security-check title", () => {
    const warning = classifyChallengePage(signals({
      title: "Security check",
      bodyText: "Please wait",
      domMarkers: ["#challenge-form"],
    }));
    assert.match(String(warning), /DOM 特征/);
  });

  it("does not flag a normal page that merely quotes a challenge phrase in a long article", () => {
    const article = "Some tutorial text. " + "x".repeat(1500) + " Let's confirm you are human is an example phrase.";
    assert.equal(classifyChallengePage(signals({ title: "How CAPTCHAs work", bodyText: article })), undefined);
  });

  it("does not flag an ordinary page with a friendly title and no markers", () => {
    assert.equal(classifyChallengePage(signals({
      title: "Semantic Scholar",
      bodyText: "Search 200M papers across all fields of science.",
    })), undefined);
  });

  it("ignores missing signals", () => {
    assert.equal(classifyChallengePage(undefined), undefined);
  });
});

describe("collectChallengeSignals", () => {
  it("normalizes probe output and passes the read-only script", async () => {
    let seenScript = "";
    const cdp = fakeCdp(async (_targetId, script) => {
      seenScript = String(script);
      return {
        title: "Just a moment...",
        bodyText: "确认您是人类",
        domMarkers: ["#cf-chl", 42],
      };
    });
    const collected = await collectChallengeSignals(cdp, "target-1");
    assert.equal(seenScript, COLLECT_CHALLENGE_SIGNALS_SCRIPT);
    assert.deepEqual(collected, {
      title: "Just a moment...",
      bodyText: "确认您是人类",
      domMarkers: ["#cf-chl"],
    });
  });

  it("returns undefined when evaluation throws or returns a non-object", async () => {
    const throwing = fakeCdp(async () => { throw new Error("Execution context was destroyed"); });
    assert.equal(await collectChallengeSignals(throwing, "t"), undefined);
    const nonObject = fakeCdp(async () => "nope");
    assert.equal(await collectChallengeSignals(nonObject, "t"), undefined);
  });
});

describe("detectChallengeWarning", () => {
  it("returns a warning for a challenge page and undefined for a normal page", async () => {
    const challenged = fakeCdp(async () => ({
      title: "Just a moment...",
      bodyText: "",
      domMarkers: [],
    }));
    assert.match(String(await detectChallengeWarning(challenged, "t")), /人机验证/);

    const normal = fakeCdp(async () => ({
      title: "Example Domain",
      bodyText: "Example Domain This domain is for use in illustrative examples.",
      domMarkers: [],
    }));
    assert.equal(await detectChallengeWarning(normal, "t"), undefined);
  });

  it("caches negative verdicts for the current navigation epoch", async () => {
    const mgr = new TabStateManager();
    const tab = mgr.addTab("t-neg");
    let evalCalls = 0;
    const cdp = fakeCdp(async () => {
      evalCalls += 1;
      return { title: "Normal", bodyText: "Hello world", domMarkers: [] };
    });

    assert.equal(await detectChallengeWarning(cdp, "t-neg", tab, 1000), undefined);
    assert.equal(await detectChallengeWarning(cdp, "t-neg", tab, 60_000), undefined);
    assert.equal(evalCalls, 1);
  });

  it("caches positive verdicts within TTL and re-probes after TTL expiry", async () => {
    const mgr = new TabStateManager();
    const tab = mgr.addTab("t-pos");
    let evalCalls = 0;
    let isChallenged = true;
    const cdp = fakeCdp(async () => {
      evalCalls += 1;
      return isChallenged
        ? { title: "Just a moment...", bodyText: "Verify you are human", domMarkers: [] }
        : { title: "Dashboard", bodyText: "Welcome back", domMarkers: [] };
    });

    const first = await detectChallengeWarning(cdp, "t-pos", tab, 1000);
    assert.match(String(first), /人机验证/);
    assert.equal(evalCalls, 1);

    // Still within TTL -> cache hit, no new CDP call
    isChallenged = false;
    const second = await detectChallengeWarning(
      cdp,
      "t-pos",
      tab,
      1000 + POSITIVE_CHALLENGE_CACHE_TTL_MS - 1,
    );
    assert.equal(second, first);
    assert.equal(evalCalls, 1);

    // Past TTL -> re-probes and clears warning
    const third = await detectChallengeWarning(
      cdp,
      "t-pos",
      tab,
      1000 + POSITIVE_CHALLENGE_CACHE_TTL_MS,
    );
    assert.equal(third, undefined);
    assert.equal(evalCalls, 2);

    // Subsequent call hits negative cache
    assert.equal(await detectChallengeWarning(cdp, "t-pos", tab, 50_000), undefined);
    assert.equal(evalCalls, 2);
  });

  it("does not cache failed or throwing probe attempts", async () => {
    const mgr = new TabStateManager();
    const tab = mgr.addTab("t-fail");
    let evalCalls = 0;
    const cdp = fakeCdp(async () => {
      evalCalls += 1;
      if (evalCalls === 1) throw new Error("Execution context was destroyed");
      if (evalCalls === 2) return null;
      return { title: "Just a moment...", bodyText: "", domMarkers: [] };
    });

    assert.equal(await detectChallengeWarning(cdp, "t-fail", tab, 1000), undefined);
    assert.equal(tab.challengeCache, null);
    assert.equal(await detectChallengeWarning(cdp, "t-fail", tab, 1001), undefined);
    assert.equal(tab.challengeCache, null);
    const warning = await detectChallengeWarning(cdp, "t-fail", tab, 1002);
    assert.match(String(warning), /人机验证/);
    assert.equal(evalCalls, 3);
  });

  it("ignores stale in-flight probe results after invalidateChallengeCache", async () => {
    const mgr = new TabStateManager();
    const tab = mgr.addTab("t-race");
    let resolveProbe!: (value: unknown) => void;
    let evalCalls = 0;
    const cdp = fakeCdp(
      () =>
        new Promise((resolve) => {
          evalCalls += 1;
          if (evalCalls === 1) {
            resolveProbe = resolve;
          } else {
            resolve({ title: "Just a moment...", bodyText: "", domMarkers: [] });
          }
        }),
    );

    const inFlight = detectChallengeWarning(cdp, "t-race", tab, 1000);
    // Navigation happens while first probe is still in flight
    tab.invalidateChallengeCache();
    resolveProbe({ title: "Old Normal Page", bodyText: "Safe", domMarkers: [] });
    await inFlight;

    assert.equal(tab.challengeCache, null, "stale probe must not populate cache for new epoch");
    const next = await detectChallengeWarning(cdp, "t-race", tab, 1010);
    assert.match(String(next), /人机验证/);
    assert.equal(evalCalls, 2);
  });
});

describe("COLLECT_CHALLENGE_SIGNALS_SCRIPT bounded DOM scan", () => {
  it("contains no innerText or querySelector and uses createTreeWalker + getElementById", () => {
    assert.equal(COLLECT_CHALLENGE_SIGNALS_SCRIPT.includes("innerText"), false);
    assert.equal(COLLECT_CHALLENGE_SIGNALS_SCRIPT.includes("querySelector"), false);
    assert.equal(COLLECT_CHALLENGE_SIGNALS_SCRIPT.includes("createTreeWalker"), true);
    assert.equal(COLLECT_CHALLENGE_SIGNALS_SCRIPT.includes("getElementById"), true);
  });

  it("skips SCRIPT/STYLE/NOSCRIPT/TEMPLATE, stops at 4000 chars, and checks markers by id", () => {
    type MockElement = { tagName: string; parentElement: MockElement | null };
    type MockTextNode = { nodeValue: string; parentElement: MockElement | null };

    const body: MockElement = { tagName: "BODY", parentElement: null };
    const p: MockElement = { tagName: "P", parentElement: body };
    const scriptEl: MockElement = { tagName: "SCRIPT", parentElement: body };
    const styleEl: MockElement = { tagName: "STYLE", parentElement: body };
    const noscriptEl: MockElement = { tagName: "NOSCRIPT", parentElement: body };
    const noscriptChild: MockElement = { tagName: "DIV", parentElement: noscriptEl };
    const templateEl: MockElement = { tagName: "TEMPLATE", parentElement: body };
    const templateChild: MockElement = { tagName: "SPAN", parentElement: templateEl };

    const nodes: MockTextNode[] = [
      { nodeValue: "   \n\t  ", parentElement: p },
      { nodeValue: "Verify you are human in script", parentElement: scriptEl },
      { nodeValue: "/* Verify you are human in style */", parentElement: styleEl },
      { nodeValue: "Verify you are human in noscript", parentElement: noscriptChild },
      { nodeValue: "Verify you are human in template", parentElement: templateChild },
      { nodeValue: "a".repeat(2500), parentElement: p },
      { nodeValue: "b".repeat(2500), parentElement: p },
      { nodeValue: "UNREACHABLE_TAIL", parentElement: p },
    ];

    let visited = 0;
    const lookedUpIds: string[] = [];
    const presentIds = new Set(["cf-chl", "challenge-form"]);

    const sandbox = {
      NodeFilter: { SHOW_TEXT: 4 },
      document: {
        title: "Test Page",
        body,
        createTreeWalker(root: unknown, whatToShow: number) {
          assert.equal(root, body);
          assert.equal(whatToShow, 4);
          let idx = 0;
          return {
            nextNode() {
              if (idx >= nodes.length) return null;
              visited += 1;
              return nodes[idx++];
            },
          };
        },
        getElementById(id: string) {
          lookedUpIds.push(id);
          return presentIds.has(id) ? { id } : null;
        },
      },
    };

    const result = JSON.parse(
      JSON.stringify(vm.runInNewContext(COLLECT_CHALLENGE_SIGNALS_SCRIPT, sandbox)),
    ) as ChallengeSignals;
    assert.equal(result.title, "Test Page");
    assert.equal(result.bodyText.length, 4000);
    assert.equal(result.bodyText.includes("Verify you are human"), false);
    assert.equal(result.bodyText.includes("UNREACHABLE_TAIL"), false);
    assert.equal(visited, 7, "walker must stop immediately after reaching 4000 chars without visiting trailing nodes");
    assert.deepEqual(result.domMarkers, ["#cf-chl", "#challenge-form"]);
    assert.deepEqual(lookedUpIds, [
      "cf-chl",
      "challenge-form",
      "challenge-stage",
      "challenge-running",
      "cf-chl-widget",
      "cf-please-wait",
    ]);
  });

  it("handles missing document.body without throwing", () => {
    const sandbox = {
      NodeFilter: { SHOW_TEXT: 4 },
      document: {
        title: "Empty",
        body: null,
        createTreeWalker() {
          throw new Error("should not be called when body is null");
        },
        getElementById() {
          return null;
        },
      },
    };
    const result = JSON.parse(
      JSON.stringify(vm.runInNewContext(COLLECT_CHALLENGE_SIGNALS_SCRIPT, sandbox)),
    ) as ChallengeSignals;
    assert.deepEqual(result, { title: "Empty", bodyText: "", domMarkers: [] });
  });
});

describe("CdpConnection session events invalidate challenge cache", () => {
  function setupConnection() {
    const tabManager = new TabStateManager();
    const tab = tabManager.addTab("target-nav-1");
    const conn = new CdpConnection("127.0.0.1", 9222, tabManager, undefined, { autoReconnect: false });
    const fire = (event: Record<string, unknown>): Promise<void> =>
      (conn as unknown as { handleSessionEvent(t: string, e: Record<string, unknown>): Promise<void> })
        .handleSessionEvent("target-nav-1", event);
    return { tab, fire };
  }

  it("invalidates on top-level Page.frameNavigated and ignores subframe navigation", async () => {
    const { tab, fire } = setupConnection();
    tab.setCachedChallengeWarning(tab.navigationEpoch, undefined, 1000);
    const epochBefore = tab.navigationEpoch;

    // Subframe navigation must NOT invalidate
    await fire({
      method: "Page.frameNavigated",
      params: { frame: { id: "child-frame", parentId: "main-frame", url: "https://ads.example/" } },
    });
    assert.equal(tab.navigationEpoch, epochBefore);
    assert.equal(tab.getCachedChallengeWarning(1001).hit, true);

    // Top-level frame navigation MUST invalidate
    await fire({
      method: "Page.frameNavigated",
      params: { frame: { id: "main-frame", url: "https://example.com/next" } },
    });
    assert.equal(tab.navigationEpoch, epochBefore + 1);
    assert.equal(tab.getCachedChallengeWarning(1002).hit, false);
  });

  it("invalidates on Page.navigatedWithinDocument, Page.loadEventFired, and Runtime.executionContextsCleared", async () => {
    const { tab, fire } = setupConnection();
    for (const method of [
      "Page.navigatedWithinDocument",
      "Page.loadEventFired",
      "Runtime.executionContextsCleared",
    ]) {
      tab.setCachedChallengeWarning(tab.navigationEpoch, undefined, 1000);
      const epochBefore = tab.navigationEpoch;
      await fire({ method, params: {} });
      assert.equal(tab.navigationEpoch, epochBefore + 1, `${method} must increment navigationEpoch`);
      assert.equal(tab.challengeCache, null, `${method} must clear challengeCache`);
    }
  });
});

describe("dispatchRequest challenge cache burst and navigation invalidation", () => {
  function createDispatchHarness() {
    const tabManager = new TabStateManager();
    const target: CdpTargetInfo = {
      id: "target-burst-1234",
      type: "page",
      title: "Example",
      url: "https://example.com/",
    };
    const tab = tabManager.addTab(target.id);
    let probeCalls = 0;

    const cdp = {
      tabManager,
      async ensurePageTarget() {
        return target;
      },
      async browserCommand(method: string) {
        if (method === "Target.createTarget") {
          return { targetId: target.id };
        }
        return {};
      },
      async pageCommand() {
        return {};
      },
      async sessionCommand() {
        return {};
      },
      async evaluate(_targetId: string, expression: string) {
        if (expression === COLLECT_CHALLENGE_SIGNALS_SCRIPT) {
          probeCalls += 1;
          return { title: "Example", bodyText: "Normal page", domMarkers: [] };
        }
        if (expression === "location.href") return target.url;
        if (expression === "document.title") return target.title;
        return undefined;
      },
      async evaluateJsonSafe() {
        return "eval-ok";
      },
    } as unknown as CdpConnection;

    return {
      cdp,
      tab,
      getProbeCalls: () => probeCalls,
    };
  }

  it("runs challenge probe once across a 10-command same-page burst", async () => {
    const { cdp, tab, getProbeCalls } = createDispatchHarness();
    const tabId = tab.shortId;

    for (let i = 0; i < 10; i++) {
      const req =
        i % 3 === 0
          ? ({ method: "get", attribute: "url", tabId } as const)
          : i % 3 === 1
            ? ({ method: "get", attribute: "title", tabId } as const)
            : ({ method: "eval", script: "1+1", tabId } as const);
      const res = await dispatchRequest(cdp, req);
      assert.ifError(res.error);
    }

    assert.equal(getProbeCalls(), 1, "10-command burst on unchanged tab must issue only 1 challenge probe");
  });

  it("invalidates cache on explicit open, goto, reload, back, and forward commands", async () => {
    const { cdp, tab, getProbeCalls } = createDispatchHarness();
    const tabId = tab.shortId;

    // Warm the cache
    await dispatchRequest(cdp, { method: "get", attribute: "title", tabId });
    assert.equal(getProbeCalls(), 1);

    // open (reusing tab) invalidates and re-probes
    await dispatchRequest(cdp, { method: "open", url: "https://example.com/a", tabId });
    assert.equal(getProbeCalls(), 2);

    // goto invalidates and re-probes
    await dispatchRequest(cdp, { method: "goto", url: "https://example.com/b", tabId });
    assert.equal(getProbeCalls(), 3);

    // reload invalidates so next get re-probes
    await dispatchRequest(cdp, { method: "reload", tabId });
    assert.equal(tab.challengeCache, null);
    await dispatchRequest(cdp, { method: "get", attribute: "title", tabId });
    assert.equal(getProbeCalls(), 4);

    // back invalidates so next get re-probes
    await dispatchRequest(cdp, { method: "back", tabId });
    assert.equal(tab.challengeCache, null);
    await dispatchRequest(cdp, { method: "get", attribute: "title", tabId });
    assert.equal(getProbeCalls(), 5);

    // forward invalidates so next get re-probes
    await dispatchRequest(cdp, { method: "forward", tabId });
    assert.equal(tab.challengeCache, null);
    await dispatchRequest(cdp, { method: "get", attribute: "title", tabId });
    assert.equal(getProbeCalls(), 6);
  });
});
