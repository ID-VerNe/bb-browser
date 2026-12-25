import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { ElementLocator, FindMatchInfo } from "@bb-browser/shared";
import { dispatchRequest } from "../command-dispatch.js";
import {
  LOCATOR_RESOLVE_FN,
  extractLocatorFromRequest,
  formatLocatorDescription,
  validateNthParam,
} from "../locator-resolver.js";
import type { CdpConnection, CdpTargetInfo } from "../cdp-connection.js";
import { TabStateManager } from "../tab-state.js";

interface RecordedCall {
  method: string;
  params: Record<string, unknown>;
}

/**
 * Minimal CDP double tailored for testing unified locator resolution, `find`,
 * active frame context, trace recording, and all 8 element commands.
 */
class LocatorFakeCdp {
  readonly tabManager = new TabStateManager();
  readonly target: CdpTargetInfo = {
    id: "target-locator",
    type: "page",
    title: "Locator Test",
    url: "https://example.test/form",
  };
  readonly calls: RecordedCall[] = [];
  readonly frameContexts = new Map<string, number>([["frame-1", 404]]);

  /** Simulated matches returned by `LOCATOR_RESOLVE_FN` evaluation. */
  matchesByKey = new Map<string, Array<FindMatchInfo & { backendNodeId: number; value?: string; text?: string }>>();
  /** Optional simulated CSS syntax error. */
  cssError: string | null = null;
  /** Simulated checkbox state. */
  checked = false;
  /** Simulated probe result for click. */
  probe: { seen: boolean; visibility: string } = { seen: true, visibility: "visible" };
  /** Recorded filled/typed text by backendNodeId. */
  readonly textByNode = new Map<number, string>();
  /** Recorded selected value by backendNodeId. */
  readonly selectByNode = new Map<number, string>();
  private objToBackend = new Map<string, number>();
  private nextObjId = 1;
  private lastResultProps: Array<{ name: string; value: { type: string; value?: unknown; objectId?: string } }> = [];

  constructor() {
    const tab = this.tabManager.addTab(this.target.id);
    tab.refs["1"] = {
      backendDOMNodeId: 101,
      role: "button",
      name: "Submit",
      tagName: "button",
    };
  }

  private locatorKey(locator: ElementLocator): string {
    return JSON.stringify([locator.kind, locator.value, locator.name ?? null, locator.exact ?? null]);
  }

  registerMatches(
    locator: ElementLocator,
    matches: Array<FindMatchInfo & { backendNodeId: number; value?: string; text?: string }>,
  ): void {
    this.matchesByKey.set(this.locatorKey(locator), matches);
  }

  async ensurePageTarget(): Promise<CdpTargetInfo> {
    return this.target;
  }

  getFrameExecutionContextId(_targetId: string, frameId: string): number | undefined {
    return this.frameContexts.get(frameId);
  }

  async evaluate<T = unknown>(_targetId: string, expression: string): Promise<T> {
    this.calls.push({ method: "evaluate", params: { expression } });
    if (expression === "location.href") return this.target.url as T;
    if (expression === "document.title") return this.target.title as T;
    return undefined as T;
  }

