/**
 * Shadow DOM refs (upstream #181).
 *
 * `snap` walks into shadow roots and hands out refs, but XPath cannot cross a
 * shadow boundary — and buildDomTree's boundary-stopped xpath is not even a
 * valid path *within* the shadow root, because the segment sitting directly
 * under the root is dropped before the loop breaks. So a ref inside a shadow
 * tree carries a chain of per-root paths instead, resolved by descending
 * `document -> host.shadowRoot -> ... -> element`.
 *
 * The chain is built in the page (buildDomTree), where `getRootNode().host` is
 * available; these tests cover the daemon side of it (pass-through and
 * resolution) and the shape the resolver expects. The producer side is covered
 * by shadow-dom.browser.test.ts, which runs a real page.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  convertBuildDomTreeResult,
  parseRef,
  resolveBackendNodeIdByShadowPath,
} from "../command-dispatch.js";
import type { CdpConnection } from "../cdp-connection.js";
import { TabStateManager } from "../tab-state.js";

type El = {
  tagName: string;
  xpath: string | null;
  shadowPath?: string[];
  attributes?: Record<string, string>;
  children: string[];
  shadowRoot?: boolean;
  highlightIndex?: number;
};

function element(node: Partial<El> & { tagName: string; children?: string[] }): El {
  return {
    xpath: null,
    attributes: {},
    children: [],
    ...node,
  } as El;
}

describe("convertBuildDomTreeResult shadow refs", () => {
  const result = {
    rootId: "root",
    map: {
      root: element({ tagName: "body", xpath: "html/body", children: ["host", "plain"] }),
      host: element({ tagName: "div", xpath: "html/body/div[1]", shadowRoot: true, children: ["inner"] }),
      // `xpath` lost the top-level shadow child; the chain carries the full path.
      inner: element({
        tagName: "input",
        xpath: "form/input[1]",
        shadowPath: ["html/body/div[1]", "form[1]/input[1]"],
        highlightIndex: 13,
        attributes: { type: "text" },
      }),
      plain: element({
        tagName: "button",
        xpath: "html/body/button[1]",
        highlightIndex: 8,
        attributes: {},
      }),
    },
  };

  it("passes the chain through in the interactive-only path", () => {
    const snapshot = convertBuildDomTreeResult(result as never, {
      interactiveOnly: true,
      compact: false,
    });

    assert.deepEqual(snapshot.refs["13"].shadowPath, ["html/body/div[1]", "form[1]/input[1]"]);
    assert.equal(snapshot.refs["8"].shadowPath, undefined);
  });

  it("passes the chain through in the tree path", () => {
    const snapshot = convertBuildDomTreeResult(result as never, {
      interactiveOnly: false,
      compact: false,
    });

    assert.deepEqual(snapshot.refs["13"].shadowPath, ["html/body/div[1]", "form[1]/input[1]"]);
    assert.equal(snapshot.refs["8"].shadowPath, undefined);
  });

  it("does not invent a chain for a light-DOM ref under a shadow host", () => {
    // A node projected through a <slot> belongs to the document tree, so the
    // page never gives it a chain. Rebuilding one from ancestry used to produce
    // a chain the resolver could not follow, breaking a ref that the plain
    // xpath resolved.
    const projected = {
      rootId: "root",
      map: {
        root: element({ tagName: "body", xpath: "html/body", children: ["host"] }),
        host: element({
          tagName: "div",
          xpath: "html/body/div[1]",
          shadowRoot: true,
          children: ["slotted", "inner"],
        }),
        slotted: element({ tagName: "span", xpath: "html/body/div[1]/span[1]", highlightIndex: 3 }),
        inner: element({
          tagName: "slot",
          xpath: "slot",
          shadowPath: ["html/body/div[1]", "slot[1]"],
          highlightIndex: 4,
        }),
      },
    };

    const snapshot = convertBuildDomTreeResult(projected as never, {
      interactiveOnly: true,
      compact: false,
    });

    assert.equal(snapshot.refs["3"].shadowPath, undefined);
    assert.deepEqual(snapshot.refs["4"].shadowPath, ["html/body/div[1]", "slot[1]"]);
  });
});

/** Records CDP traffic; only the DOM/Runtime methods used by ref resolution. */
class RefCdp {
  readonly calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  /** What the shadow expression evaluates to. */
  shadowObjectId: string | null = "shadow-object-1";
  backendNodeId = 4242;
  /** Set to make the in-page expression throw (e.g. an unparsable selector). */
  exceptionDescription: string | null = null;

  async sessionCommand<T = unknown>(targetId: string, method: string, params: Record<string, unknown> = {}): Promise<T> {
    this.calls.push({ method, params });
    if (method === "Runtime.evaluate") {
      if (this.exceptionDescription) {
        // Mirrors CDP: a throwing expression still returns a `result` — the
        // thrown value, with an objectId of its own.
        return {
          result: { objectId: "error-object" },
          exceptionDetails: { text: "Uncaught", exception: { description: this.exceptionDescription } },
        } as T;
      }
      return { result: { objectId: this.shadowObjectId } } as T;
    }
    if (method === "DOM.describeNode") {
      return { node: { backendNodeId: this.backendNodeId } } as T;
    }
    if (method === "DOM.performSearch") {
      return { searchId: "s1", resultCount: 1 } as T;
    }
    if (method === "DOM.getSearchResults") {
      return { nodeIds: [7] } as T;
    }
    if (method === "DOM.getDocument") {
      return { root: { nodeId: 1 } } as T;
    }
    if (method === "DOM.discardSearchResults") {
      return {} as T;
    }
    return {} as T;
  }
}

