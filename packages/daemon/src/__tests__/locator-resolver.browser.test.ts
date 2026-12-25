/**
 * End-to-end real-browser tests for the unified locator resolver and `find`
 * command (CSS selectors, role, text, label, testid, --nth, shadow DOM, and
 * same-origin iframe active frame context).
 */

import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import os from "node:os";
import path from "node:path";
import { CdpConnection } from "../cdp-connection.js";
import { TabStateManager } from "../tab-state.js";
import { dispatchRequest } from "../command-dispatch.js";

function findChrome(): string | null {
  const candidates = [
    process.env.CHROME_PATH,
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  ].filter((p): p is string => Boolean(p));
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return null;
}

const MAIN_HTML = `<!doctype html>
<html>
<head><title>Locator E2E</title></head>
<body>
  <h1 class="title">Welcome to Locator Test</h1>
  <form id="demo-form" onsubmit="event.preventDefault()">
    <label for="email-input">Email</label>
    <input id="email-input" type="email" />

    <label>Notes <input id="notes-input" type="text" value="init-" /></label>

    <input id="agree-box" type="checkbox" data-testid="agree" />

    <select id="country-select">
      <option value="us">United States</option>
      <option value="uk">United Kingdom</option>
    </select>

    <button type="button" class="submit" onclick="window.__clicks.push('submit')">Submit</button>
    <button type="button" class="dup" onclick="window.__clicks.push('dup-0')">Duplicate First</button>
    <button type="button" class="dup" onclick="window.__clicks.push('dup-1')">Duplicate Second</button>
    <div id="nested-wrap"><span id="deep-text" onclick="window.__clicks.push('deep-text')">Unique Action Text</span></div>
  </form>

  <x-shadow-host></x-shadow-host>
  <iframe id="child-frame" src="/frame" width="300" height="120"></iframe>

  <script>
    window.__clicks = [];
    customElements.define('x-shadow-host', class extends HTMLElement {
      constructor() {
        super();
        const root = this.attachShadow({ mode: 'open' });
        root.innerHTML = '<button class="shadow-btn" type="button">Shadow Go</button>';
        root.querySelector('button').addEventListener('click', () => window.__clicks.push('shadow-go'));
      }
    });
  </script>
</body>
</html>`;

const FRAME_HTML = `<!doctype html>
<html>
<body>
  <button id="frame-btn" type="button" onclick="top.__clicks.push('frame-go')">Frame Go</button>
</body>
</html>`;

async function waitForDevToolsPort(userDataDir: string, timeoutMs = 15000): Promise<number> {
  const portFile = path.join(userDataDir, "DevToolsActivePort");
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(portFile)) {
      const content = readFileSync(portFile, "utf8").trim();
      const port = Number(content.split(/\r?\n/)[0]);
      if (Number.isFinite(port) && port > 0) return port;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("Timed out waiting for Chrome DevToolsActivePort");
}

const chromeBin = findChrome();

