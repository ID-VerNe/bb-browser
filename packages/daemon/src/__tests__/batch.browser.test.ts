/**
 * Real-browser E2E for URL-less `open` and `POST /batch` pre-navigation route staging.
 */

import { describe, it, before, after, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, openSync, closeSync, readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import os from "node:os";
import path from "node:path";
import type { BatchResponse } from "@bb-browser/shared";
import { CdpConnection } from "../cdp-connection.js";
import { TabStateManager } from "../tab-state.js";
import { HttpServer } from "../http-server.js";
import { browserConnectTimeoutMs } from "./helpers/browser-ready.js";

const PAGE = `<!doctype html>
<meta charset="utf-8">
<title>batch fixture</title>
<button id="go">Run</button>
<script>
  window.__blockedFailed = false;
  window.__allowedOk = false;
  fetch('/analytics.js').catch(() => { window.__blockedFailed = true; });
  fetch('/allowed.json').then((r) => r.ok && (window.__allowedOk = true));
</script>`;

const CHROME = (() => {
  const fromEnv = process.env.BB_BROWSER_CHROME;
  if (fromEnv && existsSync(fromEnv)) return fromEnv;
  const candidates = process.platform === "win32"
    ? [
        "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
        "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
        path.join(process.env.LOCALAPPDATA ?? "", "Google", "Chrome", "Application", "chrome.exe"),
      ]
    : ["/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/chromium"];
  return candidates.find((c) => c && existsSync(c)) ?? null;
})();

async function killChrome(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.pid == null) return;
  if (process.platform === "win32") spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"]);
  else {
    try { process.kill(-child.pid, "SIGKILL"); } catch { child.kill("SIGKILL"); }
  }
  await new Promise((r) => setTimeout(r, 150));
}

describe("POST /batch + URL-less open (real browser)", { skip: CHROME ? false : "no Chrome on this machine" }, () => {
  let child: ChildProcess | null = null;
  let cdp: CdpConnection | null = null;
  let httpServer: HttpServer | null = null;
  let fixtureServer: Server | null = null;
  let origin = "";
  let daemonBase = "";
  let blockedHits = 0;
  let allowedHits = 0;
  let unavailable = "";

  before(async () => {
    if (!CHROME) return;

    fixtureServer = createServer((req, res) => {
      const route = (req.url ?? "").split("?")[0];
      if (route === "/analytics.js") {
        blockedHits++;
        res.writeHead(200, { "Content-Type": "application/javascript" });
        res.end("window.__analyticsLoaded = true;");
      } else if (route === "/allowed.json") {
        allowedHits++;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      } else if (route === "/") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(PAGE);
      } else {
        res.writeHead(404).end();
      }
    });
    await new Promise<void>((r) => fixtureServer!.listen(0, "127.0.0.1", () => r()));
    origin = `http://127.0.0.1:${(fixtureServer!.address() as { port: number }).port}`;

    const profileDir = mkdtempSync(path.join(os.tmpdir(), "bb-batch-chrome-"));
    const log = path.join(profileDir, "chrome.log");
    const fd = openSync(log, "a");
    child = spawn(
      CHROME,
      [
        "--headless=new",
        "--remote-debugging-port=0",
        `--user-data-dir=${profileDir}`,
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-gpu",
        "--no-sandbox",
        "about:blank",
      ],
      { stdio: ["ignore", fd, fd], detached: process.platform !== "win32" },
    );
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

    httpServer = new HttpServer({
      host: "127.0.0.1",
      port: 0,
      cdp,
      portFallback: false,
    });
    await httpServer.start();
    daemonBase = `http://127.0.0.1:${httpServer.boundPort}`;
  });

  after(async () => {
    await httpServer?.stop();
    cdp?.disconnect();
    if (child) await killChrome(child);
    fixtureServer?.close();
  });

  it("stages a network route on about:blank via POST /batch and intercepts initial-load requests", async (t: TestContext) => {
    if (unavailable) {
      t.skip(unavailable);
      return;
    }

    blockedHits = 0;
    allowedHits = 0;

    const batchRes = await fetch(`${daemonBase}/batch`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        commands: [
          { method: "open" },
          { method: "network", action: "route", url: "*analytics*", routeOptions: { abort: true } },
          { method: "goto", url: `${origin}/` },
          { method: "snap", interactive: true },
        ],
      }),
    });

    assert.equal(batchRes.status, 200);
    const body = (await batchRes.json()) as BatchResponse;
    assert.equal(body.ok, true, JSON.stringify(body));
    assert.equal(body.total, 4);
    assert.equal(body.succeeded, 4);
    assert.equal(body.failed, 0);

    const tab = body.results[0].result?.tab;
    assert.ok(tab, "URL-less open should return a tab short ID");
    assert.equal(body.results[0].result?.url, "about:blank");
    assert.equal(body.results[1].result?.tab, tab);
    assert.equal(body.results[1].result?.routeCount, 1);
    assert.equal(body.results[2].result?.tab, tab);
    assert.equal(body.results[3].result?.tab, tab);

    // Wait for the initial-load fetch calls to settle and verify analytics.js was intercepted.
    const pollDeadline = Date.now() + 10_000;
    let state: { blockedFailed?: boolean; allowedOk?: boolean } = {};
    while (Date.now() < pollDeadline) {
      const evalRes = await fetch(`${daemonBase}/command`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          method: "eval",
          tabId: tab,
          script: "({ blockedFailed: window.__blockedFailed, allowedOk: window.__allowedOk })",
        }),
      });
      const evalBody = (await evalRes.json()) as { result?: { result?: typeof state } };
      state = evalBody.result?.result ?? {};
      if (state.blockedFailed && state.allowedOk) break;
      await new Promise((r) => setTimeout(r, 100));
    }

    assert.equal(state.blockedFailed, true, "staged route should abort /analytics.js on initial load");
    assert.equal(state.allowedOk, true, "non-matching /allowed.json should load normally");
    assert.equal(blockedHits, 0, "aborted request must never reach the fixture server");
    assert.ok(allowedHits >= 1, "allowed request should reach the fixture server");
  });
});
