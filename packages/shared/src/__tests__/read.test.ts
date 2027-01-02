import { describe, it } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import {
  buildLlmsCandidateUrls,
  buildMarkdownFallbackUrl,
  extractMarkdownOutline,
  extractReadableMarkdown,
  fetchReadableUrl,
  filterMarkdownSections,
  formatOutline,
  htmlToMarkdown,
  normalizeDirectReadUrl,
  postProcessReadContent,
} from "../read.js";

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

describe("HTML-to-Markdown and readability extraction", () => {
  it("strips navigation, scripts, styles, and hidden chrome while keeping article content", () => {
    const html = `<!doctype html>
      <html>
        <head>
          <title>Guide &amp; Reference</title>
          <style>body { color: red; }</style>
          <script>const x = "<p>ignored</p>";</script>
        </head>
        <body>
          <header><nav><a href="/home">Home</a><a href="/pricing">Pricing</a></nav></header>
          <aside class="sidebar">Sidebar Links</aside>
          <article>
            <h1>Getting Started</h1>
            <p>Read the <a href="/docs/intro">intro guide</a> for <strong>fast</strong> setup &mdash; it&#39;s easy.</p>
            <p hidden>Hidden secret paragraph</p>
            <div style="display: none">Also hidden</div>
            <h2>Code Example</h2>
            <pre><code class="language-ts">const greeting = "hello";\nconsole.log(greeting);</code></pre>
            <ul>
              <li>First item</li>
              <li>Second item
                <ul><li>Nested item</li></ul>
              </li>
            </ul>
            <blockquote><p>Important note here.</p></blockquote>
            <table>
              <thead><tr><th>Flag</th><th>Meaning</th></tr></thead>
              <tbody><tr><td><code>--outline</code></td><td>Heading tree</td></tr></tbody>
            </table>
          </article>
          <footer>Copyright 2026</footer>
        </body>
      </html>`;

    const res = extractReadableMarkdown(html, { baseUrl: "https://docs.example.com/start" });
    assert.equal(res.title, "Guide & Reference");
    assert.ok(res.markdown.includes("# Getting Started"));
    assert.ok(
      res.markdown.includes("[intro guide](https://docs.example.com/docs/intro)"),
      `Expected resolved link, got:\n${res.markdown}`,
    );
    assert.ok(res.markdown.includes("**fast** setup — it's easy."));
    assert.ok(res.markdown.includes("```ts\nconst greeting = \"hello\";\nconsole.log(greeting);\n```"));
    assert.ok(res.markdown.includes("- First item"));
    assert.ok(res.markdown.includes("  - Nested item"));
    assert.ok(res.markdown.includes("> Important note here."));
    assert.ok(res.markdown.includes("| Flag | Meaning |"));
    assert.ok(res.markdown.includes("| `--outline` | Heading tree |"));

    // Boilerplate and hidden elements must be absent
    assert.ok(!res.markdown.includes("Pricing"));
    assert.ok(!res.markdown.includes("Sidebar Links"));
    assert.ok(!res.markdown.includes("Copyright 2026"));
    assert.ok(!res.markdown.includes("Hidden secret"));
    assert.ok(!res.markdown.includes("Also hidden"));
    assert.ok(!res.markdown.includes("color: red"));
  });

  it("preserves scoped fragment content when scoped=true (for --selector)", () => {
    const fragment = `<nav class="local-nav"><h2>Section Nav</h2><a href="/a">Link A</a></nav>`;
    const md = htmlToMarkdown(fragment, { baseUrl: "https://example.com", scoped: true });
    assert.ok(md.includes("## Section Nav"));
    assert.ok(md.includes("[Link A](https://example.com/a)"));
  });

  it("skips javascript: links and handles ordered lists with start attribute", () => {
    const html = `<main><ol start="3"><li>Third</li><li>Fourth</li></ol><p><a href="javascript:alert(1)">Click</a></p></main>`;
    const md = htmlToMarkdown(html);
    assert.ok(md.includes("3. Third"));
    assert.ok(md.includes("4. Fourth"));
    assert.ok(md.includes("Click"));
    assert.ok(!md.includes("javascript:"));
  });
});

