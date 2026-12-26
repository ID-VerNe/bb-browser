/**
 * Large-page snapshots must not hang (upstream #182, fork #79).
 *
 * Root cause: buildDomTree injected highlight *overlays* for every interactive
 * element. Each overlay writes styles then reads offsetWidth/getClientRects,
 * forcing a synchronous layout; with N interactive elements the write/read
 * interleaving is O(N²) and a 10k-node page never returns. Overlays are a
 * visual aid only — refs/xpath/highlightIndex are assigned independently — so
 * the daemon asks for snapshot data with `highlightOverlays:false`.
 *
 * These tests run the real buildDomTree script in a real page and assert:
 *  - a large page builds in bounded time with overlays off (the daemon path);
 *  - overlays off vs on produce byte-identical map/ref data (no semantic change);
 *  - the parent XPath sibling cache still numbers same-tag siblings correctly.
 *
 * Chrome launch failures are classified as environment-unavailable (skip),
 * never as a regression, matching root-chain.browser.test.ts.
 */

import { describe, it, before, after, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, openSync, closeSync, readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import os from "node:os";
import path from "node:path";
import { CdpConnection } from "../cdp-connection.js";
import { TabStateManager } from "../tab-state.js";
import { dispatchRequest } from "../command-dispatch.js";
import {
  PAGE_PARSE_READY,
  browserConnectTimeoutMs,
  stageWaitOptions,
  waitForReady,
} from "./helpers/browser-ready.js";

const CHROME = (() => {
  const fromEnv = process.env.BB_BROWSER_CHROME;
  if (fromEnv && existsSync(fromEnv)) return fromEnv;
  const candidates =
    process.platform === "win32"
      ? [
          "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
          "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
          path.join(process.env.LOCALAPPDATA ?? "", "Google", "Chrome", "Application", "chrome.exe"),
        ]
      : process.platform === "darwin"
        ? ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"]
        : ["/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/chromium"];
  return candidates.find((c) => c && existsSync(c)) ?? null;
})();

// Resolve relative to this file, not cwd: pnpm runs each package's tests with
// cwd = that package (packages/daemon), so a cwd-relative path misses the file.
const BUILD_SCRIPT = readFileSync(new URL("../../../shared/buildDomTree.js", import.meta.url), "utf8");

const N = 6000;
const BIG_PAGE = `<!doctype html><meta charset=utf-8><title>big</title><main>${Array.from(
  { length: N },
  (_, i) => `<a href="#i${i}">item ${i}</a>`,
).join("")}</main>`;
// Two anchors drive the xpath sibling test. The button/div pair is inert for
// highlighting purposes: a bare <div class="clickable"> is not accepted by
// isInteractiveElement(), so it can never expose the overlay-return regression.
// That regression is covered by NESTED_PAGE below, whose nested child really is
// interactive yet not a "distinct" interaction.
const SMALL_PAGE = `<!doctype html><meta charset=utf-8><title>small</title><main><a href="#a">alpha</a><a href="#b">beta</a><button type=button>outer<div class="clickable">inner-div</div></button><span>x</span><span>y</span></main>`;

// Minimal fixture that actually observes handleHighlighting's return value:
//  - <button> is interactive and gets a ref;
//  - the inner <span style="cursor:pointer"> IS interactive (cursor heuristic)
//    but NOT a "distinct" interaction: it has no visible *element* children, so
//    isHeuristicallyInteractive() is false, and it has no distinct tag/role/
//    onclick/listener.
// With overlays on, the parent reports highlighted and the span is skipped. If
// `return true` is misplaced inside `if (doHighlightElements)`, overlays off
// makes the parent report false, so the span wrongly gets its own ref (#3).
const NESTED_PAGE = `<!doctype html><meta charset=utf-8><title>nested</title><main><a href="#a">alpha</a><a href="#b">beta</a><button type=button>outer<span style="cursor:pointer">inner-span</span></button></main>`;

async function killChrome(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.pid == null) return;
  if (process.platform === "win32") spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"]);
  else {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      child.kill("SIGKILL");
    }
  }
  await new Promise((r) => setTimeout(r, 150));
}