describe("unified locator resolver (real Chrome E2E)", { skip: !chromeBin }, () => {
  let server: Server;
  let chrome: ChildProcess | null = null;
  let userDataDir: string;
  let cdp: CdpConnection;
  let tabId: string;
  let baseUrl: string;

  before(async () => {
    server = createServer((req, res) => {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      if (req.url === "/frame") {
        res.end(FRAME_HTML);
      } else {
        res.end(MAIN_HTML);
      }
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");
    baseUrl = `http://127.0.0.1:${addr.port}`;

    userDataDir = mkdtempSync(path.join(os.tmpdir(), "bb-locator-e2e-"));
    chrome = spawn(
      chromeBin!,
      [
        "--headless=new",
        "--no-sandbox",
        "--disable-gpu",
        "--disable-dev-shm-usage",
        "--remote-debugging-port=0",
        `--user-data-dir=${userDataDir}`,
        "about:blank",
      ],
      { stdio: "ignore" },
    );

    const port = await waitForDevToolsPort(userDataDir);
    const tabManager = new TabStateManager();
    cdp = new CdpConnection("127.0.0.1", port, tabManager, undefined, { autoReconnect: false });
    await cdp.connect();

    const openRes = await dispatchRequest(cdp, { method: "open", url: `${baseUrl}/` });
    assert.equal(openRes.error, undefined);
    tabId = String(openRes.result?.tab);
    await dispatchRequest(cdp, { method: "tab_select", tabId });

    // Wait for page + custom element + iframe to be ready
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      const ready = await dispatchRequest(cdp, {
        method: "eval",
        tabId,
        script: "Boolean(document.querySelector('x-shadow-host')?.shadowRoot && document.querySelector('#child-frame')?.contentDocument?.querySelector('#frame-btn'))",
      });
      if (ready.result?.result === true) break;
      await new Promise((r) => setTimeout(r, 100));
    }
  });

  after(async () => {
    try {
      cdp?.disconnect();
    } catch {}
    if (chrome && chrome.exitCode === null) {
      chrome.kill("SIGKILL");
    }
    try {
      server?.close();
    } catch {}
    if (userDataDir) {
      try {
        rmSync(userDataDir, { recursive: true, force: true });
      } catch {}
    }
  });

  it("clicks by direct CSS selector and finds by role+name without prior snap", async () => {
    const clickCss = await dispatchRequest(cdp, {
      method: "click",
      selector: "button.submit",
      tabId,
    });
    assert.equal(clickCss.error, undefined);

    const findRoleClick = await dispatchRequest(cdp, {
      method: "find",
      locator: { kind: "role", value: "button", name: "Submit" },
      action: "click",
      tabId,
    });
    assert.equal(findRoleClick.error, undefined);

    const clicks = await dispatchRequest(cdp, {
      method: "eval",
      tabId,
      script: "window.__clicks",
    });
    assert.deepEqual(clicks.result?.result, ["submit", "submit"]);
  });

  it("fills by label, types by wrapping label, checks by testid, selects by CSS, and gets text by CSS", async () => {
    const fillRes = await dispatchRequest(cdp, {
      method: "find",
      locator: { kind: "label", value: "Email" },
      action: "fill",
      text: "a@b.com",
      tabId,
    });
    assert.equal(fillRes.error, undefined);

    const emailVal = await dispatchRequest(cdp, {
      method: "eval",
      script: "document.querySelector('#email-input').value",
      tabId,
    });
    assert.equal(emailVal.result?.result, "a@b.com");

    const typeRes = await dispatchRequest(cdp, {
      method: "find",
      locator: { kind: "label", value: "Notes" },
      action: "type",
      text: "more",
      tabId,
    });
    assert.equal(typeRes.error, undefined);
    const notesVal = await dispatchRequest(cdp, {
      method: "eval",
      script: "document.querySelector('#notes-input').value",
      tabId,
    });
    assert.equal(notesVal.result?.result, "init-more");

    const checkRes = await dispatchRequest(cdp, {
      method: "find",
      locator: { kind: "testid", value: "agree" },
      action: "check",
      tabId,
    });
    assert.equal(checkRes.error, undefined);
    assert.equal(checkRes.result?.checked, true);

    const selectRes = await dispatchRequest(cdp, {
      method: "select",
      selector: "#country-select",
      value: "uk",
      tabId,
    });
    assert.equal(selectRes.error, undefined);
    const selectVal = await dispatchRequest(cdp, {
      method: "eval",
      script: "document.querySelector('#country-select').value",
      tabId,
    });
    assert.equal(selectVal.result?.result, "uk");

    const titleText = await dispatchRequest(cdp, {
      method: "get",
      attribute: "text",
      selector: "h1.title",
      tabId,
    });
    assert.equal(titleText.result?.value, "Welcome to Locator Test");

    const inputType = await dispatchRequest(cdp, {
      method: "get",
      attribute: "type",
      selector: "#email-input",
      tabId,
    });
    assert.equal(inputType.result?.value, "email");
  });

  it("disambiguates multiple matches with warning and --nth, and matches deepest text node", async () => {
    const dupWarn = await dispatchRequest(cdp, {
      method: "click",
      selector: "button.dup",
      tabId,
    });
    assert.equal(dupWarn.error, undefined);
    assert.equal(dupWarn.result?.selectorMatches, 2);
    assert.equal(dupWarn.result?.selectorIndex, 0);
    assert.match(dupWarn.result?.warning ?? "", /Matched 2 elements/);

    const dupNth = await dispatchRequest(cdp, {
      method: "click",
      selector: "button.dup",
      nth: 1,
      tabId,
    });
    assert.equal(dupNth.error, undefined);
    assert.equal(dupNth.result?.selectorIndex, 1);
    assert.equal(dupNth.result?.warning, undefined);

    // Deepest text match: matches only the <span>, not <div>/<body>/<html>
    const findText = await dispatchRequest(cdp, {
      method: "find",
      locator: { kind: "text", value: "Unique Action Text" },
      tabId,
    });
    assert.equal(findText.error, undefined);
    assert.equal(findText.result?.matchCount, 1);
    assert.equal(findText.result?.matches?.[0]?.tag, "span");
  });

  it("pierces open shadow DOM and resolves inside active same-origin iframe", async () => {
    const shadowClick = await dispatchRequest(cdp, {
      method: "find",
      locator: { kind: "role", value: "button", name: "Shadow Go" },
      action: "click",
      tabId,
    });
    assert.equal(shadowClick.error, undefined);

    const frameSwitch = await dispatchRequest(cdp, {
      method: "frame",
      selector: "#child-frame",
      tabId,
    });
    assert.equal(frameSwitch.error, undefined);

    const frameClick = await dispatchRequest(cdp, {
      method: "find",
      locator: { kind: "role", value: "button", name: "Frame Go" },
      action: "click",
      tabId,
    });
    assert.equal(frameClick.error, undefined);

    await dispatchRequest(cdp, { method: "frame_main", tabId });

    const clicks = await dispatchRequest(cdp, {
      method: "eval",
      tabId,
      script: "window.__clicks",
    });
    const list = clicks.result?.result as string[];
    assert.ok(list.includes("dup-0"));
    assert.ok(list.includes("dup-1"));
    assert.ok(list.includes("shadow-go"));
    assert.ok(list.includes("frame-go"));
  });

  it("returns actionable errors for 0 matches, invalid CSS, and out-of-range --nth", async () => {
    const zero = await dispatchRequest(cdp, {
      method: "find",
      locator: { kind: "testid", value: "nonexistent" },
      tabId,
    });
    assert.ok(zero.error);
    assert.match(zero.error.message, /0 matches/);

    const oob = await dispatchRequest(cdp, {
      method: "click",
      selector: "button.dup",
      nth: 5,
      tabId,
    });
    assert.ok(oob.error);
    assert.match(oob.error.message, /--nth 5 is out of range/);

    const badCss = await dispatchRequest(cdp, {
      method: "click",
      selector: "div >",
      tabId,
    });
    assert.ok(badCss.error);
    assert.match(badCss.error.message, /Invalid CSS selector/);
  });
});