describe("Outline and section filtering", () => {
  const sampleMd = [
    "# Documentation",
    "Overview paragraph.",
    "",
    "## Installation",
    "Run npm install.",
    "",
    "### Requirements",
    "Node 20+ required.",
    "```bash",
    "# comment inside code block should not be a heading",
    "npm i @id-verne/bb-browser",
    "```",
    "",
    "## Security",
    "Use --allowed-domains to restrict hosts.",
  ].join("\n");

  it("extracts heading tree while ignoring # comments inside fenced code blocks", () => {
    const outline = extractMarkdownOutline(sampleMd);
    assert.deepEqual(outline, [
      { level: 1, text: "Documentation" },
      { level: 2, text: "Installation" },
      { level: 3, text: "Requirements" },
      { level: 2, text: "Security" },
    ]);

    const formatted = formatOutline(outline);
    assert.equal(
      formatted,
      [
        "# Documentation",
        "  ## Installation",
        "    ### Requirements",
        "  ## Security",
      ].join("\n"),
    );
  });

  it("filters matching sections and includes nested sub-headings under matched parent", () => {
    const filtered = filterMarkdownSections(sampleMd, "installation");
    assert.ok(filtered.includes("## Installation"));
    assert.ok(filtered.includes("### Requirements"));
    assert.ok(filtered.includes("Node 20+ required."));
    assert.ok(!filtered.includes("## Security"));
  });

  it("returns raw content untouched when raw=true", () => {
    const res = postProcessReadContent("<h1>Raw</h1>", { raw: true, outline: true, filter: "foo" });
    assert.equal(res.content, "<h1>Raw</h1>");
    assert.equal(res.outline, undefined);
  });
});

describe("URL helpers", () => {
  it("normalizes direct read URLs and rejects non-HTTP(S) schemes", () => {
    assert.equal(normalizeDirectReadUrl("example.com/docs"), "https://example.com/docs");
    assert.throws(() => normalizeDirectReadUrl("file:///etc/passwd"), /only supports http/);
    assert.throws(() => normalizeDirectReadUrl("javascript:alert(1)"), /only supports http/);
  });

  it("builds nearest-ancestor llms.txt and llms-full.txt candidate URLs", () => {
    assert.deepEqual(
      buildLlmsCandidateUrls("https://docs.example.com/a/b/intro.html", "index"),
      [
        "https://docs.example.com/a/b/llms.txt",
        "https://docs.example.com/a/llms.txt",
        "https://docs.example.com/llms.txt",
      ],
    );
    assert.deepEqual(
      buildLlmsCandidateUrls("https://docs.example.com/a/b", "full"),
      [
        "https://docs.example.com/a/b/llms-full.txt",
        "https://docs.example.com/a/llms-full.txt",
        "https://docs.example.com/llms-full.txt",
      ],
    );
  });

  it("builds .md fallback URLs cleanly", () => {
    assert.equal(buildMarkdownFallbackUrl("https://example.com/docs/intro"), "https://example.com/docs/intro.md");
    assert.equal(buildMarkdownFallbackUrl("https://example.com/docs/intro.html"), "https://example.com/docs/intro.md");
    assert.equal(buildMarkdownFallbackUrl("https://example.com/docs/"), "https://example.com/docs/index.md");
    assert.equal(buildMarkdownFallbackUrl("https://example.com/docs/intro.md"), undefined);
  });
});

