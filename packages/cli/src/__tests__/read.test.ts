import { describe, it } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import type { Request } from "@bb-browser/shared";
import { parseArgs } from "../parse-args.js";
import { buildReadRequest, readCommand } from "../commands/read.js";
import { CliUsageError } from "../cli-errors.js";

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

async function captureLogs(fn: () => Promise<void>): Promise<string[]> {
  const out: string[] = [];
  const orig = console.log;
  console.log = (...args: unknown[]) => {
    out.push(args.map((a) => String(a)).join(" "));
  };
  try {
    await fn();
  } finally {
    console.log = orig;
  }
  return out;
}

describe("read CLI flag parsing and request building", () => {
  it("parses all read flags cleanly", () => {
    const parsed = parseArgs([
      "node",
      "bb-browser",
      "read",
      "https://docs.example.com/guide",
      "--outline",
      "--filter",
      "Auth",
      "--selector",
      "#content",
      "--raw",
      "--json",
      "--llms",
      "index",
      "--require-md",
      "--tab",
      "t1",
    ]);

    assert.equal(parsed.command, "read");
    assert.deepEqual(parsed.args, ["https://docs.example.com/guide"]);
    assert.equal(parsed.flags.outline, true);
    assert.equal(parsed.flags.filter, "Auth");
    assert.equal(parsed.flags.selector, "#content");
    assert.equal(parsed.flags.raw, true);
    assert.equal(parsed.flags.json, true);
    assert.equal(parsed.flags.llms, "index");
    assert.equal(parsed.flags.requireMd, true);
    assert.equal(parsed.flags.tab, "t1");
  });

  it("requires --tab when no URL is given and validates --llms", () => {
    assert.throws(
      () => buildReadRequest(parseArgs(["node", "bb-browser", "read"])),
      CliUsageError,
    );
    assert.throws(
      () => buildReadRequest(parseArgs(["node", "bb-browser", "read", "https://example.com", "--llms", "invalid"])),
      CliUsageError,
    );
    assert.throws(
      () => buildReadRequest(parseArgs(["node", "bb-browser", "read", "--tab", "t1", "--llms", "full"])),
      CliUsageError,
    );
    assert.throws(
      () => buildReadRequest(parseArgs(["node", "bb-browser", "read", "--tab", "t1", "--require-md"])),
      CliUsageError,
    );
  });

  it("builds valid active-tab and direct-URL requests", () => {
    const tabReq = buildReadRequest(
      parseArgs(["node", "bb-browser", "read", "--tab", "abcd", "--selector", "article", "--outline"]),
    );
    assert.deepEqual(tabReq, {
      method: "read",
      tabId: "abcd",
      selector: "article",
      outline: true,
    });

    const urlReq = buildReadRequest(
      parseArgs(["node", "bb-browser", "read", "https://example.com/docs", "--llms", "full", "--filter", "API"]),
    );
    assert.deepEqual(urlReq, {
      method: "read",
      url: "https://example.com/docs",
      llms: "full",
      filter: "API",
    });
  });
});

