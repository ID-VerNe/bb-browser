import { describe, it } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import type { CdpConnection } from "../cdp-connection.js";
import { dispatchRequest } from "../command-dispatch.js";
import { TabState } from "../tab-state.js";

async function withServer(
  handler: http.RequestListener,
  fn: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as AddressInfo;
  try {
    await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

function createNoChromeCdp(): CdpConnection {
  return {
    allowedDomains: undefined,
    ensurePageTarget: async () => {
      throw new Error("ensurePageTarget must NOT be called in direct URL read mode");
    },
  } as unknown as CdpConnection;
}

function createMockTabCdp(page: { url: string; title: string; html: string }): {
  cdp: CdpConnection;
  tab: TabState;
} {
  const targetId = "target-read-1";
  let seq = 0;
  const tab = new TabState("rd01", targetId, () => ++seq);
  tab.lastUrl = page.url;

  const cdp = {
    allowedDomains: undefined,
    tabManager: {
      get: (id: string) => (id === targetId ? tab : undefined),
      getTab: (id: string) => (id === targetId ? tab : undefined),
      shortId: () => "rd01",
      getShortId: () => "rd01",
    },
    ensurePageTarget: async () => ({ id: targetId, url: page.url, title: page.title }),
    evaluate: async (_tid: string, expression: string) => {
      if (expression.includes("const sel =")) {
        const match = expression.match(/const sel = ([^;]+);/);
        const sel = match ? (JSON.parse(match[1]) as string | null) : null;
        if (sel === "#missing") {
          return { error: "Selector not found: #missing" };
        }
        if (sel === "#scoped") {
          return {
            url: page.url,
            title: page.title,
            html: '<section id="scoped"><h2>Scoped Heading</h2><p>Scoped body text.</p></section>',
          };
        }
        return { url: page.url, title: page.title, html: page.html };
      }
      // Challenge detection probe
      return null;
    },
    sessionCommand: async () => ({}),
  } as unknown as CdpConnection;

  return { cdp, tab };
}

describe("daemon dispatchRequest read command", () => {
  it("direct URL mode fetches without touching CDP/Chrome and wraps with content boundaries", async () => {
    await withServer(
      (_req, res) => {
        res.writeHead(200, { "Content-Type": "text/markdown" });
        res.end("# Direct Doc\n\n## Intro\n\nClean markdown.\n\n## Details\n\nMore info.");
      },
      async (baseUrl) => {
        const cdp = createNoChromeCdp();
        const nonce = "deadbeef0123456789abcdef01234567";
        const res = await dispatchRequest(
          cdp,
          { method: "read", url: `${baseUrl}/doc`, filter: "Intro" },
          {
            allowedDomains: ["127.0.0.1"],
            contentBoundaryNonce: nonce,
          },
        );

        assert.equal(res.error, undefined);
        assert.ok(res.result);
        assert.equal(res.result.source, "markdown");
        assert.ok(res.result.content?.startsWith(`<<<BB_BROWSER_UNTRUSTED_CONTENT nonce="${nonce}" type="read" origin="${baseUrl}">>>`));
        assert.ok(res.result.content?.includes("## Intro"));
        assert.ok(!res.result.content?.includes("## Details"));
        assert.ok(res.result.content?.endsWith(`<<<END_BB_BROWSER_UNTRUSTED_CONTENT nonce="${nonce}">>>`));
      },
    );
  });

  it("enforces --allowed-domains on initial URL and across HTTP redirects before reading body", async () => {
    await withServer(
      (req, res) => {
        if (req.url === "/hop") {
          res.writeHead(302, { Location: "https://blocked.example.com/secret.md" });
          res.end();
          return;
        }
        res.writeHead(200, { "Content-Type": "text/markdown" });
        res.end("# Ok");
      },
      async (baseUrl) => {
        const cdp = createNoChromeCdp();

        // Initial URL blocked
        const blockedInitial = await dispatchRequest(
          cdp,
          { method: "read", url: "https://evil.example.com/page" },
          { allowedDomains: ["127.0.0.1"] },
        );
        assert.ok(blockedInitial.error);
        assert.match(blockedInitial.error.message, /blocked by --allowed-domains/);

        // Redirect hop blocked
        const blockedRedirect = await dispatchRequest(
          cdp,
          { method: "read", url: `${baseUrl}/hop` },
          { allowedDomains: ["127.0.0.1"] },
        );
        assert.ok(blockedRedirect.error);
        assert.match(blockedRedirect.error.message, /blocked\.example\.com.*blocked by --allowed-domains/);
      },
    );
  });

  it("active-tab mode extracts readable Markdown, supports --selector, --outline, --filter, --raw, and content boundaries", async () => {
    const html = `<!doctype html>
      <html>
        <head><title>Tab Article</title></head>
        <body>
          <nav><a href="/nav">Nav Item</a></nav>
          <article>
            <h1>Main Title</h1>
            <p>Article intro.</p>
            <h2>Auth Section</h2>
            <p>OAuth details.</p>
            <h2>Footer Notes</h2>
            <p>Extra notes.</p>
          </article>
        </body>
      </html>`;
    const { cdp } = createMockTabCdp({
      url: "https://app.example.com/wiki/page",
      title: "Tab Article",
      html,
    });

    // Standard readable extraction
    const standard = await dispatchRequest(cdp, { method: "read", tabId: "rd01" });
    assert.equal(standard.error, undefined);
    assert.equal(standard.result?.source, "tab");
    assert.equal(standard.result?.title, "Tab Article");
    assert.ok(standard.result?.content?.includes("# Main Title"));
    assert.ok(!standard.result?.content?.includes("Nav Item"));

    // --outline
    const outlineRes = await dispatchRequest(cdp, { method: "read", tabId: "rd01", outline: true });
    assert.equal(outlineRes.error, undefined);
    assert.equal(
      outlineRes.result?.content,
      "# Main Title\n  ## Auth Section\n  ## Footer Notes",
    );

    // --filter
    const filterRes = await dispatchRequest(cdp, { method: "read", tabId: "rd01", filter: "Auth" });
    assert.equal(filterRes.error, undefined);
    assert.ok(filterRes.result?.content?.includes("## Auth Section"));
    assert.ok(!filterRes.result?.content?.includes("## Footer Notes"));

    // --selector
    const scopedRes = await dispatchRequest(cdp, { method: "read", tabId: "rd01", selector: "#scoped" });
    assert.equal(scopedRes.error, undefined);
    assert.ok(scopedRes.result?.content?.includes("## Scoped Heading"));

    // missing --selector
    const missingSel = await dispatchRequest(cdp, { method: "read", tabId: "rd01", selector: "#missing" });
    assert.ok(missingSel.error);
    assert.match(missingSel.error.message, /Selector not found/);

    // --raw with --content-boundaries
    const nonce = "00112233445566778899aabbccddeeff";
    const rawRes = await dispatchRequest(
      cdp,
      { method: "read", tabId: "rd01", raw: true },
      { contentBoundaryNonce: nonce },
    );
    assert.equal(rawRes.error, undefined);
    assert.equal(rawRes.result?.source, "raw");
    assert.ok(rawRes.result?.content?.includes("<h1>Main Title</h1>"));
    assert.ok(rawRes.result?.content?.includes(`nonce="${nonce}"`));
  });

  it("forwards --selector and returns source: 'text' in direct-URL mode, and rejects ReDoS filters before fetch or CDP", async () => {
    let fetchHits = 0;
    await withServer(
      (req, res) => {
        fetchHits += 1;
        if (req.url === "/plain") {
          res.writeHead(200, { "Content-Type": "text/plain" });
          res.end("hello plain");
          return;
        }
        res.writeHead(200, { "Content-Type": "text/html" });
        res.end("<html><body><div id='keep'><h2>Kept</h2></div><div id='drop'>Dropped</div></body></html>");
      },
      async (baseUrl) => {
        const cdp = createNoChromeCdp();

        // Early ReDoS filter rejection before HTTP fetch
        const badDirect = await dispatchRequest(cdp, {
          method: "read",
          url: `${baseUrl}/doc`,
          filter: "(a+)+$",
        });
        assert.ok(badDirect.error);
        assert.match(badDirect.error.message, /unsafe regex/i);
        assert.equal(fetchHits, 0);

        // Direct URL with --selector
        const selRes = await dispatchRequest(cdp, {
          method: "read",
          url: `${baseUrl}/doc`,
          selector: "#keep",
        });
        assert.equal(selRes.error, undefined);
        assert.equal(selRes.result?.content, "## Kept");

        // Direct URL plain text returns source: "text"
        const plainRes = await dispatchRequest(cdp, {
          method: "read",
          url: `${baseUrl}/plain`,
        });
        assert.equal(plainRes.error, undefined);
        assert.equal(plainRes.result?.source, "text");
        assert.equal(plainRes.result?.content, "hello plain");
      },
    );

    // Active-tab ReDoS filter rejection fails fast before CDP evaluation
    let cdpCalled = false;
    const { cdp: tabCdp } = createMockTabCdp({
      url: "https://example.com",
      title: "T",
      html: "<h1>Hello</h1>",
    });
    const origSend = tabCdp.sessionCommand.bind(tabCdp);
    tabCdp.sessionCommand = (async (...args: Parameters<typeof origSend>) => {
      cdpCalled = true;
      return origSend(...args);
    }) as typeof tabCdp.sessionCommand;

    const badTab = await dispatchRequest(tabCdp, {
      method: "read",
      tabId: "rd01",
      filter: "(a+)+$",
    });
    assert.ok(badTab.error);
    assert.match(badTab.error.message, /unsafe regex/i);
    assert.equal(cdpCalled, false);
  });
});
