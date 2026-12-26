/**
 * Real-Chrome browser test for OOPIF sessions and frame-scoped command routing.
 *
 * Serves HTTP pages on `127.0.0.1` (top page + same-origin iframe + nested
 * iframe) and `localhost` (cross-origin OOPIF), then verifies:
 *  - `tab list` never exposes OOPIF iframe targets as tabs
 *  - `frame list` enumerates main, same-origin, cross-origin OOPIF, and nested frames
 *  - `frame <target>` resolves CSS selectors, refs, frame names, and frame URLs
 *  - `snap`, `eval`, `scroll`, `upload`, `fill`, and `click` execute inside the
 *    active cross-origin OOPIF and return frame-scoped results
 *  - `frame main` restores routing to the top-level document
 *  - removing/detaching the active cross-origin iframe resets `activeFrameId`
 *    and returns an actionable error on the next frame-scoped command
 */

import { describe, it, before, after, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  openSync,
  closeSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import os from "node:os";
import path from "node:path";
import { CdpConnection } from "../cdp-connection.js";
import { TabStateManager } from "../tab-state.js";
import { dispatchRequest } from "../command-dispatch.js";
import {
  FIXTURE_SCRIPT_READY,
  browserConnectTimeoutMs,
  stageWaitOptions,
  waitForReady,
} from "./helpers/browser-ready.js";

const PAGES: Record<string, string> = {
  "/top": `<!doctype html>
<html>
<head><title>Top Page</title></head>
<body>
  <h1 id="top-heading">Top Document</h1>
  <button id="top-btn" type="button">Top Button</button>
  <iframe id="same-frame" name="sameFrame" src="/same" width="420" height="140"></iframe>
  <iframe id="cross-frame" name="crossFrame" src="http://localhost:__PORT__/cross" width="420" height="240" style="margin-top:40px;border:6px solid #333;"></iframe>
</body>
</html>`,

  "/same": `<!doctype html>
<html>
<head><title>Same Origin Frame</title></head>
<body>
  <p id="same-label">Same Origin Content</p>
  <button id="same-btn" type="button">Same Button</button>
</body>
</html>`,

  "/cross": `<!doctype html>
<html>
<head><title>Cross Origin OOPIF</title></head>
<body style="margin:0;padding:8px;">
  <h2 id="cross-heading">OOPIF Heading</h2>
  <button id="cross-btn" type="button">OOPIF Action</button>
  <input id="cross-input" type="text" placeholder="OOPIF input" />
  <input id="cross-file" type="file" />
  <div id="cross-status">idle</div>
  <iframe id="nested-frame" name="nestedFrame" src="http://127.0.0.1:__PORT__/nested" width="360" height="90"></iframe>
  <div style="height:1200px;">tall spacer for scrolling</div>
  <script>
    window.__clicks = 0;
    document.getElementById('cross-btn').addEventListener('click', () => {
      window.__clicks += 1;
      document.getElementById('cross-status').textContent = 'clicked-' + window.__clicks;
    });
    document.getElementById('cross-file').addEventListener('change', (e) => {
      const files = Array.from(e.target.files || []).map((f) => f.name);
      window.__uploadedFiles = files;
    });
  </script>
</body>
</html>`,

  "/nested": `<!doctype html>
<html>
<head><title>Nested Frame Inside OOPIF</title></head>
<body>
  <button id="nested-btn" type="button">Nested Button</button>
</body>
</html>`,
};

function findChrome(): string | null {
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
        : [
            "/usr/bin/google-chrome",
            "/usr/bin/google-chrome-stable",
            "/usr/bin/chromium",
            "/usr/bin/chromium-browser",
          ];

  return candidates.find((candidate) => candidate && existsSync(candidate)) ?? null;
}

const PORT_TIMEOUT_MS = 30_000;
const MAX_LAUNCH_ATTEMPTS = 2;
const LOG_TAIL_LINES = 20;

async function waitForPort(
  profileDir: string,
  child: ChildProcess,
  timeoutMs = PORT_TIMEOUT_MS,
): Promise<number | null> {
  const file = path.join(profileDir, "DevToolsActivePort");
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) return null;
    if (existsSync(file)) {
      const [first] = readFileSync(file, "utf8").split("\n");
      const port = Number(first);
      if (Number.isInteger(port) && port > 0) return port;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return null;
}

function readLogTail(logFile: string): string {
  if (!existsSync(logFile)) return "(no log file captured)";
  try {
    const text = readFileSync(logFile, "utf8");
    const lines = text.split(/\r?\n/).filter((line) => line.trim() !== "");
    return lines.length > 0 ? lines.slice(-LOG_TAIL_LINES).join("\n") : "(log was empty)";
  } catch {
    return "(log file unreadable)";
  }
}

function chromeArgs(profileDir: string, extraArgs: string[]): string[] {
  return [
    "--headless=new",
    "--remote-debugging-port=0",
    `--user-data-dir=${profileDir}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-gpu",
    "--no-sandbox",
    "--site-per-process",
    ...extraArgs,
    "about:blank",
  ];
}

async function killChrome(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.pid == null) return;
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"]);
  } else {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      child.kill("SIGKILL");
    }
  }
  await new Promise((resolve) => setTimeout(resolve, 200));
}

type LaunchResult =
  | { ok: true; port: number; child: ChildProcess; profileDir: string }
  | { ok: false; reason: string; logTail: string };

async function probeChrome(chromePath: string): Promise<LaunchResult> {
  let lastReason = "unknown launch failure";
  let lastLog = "(no log captured)";

  for (let attempt = 1; attempt <= MAX_LAUNCH_ATTEMPTS; attempt += 1) {
    const profileDir = mkdtempSync(path.join(os.tmpdir(), "bb-oopif-test-"));
    const logFile = path.join(profileDir, "chrome.log");

    let fd = -1;
    try {
      fd = openSync(logFile, "a");
    } catch {
      fd = -1;
    }

    const extra = attempt > 1 ? ["--disable-dev-shm-usage"] : [];
    const child = spawn(chromePath, chromeArgs(profileDir, extra), {
      stdio: ["ignore", fd >= 0 ? fd : "ignore", fd >= 0 ? fd : "ignore"],
      detached: process.platform !== "win32",
    });
    if (fd >= 0) closeSync(fd);

    let spawnError: Error | null = null;
    child.once("error", (err) => {
      spawnError = err;
    });

    const port = await waitForPort(profileDir, child);
    if (port !== null) {
      return { ok: true, port, child, profileDir };
    }

    lastReason = spawnError
      ? `spawn error: ${(spawnError as Error).message}`
      : child.exitCode !== null
        ? `Chrome exited with code ${child.exitCode} before opening CDP`
        : `DevToolsActivePort not written within ${PORT_TIMEOUT_MS}ms`;
    await killChrome(child);
    lastLog = readLogTail(logFile);
    rmSync(profileDir, { recursive: true, force: true });
  }

  return { ok: false, reason: lastReason, logTail: lastLog };
}

const chromePath = findChrome();

describe("OOPIF sessions & frame-scoped routing (real Chrome)", { skip: !chromePath }, () => {
  let server: Server;
  let chrome: ChildProcess | null = null;
  let profileDir = "";
  let uploadDir = "";
  let uploadFile = "";
  let cdp: CdpConnection | null = null;
  let tabManager: TabStateManager;
  let httpPort = 0;
  let tabId = "";
  let unavailableReason: string | null = null;

  before(async () => {
    uploadDir = mkdtempSync(path.join(os.tmpdir(), "bb-oopif-file-"));
    uploadFile = path.join(uploadDir, "oopif-doc.txt");
    writeFileSync(uploadFile, "oopif upload payload");

    server = createServer((req, res) => {
      const body = PAGES[req.url ?? ""];
      if (!body) {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(body.replace(/__PORT__/g, String(httpPort)));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");
    httpPort = addr.port;

    const launch = await probeChrome(chromePath!);
    if (!launch.ok) {
      unavailableReason = `Chrome failed to start: ${launch.reason}`;
      console.warn(`::warning::${unavailableReason}\n${launch.logTail}`);
      return;
    }
    chrome = launch.child;
    profileDir = launch.profileDir;

    tabManager = new TabStateManager();
    cdp = new CdpConnection("127.0.0.1", launch.port, tabManager, undefined, {
      autoReconnect: false,
      connectAttemptTimeoutMs: browserConnectTimeoutMs(),
    });
    await cdp.connect();

    const opened = await dispatchRequest(cdp, {
      method: "open",
      url: `http://127.0.0.1:${httpPort}/top`,
    });
    assert.equal(opened.error, undefined, JSON.stringify(opened.error));
    tabId = opened.result!.tab!;

    // Wait until the page + OOPIF + nested frame are loaded and attached.
    await waitForReady({
      ...stageWaitOptions(FIXTURE_SCRIPT_READY),
      label: "OOPIF and nested frame attached",
      probe: async () => {
        const res = await dispatchRequest(cdp!, { method: "frame_list", tabId });
        const frames = res.result?.frames ?? [];
        const hasCross = frames.some((f) => f.origin === "cross-origin" && f.url.includes("/cross"));
        const hasNested = frames.some((f) => f.url.includes("/nested"));
        if (hasCross && hasNested && cdp!.childSessionCount >= 1) {
          return { ok: true, value: true };
        }
        return {
          ok: false,
          detail: `frames=${frames.length} childSessions=${cdp!.childSessionCount}`,
        };
      },
    });
  });

  after(async () => {
    cdp?.disconnect();
    if (chrome) await killChrome(chrome);
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    if (profileDir) rmSync(profileDir, { recursive: true, force: true });
    if (uploadDir) rmSync(uploadDir, { recursive: true, force: true });
  });

  it("keeps tab list free of OOPIF targets and enumerates all frames via frame list", async (t: TestContext) => {
    if (unavailableReason) return t.skip(unavailableReason);

    const tabsRes = await dispatchRequest(cdp!, { method: "tab_list" });
    assert.equal(tabsRes.error, undefined, JSON.stringify(tabsRes.error));
    const tabs = tabsRes.result?.tabs ?? [];
    assert.ok(
      tabs.every((tab) => !tab.url.includes("/cross") && !tab.url.includes("/nested")),
      `tab list must not contain OOPIF targets: ${JSON.stringify(tabs)}`,
    );

    const framesRes = await dispatchRequest(cdp!, { method: "frame_list", tabId });
    assert.equal(framesRes.error, undefined, JSON.stringify(framesRes.error));
    const frames = framesRes.result?.frames ?? [];

    const main = frames.find((f) => f.isMain);
    const same = frames.find((f) => f.url.includes("/same"));
    const cross = frames.find((f) => f.url.includes("/cross"));
    const nested = frames.find((f) => f.url.includes("/nested"));

    assert.ok(main, "main frame listed");
    assert.equal(main.origin, "same-origin");
    assert.equal(main.depth, 0);

    assert.ok(same, "same-origin child frame listed");
    assert.equal(same.origin, "same-origin");
    assert.equal(same.name, "sameFrame");
    assert.equal(same.depth, 1);

    assert.ok(cross, "cross-origin OOPIF listed");
    assert.equal(cross.origin, "cross-origin");
    assert.equal(cross.name, "crossFrame");
    assert.equal(cross.depth, 1);

    assert.ok(nested, "nested frame inside OOPIF listed");
    assert.equal(nested.name, "nestedFrame");
    assert.equal(nested.depth, 2);
  });

  it("switches into cross-origin OOPIF and routes snap, eval, scroll, upload, fill, and click through it", async (t: TestContext) => {
    if (unavailableReason) return t.skip(unavailableReason);

    // Switch by CSS selector.
    const sw = await dispatchRequest(cdp!, {
      method: "frame",
      selector: "#cross-frame",
      tabId,
    });
    assert.equal(sw.error, undefined, JSON.stringify(sw.error));
    assert.equal(sw.result?.frameInfo?.origin, "cross-origin");
    assert.match(sw.result?.frameInfo?.url ?? "", /localhost:\d+\/cross/);

    // eval runs in the cross-origin OOPIF context.
    const evalRes = await dispatchRequest(cdp!, {
      method: "eval",
      script: "location.hostname + ':' + document.title",
      tabId,
    });
    assert.equal(evalRes.error, undefined, JSON.stringify(evalRes.error));
    assert.equal(evalRes.result?.result, "localhost:Cross Origin OOPIF");

    // snap captures the OOPIF document, not the top page.
    const snapRes = await dispatchRequest(cdp!, { method: "snap", tabId });
    assert.equal(snapRes.error, undefined, JSON.stringify(snapRes.error));
    const snapText = snapRes.result?.snapshotData?.snapshot ?? "";
    assert.match(snapText, /OOPIF Action/);
    assert.doesNotMatch(snapText, /Top Button/);

    // Click the OOPIF button via ref from the OOPIF snapshot.
    const refs = snapRes.result?.snapshotData?.refs ?? {};
    const btnEntry = Object.entries(refs).find(([, info]) => info.name === "OOPIF Action");
    assert.ok(btnEntry, `expected OOPIF Action ref in ${JSON.stringify(refs)}`);
    const [btnRef] = btnEntry;

    const clickRes = await dispatchRequest(cdp!, {
      method: "click",
      ref: btnRef,
      tabId,
    });
    assert.equal(clickRes.error, undefined, JSON.stringify(clickRes.error));

    const clicksEval = await dispatchRequest(cdp!, {
      method: "eval",
      script: "window.__clicks",
      tabId,
    });
    assert.equal(clicksEval.error, undefined, JSON.stringify(clicksEval.error));
    assert.equal(clicksEval.result?.result, 1);

    // Fill the OOPIF text input via ref.
    const inputEntry = Object.entries(refs).find(
      ([, info]) => info.tagName === "input" && info.name !== "Choose File",
    );
    assert.ok(inputEntry, `expected OOPIF text input ref in ${JSON.stringify(refs)}`);
    const fillRes = await dispatchRequest(cdp!, {
      method: "fill",
      ref: inputEntry[0],
      text: "hello-oopif",
      tabId,
    });
    assert.equal(fillRes.error, undefined, JSON.stringify(fillRes.error));
    const inputVal = await dispatchRequest(cdp!, {
      method: "eval",
      script: "document.getElementById('cross-input').value",
      tabId,
    });
    assert.equal(inputVal.error, undefined, JSON.stringify(inputVal.error));
    assert.equal(inputVal.result?.result, "hello-oopif");

    // Scroll inside the OOPIF.
    const scrollRes = await dispatchRequest(cdp!, {
      method: "scroll",
      direction: "down",
      pixels: 250,
      tabId,
    });
    assert.equal(scrollRes.error, undefined, JSON.stringify(scrollRes.error));
    const scrollY = await dispatchRequest(cdp!, {
      method: "eval",
      script: "window.scrollY",
      tabId,
    });
    assert.equal(scrollY.error, undefined, JSON.stringify(scrollY.error));
    assert.ok(
      Number(scrollY.result?.result) > 0,
      `expected OOPIF scrollY > 0, got ${scrollY.result?.result}`,
    );

    // Upload a file to the OOPIF file input.
    const uploadRes = await dispatchRequest(cdp!, {
      method: "upload",
      selector: "#cross-file",
      files: [uploadFile],
      tabId,
    });
    assert.equal(uploadRes.error, undefined, JSON.stringify(uploadRes.error));
    const uploadedEval = await dispatchRequest(cdp!, {
      method: "eval",
      script: "JSON.stringify(window.__uploadedFiles || [])",
      tabId,
    });
    assert.equal(uploadedEval.error, undefined, JSON.stringify(uploadedEval.error));
    assert.deepEqual(JSON.parse(String(uploadedEval.result?.result)), ["oopif-doc.txt"]);

    // Switch to nested frame by name and by URL.
    const byName = await dispatchRequest(cdp!, {
      method: "frame",
      selector: "nestedFrame",
      tabId,
    });
    assert.equal(byName.error, undefined, JSON.stringify(byName.error));
    const nestedEval = await dispatchRequest(cdp!, {
      method: "eval",
      script: "document.title",
      tabId,
    });
    assert.equal(nestedEval.error, undefined, JSON.stringify(nestedEval.error));
    assert.equal(nestedEval.result?.result, "Nested Frame Inside OOPIF");

    const byUrl = await dispatchRequest(cdp!, {
      method: "frame",
      selector: `http://localhost:${httpPort}/cross`,
      tabId,
    });
    assert.equal(byUrl.error, undefined, JSON.stringify(byUrl.error));

    // frame main restores top-level routing.
    const mainRes = await dispatchRequest(cdp!, { method: "frame_main", tabId });
    assert.equal(mainRes.error, undefined, JSON.stringify(mainRes.error));
    const topEval = await dispatchRequest(cdp!, {
      method: "eval",
      script: "document.title",
      tabId,
    });
    assert.equal(topEval.error, undefined, JSON.stringify(topEval.error));
    assert.equal(topEval.result?.result, "Top Page");
  });

  it("resets activeFrameId and returns an actionable error when the active OOPIF detaches", async (t: TestContext) => {
    if (unavailableReason) return t.skip(unavailableReason);

    const sw = await dispatchRequest(cdp!, {
      method: "frame",
      selector: "crossFrame",
      tabId,
    });
    assert.equal(sw.error, undefined, JSON.stringify(sw.error));

    // Remove the cross-origin iframe from the top document via raw page session eval.
    const targetId = tabManager.resolveShortId(tabId)!;
    await cdp!.evaluate(targetId, "document.getElementById('cross-frame')?.remove()");

    // Wait for Chrome to emit Target.detachedFromTarget and clear activeFrameId.
    const tab = tabManager.getTab(targetId)!;
    await waitForReady({
      ...stageWaitOptions(FIXTURE_SCRIPT_READY),
      label: "active OOPIF detached",
      probe: async () =>
        tab.activeFrameId === null
          ? { ok: true, value: true }
          : { ok: false, detail: `activeFrameId=${String(tab.activeFrameId)}` },
    });

    const evalAfterDetach = await dispatchRequest(cdp!, {
      method: "eval",
      script: "document.title",
      tabId,
    });
    assert.ok(evalAfterDetach.error, "expected error response after OOPIF detach");
    const errMsg =
      typeof evalAfterDetach.error === "string"
        ? evalAfterDetach.error
        : evalAfterDetach.error.message;
    assert.match(errMsg, /detached/i);
    assert.match(errMsg, /frame main|frame list/i);
  });
});
