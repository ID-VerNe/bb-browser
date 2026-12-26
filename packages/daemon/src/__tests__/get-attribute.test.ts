/**
 * Unit tests for getAttributeValue — `get html` must return the element's
 * outerHTML instead of looking up an attribute literally named "html" (#115).
 */

import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { dispatchRequest, getAttributeValue } from "../command-dispatch.js";
import { TabStateManager, type TabState } from "../tab-state.js";
import type { CdpConnection } from "../cdp-connection.js";
import type { RefInfo } from "@bb-browser/shared";

/** Minimal stand-in for a DOM element, only the members the snippets touch. */
class FakeHTMLElement {
  outerHTML: string;
  innerText: string;
  textContent: string;
  private attributes: Record<string, string>;

  constructor(outerHTML: string, innerText: string, attributes: Record<string, string> = {}) {
    this.outerHTML = outerHTML;
    this.innerText = innerText;
    this.textContent = innerText;
    this.attributes = attributes;
  }

  getAttribute(name: string): string | null {
    return this.attributes[name] ?? null;
  }
}

/**
 * Build a CdpConnection stub that runs the injected `functionDeclaration`
 * against `hostObject`, the way the renderer would.
 */
function createMockCdp(hostObject: unknown, tabManager?: TabStateManager): CdpConnection {
  return {
    tabManager,
    ensurePageTarget: async () => ({
      id: "target-115",
      type: "page",
      title: "Test",
      url: "http://example.com",
    }),
    sessionCommand: async <T = unknown>(
      _targetId: string,
      method: string,
      params: any = {},
    ): Promise<T> => {
      if (method === "DOM.resolveNode") {
        return { object: { objectId: "stub-object-id" } } as T;
      }
      if (method === "Runtime.callFunctionOn") {
        const fn = new Function(`return (${params.functionDeclaration});`)() as (
          this: unknown,
        ) => unknown;
        return { result: { value: fn.call(hostObject) } } as T;
      }
      throw new Error(`Unexpected CDP method in stub: ${method}`);
    },
    evaluate: async <T = unknown>(): Promise<T> => undefined as T,
  } as unknown as CdpConnection;
}

describe("getAttributeValue", () => {
  before(() => {
    // The text branch runs `this instanceof HTMLElement`; give the stub a
    // global to compare against, as a browser would provide.
    (globalThis as any).HTMLElement = FakeHTMLElement;
  });

  after(() => {
    delete (globalThis as any).HTMLElement;
  });

  it("returns the full outerHTML for get html", async () => {
    const link = new FakeHTMLElement(
      '<a id="link" href="side.html">side link</a>',
      "side link",
      { id: "link", href: "side.html" },
    );

    const value = await getAttributeValue(createMockCdp(link), "target-1", 19, "html");

    assert.equal(value, '<a id="link" href="side.html">side link</a>');
  });

  it("throws Element has no HTML for a non-Element object", async () => {
    const textNode = { textContent: "plain text" };

    await assert.rejects(
      getAttributeValue(createMockCdp(textNode), "target-1", 7, "html"),
      /Element has no HTML/,
    );
  });

  it("keeps get text reading the rendered text", async () => {
    const link = new FakeHTMLElement(
      '<a id="link" href="side.html">side link</a>',
      "  side link \n",
      { id: "link", href: "side.html" },
    );

    const value = await getAttributeValue(createMockCdp(link), "target-1", 19, "text");

    assert.equal(value, "side link");
  });

  it("reads live .value on form controls instead of static HTML attribute", async () => {
    const input = Object.assign(new FakeHTMLElement('<input value="initial">', "", { value: "initial" }), {
      tagName: "INPUT",
      value: "edited-live",
    });
    assert.equal(await getAttributeValue(createMockCdp(input), "target-1", 20, "value"), "edited-live");

    const textarea = Object.assign(new FakeHTMLElement("<textarea></textarea>", "", {}), {
      tagName: "TEXTAREA",
      value: "multiline\ntext",
    });
    assert.equal(await getAttributeValue(createMockCdp(textarea), "target-1", 21, "value"), "multiline\ntext");

    const select = Object.assign(new FakeHTMLElement("<select></select>", "", {}), {
      tagName: "SELECT",
      value: "us",
    });
    assert.equal(await getAttributeValue(createMockCdp(select), "target-1", 22, "value"), "us");

    const option = Object.assign(new FakeHTMLElement("<option></option>", "", {}), {
      tagName: "OPTION",
      value: "opt-1",
    });
    assert.equal(await getAttributeValue(createMockCdp(option), "target-1", 23, "value"), "opt-1");

    const progress = Object.assign(new FakeHTMLElement("<progress></progress>", "", {}), {
      tagName: "PROGRESS",
      value: 0.75,
    });
    assert.equal(await getAttributeValue(createMockCdp(progress), "target-1", 24, "value"), "0.75");

    const meter = Object.assign(new FakeHTMLElement("<meter></meter>", "", {}), {
      tagName: "METER",
      value: 42,
    });
    assert.equal(await getAttributeValue(createMockCdp(meter), "target-1", 25, "value"), "42");
  });

  it("falls back to getAttribute('value') for non-form elements", async () => {
    const li = Object.assign(new FakeHTMLElement('<li value="3">item</li>', "item", { value: "3" }), {
      tagName: "LI",
    });
    assert.equal(await getAttributeValue(createMockCdp(li), "target-1", 26, "value"), "3");

    const div = Object.assign(new FakeHTMLElement("<div>plain</div>", "plain", {}), {
      tagName: "DIV",
    });
    assert.equal(await getAttributeValue(createMockCdp(div), "target-1", 27, "value"), "");
  });
});

describe("dispatchRequest get html", () => {
  const tabManager = new TabStateManager();
  let tab: TabState;

  before(() => {
    (globalThis as any).HTMLElement = FakeHTMLElement;
    tab = tabManager.addTab("target-115");
  });

  after(() => {
    delete (globalThis as any).HTMLElement;
  });

  it("surfaces Element has no HTML as a structured error", async () => {
    tab.refs["7"] = {
      backendDOMNodeId: 7007,
      role: "StaticText",
      name: "plain text",
      tagName: "#text",
    } as RefInfo;

    const res = await dispatchRequest(createMockCdp({ textContent: "plain text" }, tabManager), {
      method: "get",
      tabId: tab.shortId,
      ref: "7",
      attribute: "html",
    });

    assert.ok(res.error, "should return an error instead of an empty value");
    assert.match(res.error!.message, /Element has no HTML/);
  });
});