describe("Direct URL fetch (negotiation, .md fallback, llms.txt, caps, allowlist)", () => {
  it("negotiates Accept: text/markdown directly", async () => {
    let receivedAccept = "";
    await withServer(
      (req, res) => {
        receivedAccept = req.headers.accept ?? "";
        res.writeHead(200, { "Content-Type": "text/markdown; charset=utf-8" });
        res.end("# Negotiated\n\nHello from Markdown!");
      },
      async (baseUrl) => {
        const result = await fetchReadableUrl(`${baseUrl}/docs/page`);
        assert.match(receivedAccept, /text\/markdown/);
        assert.equal(result.source, "markdown");
        assert.equal(result.content, "# Negotiated\n\nHello from Markdown!");
      },
    );
  });

  it("falls back to .md suffix when primary URL returns HTML", async () => {
    await withServer(
      (req, res) => {
        if (req.url === "/docs/guide.md") {
          res.writeHead(200, { "Content-Type": "text/markdown" });
          res.end("# Guide MD\n\nDirect markdown file.");
          return;
        }
        res.writeHead(200, { "Content-Type": "text/html" });
        res.end("<html><body><article><h1>Guide HTML</h1></article></body></html>");
      },
      async (baseUrl) => {
        const result = await fetchReadableUrl(`${baseUrl}/docs/guide`);
        assert.equal(result.source, "md-fallback");
        assert.equal(result.url, `${baseUrl}/docs/guide.md`);
        assert.ok(result.content.includes("# Guide MD"));
      },
    );
  });

  it("discovers nearest-ancestor llms.txt (--llms index) and llms-full.txt (--llms full)", async () => {
    await withServer(
      (req, res) => {
        if (req.url === "/docs/llms.txt") {
          res.writeHead(200, { "Content-Type": "text/plain" });
          res.end("# Docs Index\n\n- [Guide](/docs/guide.md)");
          return;
        }
        if (req.url === "/llms-full.txt") {
          res.writeHead(200, { "Content-Type": "text/markdown" });
          res.end("# Full Corpus\n\nAll documentation.");
          return;
        }
        res.writeHead(404, { "Content-Type": "text/html" });
        res.end("<!doctype html><html><body>Not found</body></html>");
      },
      async (baseUrl) => {
        const idx = await fetchReadableUrl(`${baseUrl}/docs/api/v2/page`, { llms: "index" });
        assert.equal(idx.source, "llms-index");
        assert.equal(idx.url, `${baseUrl}/docs/llms.txt`);
        assert.ok(idx.content.includes("# Docs Index"));

        const full = await fetchReadableUrl(`${baseUrl}/docs/api/v2/page`, { llms: "full" });
        assert.equal(full.source, "llms-full");
        assert.equal(full.url, `${baseUrl}/llms-full.txt`);
        assert.ok(full.content.includes("# Full Corpus"));
      },
    );
  });

  it("honors --require-md when only HTML is available", async () => {
    await withServer(
      (req, res) => {
        if (req.url?.endsWith(".md")) {
          res.writeHead(404);
          res.end("Not Found");
          return;
        }
        res.writeHead(200, { "Content-Type": "text/html" });
        res.end("<html><body><main><h1>Only HTML</h1></main></body></html>");
      },
      async (baseUrl) => {
        await assert.rejects(
          () => fetchReadableUrl(`${baseUrl}/page`, { requireMd: true }),
          /--require-md/,
        );

        const htmlRes = await fetchReadableUrl(`${baseUrl}/page`);
        assert.equal(htmlRes.source, "html");
        assert.ok(htmlRes.content.includes("# Only HTML"));

        const rawRes = await fetchReadableUrl(`${baseUrl}/page`, { raw: true });
        assert.equal(rawRes.source, "raw");
        assert.ok(rawRes.content.includes("<h1>Only HTML</h1>"));
      },
    );
  });

  it("enforces redirect hop cap, response byte size cap, and timeout cap", async () => {
    await withServer(
      (req, res) => {
        if (req.url === "/loop") {
          res.writeHead(302, { Location: "/loop" });
          res.end();
          return;
        }
        if (req.url === "/huge") {
          res.writeHead(200, { "Content-Type": "text/markdown" });
          res.end("x".repeat(4096));
          return;
        }
        if (req.url === "/slow") {
          setTimeout(() => {
            if (!res.destroyed) {
              res.writeHead(200, { "Content-Type": "text/markdown" });
              res.end("late");
            }
          }, 500);
          return;
        }
        res.writeHead(404);
        res.end();
      },
      async (baseUrl) => {
        await assert.rejects(
          () => fetchReadableUrl(`${baseUrl}/loop`, { maxRedirects: 2 }),
          /Too many redirects \(max 2\)/,
        );
        await assert.rejects(
          () => fetchReadableUrl(`${baseUrl}/huge`, { maxBytes: 1024 }),
          /exceeded maximum size of 1024 bytes/,
        );
        await assert.rejects(
          () => fetchReadableUrl(`${baseUrl}/slow`, { timeoutMs: 80 }),
          /timed out/,
        );
      },
    );
  });

  it("validates assertUrlAllowed on every redirect hop before reading blocked target", async () => {
    let blockedTargetFetched = false;
    await withServer(
      (req, res) => {
        if (req.url === "/redirect-evil") {
          res.writeHead(302, { Location: "https://evil.example.org/secret" });
          res.end("redirect body");
          return;
        }
        blockedTargetFetched = true;
        res.writeHead(200, { "Content-Type": "text/markdown" });
        res.end("secret");
      },
      async (baseUrl) => {
        const checkedUrls: string[] = [];
        await assert.rejects(
          () =>
            fetchReadableUrl(`${baseUrl}/redirect-evil`, {
              assertUrlAllowed: (hopUrl) => {
                checkedUrls.push(hopUrl);
                if (new URL(hopUrl).hostname !== "127.0.0.1") {
                  throw new Error(`Domain "${new URL(hopUrl).hostname}" is blocked by --allowed-domains (127.0.0.1)`);
                }
              },
            }),
          /blocked by --allowed-domains/,
        );
        assert.equal(blockedTargetFetched, false);
        assert.ok(checkedUrls.some((u) => u.includes("evil.example.org")));
      },
    );
  });

  it("supports direct-URL CSS selectors (tag, #id, .class, [attr], combinators, lists) and reports errors cleanly", async () => {
    await withServer(
      (req, res) => {
        if (req.url === "/plain") {
          res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
          res.end("Just plain text content.");
          return;
        }
        if (req.url === "/doc.md") {
          res.writeHead(200, { "Content-Type": "text/markdown" });
          res.end("# Markdown Doc");
          return;
        }
        res.writeHead(200, { "Content-Type": "text/html" });
        res.end(`<!doctype html>
          <html>
            <head><title>Selector Page</title></head>
            <body>
              <header><nav>Top Nav</nav></header>
              <div id="docs" class="container primary">
                <section data-section="api">
                  <h2>API Reference</h2>
                  <p class="intro">Direct selector match.</p>
                </section>
              </div>
              <aside>Sidebar</aside>
            </body>
          </html>`);
      },
      async (baseUrl) => {
        // Compound + child/descendant combinator + attribute selector
        const res = await fetchReadableUrl(`${baseUrl}/page`, {
          selector: 'div#docs.primary > section[data-section="api"]',
        });
        assert.equal(res.source, "html");
        assert.ok(res.content.includes("## API Reference"));
        assert.ok(res.content.includes("Direct selector match."));
        assert.ok(!res.content.includes("Top Nav"));
        assert.ok(!res.content.includes("Sidebar"));

        // Comma-separated selector list
        const listRes = await fetchReadableUrl(`${baseUrl}/page`, {
          selector: ".nonexistent, p.intro",
        });
        assert.equal(listRes.content, "Direct selector match.");

        // Missing selector
        await assert.rejects(
          () => fetchReadableUrl(`${baseUrl}/page`, { selector: "#does-not-exist" }),
          /Selector not found: #does-not-exist/,
        );

        // Unsupported pseudo-class recommends --tab
        await assert.rejects(
          () => fetchReadableUrl(`${baseUrl}/page`, { selector: "div:has(p)" }),
          /Unsupported CSS selector.*--tab/,
        );
        await assert.rejects(
          () => fetchReadableUrl(`${baseUrl}/page`, { selector: "li:nth-child(2)" }),
          /Unsupported CSS selector.*--tab/,
        );

        // Non-HTML plain text & Markdown reject --selector
        await assert.rejects(
          () => fetchReadableUrl(`${baseUrl}/plain`, { selector: "p" }),
          /Cannot apply --selector.*non-HTML/,
        );
        await assert.rejects(
          () => fetchReadableUrl(`${baseUrl}/doc.md`, { selector: "h1" }),
          /Cannot apply --selector.*non-HTML/,
        );

        // Plain-text without --selector returns source: "text"
        const plainRes = await fetchReadableUrl(`${baseUrl}/plain`);
        assert.equal(plainRes.source, "text");
        assert.equal(plainRes.content, "Just plain text content.");
      },
    );
  });

  it("preserves <header> inside <article>/<main>/<section> while still stripping top-level and banner/chrome headers", () => {
    const html = `<!doctype html>
      <html>
        <body>
          <header><nav><a href="/">Site Home</a></nav></header>
          <article>
            <header class="article-header">
              <h1>Article Headline</h1>
              <p>By Jane Doe</p>
            </header>
            <header role="banner"><p>Banner Chrome</p></header>
            <header class="site-header"><p>Site Chrome</p></header>
            <p>Main article body paragraph with enough text to be selected by readability.</p>
          </article>
        </body>
      </html>`;
    const result = extractReadableMarkdown(html);
    assert.ok(result.markdown.includes("# Article Headline"));
    assert.ok(result.markdown.includes("By Jane Doe"));
    assert.ok(result.markdown.includes("Main article body paragraph"));
    assert.ok(!result.markdown.includes("Site Home"));
    assert.ok(!result.markdown.includes("Banner Chrome"));
    assert.ok(!result.markdown.includes("Site Chrome"));
  });

  it("rejects ReDoS-prone and oversized --filter patterns while keeping literals, simple regexes, and benign syntax fallback", () => {
    const md = "# Auth\n\nLogin flow\n\n# Billing\n\nInvoices";

    // Normal literal and simple regex continue working
    assert.ok(filterMarkdownSections(md, "billing").includes("# Billing"));
    assert.ok(filterMarkdownSections(md, "auth|billing").includes("# Auth"));

    // Benign invalid regex syntax falls back to literal matching
    assert.equal(filterMarkdownSections("# Array [0]\n\nItem", "[0"), "# Array [0]\n\nItem");

    // Catastrophic backtracking patterns are rejected immediately
    const start = Date.now();
    assert.throws(() => filterMarkdownSections(md, "(a+)+$"), /unsafe regex/i);
    assert.throws(() => filterMarkdownSections(md, "(a|aa)+$"), /unsafe regex/i);
    assert.throws(() => filterMarkdownSections(md, "((a|b))+$"), /unsafe regex/i);
    assert.throws(() => filterMarkdownSections(md, "(a)\\1+"), /unsafe regex/i);
    assert.throws(() => filterMarkdownSections(md, "a".repeat(257)), /too long/i);
    assert.ok(Date.now() - start < 200);
  });
});
