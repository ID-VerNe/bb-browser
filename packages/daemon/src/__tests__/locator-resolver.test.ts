/**
 * Unit tests for the #298 unified locator parser / helpers.
 * CDP frame evaluation is covered by command-dispatch integration tests.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  assertNthAllowed,
  countMatches,
  findMatches,
  hasExplicitLocatorPrefix,
  isSnapshotRefToken,
  locatorCacheKey,
  MAX_LOCATOR_REFS,
  parseLocatorInput,
  resolveElement,
  setLocatorRef,
} from "../locator-resolver.js";
import { TabStateManager } from "../tab-state.js";
import type { CdpConnection } from "../cdp-connection.js";
import type { RefInfo } from "@bb-browser/shared";

describe("parseLocatorInput", () => {
  it("treats bare non-numeric tokens as CSS (legacy selector behaviour)", () => {
    assert.deepEqual(parseLocatorInput(".submit-btn"), {
      kind: "css",
      value: ".submit-btn",
      exact: false,
      name: undefined,
      raw: ".submit-btn",
    });
    assert.equal(parseLocatorInput("#login-form input").kind, "css");
  });

  it("strips surrounding quotes from bare CSS", () => {
    const p = parseLocatorInput('"#submit"');
    assert.equal(p.kind, "css");
    assert.equal(p.value, "#submit");
  });

  it("parses snapshot refs with or without @", () => {
    assert.deepEqual(parseLocatorInput("@12"), {
      kind: "ref",
      value: "12",
      exact: false,
      name: undefined,
      raw: "@12",
    });
    assert.equal(parseLocatorInput("12").kind, "ref");
    assert.equal(parseLocatorInput("12").value, "12");
  });

  it("parses explicit prefixes", () => {
    assert.equal(parseLocatorInput("css=.btn").kind, "css");
    assert.equal(parseLocatorInput("css=.btn").value, ".btn");

    const text = parseLocatorInput("text=Submit");
    assert.equal(text.kind, "text");
    assert.equal(text.value, "Submit");
    assert.equal(text.exact, false);

    const role = parseLocatorInput("role=button");
    assert.equal(role.kind, "role");
    assert.equal(role.value, "button");

    assert.equal(parseLocatorInput("label=Email").kind, "label");
    assert.equal(parseLocatorInput("testid=login").kind, "testid");
  });

  it("treats quoted text values as exact match", () => {
    const p = parseLocatorInput('text="Submit"');
    assert.equal(p.kind, "text");
    assert.equal(p.value, "Submit");
    assert.equal(p.exact, true);
  });

  it("respects --exact for unquoted text", () => {
    const p = parseLocatorInput("text=Submit", { exact: true });
    assert.equal(p.exact, true);
  });

  it("extracts an accessible-name suffix from role=...[name=\"...\"]", () => {
    const p = parseLocatorInput('role=button[name="Submit"]');
    assert.equal(p.kind, "role");
    assert.equal(p.value, "button");
    assert.equal(p.name, "Submit");

    const single = parseLocatorInput("role=link[name='Docs']");
    assert.equal(single.value, "link");
    assert.equal(single.name, "Docs");

    const bare = parseLocatorInput("role=button");
    assert.equal(bare.name, undefined);
  });

  it("uses --name for role locators without a suffix", () => {
    const p = parseLocatorInput("role=button", { name: "Submit" });
    assert.equal(p.name, "Submit");
  });

  it("parses ref= prefix and strips leading @", () => {
    assert.equal(parseLocatorInput("ref=7").value, "7");
    assert.equal(parseLocatorInput("ref=@7").value, "7");
  });

  it("rejects unknown prefixes", () => {
    assert.throws(
      () => parseLocatorInput("xpath=//button"),
      /Unknown locator prefix "xpath="\. Supported/,
    );
  });

  it("rejects empty input", () => {
    assert.throws(() => parseLocatorInput("   "), /Empty locator/);
  });

  it("rejects a non-numeric ref value", () => {
    assert.throws(() => parseLocatorInput("ref=abc"), /Invalid snapshot ref/);
  });

  it("rejects an empty prefixed value", () => {
    assert.throws(() => parseLocatorInput("css="), /Empty css locator value/);
  });
});

describe("assertNthAllowed", () => {
  it("allows --nth for CSS/text/role/label/testid", () => {
    for (const kind of ["css", "text", "role", "label", "testid"] as const) {
      assert.doesNotThrow(() =>
        assertNthAllowed(2, {
          kind,
          value: "x",
          exact: false,
          raw: `${kind}=x`,
        }),
      );
    }
  });

  it("rejects --nth combined with a snapshot ref", () => {
    assert.throws(
      () =>
        assertNthAllowed(1, {
          kind: "ref",
          value: "3",
          exact: false,
          raw: "@3",
        }),
      /--nth cannot be combined with a snapshot ref/,
    );
  });

  it("allows omitted nth", () => {
    assert.doesNotThrow(() =>
      assertNthAllowed(undefined, {
        kind: "ref",
        value: "3",
        exact: false,
        raw: "@3",
      }),
    );
  });
});

describe("token classifiers", () => {
  it("isSnapshotRefToken", () => {
    assert.equal(isSnapshotRefToken("@12"), true);
    assert.equal(isSnapshotRefToken("12"), true);
    assert.equal(isSnapshotRefToken(" 3 "), true);
    assert.equal(isSnapshotRefToken(".btn"), false);
    assert.equal(isSnapshotRefToken("text=x"), false);
  });

  it("hasExplicitLocatorPrefix", () => {
    assert.equal(hasExplicitLocatorPrefix("css=.x"), true);
    assert.equal(hasExplicitLocatorPrefix(" text=Submit "), true);
    assert.equal(hasExplicitLocatorPrefix("role=button"), true);
    assert.equal(hasExplicitLocatorPrefix(".btn"), false);
    assert.equal(hasExplicitLocatorPrefix("12"), false);
    assert.equal(hasExplicitLocatorPrefix(undefined), false);
  });

  it("builds stable cache keys including name and exact qualifiers", () => {
    const css = parseLocatorInput("css=.btn");
    assert.equal(locatorCacheKey(css, 0), "loc:css:.btn");
    assert.equal(locatorCacheKey(css, 2), "loc:css:.btn#2");

    const text = parseLocatorInput("text=Submit");
    assert.equal(locatorCacheKey(text, 0), "loc:text:Submit");

    const saveBtn = parseLocatorInput("role=button", { name: "Save" });
    const cancelBtn = parseLocatorInput("role=button", { name: "Cancel" });
    const exactSaveBtn = parseLocatorInput("role=button", { name: "Save", exact: true });
    assert.notEqual(locatorCacheKey(saveBtn, 0), locatorCacheKey(cancelBtn, 0));
    assert.notEqual(locatorCacheKey(saveBtn, 0), locatorCacheKey(exactSaveBtn, 0));
    assert.notEqual(locatorCacheKey(saveBtn, 0), locatorCacheKey(parseLocatorInput("role=button"), 0));
  });
});

describe("locator matcher script semantics", async () => {
  const { readFileSync } = await import("node:fs");
  const { fileURLToPath } = await import("node:url");
  const { dirname, join } = await import("node:path");
  const srcPath = join(dirname(fileURLToPath(import.meta.url)), "..", "locator-resolver.ts");
  const src = readFileSync(srcPath, "utf8");
  const matcherMatch = src.match(/const MATCHER_SOURCE = `([\s\S]*?)`;/);
  assert.ok(matcherMatch, "MATCHER_SOURCE should exist");
  const matcherSource = matcherMatch[1];

  function evalHelper<T>(expr: string, mockWindow: Record<string, unknown> = {}): T {
    const fn = new Function(
      "window",
      `${matcherSource}\nreturn (${expr});`,
    ) as (w: Record<string, unknown>) => T;
    return fn(mockWindow);
  }

  it("matches text and labels case-insensitively by default while respecting exact: true", () => {
    const el = { textContent: "  Submit Order  " };
    const textFn = evalHelper<(el: unknown, q: string, exact: boolean) => boolean>("__bbTextMatches");
    assert.equal(textFn(el, "submit", false), true);
    assert.equal(textFn(el, "SUBMIT ORDER", true), true);
    assert.equal(textFn(el, "submit", true), false);

    const labelFn = evalHelper<(c: unknown, q: string, exact: boolean) => boolean>("__bbLabelMatches");
    const control = { labels: [{ textContent: "Email Address" }] };
    assert.equal(labelFn(control, "email", false), true);
    assert.equal(labelFn(control, "EMAIL ADDRESS", true), true);
    assert.equal(labelFn(control, "email", true), false);
  });

  it("checks opacity: 0 and walks ancestors across shadow hosts in __bbIsVisible", () => {
    const styles = new Map<unknown, Record<string, string>>();
    const mockWindow = {
      getComputedStyle: (el: unknown) =>
        styles.get(el) ?? { display: "block", visibility: "visible", opacity: "1" },
    };
    const isVis = evalHelper<(el: unknown) => boolean>("__bbIsVisible", mockWindow);

    const visibleParent = { nodeType: 1, parentElement: null, getBoundingClientRect: () => ({ width: 10, height: 10 }) };
    const hiddenOpacityEl = { nodeType: 1, parentElement: visibleParent, getBoundingClientRect: () => ({ width: 10, height: 10 }) };
    styles.set(hiddenOpacityEl, { display: "block", visibility: "visible", opacity: "0" });
    assert.equal(isVis(hiddenOpacityEl), false);

    const hiddenParent = { nodeType: 1, parentElement: null, getBoundingClientRect: () => ({ width: 0, height: 0 }) };
    styles.set(hiddenParent, { display: "none", visibility: "visible", opacity: "1" });
    const childInHiddenParent = { nodeType: 1, parentElement: hiddenParent, getBoundingClientRect: () => ({ width: 10, height: 10 }) };
    assert.equal(isVis(childInHiddenParent), false);

    // Shadow DOM host with opacity: 0
    const shadowHost = { nodeType: 1, parentElement: null, getBoundingClientRect: () => ({ width: 10, height: 10 }) };
    styles.set(shadowHost, { display: "block", visibility: "visible", opacity: "0" });
    const shadowRoot = { host: shadowHost };
    const shadowChild = {
      nodeType: 1,
      parentElement: null,
      getRootNode: () => shadowRoot,
      getBoundingClientRect: () => ({ width: 10, height: 10 }),
    };
    assert.equal(isVis(shadowChild), false);

    // Visible shadow host -> visible
    styles.set(shadowHost, { display: "block", visibility: "visible", opacity: "1" });
    assert.equal(isVis(shadowChild), true);
  });
});

describe("setLocatorRef bounded cache", () => {
  const makeRef = (id: number): RefInfo => ({
    backendDOMNodeId: id,
    role: "button",
    rootChain: [],
  });

  it("evicts oldest loc: entries above cap while preserving numeric snapshot refs", () => {
    const refs: Record<string, RefInfo> = {
      "0": makeRef(1000),
      "1": makeRef(1001),
    };

    for (let i = 0; i < 5; i += 1) {
      setLocatorRef(refs, `loc:css:.item-${i}`, makeRef(i), 3);
    }

    assert.equal(refs["0"]?.backendDOMNodeId, 1000);
    assert.equal(refs["1"]?.backendDOMNodeId, 1001);
    assert.equal(refs["loc:css:.item-0"], undefined);
    assert.equal(refs["loc:css:.item-1"], undefined);
    assert.equal(refs["loc:css:.item-2"]?.backendDOMNodeId, 2);
    assert.equal(refs["loc:css:.item-3"]?.backendDOMNodeId, 3);
    assert.equal(refs["loc:css:.item-4"]?.backendDOMNodeId, 4);
  });

  it("refreshes recency order when updating an existing loc: key", () => {
    const refs: Record<string, RefInfo> = {};
    setLocatorRef(refs, "loc:css:.a", makeRef(1), 3);
    setLocatorRef(refs, "loc:css:.b", makeRef(2), 3);
    setLocatorRef(refs, "loc:css:.c", makeRef(3), 3);
    // Refresh `.a` so `.b` becomes the oldest.
    setLocatorRef(refs, "loc:css:.a", makeRef(10), 3);
    setLocatorRef(refs, "loc:css:.d", makeRef(4), 3);

    assert.equal(refs["loc:css:.b"], undefined, "oldest unrefreshed key should be evicted");
    assert.equal(refs["loc:css:.a"]?.backendDOMNodeId, 10);
    assert.equal(refs["loc:css:.c"]?.backendDOMNodeId, 3);
    assert.equal(refs["loc:css:.d"]?.backendDOMNodeId, 4);
    assert.equal(MAX_LOCATOR_REFS, 200);
  });
});

describe("resolveElement Runtime.releaseObject cleanup", () => {
  function createMockCdp(options: {
    describeError?: Error;
    releaseError?: Error;
    oopifSessionId?: string;
  } = {}) {
    const tabManager = new TabStateManager();
    const targetId = "target-loc";
    const tab = tabManager.addTab(targetId);
    const calls: Array<{ sessionId?: string; method: string; params: Record<string, unknown> }> = [];

    if (options.oopifSessionId) {
      tab.activeFrameId = "frame-oopif";
      tab.setFrameSession({
        frameId: "frame-oopif",
        sessionId: options.oopifSessionId,
        targetId: "oopif-target",
        isOopif: true,
      });
    }

    const handleCommand = async (
      method: string,
      params: Record<string, unknown>,
      sessionId?: string,
    ) => {
      calls.push({ sessionId, method, params });
      if (method === "Runtime.evaluate") {
        return { result: { objectId: "wrapper-obj-1" } };
      }
      if (method === "Runtime.getProperties") {
        return {
          result: [
            {
              name: "meta",
              value: {
                type: "string",
                value: JSON.stringify({
                  count: 1,
                  selected: { index: 0, tag: "button", role: "button", name: "Go" },
                }),
              },
            },
            {
              name: "element",
              value: { type: "object", objectId: "remote-obj-42" },
            },
          ],
        };
      }
      if (method === "DOM.describeNode") {
        if (options.describeError) throw options.describeError;
        return { node: { backendNodeId: 77 } };
      }
      if (method === "Runtime.releaseObject") {
        if (options.releaseError) throw options.releaseError;
        return {};
      }
      return {};
    };

    const collected = {
      count: 1,
      items: [{ index: 0, tag: "button", role: "button", name: "Go" }],
    };

    const cdp = {
      tabManager,
      resolveFrameSession: (_tid: string, frameId?: string | null) =>
        options.oopifSessionId && frameId === "frame-oopif"
          ? { sessionId: options.oopifSessionId, targetId: "oopif-target", isOopif: true }
          : null,
      getFrameExecutionContextId: () => 5,
      evaluate: async () => collected,
      evaluateInSession: async () => collected,
      sessionCommand: async (_tid: string, method: string, params: Record<string, unknown> = {}) =>
        handleCommand(method, params, undefined),
      sendToSession: async (sid: string, method: string, params: Record<string, unknown> = {}) =>
        handleCommand(method, params, sid),
    } as unknown as CdpConnection;

    return { cdp, tab, targetId, calls };
  }

  it("resolves in a single Runtime.evaluate + DOM.describeNode and releases both remote objects", async () => {
    const { cdp, tab, targetId, calls } = createMockCdp();
    const resolved = await resolveElement(cdp, targetId, tab, { ref: "text=Go" });

    assert.equal(resolved.backendNodeId, 77);
    assert.equal(resolved.matchCount, 1);
    assert.equal(resolved.descriptor?.name, "Go");
    assert.equal(calls.filter((c) => c.method === "Runtime.evaluate").length, 1);
    assert.equal(calls.filter((c) => c.method === "DOM.describeNode").length, 1);
    const releaseCalls = calls.filter((c) => c.method === "Runtime.releaseObject");
    assert.equal(releaseCalls.length, 2);
    assert.deepEqual(
      releaseCalls.map((c) => c.params.objectId),
      ["remote-obj-42", "wrapper-obj-1"],
    );
  });

  it("releases remote objectIds even when DOM.describeNode throws and ignores release errors", async () => {
    const { cdp, tab, targetId, calls } = createMockCdp({
      describeError: new Error("DOM.describeNode boom"),
      releaseError: new Error("context destroyed"),
    });

    await assert.rejects(
      () => resolveElement(cdp, targetId, tab, { ref: "text=Go" }),
      /DOM\.describeNode boom/,
    );
    const releaseCalls = calls.filter((c) => c.method === "Runtime.releaseObject");
    assert.equal(releaseCalls.length, 2);
    assert.deepEqual(
      releaseCalls.map((c) => c.params.objectId),
      ["remote-obj-42", "wrapper-obj-1"],
    );
  });

  it("routes Runtime.releaseObject to the active OOPIF session", async () => {
    const { cdp, tab, targetId, calls } = createMockCdp({
      oopifSessionId: "session-oopif-99",
    });

    const resolved = await resolveElement(cdp, targetId, tab, { ref: "text=Go" });
    assert.equal(resolved.backendNodeId, 77);

    const releaseCalls = calls.filter((c) => c.method === "Runtime.releaseObject");
    assert.equal(releaseCalls.length, 2);
    assert.equal(releaseCalls[0].sessionId, "session-oopif-99");
    assert.equal(releaseCalls[1].sessionId, "session-oopif-99");
    assert.deepEqual(
      releaseCalls.map((c) => c.params.objectId),
      ["remote-obj-42", "wrapper-obj-1"],
    );
  });
});

describe("bounded collection, single-pass describe count, and countMatches fast path", () => {
  function createSyntheticDomEnv(totalMatches: number) {
    let rectCalls = 0;
    let styleCalls = 0;
    const children = Array.from({ length: totalMatches }, (_, i) => ({
      nodeType: 1,
      tagName: "BUTTON",
      id: `btn-${i}`,
      textContent: `Item ${i}`,
      children: [],
      parentElement: null,
      getAttribute: (attr: string) => (attr === "data-testid" ? "item" : null),
      matches: (sel: string) => sel === "button",
      getBoundingClientRect: () => {
        rectCalls++;
        return { x: i, y: 0, width: 50, height: 20 };
      },
    }));
    const mockDocument = { nodeType: 9, children };
    const mockWindow = {
      getComputedStyle: () => {
        styleCalls++;
        return { display: "block", visibility: "visible", opacity: "1" };
      },
    };
    const evalExpr = <T>(expression: string): T => {
      const fn = new Function("document", "window", `return (${expression});`) as (
        d: unknown,
        w: unknown,
      ) => T;
      return fn(mockDocument, mockWindow);
    };
    return {
      evalExpr,
      getCounts: () => ({ rectCalls, styleCalls }),
      resetCounts: () => {
        rectCalls = 0;
        styleCalls = 0;
      },
    };
  }

  it("findMatches with limit: 5 on 200 matches only describes 5 elements and returns matchCount: 200", async () => {
    const env = createSyntheticDomEnv(200);
    const tabManager = new TabStateManager();
    const tab = tabManager.addTab("target-find");
    const cdp = {
      tabManager,
      resolveFrameSession: () => null,
      getFrameExecutionContextId: () => undefined,
      evaluate: async (_tid: string, expression: string) => env.evalExpr(expression),
    } as unknown as CdpConnection;

    const result = await findMatches(cdp, "target-find", tab, "testid=item", { limit: 5 });
    assert.equal(result.matchCount, 200);
    assert.equal(result.items.length, 5);
    assert.equal(result.truncated, true);
    const { rectCalls, styleCalls } = env.getCounts();
    assert.equal(rectCalls, 5, "should only call getBoundingClientRect for limit=5 items");
    assert.equal(styleCalls, 5, "should only call getComputedStyle once per described item");
  });

  it("countMatches evaluates __bbMatchAll.length with zero __bbDescribe calls", async () => {
    const env = createSyntheticDomEnv(200);
    const tabManager = new TabStateManager();
    const tab = tabManager.addTab("target-count");
    const cdp = {
      tabManager,
      resolveFrameSession: () => null,
      getFrameExecutionContextId: () => undefined,
      evaluate: async (_tid: string, expression: string) => env.evalExpr(expression),
    } as unknown as CdpConnection;

    const result = await countMatches(cdp, "target-count", tab, "testid=item");
    assert.equal(result.matchCount, 200);
    const { rectCalls, styleCalls } = env.getCounts();
    assert.equal(rectCalls, 0, "countMatches must not invoke __bbDescribe / getBoundingClientRect");
    assert.equal(styleCalls, 0, "countMatches must not invoke getComputedStyle");
  });

  it("resolveElement describes at most 3 candidates on ambiguous match and 1 when --nth is specified", async () => {
    const env = createSyntheticDomEnv(200);
    const tabManager = new TabStateManager();
    const tab = tabManager.addTab("target-resolve");
    const objects = new Map<string, Record<string, unknown>>();
    let nextObjId = 1;
    let evalCount = 0;

    const cdp = {
      tabManager,
      resolveFrameSession: () => null,
      getFrameExecutionContextId: () => undefined,
      sessionCommand: async (_tid: string, method: string, params: Record<string, unknown> = {}) => {
        if (method === "Runtime.evaluate") {
          evalCount++;
          const val = env.evalExpr<Record<string, unknown>>(String(params.expression));
          const id = `obj-${nextObjId++}`;
          objects.set(id, val);
          return { result: { objectId: id } };
        }
        if (method === "Runtime.getProperties") {
          const obj = objects.get(String(params.objectId)) ?? {};
          const elemId = obj.element ? `el-${nextObjId++}` : undefined;
          return {
            result: [
              { name: "meta", value: { type: "string", value: obj.meta } },
              {
                name: "element",
                value: elemId
                  ? { type: "object", objectId: elemId }
                  : { type: "object", subtype: "null" },
              },
            ],
          };
        }
        if (method === "DOM.describeNode") {
          return { node: { backendNodeId: 555 } };
        }
        if (method === "Runtime.releaseObject") {
          return {};
        }
        return {};
      },
    } as unknown as CdpConnection;

    // Ambiguous default (nth undefined): 1 evaluate, <= 3 describes, warning includes 3 candidates
    const ambig = await resolveElement(cdp, "target-resolve", tab, { locator: "testid=item" });
    assert.equal(evalCount, 1);
    assert.equal(ambig.matchCount, 200);
    assert.equal(ambig.backendNodeId, 555);
    assert.ok(ambig.warning?.includes("#1 <button>"));
    assert.ok(ambig.warning?.includes("#3 <button>"));
    assert.equal(env.getCounts().rectCalls, 3);

    // Explicit --nth 42: 1 evaluate, 1 describe, no warning
    env.resetCounts();
    evalCount = 0;
    const nthRes = await resolveElement(cdp, "target-resolve", tab, {
      locator: "testid=item",
      nth: 42,
    });
    assert.equal(evalCount, 1);
    assert.equal(nthRes.selectedIndex, 42);
    assert.equal(nthRes.descriptor?.id, "btn-42");
    assert.equal(nthRes.warning, undefined);
    assert.equal(env.getCounts().rectCalls, 1);
  });
});