function tabWith(refs: Record<string, unknown>) {
  const manager = new TabStateManager();
  const tab = manager.addTab("target-shadow");
  Object.assign(tab.refs, refs);
  return tab;
}

describe("parseRef", () => {
  it("resolves a shadow ref through shadowRoot descent, not DOM.performSearch", async () => {
    const cdp = new RefCdp();
    const tab = tabWith({
      "13": { xpath: "form/input[1]", shadowPath: ["html/body/div[1]", "form[1]/input[1]"], role: "textbox", tagName: "input" },
    });

    const backendDOMNodeId = await parseRef(cdp as unknown as CdpConnection, "target-shadow", tab, "13");

    assert.equal(backendDOMNodeId, 4242);
    assert.deepEqual(cdp.calls.map((call) => call.method), [
      "Runtime.evaluate",
      "DOM.describeNode",
    ]);
    // A second call must reuse the cached backend node id.
    await parseRef(cdp as unknown as CdpConnection, "target-shadow", tab, "13");
    assert.equal(cdp.calls.length, 2);

    const expression = String(cdp.calls[0].params.expression);
    assert.equal(cdp.calls[0].params.returnByValue, false);
    // The chain travels as JSON and is turned into CSS in the page.
    assert.ok(expression.includes('["html/body/div[1]","form[1]/input[1]"]'));
    assert.match(expression, /querySelector/);
    assert.match(expression, /shadowRoot/);
    assert.match(expression, /nth-of-type/);
    // No regex literal may survive in the generated code: backslashes inside a
    // template literal get eaten (a `\\d` in the source reaches the page as `d`).
    assert.doesNotMatch(expression, /exec\(segment\)/);
  });

  it("keeps the xpath path for light-DOM refs", async () => {
    const cdp = new RefCdp();
    const tab = tabWith({
      "8": { xpath: "html/body/button[1]", role: "button", tagName: "button" },
    });

    const backendDOMNodeId = await parseRef(cdp as unknown as CdpConnection, "target-shadow", tab, "8");

    assert.equal(backendDOMNodeId, 4242);
    const methods = cdp.calls.map((call) => call.method);
    assert.ok(methods.includes("DOM.performSearch"), "light refs must stay on the xpath path");
    assert.ok(!methods.includes("Runtime.evaluate"), "no JS evaluation for plain refs");
  });

  it("explains a stale shadow path instead of resolving nothing", async () => {
    const cdp = new RefCdp();
    cdp.shadowObjectId = null;
    const tab = tabWith({
      "13": { shadowPath: ["html/body/div[1]", "form[1]/input[1]"], role: "textbox" },
    });

    await assert.rejects(
      parseRef(cdp as unknown as CdpConnection, "target-shadow", tab, "13"),
      /shadow path no longer resolves.*Run snapshot again/,
    );
  });
});

describe("resolveBackendNodeIdByShadowPath", () => {
  it("converts the resolved element into a backend node id", async () => {
    const cdp = new RefCdp();
    const id = await resolveBackendNodeIdByShadowPath(
      cdp as unknown as CdpConnection,
      "target-shadow",
      "13",
      ["html/body/div[1]", "form[1]/input[1]"],
    );

    assert.equal(id, 4242);
    // `DOM.describeNode` takes the remote object directly. `DOM.requestNode`
    // would first have to turn an objectId into a frontend node id, which is a
    // second round-trip and an extra failure mode for no gain.
    const described = cdp.calls.find((call) => call.method === "DOM.describeNode");
    assert.deepEqual(described?.params, { objectId: "shadow-object-1" });
  });

  it("fails loudly when the element is not a node", async () => {
    const cdp = new RefCdp();
    cdp.backendNodeId = undefined as unknown as number;

    await assert.rejects(
      resolveBackendNodeIdByShadowPath(cdp as unknown as CdpConnection, "target-shadow", "13", [
        "html/body/div[1]",
      ]),
      /no backend node id/,
    );
  });

  it("surfaces the page-side error instead of an opaque describeNode failure", async () => {
    const cdp = new RefCdp();
    cdp.exceptionDescription = "SyntaxError: Failed to execute 'querySelector' on 'Document': 'div[' is not a valid selector";

    await assert.rejects(
      resolveBackendNodeIdByShadowPath(cdp as unknown as CdpConnection, "target-shadow", "13", [
        "html/body/div[1]",
        "div[",
      ]),
      /could not be evaluated.*SyntaxError.*Run snapshot again/,
    );
  });

  it("sends the sibling index through as nth-of-type so same-tag siblings stay distinct", async () => {
    const cdp = new RefCdp();
    // Two same-tag children directly under a shadow root must stay distinct:
    // without an index both segments collapse onto the first one and the click
    // lands on the wrong element with no error.
    await resolveBackendNodeIdByShadowPath(cdp as unknown as CdpConnection, "target-shadow", "13", [
      "html/body/div[1]",
      "div[2]",
      "span[1]",
    ]);

    const script = String(cdp.calls[0].params.expression);
    const seen: string[] = [];
    const target = { shadowRoot: null };
    const middle = { shadowRoot: { querySelector: (selector: string) => (seen.push(selector), target) } };
    const first = { shadowRoot: { querySelector: (selector: string) => (seen.push(selector), middle) } };
    const fakeDocument = { querySelector: (selector: string) => (seen.push(selector), first) };

    // The expression is a self-invoking arrow function; run it against a stub
    // document to observe the selectors it actually asks for.
    const run = new Function("document", `return ${script}`) as (doc: unknown) => unknown;
    assert.equal(run(fakeDocument), target);
    assert.deepEqual(seen, ["html > body > div:nth-of-type(1)", "div:nth-of-type(2)", "span:nth-of-type(1)"]);
  });
});