describe("snapshot budget (#79 / upstream #182)", { skip: CHROME ? false : "no Chrome on this machine" }, () => {
  let child: ChildProcess | null = null;
  let cdp: CdpConnection | null = null;
  let server: Server | null = null;
  let origin = "";
  let unavailable = "";

  before(async () => {
    if (!CHROME) return;
    server = createServer((req, res) => {
      const url = (req.url ?? "").split("?")[0];
      const body =
        url === "/big" ? BIG_PAGE : url === "/small" ? SMALL_PAGE : url === "/nested" ? NESTED_PAGE : null;
      if (body === null) {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(body);
    });
    await new Promise<void>((r) => server!.listen(0, "127.0.0.1", () => r()));
    origin = `http://127.0.0.1:${(server!.address() as { port: number }).port}`;

    const profileDir = mkdtempSync(path.join(os.tmpdir(), "bb-snap-budget-"));
    const log = path.join(profileDir, "chrome.log");
    const fd = openSync(log, "a");
    child = spawn(CHROME, ["--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profileDir}`,
      "--no-first-run", "--no-default-browser-check", "--disable-gpu", "--no-sandbox", "about:blank"],
      { stdio: ["ignore", fd, fd], detached: process.platform !== "win32" });
    closeSync(fd);

    const portFile = path.join(profileDir, "DevToolsActivePort");
    const deadline = Date.now() + 30_000;
    let port = 0;
    while (Date.now() < deadline && child.exitCode === null) {
      if (existsSync(portFile)) {
        port = Number(readFileSync(portFile, "utf8").split("\n")[0]);
        if (Number.isInteger(port) && port > 0) break;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    if (!port) {
      unavailable = `Chrome did not open a CDP port: ${readFileSync(log, "utf8").slice(-300)}`;
      console.log(`::warning::${unavailable}`);
      await killChrome(child);
      return;
    }
    cdp = new CdpConnection("127.0.0.1", port, new TabStateManager(), undefined, {
      connectAttemptTimeoutMs: browserConnectTimeoutMs(),
    });
    await cdp.connect();
  });

  after(async () => {
    cdp?.disconnect();
    if (child && child.exitCode === null) await killChrome(child);
    if (server) await new Promise<void>((r) => server!.close(() => r()));
  });

  function skipIfUnavailable(t: TestContext): boolean {
    if (unavailable) {
      t.skip(unavailable);
      return true;
    }
    return false;
  }

  /** Open a page and run buildDomTree with the given overlay flag; return map + timing. */
  async function build(route: string, highlightOverlays: boolean, debugMode = false): Promise<{
    map: Record<string, unknown>;
    rootId: string;
    ms: number;
  }> {
    assert.ok(cdp, "no CDP connection");
    // Flow narrowing does not reach into the async probe below.
    const conn = cdp;
    const opened = await dispatchRequest(conn, { method: "open", url: `${origin}${route}` } as never, {
      source: "cli",
    });
    assert.equal(opened.error, undefined, `open failed: ${opened.error?.message ?? ""}`);
    const tab = (opened.result as { tab: string }).tab;
    // Poll the DOM, not a fixed sleep: under CI load a 400ms wait is unreliable,
    // and readyState can read "complete" on about:blank before navigation even
    // starts. Count the fixture's <a> elements so we know the right page parsed.
    const expectedAnchors = route === "/big" ? N : 2;
    // Stage-aware poll (#96): a cold Chrome start used to surface as
    // "page never parsed", indistinguishable from a real parse regression.
    await waitForReady({
      ...stageWaitOptions(PAGE_PARSE_READY),
      probe: async () => {
        const probe = await dispatchRequest(conn, {
          method: "eval", tab, script: `document.querySelectorAll('main > a').length`,
        } as never, { source: "cli" });
        const count = Number((probe.result as { result?: unknown } | undefined)?.result);
        return count >= expectedAnchors
          ? { ok: true as const, value: count }
          : { ok: false as const, detail: `saw ${count}/${expectedAnchors} anchors` };
      },
    });
    const expression = `(() => {
      ${BUILD_SCRIPT}
      const fn = globalThis.buildDomTree ?? window.buildDomTree;
      const t0 = performance.now();
      const r = fn({ showHighlightElements:true, focusHighlightIndex:-1,
        viewportExpansion:-1, debugMode:${debugMode}, startId:0, startHighlightIndex:0,
        highlightOverlays:${highlightOverlays} });
      return { map: r.map, rootId: r.rootId, ms: performance.now() - t0 };
    })()`;
    const evaluated = await dispatchRequest(cdp, { method: "eval", tab, script: expression } as never, {
      source: "cli",
    });
    assert.equal(evaluated.error, undefined, `eval failed: ${evaluated.error?.message ?? ""}`);
    const result = (evaluated.result as { result: { map: Record<string, unknown>; rootId: string; ms: number } }).result;
    await dispatchRequest(cdp, { method: "close", tab } as never, { source: "cli" });
    return { map: result.map, rootId: result.rootId, ms: result.ms };
  }

  it("builds a large page in bounded time with overlays off (daemon path)", async (t) => {
    if (skipIfUnavailable(t)) return;
    const started = Date.now();
    const built = await build("/big", false);
    const wall = Date.now() - started;
    assert.ok(Object.keys(built.map).length >= 2 * N, "all nodes must be present");
    // Was: 10k nodes never returned (O(n²) layout thrashing). Allow generous
    // CI slack but still far below the 30s command timeout.
    assert.ok(wall < 15_000, `large snapshot took ${wall}ms; expected < 15s`);
  });

  it("overlays off vs on produce byte-identical snapshot data", async (t) => {
    if (skipIfUnavailable(t)) return;
    const off = await build("/small", false);
    const on = await build("/small", true);
    assert.deepEqual(off.map, on.map, "overlay flag must not change map/ref data");
    assert.equal(off.rootId, on.rootId);
  });

  it("nested non-distinct interactive child keeps identical refs with overlays on/off", async (t) => {
    if (skipIfUnavailable(t)) return;
    const refs = (map: Record<string, unknown>) =>
      Object.values(map)
        .filter((n): n is { tagName: string; highlightIndex: number; xpath: string } =>
          !!n &&
          typeof (n as { tagName?: unknown }).tagName === "string" &&
          typeof (n as { highlightIndex?: unknown }).highlightIndex === "number" &&
          typeof (n as { xpath?: unknown }).xpath === "string")
        .map((n) => `${n.tagName}:${n.highlightIndex}:${n.xpath}`)
        .sort();

    const off = await build("/nested", false);
    const on = await build("/nested", true);
    assert.deepEqual(refs(off.map), refs(on.map), "overlay flag must not change nested ref numbering");
    // The span is interactive but not a distinct interaction, so its parent's
    // highlighted state must suppress its ref entirely.
    assert.deepEqual(refs(off.map), [
      "a:0:html/body/main/a[1]",
      "a:1:html/body/main/a[2]",
      "button:2:html/body/main/button",
    ], "non-distinct nested child must not get a highlightIndex");
  });

  it("same-tag siblings keep their 1-based xpath index", async (t) => {
    if (skipIfUnavailable(t)) return;
    // Default mode computes xpath only for highlighted nodes; debugMode retains it for all elements.
    const built = await build("/small", false, true);
    const paths = Object.values(built.map)
      .filter((n): n is { xpath: string } => !!n && typeof (n as { xpath?: unknown }).xpath === "string")
      .map((n) => n.xpath);
    assert.ok(paths.includes("html/body/main/a[1]"), "first <a> must be a[1]");
    assert.ok(paths.includes("html/body/main/a[2]"), "second <a> must be a[2]");
    assert.ok(paths.includes("html/body/main/span[1]"), "first <span> must be span[1]");
    assert.ok(paths.includes("html/body/main/span[2]"), "second <span> must be span[2]");
  });
});
