/**
 * Real-Chrome E2E tests for:
 *  - Isolated named sessions (CDP BrowserContexts: cookies, localStorage, tab_list, cross-session rejection, session_close)
 *  - --allowed-domains navigation + sub-resource Fetch blocking
 *  - --content-boundaries CSPRNG nonce wrapping on snap, get, and eval
 *  - AES-256-GCM auth vault + origin-verified CDP login form filling without secret leakage
 */

import { describe, it, before, after, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, openSync, closeSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import os from "node:os";
import path from "node:path";
import { saveVaultProfile, type Request } from "@bb-browser/shared";
import { CdpConnection } from "../cdp-connection.js";
import { TabStateManager } from "../tab-state.js";
import { dispatchRequest } from "../command-dispatch.js";
import { generateContentBoundaryNonce, parseAllowedDomains } from "../security.js";
import { browserConnectTimeoutMs } from "./helpers/browser-ready.js";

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

const MAIN_PAGE = `<!doctype html>
<html>
<head><meta charset="utf-8"><title>Isolated Fixture</title></head>
<body>
  <h1 id="heading">Hello Boundary World</h1>
  <button id="btn">Click Me</button>
</body>
</html>`;

const LOGIN_PAGE = `<!doctype html>
<html>
<head><meta charset="utf-8"><title>Login Fixture</title></head>
<body>
  <form id="login-form" onsubmit="event.preventDefault(); document.getElementById('status').textContent = 'submitted:' + document.getElementById('user').value + ':' + document.getElementById('pass').value.length;">
    <input id="user" name="username" type="text" />
    <input id="pass" name="password" type="password" />
    <button id="submit" type="submit">Sign In</button>
  </form>
  <div id="status">idle</div>
</body>
</html>`;

async function waitForEvalTruthy(
  cdp: CdpConnection,
  tab: string,
  script: string,
  session?: string,
): Promise<void> {
  const deadline = Date.now() + 15_000;
  for (;;) {
    const res = await dispatchRequest(
      cdp,
      { method: "eval", tabId: tab, script, ...(session ? { session } : {}) } satisfies Request,
      { source: "cli" },
    );
    if (!res.error && res.result?.result === true) return;
    assert.ok(Date.now() < deadline, `Timed out waiting for: ${script}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

describe(
  "isolated sessions, auth vault, and security boundaries (real Chrome)",
  { skip: CHROME ? false : "no Chrome on this machine" },
  () => {
    let child: ChildProcess | null = null;
    let cdp: CdpConnection | null = null;
    let server: Server | null = null;
    let port = 0;
    let origin127 = "";
    let originLocalhost = "";
    let tempDir = "";
    let profileDir = "";
    let unavailable = "";
    let iframeSubresourceHits = 0;

    before(async () => {
      if (!CHROME) return;
      tempDir = mkdtempSync(path.join(os.tmpdir(), "bb-sec-test-"));
      profileDir = mkdtempSync(path.join(os.tmpdir(), "bb-sec-chrome-"));

      server = createServer((req, res) => {
        const route = (req.url ?? "").split("?")[0];
        if (route === "/login") {
          res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
          res.end(LOGIN_PAGE);
        } else if (route === "/data.json") {
          res.writeHead(200, {
            "Content-Type": "application/json",
            "Access-Control-Allow-Origin": "*",
          });
          res.end(JSON.stringify({ ok: true }));
        } else if (route === "/redirect-to-localhost") {
          res.writeHead(302, { Location: `${originLocalhost}/data.json` });
          res.end();
        } else if (route === "/embed-disallowed-iframe") {
          res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
          res.end(
            `<!doctype html><html><body><iframe id="child" src="${originLocalhost}/iframe-page"></iframe></body></html>`,
          );
        } else if (route === "/iframe-page") {
          iframeSubresourceHits += 1;
          res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
          res.end(
            `<!doctype html><html><body><script>fetch(${JSON.stringify(`${originLocalhost}/iframe-sub`)}).catch(()=>{})</script>iframe</body></html>`,
          );
        } else if (route === "/iframe-sub") {
          iframeSubresourceHits += 1;
          res.writeHead(200, { "Content-Type": "text/plain" });
          res.end("sub");
        } else {
          res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
          res.end(MAIN_PAGE);
        }
      });
      await new Promise<void>((r) => server!.listen(0, "127.0.0.1", () => r()));
      port = (server.address() as { port: number }).port;
      origin127 = `http://127.0.0.1:${port}`;
      originLocalhost = `http://localhost:${port}`;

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
      let cdpPort = 0;
      while (Date.now() < deadline && child.exitCode === null) {
        if (existsSync(portFile)) {
          cdpPort = Number(readFileSync(portFile, "utf8").split("\n")[0]);
          if (Number.isInteger(cdpPort) && cdpPort > 0) break;
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      if (!cdpPort) {
        unavailable = `Chrome did not open a CDP port: ${readFileSync(log, "utf8").slice(-300)}`;
        await killChrome(child);
        return;
      }

      cdp = new CdpConnection("127.0.0.1", cdpPort, new TabStateManager(), undefined, {
        connectAttemptTimeoutMs: browserConnectTimeoutMs(),
      });
      await cdp.connect();
    });

    after(async () => {
      cdp?.disconnect();
      if (child && child.exitCode === null) await killChrome(child);
      if (server) await new Promise<void>((r) => server!.close(() => r()));
      if (tempDir) rmSync(tempDir, { recursive: true, force: true });
      if (profileDir) rmSync(profileDir, { recursive: true, force: true });
    });

    function skipIfUnavailable(t: TestContext): boolean {
      if (unavailable) {
        t.skip(unavailable);
        return true;
      }
      return false;
    }

    it("isolates cookies, localStorage, and tab_list across named CDP browser contexts", async (t) => {
      if (skipIfUnavailable(t) || !cdp) return;

      const openAlpha = await dispatchRequest(cdp, {
        method: "open",
        url: origin127,
        session: "alpha",
      } satisfies Request);
      assert.equal(openAlpha.error, undefined, openAlpha.error?.message);
      const alphaTab = String(openAlpha.result?.tab);

      const openBeta = await dispatchRequest(cdp, {
        method: "open",
        url: origin127,
        session: "beta",
      } satisfies Request);
      assert.equal(openBeta.error, undefined, openBeta.error?.message);
      const betaTab = String(openBeta.result?.tab);

      await waitForEvalTruthy(cdp, alphaTab, "document.readyState === 'complete'", "alpha");
      await waitForEvalTruthy(cdp, betaTab, "document.readyState === 'complete'", "beta");

      // Set cookies + localStorage in alpha and beta independently
      await dispatchRequest(cdp, {
        method: "eval",
        tabId: alphaTab,
        session: "alpha",
        script: `document.cookie = "who=alpha; path=/"; localStorage.setItem("k", "alpha-val"); true`,
      } satisfies Request);
      await dispatchRequest(cdp, {
        method: "eval",
        tabId: betaTab,
        session: "beta",
        script: `document.cookie = "who=beta; path=/"; localStorage.setItem("k", "beta-val"); true`,
      } satisfies Request);

      // Verify complete isolation
      const alphaRead = await dispatchRequest(cdp, {
        method: "eval",
        tabId: alphaTab,
        session: "alpha",
        script: `JSON.stringify({ cookie: document.cookie, ls: localStorage.getItem("k") })`,
      } satisfies Request);
      const betaRead = await dispatchRequest(cdp, {
        method: "eval",
        tabId: betaTab,
        session: "beta",
        script: `JSON.stringify({ cookie: document.cookie, ls: localStorage.getItem("k") })`,
      } satisfies Request);

      assert.deepEqual(JSON.parse(String(alphaRead.result?.result)), {
        cookie: "who=alpha",
        ls: "alpha-val",
      });
      assert.deepEqual(JSON.parse(String(betaRead.result?.result)), {
        cookie: "who=beta",
        ls: "beta-val",
      });

      // tab_list is scoped per session
      const alphaTabs = await dispatchRequest(cdp, { method: "tab_list", session: "alpha" } satisfies Request);
      assert.equal(alphaTabs.result?.tabs?.length, 1);
      assert.equal(alphaTabs.result?.tabs?.[0].tab, alphaTab);

      // Cross-session --tab access is rejected
      await assert.rejects(
        dispatchRequest(cdp, {
          method: "eval",
          tabId: betaTab,
          session: "alpha",
          script: "1+1",
        } satisfies Request),
        /belongs to session "beta", not session "alpha"/,
      );

      // session_list and session_close work end-to-end
      const sessions = await dispatchRequest(cdp, { method: "session_list" } satisfies Request);
      const names = (sessions.result?.sessions ?? []).map((s) => s.name).sort();
      assert.deepEqual(names, ["alpha", "beta"]);

      const closeAlpha = await dispatchRequest(cdp, { method: "session_close", session: "alpha" } satisfies Request);
      assert.equal(closeAlpha.error, undefined);

      const sessionsAfter = await dispatchRequest(cdp, { method: "session_list" } satisfies Request);
      assert.deepEqual((sessionsAfter.result?.sessions ?? []).map((s) => s.name), ["beta"]);

      await dispatchRequest(cdp, { method: "session_close_all" } satisfies Request);
    });

    it("enforces --allowed-domains on navigation and sub-resource fetches", async (t) => {
      if (skipIfUnavailable(t) || !cdp) return;

      const allowed = parseAllowedDomains("127.0.0.1");
      (cdp as unknown as { allowedDomains: readonly string[] }).allowedDomains = allowed;
      try {
        // Navigation to disallowed host is blocked
        const blockedNav = await dispatchRequest(
          cdp,
          { method: "open", url: originLocalhost, session: "allowtest" } satisfies Request,
          { source: "cli", allowedDomains: allowed },
        );
        assert.match(blockedNav.error?.message ?? "", /blocked by --allowed-domains/);

        // Navigation to allowlisted host succeeds
        const okNav = await dispatchRequest(
          cdp,
          { method: "open", url: origin127, session: "allowtest" } satisfies Request,
          { source: "cli", allowedDomains: allowed },
        );
        assert.equal(okNav.error, undefined, okNav.error?.message);
        const tabId = String(okNav.result?.tab);
        await waitForEvalTruthy(cdp, tabId, "document.readyState === 'complete'", "allowtest");

        // Allowlisted sub-resource fetch succeeds
        const allowedFetch = await dispatchRequest(
          cdp,
          {
            method: "eval",
            tabId,
            session: "allowtest",
            script: `fetch(${JSON.stringify(`${origin127}/data.json`)}).then(r => r.status)`,
          } satisfies Request,
          { source: "cli", allowedDomains: allowed },
        );
        assert.equal(allowedFetch.result?.result, 200);

        // Non-allowlisted sub-resource fetch (localhost) is aborted by Fetch interception
        const blockedFetch = await dispatchRequest(
          cdp,
          {
            method: "eval",
            tabId,
            session: "allowtest",
            script: `fetch(${JSON.stringify(`${originLocalhost}/data.json`)}).then(() => "ALLOWED", () => "BLOCKED")`,
          } satisfies Request,
          { source: "cli", allowedDomains: allowed },
        );
        assert.equal(blockedFetch.result?.result, "BLOCKED");
      } finally {
        (cdp as unknown as { allowedDomains: readonly string[] }).allowedDomains = [];
        await dispatchRequest(cdp, { method: "session_close_all" } satisfies Request);
      }
    });

    it("wraps snap, get, and eval output with --content-boundaries nonce markers", async (t) => {
      if (skipIfUnavailable(t) || !cdp) return;

      const nonce = generateContentBoundaryNonce();
      const opened = await dispatchRequest(cdp, {
        method: "open",
        url: origin127,
        session: "boundary",
      } satisfies Request);
      const tabId = String(opened.result?.tab);
      await waitForEvalTruthy(cdp, tabId, "document.readyState === 'complete'", "boundary");

      const snapRes = await dispatchRequest(
        cdp,
        { method: "snap", tabId, session: "boundary" } satisfies Request,
        { contentBoundaryNonce: nonce },
      );
      assert.equal(snapRes.error, undefined);
      assert.ok(snapRes.result?.snapshotData?.snapshot.includes(`<<<BB_BROWSER_UNTRUSTED_CONTENT nonce="${nonce}"`));
      assert.ok(snapRes.result?.snapshotData?.snapshot.includes(`<<<END_BB_BROWSER_UNTRUSTED_CONTENT nonce="${nonce}">>>`));

      const getRes = await dispatchRequest(
        cdp,
        { method: "get", attribute: "title", tabId, session: "boundary" } satisfies Request,
        { contentBoundaryNonce: nonce },
      );
      assert.ok(getRes.result?.value?.includes(`<<<BB_BROWSER_UNTRUSTED_CONTENT nonce="${nonce}"`));
      assert.ok(getRes.result?.value?.includes("Isolated Fixture"));

      const evalRes = await dispatchRequest(
        cdp,
        { method: "eval", script: "document.getElementById('heading').textContent", tabId, session: "boundary" } satisfies Request,
        { contentBoundaryNonce: nonce },
      );
      assert.ok(String(evalRes.result?.result).includes(`<<<BB_BROWSER_UNTRUSTED_CONTENT nonce="${nonce}"`));
      assert.ok(String(evalRes.result?.result).includes("Hello Boundary World"));

      await dispatchRequest(cdp, { method: "session_close_all" } satisfies Request);
    });

    it("auth login fills real HTML form on matching origin and refuses mismatched origin without leaking password", async (t) => {
      if (skipIfUnavailable(t) || !cdp) return;

      const secretPassword = "RealChromeSecret#2026!";
      const vaultOptions = {
        vaultDir: tempDir,
        env: { BB_AUTH_VAULT_KEY: "e2e-test-vault-key" },
        disableKeychain: true,
      };
      saveVaultProfile(
        {
          name: "local-app",
          url: `${origin127}/login`,
          username: "agent-user",
          password: secretPassword,
        },
        vaultOptions,
      );

      // 1. Mismatched origin (localhost vs 127.0.0.1) MUST be refused
      const badOpen = await dispatchRequest(cdp, {
        method: "open",
        url: `${originLocalhost}/login`,
        session: "authtest",
      } satisfies Request);
      const badTab = String(badOpen.result?.tab);
      await waitForEvalTruthy(cdp, badTab, "Boolean(document.getElementById('pass'))", "authtest");

      const badLogin = await dispatchRequest(
        cdp,
        { method: "auth", action: "login", profile: "local-app", tabId: badTab, session: "authtest" } satisfies Request,
        { vaultOptions },
      );
      assert.match(badLogin.error?.message ?? "", /origin mismatch/i);
      assert.equal(JSON.stringify(badLogin).includes(secretPassword), false);

      // 2. Matching origin (127.0.0.1) succeeds, fills & submits form, never leaks password
      const goodOpen = await dispatchRequest(cdp, {
        method: "open",
        url: `${origin127}/login`,
        session: "authtest",
      } satisfies Request);
      const goodTab = String(goodOpen.result?.tab);
      await waitForEvalTruthy(cdp, goodTab, "Boolean(document.getElementById('pass'))", "authtest");

      const goodLogin = await dispatchRequest(
        cdp,
        { method: "auth", action: "login", profile: "local-app", tabId: goodTab, session: "authtest" } satisfies Request,
        { vaultOptions },
      );
      assert.equal(goodLogin.error, undefined, goodLogin.error?.message);
      assert.equal(goodLogin.result?.authResult?.submitted, true);
      assert.equal(JSON.stringify(goodLogin).includes(secretPassword), false);

      const statusRes = await dispatchRequest(cdp, {
        method: "eval",
        tabId: goodTab,
        session: "authtest",
        script: "document.getElementById('status').textContent",
      } satisfies Request);
      assert.equal(statusRes.result?.result, `submitted:agent-user:${secretPassword.length}`);

      await dispatchRequest(cdp, { method: "session_close_all" } satisfies Request);
    });

    it("enforces --allowed-domains via browser-level Fetch on OOPIF iframes, initial tab_new redirects, and alongside network routes", async (t) => {
      if (skipIfUnavailable(t) || !cdp) return;

      const allowed = parseAllowedDomains("127.0.0.1");
      const strictCdp = new CdpConnection("127.0.0.1", cdp.port, new TabStateManager(), undefined, {
        allowedDomains: allowed,
        connectAttemptTimeoutMs: browserConnectTimeoutMs(),
      });
      await strictCdp.connect();
      try {
        assert.equal(strictCdp.browserFetchEnabled, true);

        // 1. Cross-origin iframe on disallowed host (localhost) is aborted by browser-level Fetch
        iframeSubresourceHits = 0;
        const embedRes = await dispatchRequest(
          strictCdp,
          { method: "open", url: `${origin127}/embed-disallowed-iframe`, session: "bfetch" } satisfies Request,
          { source: "cli", allowedDomains: allowed },
        );
        assert.equal(embedRes.error, undefined, embedRes.error?.message);
        const embedTab = String(embedRes.result?.tab);
        await waitForEvalTruthy(strictCdp, embedTab, "document.readyState === 'complete'", "bfetch");
        await new Promise((r) => setTimeout(r, 300));
        assert.equal(iframeSubresourceHits, 0, "disallowed cross-origin iframe and its sub-resources must be aborted");

        // 2. Per-tab `network route` mock rule still works on allowed domain when browser-level Fetch is active
        const routeRes = await dispatchRequest(
          strictCdp,
          {
            method: "network",
            action: "route",
            tabId: embedTab,
            session: "bfetch",
            url: "*/data.json",
            routeOptions: { body: JSON.stringify({ mocked: true }) },
          } satisfies Request,
          { source: "cli", allowedDomains: allowed },
        );
        assert.equal(routeRes.error, undefined, routeRes.error?.message);

        const mockedFetch = await dispatchRequest(
          strictCdp,
          {
            method: "eval",
            tabId: embedTab,
            session: "bfetch",
            script: `fetch(${JSON.stringify(`${origin127}/data.json`)}).then(r => r.json()).then(d => d.mocked)`,
          } satisfies Request,
          { source: "cli", allowedDomains: allowed },
        );
        assert.equal(mockedFetch.result?.result, true);

        // 3. tab_new navigating to an allowed URL that 302-redirects to disallowed localhost is blocked on first load
        const redirectTabRes = await dispatchRequest(
          strictCdp,
          { method: "tab_new", url: `${origin127}/redirect-to-localhost`, session: "bfetch" } satisfies Request,
          { source: "cli", allowedDomains: allowed },
        );
        assert.equal(redirectTabRes.error, undefined, redirectTabRes.error?.message);
        const redirectTab = String(redirectTabRes.result?.tab);
        await new Promise((r) => setTimeout(r, 400));
        const locRes = await dispatchRequest(
          strictCdp,
          {
            method: "eval",
            tabId: redirectTab,
            session: "bfetch",
            script: "location.href",
          } satisfies Request,
          { source: "cli", allowedDomains: allowed },
        );
        assert.equal(
          String(locRes.result?.result ?? "").startsWith(originLocalhost),
          false,
          `expected redirect to ${originLocalhost} to be blocked, got ${String(locRes.result?.result)}`,
        );
      } finally {
        await dispatchRequest(strictCdp, { method: "session_close_all" } satisfies Request);
        strictCdp.disconnect();
      }
    });
  },
);