  async sessionCommand<T = unknown>(
    _targetId: string,
    method: string,
    params: Record<string, unknown> = {},
  ): Promise<T> {
    this.calls.push({ method, params });

    if (method === "Runtime.evaluate") {
      const expr = String(params.expression ?? "");
      if (expr === "document") {
        return { result: { objectId: "doc-obj-1" } } as T;
      }
      if (expr.includes("__bbInputProbeGuard") && expr.includes("addEventListener")) {
        return { result: { value: true } } as T;
      }
      if (expr.includes("__bbInputProbeGuard")) {
        return { result: { value: { matched: true, seen: this.probe.seen, visibility: this.probe.visibility } } } as T;
      }
      if (expr.includes("document.visibilityState")) {
        return { result: { value: "visible" } } as T;
      }
      // Challenge detection probe
      return { result: { value: null } } as T;
    }

    if (method === "Runtime.callFunctionOn") {
      const fn = String(params.functionDeclaration ?? "");
      if (fn === LOCATOR_RESOLVE_FN) {
        const args = (params.arguments as Array<{ value: unknown }>) ?? [];
        const locator = args[0]?.value as ElementLocator;
        const requestedNth = args[1]?.value as number | null;
        const selectElement = Boolean(args[2]?.value);

        if (this.cssError && locator.kind === "css") {
          this.lastResultProps = [
            { name: "meta", value: { type: "string", value: JSON.stringify({ error: this.cssError }) } },
            { name: "element", value: { type: "object", value: null } },
          ];
          return { result: { objectId: "res-obj" } } as T;
        }

        const list = this.matchesByKey.get(this.locatorKey(locator)) ?? [];
        const summaries: FindMatchInfo[] = list.map((m, index) => ({
          index,
          role: m.role,
          name: m.name,
          tag: m.tag,
        }));

        if (!selectElement) {
          this.lastResultProps = [
            {
              name: "meta",
              value: { type: "string", value: JSON.stringify({ matchCount: list.length, matches: summaries }) },
            },
            { name: "element", value: { type: "object", value: null } },
          ];
          return { result: { objectId: "res-obj" } } as T;
        }

        if (list.length === 0) {
          this.lastResultProps = [
            { name: "meta", value: { type: "string", value: JSON.stringify({ matchCount: 0, matches: [] }) } },
            { name: "element", value: { type: "object", value: null } },
          ];
          return { result: { objectId: "res-obj" } } as T;
        }

        const idx = requestedNth ?? 0;
        if (idx < 0 || idx >= list.length) {
          this.lastResultProps = [
            {
              name: "meta",
              value: {
                type: "string",
                value: JSON.stringify({ matchCount: list.length, matches: summaries, outOfRange: true }),
              },
            },
            { name: "element", value: { type: "object", value: null } },
          ];
          return { result: { objectId: "res-obj" } } as T;
        }

        const chosen = list[idx];
        const elObjId = `el-obj-${this.nextObjId++}`;
        this.objToBackend.set(elObjId, chosen.backendNodeId);
        this.lastResultProps = [
          {
            name: "meta",
            value: {
              type: "string",
              value: JSON.stringify({
                matchCount: list.length,
                selectedIndex: idx,
                matches: summaries.slice(0, 5),
                selected: summaries[idx],
                rootChain: [],
              }),
            },
          },
          { name: "element", value: { type: "object", objectId: elObjId } },
        ];
        return { result: { objectId: "res-obj" } } as T;
      }

      if (fn.includes("getBoundingClientRect")) {
        return { result: { value: { x: 120, y: 80, topFrame: true, hitIsContent: true } } } as T;
      }
      if (fn.includes("target.focus") || fn.includes("this.focus")) {
        return { result: { value: { focused: true, tag: "input" } } } as T;
      }
      if (fn.includes("this.value =")) {
        const backendId = this.objToBackend.get(String(params.objectId)) ?? 0;
        const m = fn.match(/this\.value = ("[^"]*")/);
        if (m) this.selectByNode.set(backendId, JSON.parse(m[1]));
        return { result: {} } as T;
      }
      if (fn.includes("__bbCheckApply") || fn.includes("const want = desired")) {
        const args = (params.arguments as Array<{ value: unknown }>) ?? [];
        const desired = Boolean(args[0]?.value);
        const before = this.checked ? "true" : "false";
        this.checked = desired;
        return {
          result: {
            value: {
              kind: "native",
              state: before,
              tag: "input",
              type: "checkbox",
              role: "",
              disabled: false,
              dispatched: before !== (desired ? "true" : "false"),
            },
          },
        } as T;
      }
      if (fn.includes("__bbCheckRead")) {
        return { result: { value: { state: this.checked ? "true" : "false", connected: true } } } as T;
      }
      if (fn.includes("innerText") || fn.includes("textContent") || fn.includes("outerHTML")) {
        const backendId = this.objToBackend.get(String(params.objectId)) ?? 0;
        for (const list of this.matchesByKey.values()) {
          const item = list.find((m) => m.backendNodeId === backendId);
          if (item) {
            return { result: { value: item.text ?? item.value ?? item.name } } as T;
          }
        }
        return { result: { value: "Hello World" } } as T;
      }
      return { result: { value: undefined } } as T;
    }

    if (method === "Runtime.getProperties") {
      return { result: this.lastResultProps } as T;
    }

    if (method === "DOM.describeNode") {
      const objId = String(params.objectId ?? "");
      const backendNodeId = this.objToBackend.get(objId);
      return { node: { backendNodeId } } as T;
    }

    if (method === "DOM.resolveNode") {
      const backendNodeId = Number(params.backendNodeId);
      const objId = `resolved-${backendNodeId}`;
      this.objToBackend.set(objId, backendNodeId);
      return { object: { objectId: objId } } as T;
    }

    if (method === "Input.insertText") {
      const lastResolve = [...this.calls].reverse().find((c) => c.method === "DOM.resolveNode");
      const backendId = Number(lastResolve?.params.backendNodeId ?? 0);
      this.textByNode.set(backendId, String(params.text ?? ""));
      return {} as T;
    }

    return {} as T;
  }

  async browserCommand(): Promise<unknown> {
    return {};
  }

  asConnection(): CdpConnection {
    return this as unknown as CdpConnection;
  }
}

describe("locator-resolver helpers", () => {
  it("validates and normalizes locator inputs from request", () => {
    assert.deepEqual(
      extractLocatorFromRequest({ method: "click", selector: "button.submit" }),
      { ok: true, locator: { kind: "css", value: "button.submit" } },
    );
    assert.deepEqual(
      extractLocatorFromRequest({
        method: "find",
        by: "role",
        query: "button",
        name: "Submit",
        exact: true,
      }),
      { ok: true, locator: { kind: "role", value: "button", name: "Submit", exact: true } },
    );
    const bad = extractLocatorFromRequest({
      method: "find",
      by: "xpath" as never,
      query: "//button",
    });
    assert.equal(bad.ok, false);
    if (!bad.ok) assert.match(bad.error, /Invalid locator kind/);
  });

  it("validates nth values", () => {
    assert.deepEqual(validateNthParam(undefined), { ok: true, nth: undefined });
    assert.deepEqual(validateNthParam(0), { ok: true, nth: 0 });
    assert.deepEqual(validateNthParam(3), { ok: true, nth: 3 });
    for (const invalid of [-1, 1.5, Number.NaN, "0"]) {
      const res = validateNthParam(invalid);
      assert.equal(res.ok, false);
    }
  });

  it("formats locator descriptions clearly", () => {
    assert.equal(
      formatLocatorDescription({ kind: "role", value: "button", name: "Submit", exact: true }),
      'role "button" name="Submit" exact=true',
    );
  });
});

describe("unified target resolver & find dispatch", () => {
  it("preserves snapshot ref resolution (@1 and 1) and rejects unknown refs", async () => {
    const fake = new LocatorFakeCdp();
    const res1 = await dispatchRequest(fake.asConnection(), { method: "click", ref: "1" });
    assert.equal(res1.error, undefined);
    assert.equal(res1.result?.selectorMatches, undefined);

    const res2 = await dispatchRequest(fake.asConnection(), { method: "click", ref: "@1" });
    assert.equal(res2.error, undefined);

    await assert.rejects(
      () => dispatchRequest(fake.asConnection(), { method: "click", ref: "999" }),
      /Unknown ref: 999/,
    );
  });

  it("rejects --nth combined with a snapshot ref", async () => {
    const fake = new LocatorFakeCdp();
    const res = await dispatchRequest(fake.asConnection(), {
      method: "click",
      ref: "1",
      nth: 0,
    });
    assert.ok(res.error);
    assert.match(res.error.message, /--nth can only be used with a selector or locator/);
  });

  it("clicks an element by direct CSS selector without prior snapshot and records trace selector", async () => {
    const fake = new LocatorFakeCdp();
    const session = fake.tabManager.traceStart();
    fake.registerMatches({ kind: "css", value: "button.submit" }, [
      { index: 0, role: "button", name: "Submit", tag: "button", backendNodeId: 201 },
    ]);

    const res = await dispatchRequest(fake.asConnection(), {
      method: "click",
      selector: "button.submit",
    });

    assert.equal(res.error, undefined);
    assert.equal(res.result?.selectorMatches, 1);
    assert.equal(res.result?.selectorIndex, 0);
    assert.equal(res.result?.warning, undefined);

    // Locator query is passed as a serialized argument, never interpolated into functionDeclaration
    const locatorCall = fake.calls.find(
      (c) => c.method === "Runtime.callFunctionOn" && c.params.functionDeclaration === LOCATOR_RESOLVE_FN,
    );
    assert.ok(locatorCall);
    assert.ok(!String(locatorCall.params.functionDeclaration).includes("button.submit"));

    const actionEntry = session.timeline.find((e) => e.type === "action" && e.action === "click");
    assert.ok(actionEntry && actionEntry.type === "action");
    assert.equal(actionEntry.selector, "button.submit");
    assert.equal(actionEntry.ref, undefined);
    assert.equal(actionEntry.role, "button");
    assert.equal(actionEntry.tag, "button");
    fake.tabManager.traceStop();
  });

  it("warns with candidate details on multiple matches and selects specific match with --nth", async () => {
    const fake = new LocatorFakeCdp();
    fake.registerMatches({ kind: "css", value: "button.item" }, [
      { index: 0, role: "button", name: "Save", tag: "button", backendNodeId: 301 },
      { index: 1, role: "button", name: "Delete", tag: "button", backendNodeId: 302 },
    ]);

    const warnRes = await dispatchRequest(fake.asConnection(), {
      method: "hover",
      selector: "button.item",
    });
    assert.equal(warnRes.error, undefined);
    assert.equal(warnRes.result?.selectorMatches, 2);
    assert.equal(warnRes.result?.selectorIndex, 0);
    assert.match(warnRes.result?.warning ?? "", /Matched 2 elements/);
    assert.match(warnRes.result?.warning ?? "", /Save/);
    assert.match(warnRes.result?.warning ?? "", /Delete/);

    const nthRes = await dispatchRequest(fake.asConnection(), {
      method: "hover",
      selector: "button.item",
      nth: 1,
    });
    assert.equal(nthRes.error, undefined);
    assert.equal(nthRes.result?.selectorMatches, 2);
    assert.equal(nthRes.result?.selectorIndex, 1);
    assert.equal(nthRes.result?.warning, undefined);
    const resolved = fake.calls.filter((c) => c.method === "DOM.resolveNode").pop();
    assert.equal(resolved?.params.backendNodeId, 302);
  });

  it("returns actionable errors for zero matches and out-of-range --nth", async () => {
    const fake = new LocatorFakeCdp();
    const zeroRes = await dispatchRequest(fake.asConnection(), {
      method: "click",
      selector: ".does-not-exist",
    });
    assert.ok(zeroRes.error);
    assert.match(zeroRes.error.message, /0 matches/);
    assert.match(zeroRes.error.message, /\.does-not-exist/);

    fake.registerMatches({ kind: "text", value: "Item" }, [
      { index: 0, role: "listitem", name: "Item 1", tag: "li", backendNodeId: 401 },
    ]);
    const oobRes = await dispatchRequest(fake.asConnection(), {
      method: "click",
      locator: { kind: "text", value: "Item" },
      nth: 2,
    });
    assert.ok(oobRes.error);
    assert.match(oobRes.error.message, /--nth 2 is out of range/);
    assert.match(oobRes.error.message, /matched 1 element/);
  });

  it("supports find without action returning role, name, tag, and matchCount", async () => {
    const fake = new LocatorFakeCdp();
    fake.registerMatches({ kind: "role", value: "button", name: "Submit" }, [
      { index: 0, role: "button", name: "Submit", tag: "button", backendNodeId: 501 },
      { index: 1, role: "button", name: "Submit Draft", tag: "button", backendNodeId: 502 },
    ]);

    const res = await dispatchRequest(fake.asConnection(), {
      method: "find",
      by: "role",
      query: "button",
      name: "Submit",
    });
    assert.equal(res.error, undefined);
    assert.equal(res.result?.matchCount, 2);
    assert.deepEqual(res.result?.matches, [
      { index: 0, role: "button", name: "Submit", tag: "button" },
      { index: 1, role: "button", name: "Submit Draft", tag: "button" },
    ]);

    const nthRes = await dispatchRequest(fake.asConnection(), {
      method: "find",
      locator: { kind: "role", value: "button", name: "Submit" },
      nth: 1,
    });
    assert.equal(nthRes.error, undefined);
    assert.equal(nthRes.result?.matchCount, 2);
    assert.equal(nthRes.result?.selectorIndex, 1);
    assert.deepEqual(nthRes.result?.matches, [
      { index: 1, role: "button", name: "Submit Draft", tag: "button" },
    ]);
  });

  it("executes find actions across role, label, testid, text, and css and records locator in trace", async () => {
    const fake = new LocatorFakeCdp();
    const session = fake.tabManager.traceStart();

    // 1. find role button click --name "Submit"
    fake.registerMatches({ kind: "role", value: "button", name: "Submit" }, [
      { index: 0, role: "button", name: "Submit", tag: "button", backendNodeId: 601 },
    ]);
    const clickRes = await dispatchRequest(fake.asConnection(), {
      method: "find",
      locator: { kind: "role", value: "button", name: "Submit" },
      action: "click",
    });
    assert.equal(clickRes.error, undefined);

    // 2. find label "Email" fill "a@b.com"
    fake.registerMatches({ kind: "label", value: "Email" }, [
      { index: 0, role: "textbox", name: "Email", tag: "input", backendNodeId: 602 },
    ]);
    const fillRes = await dispatchRequest(fake.asConnection(), {
      method: "find",
      locator: { kind: "label", value: "Email" },
      action: "fill",
      text: "a@b.com",
    });
    assert.equal(fillRes.error, undefined);
    assert.equal(fillRes.result?.value, "a@b.com");
    assert.equal(fake.textByNode.get(602), "a@b.com");

    // 3. find testid "agree" check
    fake.registerMatches({ kind: "testid", value: "agree" }, [
      { index: 0, role: "checkbox", name: "Agree", tag: "input", backendNodeId: 603 },
    ]);
    const checkRes = await dispatchRequest(fake.asConnection(), {
      method: "find",
      locator: { kind: "testid", value: "agree" },
      action: "check",
    });
    assert.equal(checkRes.error, undefined);
    assert.equal(checkRes.result?.checked, true);

    // 4. get text "h1.title"
    fake.registerMatches({ kind: "css", value: "h1.title" }, [
      { index: 0, role: "heading", name: "Welcome", tag: "h1", backendNodeId: 604, text: "Welcome" },
    ]);
    const getRes = await dispatchRequest(fake.asConnection(), {
      method: "get",
      attribute: "text",
      selector: "h1.title",
    });
    assert.equal(getRes.error, undefined);
    assert.equal(getRes.result?.value, "Welcome");

    // 5. select by CSS selector
    fake.registerMatches({ kind: "css", value: "select#country" }, [
      { index: 0, role: "combobox", name: "Country", tag: "select", backendNodeId: 605 },
    ]);
    const selectRes = await dispatchRequest(fake.asConnection(), {
      method: "select",
      selector: "select#country",
      value: "us",
    });
    assert.equal(selectRes.error, undefined);
    assert.equal(fake.selectByNode.get(605), "us");

    // Verify trace recorded structured locator metadata for semantic actions
    const fillAction = session.timeline.find((e) => e.type === "action" && e.action === "fill");
    assert.ok(fillAction && fillAction.type === "action");
    assert.deepEqual(fillAction.locator, { kind: "label", value: "Email" });
    assert.equal(fillAction.value, "a@b.com");
    fake.tabManager.traceStop();
  });

  it("evaluates locators in the active frame context and fails cleanly when frame context is gone", async () => {
    const fake = new LocatorFakeCdp();
    const tab = fake.tabManager.getTab(fake.target.id)!;
    tab.activeFrameId = "frame-1";
    fake.registerMatches({ kind: "css", value: "button.inside" }, [
      { index: 0, role: "button", name: "Inside", tag: "button", backendNodeId: 701 },
    ]);

    const okRes = await dispatchRequest(fake.asConnection(), {
      method: "click",
      selector: "button.inside",
    });
    assert.equal(okRes.error, undefined);
    const docEval = fake.calls.find(
      (c) => c.method === "Runtime.evaluate" && c.params.expression === "document",
    );
    assert.equal(docEval?.params.contextId, 404);

    // Missing execution context -> actionable error
    tab.activeFrameId = "frame-gone";
    const failRes = await dispatchRequest(fake.asConnection(), {
      method: "click",
      selector: "button.inside",
    });
    assert.ok(failRes.error);
    assert.match(failRes.error.message, /Active frame \(frame-gone\) has no execution context/);
  });

  it("preserves page-level get url and get title without requiring a target", async () => {
    const fake = new LocatorFakeCdp();
    const urlRes = await dispatchRequest(fake.asConnection(), { method: "get", attribute: "url" });
    assert.equal(urlRes.result?.value, "https://example.test/form");
    const titleRes = await dispatchRequest(fake.asConnection(), { method: "get", attribute: "title" });
    assert.equal(titleRes.result?.value, "Locator Test");
  });
});