describe("readCommand execution", () => {
  it("routes active-tab mode through ensure + send and prints content or JSON", async () => {
    let ensured = false;
    const sent: Request[] = [];

    const textOut = await captureLogs(async () => {
      await readCommand(undefined, {
        tabId: "t9",
        selector: "main",
        ensure: async () => {
          ensured = true;
        },
        send: async (req) => {
          sent.push(req);
          return {
            result: {
              content: "# Active Tab\n\nBody text.",
              title: "Active Tab",
              url: "https://example.com",
              source: "tab",
              tab: "t9",
            },
          };
        },
      });
    });

    assert.equal(ensured, true);
    assert.deepEqual(sent[0], { method: "read", tabId: "t9", selector: "main" });
    assert.equal(textOut.join("\n"), "# Active Tab\n\nBody text.");

    const jsonOut = await captureLogs(async () => {
      await readCommand(undefined, {
        tabId: "t9",
        json: true,
        ensure: async () => {},
        send: async () => ({
          result: {
            content: "# Active Tab",
            title: "Active Tab",
            url: "https://example.com",
            source: "tab",
            tab: "t9",
          },
        }),
      });
    });
    const parsedJson = JSON.parse(jsonOut.join("\n"));
    assert.equal(parsedJson.result.source, "tab");
    assert.equal(parsedJson.result.content, "# Active Tab");
  });

  it("direct URL mode fetches standalone without calling ensureDaemon, enforces --allowed-domains and --content-boundaries", async () => {
    let ensureCalled = false;
    await withServer(
      (_req, res) => {
        res.writeHead(200, { "Content-Type": "text/markdown" });
        res.end("# Standalone\n\nFetched without Chrome.");
      },
      async (baseUrl) => {
        const out = await captureLogs(async () => {
          await readCommand(`${baseUrl}/docs`, {
            allowedDomains: "127.0.0.1",
            contentBoundaries: true,
            isDaemonRunning: () => false,
            ensure: async () => {
              ensureCalled = true;
            },
          });
        });

        assert.equal(ensureCalled, false);
        const text = out.join("\n");
        assert.match(text, /<<<BB_BROWSER_UNTRUSTED_CONTENT nonce="[0-9a-f]{32}" type="read"/);
        assert.ok(text.includes("# Standalone"));
        assert.match(text, /<<<END_BB_BROWSER_UNTRUSTED_CONTENT nonce="[0-9a-f]{32}">>>/);

        // Disallowed domain fails cleanly
        await assert.rejects(
          () =>
            readCommand(`${baseUrl}/docs`, {
              allowedDomains: "example.com",
              isDaemonRunning: () => false,
            }),
          /blocked by --allowed-domains/,
        );
      },
    );
  });

  it("forwards --selector in standalone direct-URL mode and writes stderr hints on empty non-JSON output", async () => {
    await withServer(
      (req, res) => {
        if (req.url === "/spa") {
          res.writeHead(200, { "Content-Type": "text/html" });
          res.end("<html><body><div id='root'></div><script>app()</script></body></html>");
          return;
        }
        res.writeHead(200, { "Content-Type": "text/html" });
        res.end("<html><body><div id='target'><h2>Scoped</h2><p>Body</p></div><p>Other</p></body></html>");
      },
      async (baseUrl) => {
        const scopedOut = await captureLogs(async () => {
          await readCommand(`${baseUrl}/page`, {
            selector: "#target",
            isDaemonRunning: () => false,
          });
        });
        assert.ok(scopedOut.join("\n").includes("## Scoped"));
        assert.ok(!scopedOut.join("\n").includes("Other"));

        // Empty SPA output emits stderr hint while keeping exitCode clean
        const origErr = console.error;
        const errs: string[] = [];
        console.error = (...args: unknown[]) => errs.push(args.map(String).join(" "));
        try {
          const emptyOut = await captureLogs(async () => {
            await readCommand(`${baseUrl}/spa`, { isDaemonRunning: () => false });
          });
          assert.equal(emptyOut.join("\n").trim(), "");
          assert.ok(errs.some((e) => e.includes("--raw") && e.includes("--tab")));

          // Zero-match --filter hint
          errs.length = 0;
          await captureLogs(async () => {
            await readCommand(`${baseUrl}/page`, {
              filter: "nonexistent-heading",
              isDaemonRunning: () => false,
            });
          });
          assert.ok(errs.some((e) => e.includes("--filter") && e.includes("--outline")));

          // Empty --outline hint
          errs.length = 0;
          await captureLogs(async () => {
            await readCommand(`${baseUrl}/spa`, {
              outline: true,
              isDaemonRunning: () => false,
            });
          });
          assert.ok(errs.some((e) => e.includes("--outline") && e.includes("--raw")));
        } finally {
          console.error = origErr;
        }
      },
    );
  });
});
