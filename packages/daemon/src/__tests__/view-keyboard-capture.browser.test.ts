/**
 * Automated real-browser keyboard accessibility tests for `web/view.html`.
 *
 * Verifies WCAG 2.2 SC 2.1.2 (No Keyboard Trap) and SC 2.4.7 (Focus Visible)
 * for explicit keyboard capture mode:
 *  - #ime-input has tabindex="-1" and is excluded from sequential Tab order
 *  - Connecting keeps focus on #btn-connect and allows full chrome Tab/Shift+Tab
 *  - #url-input Enter navigates without blurring into a keyboard trap
 *  - Activating #btn-keyboard-capture or clicking #input-overlay enables capture,
 *    renders a two-color focus ring on #video-container, updates aria-pressed
 *    and the aria-live="polite" #capture-hint, and forwards Tab/Shift+Tab/Escape
 *  - Shift+Escape exits capture, releases all 8 modifier keys, removes the focus
 *    ring, and moves focus back to #btn-keyboard-capture
 *  - Ctrl+Shift+D debug panel toggling still works
 *  - CJK IME composition events still send insertText (opcode 0x07)
 *  - Disconnecting via #btn-connect or network drop (dc.onclose) resets capture
 */

import { describe, it, before, after, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, openSync, closeSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import os from "node:os";
import path from "node:path";
import { CdpConnection } from "../cdp-connection.js";
import { TabStateManager } from "../tab-state.js";
import { browserConnectTimeoutMs } from "./helpers/browser-ready.js";

async function waitUntil(
  check: () => Promise<boolean>,
  label: string,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`);
}

const VIEW_HTML = readFileSync(new URL("../../../../web/view.html", import.meta.url), "utf8");

const MODIFIER_KEYSYMS = [0xFFE1, 0xFFE2, 0xFFE3, 0xFFE4, 0xFFE9, 0xFFEA, 0xFFEB, 0xFFEC];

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
        : ["/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/chromium", "/usr/bin/chromium-browser"];

  return candidates.find((candidate) => candidate && existsSync(candidate)) ?? null;
}

const PORT_TIMEOUT_MS = 30_000;
const MAX_LAUNCH_ATTEMPTS = 2;

async function waitForPort(profileDir: string, child: ChildProcess): Promise<number | null> {
  const file = path.join(profileDir, "DevToolsActivePort");
  const deadline = Date.now() + PORT_TIMEOUT_MS;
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

async function removeDir(dir: string): Promise<void> {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    try {
      rmSync(dir, { recursive: true, force: true });
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
}

type LaunchResult =
  | { ok: true; port: number; child: ChildProcess; profileDir: string }
  | { ok: false; reason: string };

async function probeChrome(chromePath: string): Promise<LaunchResult> {
  let lastReason = "unknown launch failure";
  for (let attempt = 1; attempt <= MAX_LAUNCH_ATTEMPTS; attempt += 1) {
    const profileDir = mkdtempSync(path.join(os.tmpdir(), "bb-view-a11y-"));
    const logFile = path.join(profileDir, "chrome.log");
    let fd = -1;
    try { fd = openSync(logFile, "a"); } catch { fd = -1; }

    const extraArgs = attempt === 1 ? [] : ["--disable-dev-shm-usage"];
    const child = spawn(
      chromePath,
      [
        "--headless=new",
        "--remote-debugging-port=0",
        `--user-data-dir=${profileDir}`,
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-gpu",
        "--no-sandbox",
        "--window-size=1280,800",
        ...extraArgs,
        "about:blank",
      ],
      {
        stdio: fd >= 0 ? ["ignore", fd, fd] : "ignore",
        detached: process.platform !== "win32",
      },
    );
    if (fd >= 0) closeSync(fd);

    let spawnError: string | null = null;
    child.on("error", (err) => { spawnError = err.message; });

    const port = await waitForPort(profileDir, child);
    if (port !== null) {
      return { ok: true, port, child, profileDir };
    }

    lastReason = spawnError ?? `exit=${child.exitCode}`;
    await killChrome(child);
    await removeDir(profileDir);
  }
  return { ok: false, reason: lastReason };
}

/**
 * Injected before view.html executes so WebRTC signaling completes deterministically
 * without a live bb-viewer process, while recording every binary DataChannel packet.
 */
const MOCK_WEBRTC_SCRIPT = `
(() => {
  window.__sentPackets = [];
  window.__mockDC = null;

  class MockRTCDataChannel {
    constructor(label) {
      this.label = label;
      this.binaryType = "arraybuffer";
      this.readyState = "connecting";
      this.onopen = null;
      this.onclose = null;
    }
    send(buf) {
      const view = new DataView(buf);
      const opcode = view.getUint8(0);
      const len = view.getUint16(1);
      if (opcode === 0x03 || opcode === 0x04) {
        window.__sentPackets.push({ opcode, keysym: view.getUint32(3) });
      } else if (opcode === 0x07) {
        const text = new TextDecoder().decode(new Uint8Array(buf, 3, len));
        window.__sentPackets.push({ opcode, text });
      } else {
        window.__sentPackets.push({ opcode, len });
      }
    }
    close() {
      this.readyState = "closed";
    }
    __triggerOpen() {
      this.readyState = "open";
      if (this.onopen) this.onopen();
    }
    __triggerClose() {
      this.readyState = "closed";
      if (this.onclose) this.onclose();
    }
  }

  class MockRTCPeerConnection {
    constructor() {
      this.iceGatheringState = "complete";
      this.iceConnectionState = "new";
      this.localDescription = null;
      this.ondatachannel = null;
      this.ontrack = null;
      this.oniceconnectionstatechange = null;
      this.onicegatheringstatechange = null;
      this.onicecandidate = null;
    }
    async setRemoteDescription() {}
    async addIceCandidate() {}
    async createAnswer() { return { type: "answer", sdp: "v=0\\r\\n" }; }
    async setLocalDescription(desc) {
      this.localDescription = desc;
      const dc = new MockRTCDataChannel("input");
      window.__mockDC = dc;
      setTimeout(() => {
        if (this.ondatachannel) this.ondatachannel({ channel: dc });
        setTimeout(() => {
          this.iceConnectionState = "connected";
          if (this.oniceconnectionstatechange) this.oniceconnectionstatechange();
          dc.__triggerOpen();
        }, 10);
      }, 10);
    }
    close() {}
  }

  window.RTCPeerConnection = MockRTCPeerConnection;
  window.RTCIceCandidate = class { constructor(init) { Object.assign(this, init); } };
})();
`;

const CHROME = findChrome();

describe("web/view.html explicit keyboard capture mode (WCAG 2.2 SC 2.1.2 & 2.4.7)", {
  skip: !CHROME && "no Chrome binary available",
}, () => {
  let server: Server;
  let port = 0;
  let chrome: ChildProcess | null = null;
  let profileDir: string | null = null;
  let cdp: CdpConnection | null = null;
  let targetId = "";
  let launchUnavailableReason: string | null = null;
  const openCalls: string[] = [];
  let failStreamStart = false;
  let mockTabs: Array<{ tab: string; title: string; url: string; active: boolean }> = [];

  function resetMockServerState(): void {
    failStreamStart = false;
    mockTabs = [{ tab: "t1", title: "Example", url: "https://example.com", active: true }];
  }

  async function evalPage<T = unknown>(expression: string): Promise<T> {
    assert.ok(cdp, "cdp connected");
    const res = await cdp.sessionCommand<{ result?: { value?: T }; exceptionDetails?: { text?: string } }>(
      targetId,
      "Runtime.evaluate",
      { expression, returnByValue: true, awaitPromise: true },
    );
    if (res.exceptionDetails) {
      throw new Error(`Runtime.evaluate failed: ${res.exceptionDetails.text ?? JSON.stringify(res.exceptionDetails)}`);
    }
    return res.result?.value as T;
  }

  async function dispatchKey(params: {
    key: string;
    code: string;
    windowsVirtualKeyCode: number;
    modifiers?: number;
  }): Promise<void> {
    assert.ok(cdp, "cdp connected");
    const modifiers = params.modifiers ?? 0;
    await cdp.sessionCommand(targetId, "Input.dispatchKeyEvent", {
      type: "keyDown",
      key: params.key,
      code: params.code,
      text: params.key === "Enter" ? "\r" : params.key === " " ? " " : undefined,
      windowsVirtualKeyCode: params.windowsVirtualKeyCode,
      nativeVirtualKeyCode: params.windowsVirtualKeyCode,
      modifiers,
    });
    await cdp.sessionCommand(targetId, "Input.dispatchKeyEvent", {
      type: "keyUp",
      key: params.key,
      code: params.code,
      windowsVirtualKeyCode: params.windowsVirtualKeyCode,
      nativeVirtualKeyCode: params.windowsVirtualKeyCode,
      modifiers,
    });
  }

  async function loadFreshView(options?: { preserveMockState?: boolean }): Promise<void> {
    assert.ok(cdp, "cdp connected");
    if (!options?.preserveMockState) {
      resetMockServerState();
    }
    await cdp.sessionCommand(targetId, "Page.navigate", { url: `http://127.0.0.1:${port}/view.html` });
    await waitUntil(
      () => evalPage<boolean>(`document.readyState === "complete" && Boolean(document.getElementById("btn-keyboard-capture"))`),
      "view.html ready",
      10_000,
    );
  }

  before(async () => {
    server = createServer((req, res) => {
      const url = req.url ?? "/";
      if (url === "/view.html" || url === "/") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(VIEW_HTML);
        return;
      }
      if (url.startsWith("/api/")) {
        const chunks: Buffer[] = [];
        req.on("data", (c) => chunks.push(c));
        req.on("end", () => {
          const bodyStr = Buffer.concat(chunks).toString("utf8");
          let body: Record<string, unknown> = {};
          try { body = JSON.parse(bodyStr || "{}"); } catch {}
          if (url === "/api/tab_list") {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ tabs: mockTabs }));
            return;
          }
          if (url === "/api/close") {
            const tabId = typeof body.tab === "string" ? body.tab : "";
            mockTabs = mockTabs.filter((t) => t.tab !== tabId);
            if (mockTabs.length > 0 && !mockTabs.some((t) => t.active)) {
              mockTabs[0] = { ...mockTabs[0], active: true };
            }
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: true }));
            return;
          }
          if (url === "/api/stream.start") {
            if (failStreamStart) {
              res.writeHead(500, { "Content-Type": "text/plain" });
              res.end("streamer unavailable");
              return;
            }
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ offer_sdp: "v=0\r\n", candidates: [], ice_servers: [] }));
            return;
          }
          if (url === "/api/stream.answer" || url === "/api/stream.close") {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: true }));
            return;
          }
          if (url === "/api/open") {
            if (typeof body.url === "string") openCalls.push(body.url);
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: true }));
            return;
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
        });
        return;
      }
      res.writeHead(404);
      res.end("not found");
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");
    port = addr.port;

    const launch = await probeChrome(CHROME!);
    if (!launch.ok) {
      launchUnavailableReason = launch.reason;
      return;
    }
    chrome = launch.child;
    profileDir = launch.profileDir;

    cdp = new CdpConnection("127.0.0.1", launch.port, new TabStateManager(), undefined, {
      connectAttemptTimeoutMs: browserConnectTimeoutMs(),
      autoReconnect: false,
    });
    await cdp.connect();

    const created = await cdp.browserCommand<{ targetId: string }>("Target.createTarget", { url: "about:blank" });
    targetId = created.targetId;
    await cdp.attachAndEnable(targetId);
    await cdp.sessionCommand(targetId, "Page.addScriptToEvaluateOnNewDocument", { source: MOCK_WEBRTC_SCRIPT });
  });

  after(async () => {
    cdp?.disconnect();
    if (chrome) await killChrome(chrome);
    if (profileDir) await removeDir(profileDir);
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("excludes #ime-input from sequential Tab order when disconnected and connected (uncaptured)", async (t: TestContext) => {
    if (launchUnavailableReason) { t.skip(launchUnavailableReason); return; }
    await loadFreshView();

    const imeTabIndex = await evalPage<string | null>(`document.getElementById("ime-input").getAttribute("tabindex")`);
    assert.equal(imeTabIndex, "-1");

    // Tab through entire disconnected page
    const disconnectedVisited: string[] = [];
    for (let i = 0; i < 15; i += 1) {
      await dispatchKey({ key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 });
      const activeId = await evalPage<string>(`document.activeElement?.id || document.activeElement?.tagName || ""`);
      disconnectedVisited.push(activeId);
    }
    assert.ok(!disconnectedVisited.includes("ime-input"), `disconnected Tab order must never focus #ime-input, got: ${disconnectedVisited.join(",")}`);
    assert.ok(disconnectedVisited.includes("btn-connect"), "Tab order must reach #btn-connect");
    assert.ok(disconnectedVisited.includes("url-input"), "Tab order must reach #url-input");

    // Connect by focusing #btn-connect and pressing Enter
    await evalPage(`document.getElementById("btn-connect").focus()`);
    await dispatchKey({ key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });

    await waitUntil(
      () => evalPage<boolean>(`document.getElementById("btn-connect").textContent === "Disconnect"`),
      "connected state",
    );

    // Focus remains on #btn-connect, capture is off
    const afterConnect = await evalPage<{
      activeId: string;
      pressed: string | null;
      disabled: boolean;
      hasRing: boolean;
      hint: string;
      ariaLive: string | null;
    }>(`({
      activeId: document.activeElement?.id || "",
      pressed: document.getElementById("btn-keyboard-capture").getAttribute("aria-pressed"),
      disabled: document.getElementById("btn-keyboard-capture").disabled,
      hasRing: document.getElementById("video-container").classList.contains("keyboard-captured"),
      hint: document.getElementById("capture-hint").textContent || "",
      ariaLive: document.getElementById("capture-hint").getAttribute("aria-live"),
    })`);

    assert.equal(afterConnect.activeId, "btn-connect", "focus must stay on #btn-connect on connect");
    assert.equal(afterConnect.pressed, "false");
    assert.equal(afterConnect.disabled, false);
    assert.equal(afterConnect.hasRing, false);
    assert.equal(afterConnect.ariaLive, "polite");
    assert.match(afterConnect.hint, /Shift\+Escape/, "shortcut hint must be visible before capture");

    // Tab through connected uncaptured page: reaches all chrome controls, never #ime-input
    const connectedVisited: string[] = [];
    for (let i = 0; i < 16; i += 1) {
      await dispatchKey({ key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 });
      const activeId = await evalPage<string>(`document.activeElement?.id || document.activeElement?.tagName || ""`);
      connectedVisited.push(activeId);
    }
    assert.ok(!connectedVisited.includes("ime-input"), `connected uncaptured Tab order must never focus #ime-input, got: ${connectedVisited.join(",")}`);
    assert.ok(connectedVisited.includes("btn-keyboard-capture"), "Tab order must reach #btn-keyboard-capture");
    assert.ok(connectedVisited.includes("btn-reload"), "Tab order must reach #btn-reload");
    assert.ok(connectedVisited.includes("debug-toggle"), "Tab order must reach #debug-toggle");
  });

  it("blurs #url-input cleanly on Enter, reverts on Escape, and allows Tab/Shift+Tab to chrome controls", async (t: TestContext) => {
    if (launchUnavailableReason) { t.skip(launchUnavailableReason); return; }
    await loadFreshView();
    openCalls.length = 0;

    // Connect
    await evalPage(`document.getElementById("btn-connect").click()`);
    await waitUntil(
      () => evalPage<boolean>(`document.getElementById("btn-connect").textContent === "Disconnect"`),
      "connected",
    );

    await evalPage(`(() => { const el = document.getElementById("url-input"); el.value = "example.org"; el.focus(); })()`);
    await dispatchKey({ key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });

    await waitUntil(
      async () => openCalls.includes("https://example.org"),
      "/api/open called",
    );
    await waitUntil(
      () => evalPage<boolean>(`!document.getElementById("btn-go").disabled`),
      "#btn-go no longer busy",
    );

    const activeAfterEnter = await evalPage<string>(`document.activeElement?.id || ""`);
    assert.notEqual(activeAfterEnter, "url-input", "pressing Enter in #url-input must blur so fetchTabs can sync redirects");
    assert.notEqual(activeAfterEnter, "ime-input", "pressing Enter in #url-input must not blur into #ime-input");

    // Re-focus #url-input and verify Tab/Shift+Tab and Escape revert
    await evalPage(`document.getElementById("url-input").focus()`);
    await dispatchKey({ key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 });
    const afterTab = await evalPage<string>(`document.activeElement?.id || ""`);
    assert.equal(afterTab, "btn-go");

    await dispatchKey({ key: "Tab", code: "Tab", windowsVirtualKeyCode: 9, modifiers: 8 });
    await dispatchKey({ key: "Tab", code: "Tab", windowsVirtualKeyCode: 9, modifiers: 8 });
    const afterShiftTab = await evalPage<string>(`document.activeElement?.id || ""`);
    assert.equal(afterShiftTab, "btn-reload");

    // Escape reverts edits to active tab URL and blurs #url-input
    await evalPage(`(() => { const el = document.getElementById("url-input"); el.focus(); el.value = "unsaved-edit.test"; })()`);
    await dispatchKey({ key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    const afterEsc = await evalPage<{ value: string; activeId: string }>(`({
      value: document.getElementById("url-input").value,
      activeId: document.activeElement?.id || "",
    })`);
    assert.equal(afterEsc.value, "https://example.com");
    assert.notEqual(afterEsc.activeId, "url-input");
  });

  it("captures keyboard via toolbar toggle & overlay click, forwards Tab/Escape, releases via Shift+Escape, preserves Ctrl+Shift+D and CJK IME, and resets on disconnect", async (t: TestContext) => {
    if (launchUnavailableReason) { t.skip(launchUnavailableReason); return; }
    await loadFreshView();

    // Connect
    await evalPage(`document.getElementById("btn-connect").click()`);
    await waitUntil(
      () => evalPage<boolean>(`document.getElementById("btn-connect").textContent === "Disconnect"`),
      "connected",
    );

    // Activate capture via toolbar button (keyboard Enter)
    await evalPage(`document.getElementById("btn-keyboard-capture").focus()`);
    await dispatchKey({ key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });

    const capturedState = await evalPage<{
      activeId: string;
      pressed: string | null;
      hasRing: boolean;
      ringShadow: string;
      hint: string;
    }>(`({
      activeId: document.activeElement?.id || "",
      pressed: document.getElementById("btn-keyboard-capture").getAttribute("aria-pressed"),
      hasRing: document.getElementById("video-container").classList.contains("keyboard-captured"),
      ringShadow: getComputedStyle(document.getElementById("video-container"), "::after").boxShadow,
      hint: document.getElementById("capture-hint").textContent || "",
    })`);

    assert.equal(capturedState.activeId, "ime-input");
    assert.equal(capturedState.pressed, "true");
    assert.equal(capturedState.hasRing, true);
    assert.match(capturedState.ringShadow, /rgb\(255, 255, 255\)/, "two-color focus ring must include light color");
    assert.match(capturedState.ringShadow, /rgb\(0, 95, 204\)/, "two-color focus ring must include dark accent color");
    assert.match(capturedState.hint, /Keyboard captured: press Shift\+Escape to release/);

    // Clear recorded packets and press Tab, Shift+Tab, and unmodified Escape
    await evalPage(`window.__sentPackets.length = 0`);
    await dispatchKey({ key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 });
    await dispatchKey({ key: "Tab", code: "Tab", windowsVirtualKeyCode: 9, modifiers: 8 });
    await dispatchKey({ key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });

    const duringCapture = await evalPage<{ activeId: string; packets: Array<{ opcode: number; keysym?: number }> }>(`({
      activeId: document.activeElement?.id || "",
      packets: window.__sentPackets.slice(),
    })`);

    assert.equal(duringCapture.activeId, "ime-input", "Tab/Shift+Tab/Escape must not move local focus while captured");
    assert.ok(duringCapture.packets.some((p) => p.opcode === 0x03 && p.keysym === 0xFF09), "Tab keyDown must be forwarded");
    assert.ok(duringCapture.packets.some((p) => p.opcode === 0x03 && p.keysym === 0xFF1B), "unmodified Escape keyDown must be forwarded");

    // CJK IME composition while captured
    await evalPage(`(() => {
      window.__sentPackets.length = 0;
      const ime = document.getElementById("ime-input");
      ime.dispatchEvent(new CompositionEvent("compositionstart", { data: "" }));
      ime.dispatchEvent(new CompositionEvent("compositionend", { data: "你好" }));
    })()`);
    const imePackets = await evalPage<Array<{ opcode: number; text?: string }>>(`window.__sentPackets.slice()`);
    assert.ok(imePackets.some((p) => p.opcode === 0x07 && p.text === "你好"), "CJK compositionend must send 0x07 insertText");

    // Ctrl+Shift+D still toggles debug panel while captured
    await dispatchKey({ key: "D", code: "KeyD", windowsVirtualKeyCode: 68, modifiers: 2 | 8 });
    const debugVisible = await evalPage<boolean>(`!document.getElementById("debug-panel").hidden`);
    assert.equal(debugVisible, true, "Ctrl+Shift+D must still toggle debug panel");
    // Toggle debug panel back off
    await dispatchKey({ key: "D", code: "KeyD", windowsVirtualKeyCode: 68, modifiers: 2 | 8 });

    // Press Shift+Escape to release capture
    await evalPage(`window.__sentPackets.length = 0`);
    await dispatchKey({ key: "Escape", code: "Escape", windowsVirtualKeyCode: 27, modifiers: 8 });

    const afterRelease = await evalPage<{
      activeId: string;
      pressed: string | null;
      hasRing: boolean;
      packets: Array<{ opcode: number; keysym?: number }>;
    }>(`({
      activeId: document.activeElement?.id || "",
      pressed: document.getElementById("btn-keyboard-capture").getAttribute("aria-pressed"),
      hasRing: document.getElementById("video-container").classList.contains("keyboard-captured"),
      packets: window.__sentPackets.slice(),
    })`);

    assert.equal(afterRelease.activeId, "btn-keyboard-capture", "Shift+Escape must focus #btn-keyboard-capture");
    assert.equal(afterRelease.pressed, "false");
    assert.equal(afterRelease.hasRing, false);
    const releasedKeysyms = afterRelease.packets.filter((p) => p.opcode === 0x04).map((p) => p.keysym);
    for (const mod of MODIFIER_KEYSYMS) {
      assert.ok(releasedKeysyms.includes(mod), `Shift+Escape must send keyUp for modifier 0x${mod.toString(16)}`);
    }

    // Re-enter capture by clicking #input-overlay
    await evalPage(`(() => {
      const ov = document.getElementById("input-overlay");
      ov.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, clientX: 200, clientY: 200, button: 0 }));
      ov.dispatchEvent(new MouseEvent("click", { bubbles: true, clientX: 200, clientY: 200, button: 0 }));
    })()`);
    const capturedByOverlay = await evalPage<boolean>(`document.getElementById("video-container").classList.contains("keyboard-captured")`);
    assert.equal(capturedByOverlay, true, "clicking #input-overlay must activate capture");

    // Disconnect via network drop (dc.onclose) resets capture
    await evalPage(`window.__mockDC.__triggerClose()`);
    const afterNetworkDrop = await evalPage<{
      pressed: string | null;
      disabled: boolean;
      hasRing: boolean;
    }>(`({
      pressed: document.getElementById("btn-keyboard-capture").getAttribute("aria-pressed"),
      disabled: document.getElementById("btn-keyboard-capture").disabled,
      hasRing: document.getElementById("video-container").classList.contains("keyboard-captured"),
    })`);
    assert.equal(afterNetworkDrop.pressed, "false");
    assert.equal(afterNetworkDrop.disabled, true);
    assert.equal(afterNetworkDrop.hasRing, false);

    // Reconnect, capture, and disconnect via #btn-connect button
    await evalPage(`document.getElementById("btn-connect").click()`);
    await waitUntil(
      () => evalPage<boolean>(`document.getElementById("btn-connect").textContent === "Disconnect"`),
      "reconnected",
    );
    await evalPage(`document.getElementById("btn-keyboard-capture").click()`);
    assert.equal(
      await evalPage<boolean>(`document.getElementById("video-container").classList.contains("keyboard-captured")`),
      true,
    );
    await evalPage(`document.getElementById("btn-connect").click()`);
    const afterManualDisconnect = await evalPage<{
      pressed: string | null;
      disabled: boolean;
      hasRing: boolean;
    }>(`({
      pressed: document.getElementById("btn-keyboard-capture").getAttribute("aria-pressed"),
      disabled: document.getElementById("btn-keyboard-capture").disabled,
      hasRing: document.getElementById("video-container").classList.contains("keyboard-captured"),
    })`);
    assert.equal(afterManualDisconnect.pressed, "false");
    assert.equal(afterManualDisconnect.disabled, true);
    assert.equal(afterManualDisconnect.hasRing, false);
  });

  it("docks #debug-panel in flow without obscuring focused overlay buttons and supports close button & Escape dismissal (WCAG 2.4.11)", async (t: TestContext) => {
    if (launchUnavailableReason) { t.skip(launchUnavailableReason); return; }
    assert.ok(cdp, "cdp connected");
    await cdp.sessionCommand(targetId, "Emulation.setDeviceMetricsOverride", {
      width: 1280,
      height: 720,
      deviceScaleFactor: 1,
      mobile: false,
    });
    try {
      resetMockServerState();
      failStreamStart = true;
      await loadFreshView({ preserveMockState: true });
      await evalPage(`localStorage.removeItem("bb-view-debug")`);

      // Trigger error overlay state
      await evalPage(`document.getElementById("btn-connect").click()`);
      await waitUntil(
        () => evalPage<boolean>(`document.getElementById("video-overlay").classList.contains("error") && !document.getElementById("overlay-debug-btn").hidden`),
        "error overlay visible",
      );

      // Open debug panel via overlay button
      await evalPage(`document.getElementById("overlay-debug-btn").click()`);
      await waitUntil(
        () => evalPage<boolean>(`!document.getElementById("debug-panel").hidden`),
        "debug panel open",
      );

      // Verify #debug-panel is docked in flow inside #app between #video-container and #status-bar
      const layoutInfo = await evalPage<{
        inApp: boolean;
        position: string;
        betweenMainAndFooter: boolean;
      }>(`(() => {
        const app = document.getElementById("app");
        const panel = document.getElementById("debug-panel");
        const main = document.getElementById("video-container");
        const footer = document.getElementById("status-bar");
        const children = Array.from(app.children);
        return {
          inApp: panel.parentElement === app,
          position: getComputedStyle(panel).position,
          betweenMainAndFooter: children.indexOf(main) < children.indexOf(panel) && children.indexOf(panel) < children.indexOf(footer),
        };
      })()`);
      assert.equal(layoutInfo.inApp, true, "#debug-panel must be inside #app");
      assert.notEqual(layoutInfo.position, "absolute", "#debug-panel must not be absolutely positioned");
      assert.equal(layoutInfo.betweenMainAndFooter, true, "#debug-panel must sit between #video-container and #status-bar");

      // Check 5 sample points on both focused overlay buttons via document.elementFromPoint()
      for (const btnId of ["overlay-primary-btn", "overlay-debug-btn"]) {
        const hits = await evalPage<Array<string | null>>(`(() => {
          const btn = document.getElementById(${JSON.stringify(btnId)});
          btn.focus();
          const r = btn.getBoundingClientRect();
          const pts = [
            [r.left + r.width / 2, r.top + r.height / 2],
            [r.left + 2, r.top + 2],
            [r.right - 2, r.top + 2],
            [r.left + 2, r.bottom - 2],
            [r.right - 2, r.bottom - 2],
          ];
          return pts.map(([x, y]) => {
            const hit = document.elementFromPoint(x, y);
            return hit ? (hit.closest("button")?.id || hit.id || hit.tagName) : null;
          });
        })()`);
        assert.deepEqual(
          hits,
          [btnId, btnId, btnId, btnId, btnId],
          `focused #${btnId} must not be obscured at any sample point, got ${JSON.stringify(hits)}`,
        );
      }

      // Unmodified Escape while uncaptured closes #debug-panel without moving focus off #overlay-primary-btn
      await evalPage(`document.getElementById("overlay-primary-btn").focus()`);
      await dispatchKey({ key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
      const afterEscOutside = await evalPage<{ hidden: boolean; activeId: string }>(`({
        hidden: document.getElementById("debug-panel").hidden,
        activeId: document.activeElement?.id || "",
      })`);
      assert.equal(afterEscOutside.hidden, true, "unmodified Escape must close #debug-panel when uncaptured");
      assert.equal(afterEscOutside.activeId, "overlay-primary-btn", "focus outside #debug-panel must remain on #overlay-primary-btn");

      // Close via #debug-close button returns focus to #debug-toggle
      await evalPage(`document.getElementById("debug-toggle").click()`);
      await evalPage(`document.getElementById("debug-close").focus()`);
      await dispatchKey({ key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
      const afterCloseBtn = await evalPage<{ hidden: boolean; activeId: string }>(`({
        hidden: document.getElementById("debug-panel").hidden,
        activeId: document.activeElement?.id || "",
      })`);
      assert.equal(afterCloseBtn.hidden, true, "#debug-close must close #debug-panel");
      assert.equal(afterCloseBtn.activeId, "debug-toggle", "closing from #debug-close must return focus to #debug-toggle");

      // Unmodified Escape while focus is inside #debug-panel closes it and returns focus to #debug-toggle
      await evalPage(`document.getElementById("debug-toggle").click()`);
      await evalPage(`document.getElementById("debug-copy").focus()`);
      await dispatchKey({ key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
      const afterEscInside = await evalPage<{ hidden: boolean; activeId: string }>(`({
        hidden: document.getElementById("debug-panel").hidden,
        activeId: document.activeElement?.id || "",
      })`);
      assert.equal(afterEscInside.hidden, true, "Escape inside #debug-panel must close it");
      assert.equal(afterEscInside.activeId, "debug-toggle", "Escape inside #debug-panel must return focus to #debug-toggle");

      // While keyboard is captured and #debug-panel is open, unmodified Escape still forwards 0xFF1B and keeps panel open
      failStreamStart = false;
      await evalPage(`document.getElementById("btn-connect").click()`);
      await waitUntil(
        () => evalPage<boolean>(`document.getElementById("btn-connect").textContent === "Disconnect"`),
        "connected",
      );
      await evalPage(`document.getElementById("btn-keyboard-capture").click()`);
      await dispatchKey({ key: "D", code: "KeyD", windowsVirtualKeyCode: 68, modifiers: 2 | 8 });
      assert.equal(await evalPage<boolean>(`!document.getElementById("debug-panel").hidden`), true);
      await evalPage(`window.__sentPackets.length = 0`);
      await dispatchKey({ key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
      const whileCaptured = await evalPage<{ hidden: boolean; packets: Array<{ opcode: number; keysym?: number }> }>(`({
        hidden: document.getElementById("debug-panel").hidden,
        packets: window.__sentPackets.slice(),
      })`);
      assert.equal(whileCaptured.hidden, false, "Escape while captured must not close #debug-panel");
      assert.ok(whileCaptured.packets.some((p) => p.opcode === 0x03 && p.keysym === 0xFF1B), "Escape while captured must forward 0xFF1B");
      await evalPage(`localStorage.removeItem("bb-view-debug")`);
    } finally {
      await cdp.sessionCommand(targetId, "Emulation.clearDeviceMetricsOverride", {});
    }
  });

  it("renders #btn-keyboard-capture with >= 3:1 border contrast and preserves captured tokens (WCAG 1.4.11)", async (t: TestContext) => {
    if (launchUnavailableReason) { t.skip(launchUnavailableReason); return; }
    await loadFreshView();

    await evalPage(`document.getElementById("btn-connect").click()`);
    await waitUntil(
      () => evalPage<boolean>(`document.getElementById("btn-connect").textContent === "Disconnect"`),
      "connected",
    );

    const contrastResult = await evalPage<{
      borderColor: string;
      bgColor: string;
      toolbarBg: string;
      borderContrast: number;
    }>(`(() => {
      const parseRgb = (str) => {
        const m = str.match(/rgba?\\((\\d+),\\s*(\\d+),\\s*(\\d+)/);
        return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : [0, 0, 0];
      };
      const lum = ([r, g, b]) => {
        const toLinear = (c) => {
          const s = c / 255;
          return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
        };
        return 0.2126 * toLinear(r) + 0.7152 * toLinear(g) + 0.0722 * toLinear(b);
      };
      const ratio = (c1, c2) => {
        const l1 = lum(c1);
        const l2 = lum(c2);
        return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
      };
      const btn = document.getElementById("btn-keyboard-capture");
      const toolbar = document.getElementById("toolbar");
      const btnStyle = getComputedStyle(btn);
      const toolbarStyle = getComputedStyle(toolbar);
      return {
        borderColor: btnStyle.borderTopColor,
        bgColor: btnStyle.backgroundColor,
        toolbarBg: toolbarStyle.backgroundColor,
        borderContrast: ratio(parseRgb(btnStyle.borderTopColor), parseRgb(toolbarStyle.backgroundColor)),
      };
    })()`);

    assert.ok(
      contrastResult.borderContrast >= 3.0,
      `#btn-keyboard-capture border contrast against #toolbar must be >= 3.0, got ${contrastResult.borderContrast.toFixed(2)} (${contrastResult.borderColor} on ${contrastResult.toolbarBg})`,
    );

    // Verify captured state uses --focus-accent (#4a9eff) and --bg-debug-active (#123152)
    await evalPage(`document.getElementById("btn-keyboard-capture").click()`);
    const capturedColors = await evalPage<{ borderColor: string; bgColor: string }>(`(() => {
      const s = getComputedStyle(document.getElementById("btn-keyboard-capture"));
      return { borderColor: s.borderTopColor, bgColor: s.backgroundColor };
    })()`);
    assert.equal(capturedColors.borderColor, "rgb(74, 158, 255)");
    assert.equal(capturedColors.bgColor, "rgb(18, 49, 82)");
  });

  it("renders #tab-list as a semantic list with aria-current='page' and preserves arrow/Delete navigation (WCAG 1.3.1 & 4.1.2)", async (t: TestContext) => {
    if (launchUnavailableReason) { t.skip(launchUnavailableReason); return; }
    resetMockServerState();
    mockTabs = [
      { tab: "t1", title: "Alpha Tab", url: "https://alpha.example", active: true },
      { tab: "t2", title: "Beta Tab", url: "https://beta.example", active: false },
    ];
    await loadFreshView({ preserveMockState: true });

    await waitUntil(
      () => evalPage<boolean>(`document.querySelectorAll("#tab-list .tab").length === 2`),
      "two tabs rendered",
    );

    const semantics = await evalPage<{
      listTag: string;
      listRole: string | null;
      itemTags: string[];
      itemRoles: Array<string | null>;
      btnRoles: Array<string | null>;
      btnAriaSelected: Array<string | null>;
      btnAriaCurrent: Array<string | null>;
      btnTabIndexes: number[];
      closeSiblingCount: number;
    }>(`(() => {
      const list = document.getElementById("tab-list");
      const items = Array.from(list.querySelectorAll(".tab"));
      const btns = items.map((li) => li.querySelector(".tab-btn"));
      const closes = items.map((li) => li.querySelector(".tab-close"));
      return {
        listTag: list.tagName,
        listRole: list.getAttribute("role"),
        itemTags: items.map((el) => el.tagName),
        itemRoles: items.map((el) => el.getAttribute("role")),
        btnRoles: btns.map((el) => el.getAttribute("role")),
        btnAriaSelected: btns.map((el) => el.getAttribute("aria-selected")),
        btnAriaCurrent: btns.map((el) => el.getAttribute("aria-current")),
        btnTabIndexes: btns.map((el) => el.tabIndex),
        closeSiblingCount: closes.filter((c, i) => c && c.parentElement === items[i] && c.tagName === "BUTTON").length,
      };
    })()`);

    assert.equal(semantics.listTag, "UL");
    assert.equal(semantics.listRole, "list");
    assert.deepEqual(semantics.itemTags, ["LI", "LI"]);
    assert.deepEqual(semantics.itemRoles, [null, null]);
    assert.deepEqual(semantics.btnRoles, [null, null]);
    assert.deepEqual(semantics.btnAriaSelected, [null, null]);
    assert.deepEqual(semantics.btnAriaCurrent, ["page", null]);
    assert.deepEqual(semantics.btnTabIndexes, [0, -1]);
    assert.equal(semantics.closeSiblingCount, 2);

    // ArrowRight moves focus and aria-current="page" to second tab
    await evalPage(`document.querySelectorAll("#tab-list .tab-btn")[0].focus()`);
    await dispatchKey({ key: "ArrowRight", code: "ArrowRight", windowsVirtualKeyCode: 39 });
    const afterRight = await evalPage<{ focusedTitle: string; ariaCurrents: Array<string | null> }>(`({
      focusedTitle: document.activeElement?.textContent || "",
      ariaCurrents: Array.from(document.querySelectorAll("#tab-list .tab-btn")).map((b) => b.getAttribute("aria-current")),
    })`);
    assert.equal(afterRight.focusedTitle, "Beta Tab");
    assert.deepEqual(afterRight.ariaCurrents, [null, "page"]);

    // Delete closes active tab and focuses remaining tab; Delete again focuses #new-tab-btn
    await dispatchKey({ key: "Delete", code: "Delete", windowsVirtualKeyCode: 46 });
    await waitUntil(
      () => evalPage<boolean>(`document.querySelectorAll("#tab-list .tab").length === 1`),
      "one tab remaining",
    );
    const afterFirstDelete = await evalPage<string>(`document.activeElement?.textContent || ""`);
    assert.equal(afterFirstDelete, "Alpha Tab");

    await dispatchKey({ key: "Delete", code: "Delete", windowsVirtualKeyCode: 46 });
    await waitUntil(
      () => evalPage<boolean>(`document.querySelectorAll("#tab-list .tab").length === 0`),
      "all tabs closed",
    );
    const afterAllClosed = await evalPage<string>(`document.activeElement?.id || ""`);
    assert.equal(afterAllClosed, "new-tab-btn", "closing all tabs must focus #new-tab-btn");
  });

  it("reflows cleanly at 320px width with zero horizontal overflow while preserving 1280px single-row desktop layout (WCAG 1.4.10)", async (t: TestContext) => {
    if (launchUnavailableReason) { t.skip(launchUnavailableReason); return; }
    assert.ok(cdp, "cdp connected");
    resetMockServerState();
    mockTabs = [
      { tab: "t1", title: "Long Example Tab One Title", url: "https://example.com/one", active: true },
      { tab: "t2", title: "Long Example Tab Two Title", url: "https://example.com/two", active: false },
    ];

    try {
      await cdp.sessionCommand(targetId, "Emulation.setDeviceMetricsOverride", {
        width: 1280,
        height: 800,
        deviceScaleFactor: 1,
        mobile: false,
      });
      await loadFreshView({ preserveMockState: true });
      await waitUntil(
        () => evalPage<boolean>(`document.querySelectorAll("#tab-list .tab").length === 2`),
        "two tabs rendered",
      );

      // Desktop 1280x800: #toolbar and #status-bar stay single-row
      const desktopRows = await evalPage<{ toolbarHeight: number; statusHeight: number }>(`({
        toolbarHeight: document.getElementById("toolbar").getBoundingClientRect().height,
        statusHeight: document.getElementById("status-bar").getBoundingClientRect().height,
      })`);
      assert.ok(desktopRows.toolbarHeight <= 44, `desktop #toolbar should be single-row, got ${desktopRows.toolbarHeight}px`);
      assert.ok(desktopRows.statusHeight <= 40, `desktop #status-bar should be single-row, got ${desktopRows.statusHeight}px`);

      // Narrow 320x568 viewport checks in disconnected, connected, and debug-open states
      await cdp.sessionCommand(targetId, "Emulation.setDeviceMetricsOverride", {
        width: 320,
        height: 568,
        deviceScaleFactor: 1,
        mobile: false,
      });

      const assertReflowClean = async (label: string) => {
        const metrics = await evalPage<{
          docScrollWidth: number;
          docClientWidth: number;
          toolbarScrollWidth: number;
          toolbarClientWidth: number;
          connectRight: number;
          statusTextScrollWidth: number;
          statusTextClientWidth: number;
          statusTextOverflow: string;
          hintScrollWidth: number;
          hintClientWidth: number;
          hintTextOverflow: string;
          activeCloseRight: number;
          newTabRight: number;
          videoMinHeight: number;
        }>(`(() => {
          const doc = document.documentElement;
          const toolbar = document.getElementById("toolbar");
          const connectBtn = document.getElementById("btn-connect");
          const statusText = document.getElementById("status-text");
          const hint = document.getElementById("capture-hint");
          const activeClose = document.querySelector(".tab.active .tab-close");
          const newTab = document.getElementById("new-tab-btn");
          const video = document.getElementById("video-container");
          return {
            docScrollWidth: doc.scrollWidth,
            docClientWidth: doc.clientWidth,
            toolbarScrollWidth: toolbar.scrollWidth,
            toolbarClientWidth: toolbar.clientWidth,
            connectRight: connectBtn.getBoundingClientRect().right,
            statusTextScrollWidth: statusText.scrollWidth,
            statusTextClientWidth: statusText.clientWidth,
            statusTextOverflow: getComputedStyle(statusText).textOverflow,
            hintScrollWidth: hint.scrollWidth,
            hintClientWidth: hint.clientWidth,
            hintTextOverflow: getComputedStyle(hint).textOverflow,
            activeCloseRight: activeClose ? activeClose.getBoundingClientRect().right : 0,
            newTabRight: newTab.getBoundingClientRect().right,
            videoMinHeight: video.getBoundingClientRect().height,
          };
        })()`);

        assert.ok(
          metrics.docScrollWidth <= metrics.docClientWidth,
          `[${label}] document must not overflow horizontally at 320px (${metrics.docScrollWidth} > ${metrics.docClientWidth})`,
        );
        assert.ok(
          metrics.toolbarScrollWidth <= metrics.toolbarClientWidth,
          `[${label}] #toolbar must not overflow horizontally (${metrics.toolbarScrollWidth} > ${metrics.toolbarClientWidth})`,
        );
        assert.ok(metrics.connectRight <= 320.5, `[${label}] #btn-connect must fit within 320px, right=${metrics.connectRight}`);
        assert.ok(
          metrics.statusTextScrollWidth <= metrics.statusTextClientWidth + 1,
          `[${label}] #status-text must not truncate horizontally (${metrics.statusTextScrollWidth} > ${metrics.statusTextClientWidth})`,
        );
        assert.notEqual(metrics.statusTextOverflow, "ellipsis", `[${label}] #status-text must not use ellipsis`);
        assert.ok(
          metrics.hintScrollWidth <= metrics.hintClientWidth + 1,
          `[${label}] #capture-hint must not truncate horizontally (${metrics.hintScrollWidth} > ${metrics.hintClientWidth})`,
        );
        assert.notEqual(metrics.hintTextOverflow, "ellipsis", `[${label}] #capture-hint must not use ellipsis`);
        assert.ok(metrics.activeCloseRight <= 320.5, `[${label}] active .tab-close must fit within 320px, right=${metrics.activeCloseRight}`);
        assert.ok(metrics.newTabRight <= 320.5, `[${label}] #new-tab-btn must fit within 320px, right=${metrics.newTabRight}`);
        assert.ok(metrics.videoMinHeight >= 180, `[${label}] #video-container must retain >= 180px height, got ${metrics.videoMinHeight}`);
      };

      await assertReflowClean("disconnected");

      await evalPage(`document.getElementById("btn-connect").click()`);
      await waitUntil(
        () => evalPage<boolean>(`document.getElementById("btn-connect").textContent === "Disconnect"`),
        "connected",
      );
      await assertReflowClean("connected");

      await evalPage(`document.getElementById("debug-toggle").click()`);
      await waitUntil(
        () => evalPage<boolean>(`!document.getElementById("debug-panel").hidden`),
        "debug open",
      );
      await assertReflowClean("debug-open");
      await evalPage(`localStorage.removeItem("bb-view-debug")`);
    } finally {
      await cdp.sessionCommand(targetId, "Emulation.clearDeviceMetricsOverride", {});
    }
  });

  it("handles non-ASCII keys, dead-key pass-through, pointer drag release, touch-action: none, and wheel scaling in real browser", async (t: TestContext) => {
    if (launchUnavailableReason) { t.skip(launchUnavailableReason); return; }
    await loadFreshView();

    await evalPage(`document.getElementById("btn-connect").click()`);
    await waitUntil(
      () => evalPage<boolean>(`document.getElementById("btn-connect").textContent === "Disconnect"`),
      "connected",
    );

    const touchAction = await evalPage<string>(`getComputedStyle(document.getElementById("input-overlay")).touchAction`);
    assert.equal(touchAction, "none", "#input-overlay must set touch-action: none");

    // Capture keyboard and test Dead key pass-through + direct non-ASCII key
    await evalPage(`document.getElementById("btn-keyboard-capture").click()`);
    const keyResult = await evalPage<{ deadDefaultPrevented: boolean; packets: Array<{ opcode: number; text?: string }> }>(`(() => {
      window.__sentPackets.length = 0;
      const deadEv = new KeyboardEvent("keydown", { key: "Dead", code: "Quote", bubbles: true, cancelable: true });
      document.dispatchEvent(deadEv);
      const nonAsciiEv = new KeyboardEvent("keydown", { key: "é", code: "Digit2", bubbles: true, cancelable: true });
      document.dispatchEvent(nonAsciiEv);
      const euroEv = new KeyboardEvent("keydown", { key: "€", code: "KeyE", altKey: true, bubbles: true, cancelable: true });
      document.dispatchEvent(euroEv);
      return { deadDefaultPrevented: deadEv.defaultPrevented, packets: window.__sentPackets.slice() };
    })()`);
    assert.equal(keyResult.deadDefaultPrevented, false, "Dead key must not be prevented");
    assert.deepEqual(
      keyResult.packets.filter((p) => p.opcode === 0x07).map((p) => p.text),
      ["é", "€"],
    );

    // Pointer down on overlay followed by window blur must emit button-up (opcode 0x06)
    const pointerResult = await evalPage<Array<{ opcode: number }>>(`(() => {
      window.__sentPackets.length = 0;
      const ov = document.getElementById("input-overlay");
      ov.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, clientX: 120, clientY: 120, button: 0, pointerId: 1, pointerType: "mouse" }));
      window.dispatchEvent(new Event("blur"));
      return window.__sentPackets.slice();
    })()`);
    assert.ok(pointerResult.some((p) => p.opcode === 0x05), "pointerdown must send buttonDown");
    assert.ok(pointerResult.some((p) => p.opcode === 0x06), "window blur must release held button via buttonUp");

    // Wheel sub-pixel accumulation skips (0,0) and line-mode scales
    const wheelOpcodes = await evalPage<number[]>(`(() => {
      window.__sentPackets.length = 0;
      const ov = document.getElementById("input-overlay");
      ov.dispatchEvent(new WheelEvent("wheel", { deltaX: 0, deltaY: 0.3, deltaMode: 0, cancelable: true }));
      const afterSmall = window.__sentPackets.filter((p) => p.opcode === 0x02).length;
      ov.dispatchEvent(new WheelEvent("wheel", { deltaX: 0, deltaY: 2, deltaMode: 1, cancelable: true }));
      const afterLine = window.__sentPackets.filter((p) => p.opcode === 0x02).length;
      return [afterSmall, afterLine];
    })()`);
    assert.deepEqual(wheelOpcodes, [0, 1]);
  });

  it("pins #new-tab-btn with 20 tabs at 480px, uses sans-serif fallback, sets tab tooltips, and supports sticky debug log & copy feedback", async (t: TestContext) => {
    if (launchUnavailableReason) { t.skip(launchUnavailableReason); return; }
    assert.ok(cdp, "cdp connected");
    resetMockServerState();
    mockTabs = Array.from({ length: 20 }, (_, i) => ({
      tab: `t${i + 1}`,
      title: `Long Tab Title Number ${i + 1} for Overflow Verification`,
      url: `https://example.com/tab/${i + 1}`,
      active: i === 0,
    }));

    try {
      await cdp.sessionCommand(targetId, "Emulation.setDeviceMetricsOverride", {
        width: 480,
        height: 720,
        deviceScaleFactor: 1,
        mobile: false,
      });
      await loadFreshView({ preserveMockState: true });
      await waitUntil(
        () => evalPage<boolean>(`document.querySelectorAll("#tab-list .tab").length === 20`),
        "20 tabs rendered",
      );

      const layoutMetrics = await evalPage<{
        fontFamily: string;
        tabBarOverflowX: string;
        tabListOverflowX: string;
        tabListScrolls: boolean;
        newTabRight: number;
        newTabLeft: number;
        firstTabTitle: string;
        docOverflow: boolean;
        captureHintTitle: string;
      }>(`(() => {
        const bodyStyle = getComputedStyle(document.body);
        const tabBar = document.getElementById("tab-bar");
        const tabList = document.getElementById("tab-list");
        const newTab = document.getElementById("new-tab-btn");
        const newTabRect = newTab.getBoundingClientRect();
        const firstTabBtn = tabList.querySelector(".tab-btn");
        return {
          fontFamily: bodyStyle.fontFamily,
          tabBarOverflowX: getComputedStyle(tabBar).overflowX,
          tabListOverflowX: getComputedStyle(tabList).overflowX,
          tabListScrolls: tabList.scrollWidth > tabList.clientWidth,
          newTabRight: newTabRect.right,
          newTabLeft: newTabRect.left,
          firstTabTitle: firstTabBtn?.getAttribute("title") || "",
          docOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
          captureHintTitle: document.getElementById("capture-hint").getAttribute("title") || "",
        };
      })()`);

      assert.match(layoutMetrics.fontFamily, /sans-serif/i, "body font-family must fall back to sans-serif");
      assert.doesNotMatch(layoutMetrics.fontFamily, /monospace/i, "body font-family must not fall back to monospace");
      assert.notEqual(layoutMetrics.tabBarOverflowX, "auto", "#tab-bar must not scroll horizontally");
      assert.equal(layoutMetrics.tabListOverflowX, "auto", "#tab-list must scroll horizontally");
      assert.equal(layoutMetrics.tabListScrolls, true, "#tab-list must overflow with 20 tabs");
      assert.ok(layoutMetrics.newTabRight <= 480.5 && layoutMetrics.newTabLeft >= 0, `#new-tab-btn must remain pinned within 480px (${layoutMetrics.newTabLeft}..${layoutMetrics.newTabRight})`);
      assert.match(layoutMetrics.firstTabTitle, /Long Tab Title Number 1/);
      assert.match(layoutMetrics.firstTabTitle, /https:\/\/example\.com\/tab\/1/);
      assert.equal(layoutMetrics.docOverflow, false, "document must not overflow horizontally at 480px");
      assert.match(layoutMetrics.captureHintTitle, /Shift\+Escape/, "#capture-hint title must include full shortcut hint");

      // Open debug panel, generate enough lines to scroll, scroll up to pause, then Jump to latest
      await evalPage(`document.getElementById("debug-toggle").click()`);
      await waitUntil(
        () => evalPage<boolean>(`!document.getElementById("debug-panel").hidden`),
        "debug panel visible",
      );
      await evalPage(`(() => {
        for (let i = 0; i < 40; i++) {
          document.getElementById("btn-reload").click();
        }
      })()`);
      await waitUntil(
        () => evalPage<boolean>(`(() => { const el = document.getElementById("debug-log"); return el.scrollHeight > el.clientHeight + 40; })()`),
        "debug log scrollable",
      );

      const pausedState = await evalPage<{ jumpHidden: boolean; countText: string }>(`(() => {
        const el = document.getElementById("debug-log");
        el.scrollTop = 0;
        el.dispatchEvent(new Event("scroll"));
        return {
          jumpHidden: document.getElementById("debug-jump").hidden,
          countText: document.getElementById("debug-count").textContent || "",
        };
      })()`);
      assert.equal(pausedState.jumpHidden, false, "Jump to latest button must show when scrolled up");
      assert.match(pausedState.countText, /\(paused\)/);

      await evalPage(`document.getElementById("debug-jump").click()`);
      const resumedJumpHidden = await evalPage<boolean>(`document.getElementById("debug-jump").hidden`);
      assert.equal(resumedJumpHidden, true, "Jump to latest must hide after resuming");
      await evalPage(`localStorage.removeItem("bb-view-debug")`);
    } finally {
      await cdp.sessionCommand(targetId, "Emulation.clearDeviceMetricsOverride", {});
    }
  });

  it("makes #debug-log focusable with an inset focus ring and preserves focus order across debug panel transitions (WCAG 2.1.1, 2.4.3, 2.4.7)", async (t: TestContext) => {
    if (launchUnavailableReason) { t.skip(launchUnavailableReason); return; }
    assert.ok(cdp, "cdp connected");
    await cdp.sessionCommand(targetId, "Emulation.setDeviceMetricsOverride", {
      width: 1280,
      height: 720,
      deviceScaleFactor: 1,
      mobile: false,
    });
    try {
      resetMockServerState();
      await loadFreshView();
      await evalPage(`localStorage.removeItem("bb-view-debug")`);

      // 1. Verify #debug-log attributes (role="group", tabindex="0", accessible name, non-region/non-live)
      const logAttrs = await evalPage<{
        role: string | null;
        ariaLive: string | null;
        tabIndex: number;
        tabIndexAttr: string | null;
        accessibleName: string;
      }>(`(() => {
        const el = document.getElementById("debug-log");
        const labelledBy = el.getAttribute("aria-labelledby");
        const labelFromId = labelledBy ? (document.getElementById(labelledBy)?.textContent || "").trim() : "";
        const ariaLabel = (el.getAttribute("aria-label") || "").trim();
        return {
          role: el.getAttribute("role"),
          ariaLive: el.getAttribute("aria-live"),
          tabIndex: el.tabIndex,
          tabIndexAttr: el.getAttribute("tabindex"),
          accessibleName: ariaLabel || labelFromId,
        };
      })()`);
      assert.equal(logAttrs.role, "group", '#debug-log must expose explicit role="group" (WCAG 4.1.2)');
      assert.notEqual(logAttrs.role, "region", "#debug-log must not nest a redundant region landmark");
      assert.notEqual(logAttrs.role, "log", "#debug-log must not use implicit live-region role=log");
      assert.equal(logAttrs.ariaLive, null, "#debug-log must not declare aria-live");
      assert.equal(logAttrs.tabIndex, 0, "#debug-log must have tabIndex 0");
      assert.equal(logAttrs.tabIndexAttr, "0", '#debug-log must have tabindex="0" attribute');
      assert.ok(logAttrs.accessibleName.length > 0, "#debug-log must have an accessible name");

      // 2. Non-interactive console trigger must not steal focus
      await evalPage(`document.getElementById("url-input").focus()`);
      await evalPage(`window.__bbViewDebug.enable()`);
      const afterConsoleOpen = await evalPage<{ hidden: boolean; activeId: string }>(`({
        hidden: document.getElementById("debug-panel").hidden,
        activeId: document.activeElement?.id || "",
      })`);
      assert.equal(afterConsoleOpen.hidden, false, "console enable must open #debug-panel");
      assert.equal(afterConsoleOpen.activeId, "url-input", "non-interactive console trigger must not steal focus");
      await evalPage(`window.__bbViewDebug.disable()`);

      // 3. Open via #debug-toggle (keyboard Enter) moves focus into #debug-panel with inset :focus-visible outline
      await evalPage(`document.getElementById("debug-toggle").focus()`);
      await dispatchKey({ key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
      const afterToggleOpen = await evalPage<{
        hidden: boolean;
        activeId: string;
        inPanel: boolean;
        focusVisible: boolean;
        outlineStyle: string;
        outlineWidth: string;
        outlineOffset: string;
      }>(`(() => {
        const panel = document.getElementById("debug-panel");
        const log = document.getElementById("debug-log");
        const style = getComputedStyle(log);
        return {
          hidden: panel.hidden,
          activeId: document.activeElement?.id || "",
          inPanel: panel.contains(document.activeElement),
          focusVisible: log.matches(":focus-visible"),
          outlineStyle: style.outlineStyle,
          outlineWidth: style.outlineWidth,
          outlineOffset: style.outlineOffset,
        };
      })()`);
      assert.equal(afterToggleOpen.hidden, false, "#debug-toggle must open #debug-panel");
      assert.equal(afterToggleOpen.inPanel, true, "opening via #debug-toggle must move focus into #debug-panel");
      assert.equal(afterToggleOpen.activeId, "debug-log", "opening via #debug-toggle must focus #debug-log");
      assert.equal(afterToggleOpen.focusVisible, true, "#debug-log must match :focus-visible on keyboard open");
      assert.equal(afterToggleOpen.outlineStyle, "solid", "#debug-log:focus-visible must render solid outline");
      assert.equal(afterToggleOpen.outlineWidth, "2px", "#debug-log:focus-visible must render 2px outline");
      assert.equal(afterToggleOpen.outlineOffset, "-2px", "#debug-log:focus-visible must use inset -2px outline-offset");

      // Close via #debug-close returns focus to #debug-toggle
      await evalPage(`document.getElementById("debug-close").focus()`);
      await dispatchKey({ key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
      const afterCloseFromToggle = await evalPage<{ hidden: boolean; activeId: string }>(`({
        hidden: document.getElementById("debug-panel").hidden,
        activeId: document.activeElement?.id || "",
      })`);
      assert.equal(afterCloseFromToggle.hidden, true, "#debug-close must close #debug-panel");
      assert.equal(afterCloseFromToggle.activeId, "debug-toggle", "#debug-close must return focus to #debug-toggle");

      // 4. Open via Ctrl+Shift+D from #url-input moves focus into #debug-panel; Escape returns focus to #url-input
      await evalPage(`document.getElementById("url-input").focus()`);
      await dispatchKey({ key: "D", code: "KeyD", windowsVirtualKeyCode: 68, modifiers: 2 | 8 });
      const afterShortcutOpen = await evalPage<{ hidden: boolean; activeId: string; inPanel: boolean }>(`({
        hidden: document.getElementById("debug-panel").hidden,
        activeId: document.activeElement?.id || "",
        inPanel: document.getElementById("debug-panel").contains(document.activeElement),
      })`);
      assert.equal(afterShortcutOpen.hidden, false, "Ctrl+Shift+D must open #debug-panel");
      assert.equal(afterShortcutOpen.inPanel, true, "Ctrl+Shift+D must move focus into #debug-panel");
      assert.equal(afterShortcutOpen.activeId, "debug-log", "Ctrl+Shift+D must focus #debug-log");

      await dispatchKey({ key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
      const afterShortcutEscape = await evalPage<{ hidden: boolean; activeId: string }>(`({
        hidden: document.getElementById("debug-panel").hidden,
        activeId: document.activeElement?.id || "",
      })`);
      assert.equal(afterShortcutEscape.hidden, true, "Escape must close #debug-panel");
      assert.equal(afterShortcutEscape.activeId, "url-input", "Escape must return focus to saved opener #url-input");

      // 5. Activating focused #debug-jump transfers focus to #debug-log instead of document.body
      await evalPage(`document.getElementById("debug-toggle").click()`);
      await evalPage(`(() => {
        for (let i = 0; i < 40; i++) {
          document.getElementById("btn-reload").click();
        }
      })()`);
      await waitUntil(
        () => evalPage<boolean>(`(() => { const el = document.getElementById("debug-log"); return el.scrollHeight > el.clientHeight + 40; })()`),
        "debug log scrollable for jump focus test",
      );
      await evalPage(`(() => {
        const el = document.getElementById("debug-log");
        el.scrollTop = 0;
        el.dispatchEvent(new Event("scroll"));
      })()`);
      await waitUntil(
        () => evalPage<boolean>(`!document.getElementById("debug-jump").hidden`),
        "#debug-jump visible",
      );
      await evalPage(`document.getElementById("debug-jump").focus()`);
      await dispatchKey({ key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
      const afterJump = await evalPage<{ jumpHidden: boolean; activeId: string; activeTag: string }>(`({
        jumpHidden: document.getElementById("debug-jump").hidden,
        activeId: document.activeElement?.id || "",
        activeTag: document.activeElement?.tagName || "",
      })`);
      assert.equal(afterJump.jumpHidden, true, "#debug-jump must hide after activation");
      assert.equal(afterJump.activeId, "debug-log", "activating focused #debug-jump must transfer focus to #debug-log");
      assert.notEqual(afterJump.activeTag, "BODY", "focus must never drop to document.body when #debug-jump hides");
      await dispatchKey({ key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });

      // 6. Opener fallback: open via #overlay-debug-btn, connect (hides opener), then close via Escape falls back to #debug-toggle
      failStreamStart = true;
      await evalPage(`document.getElementById("btn-connect").click()`);
      await waitUntil(
        () => evalPage<boolean>(`document.getElementById("video-overlay").classList.contains("error") && !document.getElementById("overlay-debug-btn").hidden`),
        "error overlay visible for opener fallback test",
      );
      await evalPage(`document.getElementById("overlay-debug-btn").click()`);
      assert.equal(await evalPage<string>(`document.activeElement?.id || ""`), "debug-log", "opening via #overlay-debug-btn must focus #debug-log");

      // While #overlay-debug-btn is still visible, closing returns focus to #overlay-debug-btn
      await dispatchKey({ key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
      assert.equal(
        await evalPage<string>(`document.activeElement?.id || ""`),
        "overlay-debug-btn",
        "closing while #overlay-debug-btn is visible must return focus to #overlay-debug-btn",
      );

      // Open again via #overlay-debug-btn, then connect so #overlay-debug-btn becomes hidden
      await evalPage(`document.getElementById("overlay-debug-btn").click()`);
      assert.equal(await evalPage<string>(`document.activeElement?.id || ""`), "debug-log");
      failStreamStart = false;
      await evalPage(`document.getElementById("btn-connect").click()`);
      await waitUntil(
        () => evalPage<boolean>(`document.getElementById("btn-connect").textContent === "Disconnect"`),
        "connected for opener fallback test",
      );
      await evalPage(`document.getElementById("debug-log").focus()`);
      await dispatchKey({ key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
      const afterFallbackClose = await evalPage<{ hidden: boolean; activeId: string }>(`({
        hidden: document.getElementById("debug-panel").hidden,
        activeId: document.activeElement?.id || "",
      })`);
      assert.equal(afterFallbackClose.hidden, true, "Escape must close #debug-panel after connecting");
      assert.equal(
        afterFallbackClose.activeId,
        "debug-toggle",
        "closing when saved opener #overlay-debug-btn is hidden must fall back to #debug-toggle",
      );

      await evalPage(`localStorage.removeItem("bb-view-debug")`);
    } finally {
      await cdp.sessionCommand(targetId, "Emulation.clearDeviceMetricsOverride", {});
    }
  });

  it("preserves overlay Connect/Retry keyboard focus across connecting, error, connected, cancel, and tab-away transitions (WCAG 2.4.3)", async (t: TestContext) => {
    if (launchUnavailableReason) { t.skip(launchUnavailableReason); return; }
    assert.ok(cdp, "cdp connected");
    await cdp.sessionCommand(targetId, "Emulation.setDeviceMetricsOverride", {
      width: 1280,
      height: 720,
      deviceScaleFactor: 1,
      mobile: false,
    });
    try {
      await loadFreshView();
      failStreamStart = true;

      // 1. Activate #overlay-primary-btn (Connect) with Enter -> moves focus to #btn-connect during connecting, then restores to Retry on error
      await evalPage(`document.getElementById("overlay-primary-btn").focus()`);
      assert.equal(await evalPage<string>(`document.activeElement?.id || ""`), "overlay-primary-btn");
      await dispatchKey({ key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
      await waitUntil(
        () => evalPage<boolean>(`document.getElementById("video-overlay").classList.contains("error")`),
        "error state after overlay Connect failure",
      );
      const afterError = await evalPage<{ activeId: string; activeTag: string; btnText: string }>(`({
        activeId: document.activeElement?.id || "",
        activeTag: document.activeElement?.tagName || "",
        btnText: document.getElementById("overlay-primary-btn").textContent || "",
      })`);
      assert.equal(afterError.activeId, "overlay-primary-btn", "focus must return to #overlay-primary-btn (Retry) after overlay-initiated error");
      assert.notEqual(afterError.activeTag, "BODY");
      assert.equal(afterError.btnText, "Retry");

      // Next Tab from Retry reaches #overlay-debug-btn
      await dispatchKey({ key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 });
      assert.equal(
        await evalPage<string>(`document.activeElement?.id || ""`),
        "overlay-debug-btn",
        "Tab from Retry must move sequentially to #overlay-debug-btn",
      );

      // 2. Activate Retry with Space -> recovers back to #overlay-primary-btn on second error
      await evalPage(`document.getElementById("overlay-primary-btn").focus()`);
      await dispatchKey({ key: " ", code: "Space", windowsVirtualKeyCode: 32 });
      await waitUntil(
        () => evalPage<boolean>(`document.getElementById("video-overlay").classList.contains("error") && document.getElementById("overlay-primary-btn").textContent === "Retry"`),
        "error state after Space Retry",
      );
      assert.equal(
        await evalPage<string>(`document.activeElement?.id || ""`),
        "overlay-primary-btn",
        "Space-triggered Retry failure must keep focus on #overlay-primary-btn",
      );

      // 3. Connect from overlay succeeds -> focus moves cleanly to #btn-connect (Disconnect)
      failStreamStart = false;
      await dispatchKey({ key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
      await waitUntil(
        () => evalPage<boolean>(`document.getElementById("btn-connect").textContent === "Disconnect"`),
        "connected after overlay Retry",
      );
      assert.equal(
        await evalPage<string>(`document.activeElement?.id || ""`),
        "btn-connect",
        "successful overlay connect must move focus to #btn-connect without dropping to BODY",
      );

      // 4. Mid-connect: #overlay-primary-btn turns into inline Cancel and keeps focus; pressing Enter cancels cleanly
      await evalPage(`document.getElementById("btn-connect").click()`); // Disconnect
      await waitUntil(
        () => evalPage<boolean>(`document.getElementById("btn-connect").textContent === "Connect"`),
        "disconnected",
      );
      await evalPage(`(() => {
        const origFetch = window.fetch;
        window.__restoreFetch = () => { window.fetch = origFetch; };
        window.fetch = (url, init) => {
          if (String(url).includes("/api/stream.status")) {
            return new Promise((_resolve, reject) => {
              if (init && init.signal) {
                init.signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
              }
            });
          }
          return origFetch(url, init);
        };
      })()`);
      await evalPage(`document.getElementById("overlay-primary-btn").focus()`);
      await dispatchKey({ key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
      await waitUntil(
        () => evalPage<boolean>(`document.getElementById("btn-connect").textContent === "Cancel"`),
        "connecting state",
      );
      const connectingOverlayBtn = await evalPage<{ activeId: string; text: string }>(`({
        activeId: document.activeElement?.id || "",
        text: document.getElementById("overlay-primary-btn").textContent || "",
      })`);
      assert.equal(connectingOverlayBtn.text, "Cancel", "inline overlay action must show Cancel during connecting");
      assert.equal(
        connectingOverlayBtn.activeId,
        "overlay-primary-btn",
        "focus must remain on inline #overlay-primary-btn (Cancel) during connecting",
      );
      await dispatchKey({ key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
      await waitUntil(
        () => evalPage<boolean>(`document.getElementById("btn-connect").textContent === "Connect"`),
        "cancelled state",
      );
      assert.equal(
        await evalPage<string>(`document.activeElement?.id || ""`),
        "overlay-primary-btn",
        "cancelling from inline #overlay-primary-btn must keep focus on #overlay-primary-btn",
      );

      // 5. Tabbing away to #url-input mid-connect must NOT have focus stolen on error
      await evalPage(`(() => {
        window.__failNextStatus = null;
        const origFetch = window.__restoreFetch ? (window.__restoreFetch(), window.fetch) : window.fetch;
        window.__restoreFetch = () => { window.fetch = origFetch; };
        window.fetch = (url, init) => {
          if (String(url).includes("/api/stream.status")) {
            return new Promise((resolve) => {
              window.__failNextStatus = () => resolve(new Response("boom", { status: 500 }));
            });
          }
          return origFetch(url, init);
        };
      })()`);
      await evalPage(`document.getElementById("overlay-primary-btn").focus()`);
      await dispatchKey({ key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
      await waitUntil(
        () => evalPage<boolean>(`document.getElementById("btn-connect").textContent === "Cancel"`),
        "connecting state for tab-away test",
      );
      await evalPage(`document.getElementById("url-input").focus()`);
      await evalPage(`window.__failNextStatus && window.__failNextStatus()`);
      await waitUntil(
        () => evalPage<boolean>(`document.getElementById("video-overlay").classList.contains("error")`),
        "error state after tab-away",
      );
      assert.equal(
        await evalPage<string>(`document.activeElement?.id || ""`),
        "url-input",
        "error transition must not steal focus when user tabbed away to #url-input",
      );
      await evalPage(`window.__restoreFetch && window.__restoreFetch()`);
    } finally {
      await cdp.sessionCommand(targetId, "Emulation.clearDeviceMetricsOverride", {});
    }
  });

  it("supports mobile touch scrolling, clean taps without focusing #ime-input, and touch capture hints", async (t: TestContext) => {
    if (launchUnavailableReason) { t.skip(launchUnavailableReason); return; }
    assert.ok(cdp, "cdp connected");
    await cdp.sessionCommand(targetId, "Emulation.setDeviceMetricsOverride", {
      width: 390,
      height: 844,
      deviceScaleFactor: 2,
      mobile: true,
    });
    try {
      await loadFreshView();
      await evalPage(`document.getElementById("btn-connect").click()`);
      await waitUntil(
        () => evalPage<boolean>(`document.getElementById("btn-connect").textContent === "Disconnect"`),
        "connected for mobile touch test",
      );

      const touchResult = await evalPage<{
        scrollOpcodes: number[];
        tapOpcodes: number[];
        activeAfterTap: string;
        capturedAfterTap: string | null;
        hintAfterCapture: string;
      }>(`(() => {
        const overlay = document.getElementById("input-overlay");
        window.__sentPackets.length = 0;

        // Single-finger scroll drag
        overlay.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerType: "touch", pointerId: 1, clientX: 150, clientY: 300, button: 0 }));
        overlay.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, pointerType: "touch", pointerId: 1, clientX: 150, clientY: 250, buttons: 1 }));
        overlay.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerType: "touch", pointerId: 1, clientX: 150, clientY: 250, button: 0, buttons: 0 }));
        const scrollOpcodes = window.__sentPackets.map((p) => p.opcode);

        // Short tap
        window.__sentPackets.length = 0;
        overlay.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerType: "touch", pointerId: 2, clientX: 150, clientY: 250, button: 0 }));
        overlay.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerType: "touch", pointerId: 2, clientX: 151, clientY: 251, button: 0, buttons: 0 }));
        const tapOpcodes = window.__sentPackets.map((p) => p.opcode);
        const activeAfterTap = document.activeElement?.id || "";
        const capturedAfterTap = document.getElementById("btn-keyboard-capture").getAttribute("aria-pressed");

        // Explicit toolbar keyboard capture
        document.getElementById("btn-keyboard-capture").click();
        const hintAfterCapture = document.getElementById("capture-hint").textContent || "";
        return { scrollOpcodes, tapOpcodes, activeAfterTap, capturedAfterTap, hintAfterCapture };
      })()`);

      assert.deepEqual(touchResult.scrollOpcodes, [0x02], "touch drag must emit scroll opcode 0x02");
      assert.deepEqual(touchResult.tapOpcodes, [0x01, 0x05, 0x06], "touch tap must emit move + down + up");
      assert.notEqual(touchResult.activeAfterTap, "ime-input", "touch tap must not focus #ime-input");
      assert.equal(touchResult.capturedAfterTap, "false", "touch tap must not enable keyboard capture");
      assert.match(touchResult.hintAfterCapture, /Release Keyboard/i);
      assert.equal(touchResult.hintAfterCapture.includes("Shift+Escape"), false);
    } finally {
      await cdp.sessionCommand(targetId, "Emulation.clearDeviceMetricsOverride", {});
    }
  });

  it("allows Enter, Space, Tab, and Shift+Tab on focused #btn-keyboard-capture while captured (WCAG 2.1.1)", async (t: TestContext) => {
    if (launchUnavailableReason) { t.skip(launchUnavailableReason); return; }
    await loadFreshView();

    await evalPage(`document.getElementById("btn-connect").click()`);
    await waitUntil(
      () => evalPage<boolean>(`document.getElementById("btn-connect").textContent === "Disconnect"`),
      "connected",
    );

    // 1. Capture via click, then release with Enter while focused on #btn-keyboard-capture
    await evalPage(`(() => {
      const btn = document.getElementById("btn-keyboard-capture");
      btn.click();
      btn.focus();
      window.__sentPackets.length = 0;
    })()`);
    assert.equal(
      await evalPage<string | null>(`document.getElementById("btn-keyboard-capture").getAttribute("aria-pressed")`),
      "true",
    );

    await dispatchKey({ key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
    const afterEnter = await evalPage<{ pressed: string | null; activeId: string; enterPackets: number }>(`({
      pressed: document.getElementById("btn-keyboard-capture").getAttribute("aria-pressed"),
      activeId: document.activeElement?.id || "",
      enterPackets: window.__sentPackets.filter((p) => p.keysym === 0xff0d).length,
    })`);
    assert.equal(afterEnter.pressed, "false", "Enter on focused #btn-keyboard-capture must release capture");
    assert.equal(afterEnter.activeId, "btn-keyboard-capture");
    assert.equal(afterEnter.enterPackets, 0, "Enter on focused #btn-keyboard-capture must not forward 0xff0d to remote");

    // 2. Re-capture via Enter, re-focus #btn-keyboard-capture, then release with Space (native button activates on keyup)
    await dispatchKey({ key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
    assert.equal(
      await evalPage<string | null>(`document.getElementById("btn-keyboard-capture").getAttribute("aria-pressed")`),
      "true",
    );
    await evalPage(`(() => { document.getElementById("btn-keyboard-capture").focus(); window.__sentPackets.length = 0; })()`);
    await dispatchKey({ key: " ", code: "Space", windowsVirtualKeyCode: 32 });
    const afterSpace = await evalPage<{ pressed: string | null; activeId: string; spacePackets: number }>(`({
      pressed: document.getElementById("btn-keyboard-capture").getAttribute("aria-pressed"),
      activeId: document.activeElement?.id || "",
      spacePackets: window.__sentPackets.filter((p) => p.keysym === 0x0020).length,
    })`);
    assert.equal(afterSpace.pressed, "false", "Space on focused #btn-keyboard-capture must release capture");
    assert.equal(afterSpace.activeId, "btn-keyboard-capture");
    assert.equal(afterSpace.spacePackets, 0, "Space on focused #btn-keyboard-capture must not forward 0x0020 to remote");

    // 3. Re-capture via Space, re-focus #btn-keyboard-capture, then Tab moves focus forward and exits capture without sending 0xff09
    await dispatchKey({ key: " ", code: "Space", windowsVirtualKeyCode: 32 });
    assert.equal(
      await evalPage<string | null>(`document.getElementById("btn-keyboard-capture").getAttribute("aria-pressed")`),
      "true",
    );
    await evalPage(`(() => { document.getElementById("btn-keyboard-capture").focus(); window.__sentPackets.length = 0; })()`);
    await dispatchKey({ key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 });
    const afterTab = await evalPage<{ pressed: string | null; activeId: string; tabPackets: number }>(`({
      pressed: document.getElementById("btn-keyboard-capture").getAttribute("aria-pressed"),
      activeId: document.activeElement?.id || "",
      tabPackets: window.__sentPackets.filter((p) => p.keysym === 0xff09).length,
    })`);
    assert.equal(afterTab.pressed, "false", "Tab out of #btn-keyboard-capture must release capture");
    assert.equal(afterTab.activeId, "btn-connect");
    assert.equal(afterTab.tabPackets, 0, "Tab out of #btn-keyboard-capture must not forward 0xff09 to remote");

    // 4. Re-capture and Shift+Tab moves focus backward to #btn-token and exits capture
    await evalPage(`(() => {
      const btn = document.getElementById("btn-keyboard-capture");
      btn.click();
      btn.focus();
      window.__sentPackets.length = 0;
    })()`);
    await dispatchKey({ key: "Tab", code: "Tab", windowsVirtualKeyCode: 9, modifiers: 8 });
    const afterShiftTab = await evalPage<{ pressed: string | null; activeId: string; tabPackets: number }>(`({
      pressed: document.getElementById("btn-keyboard-capture").getAttribute("aria-pressed"),
      activeId: document.activeElement?.id || "",
      tabPackets: window.__sentPackets.filter((p) => p.keysym === 0xff09).length,
    })`);
    assert.equal(afterShiftTab.pressed, "false", "Shift+Tab out of #btn-keyboard-capture must release capture");
    assert.equal(afterShiftTab.activeId, "btn-token");
    assert.equal(afterShiftTab.tabPackets, 0, "Shift+Tab must not forward 0xff09 to remote");

    // 5. Modifier keyup while focused on #btn-keyboard-capture still forwards remote keyUp (opcode 0x04)
    await evalPage(`(() => {
      const btn = document.getElementById("btn-keyboard-capture");
      btn.click();
      btn.focus();
      window.__sentPackets.length = 0;
      document.dispatchEvent(new KeyboardEvent("keyup", { key: "Shift", code: "ShiftLeft", bubbles: true, cancelable: true }));
    })()`);
    const modKeyUpPackets = await evalPage<number>(
      `window.__sentPackets.filter((p) => p.opcode === 0x04 && p.keysym === 0xffe1).length`,
    );
    assert.equal(modKeyUpPackets, 1, "modifier keyup must still release remote modifier when #btn-keyboard-capture is focused");
  });

  it("renders determinate download progress bar with inline Cancel and supports token auth & permanent error recovery", async (t: TestContext) => {
    if (launchUnavailableReason) { t.skip(launchUnavailableReason); return; }
    await loadFreshView();

    // 1. Determinate download progress + inline Cancel
    try {
      await evalPage(`(() => {
        const origFetch = window.fetch;
        window.__restoreFetch = () => { window.fetch = origFetch; };
        window.fetch = (url, init) => {
          if (String(url).includes("/api/stream.status")) {
            return Promise.resolve(new Response(JSON.stringify({
              state: "downloading",
              downloadedBytes: 11 * 1024 * 1024,
              totalBytes: 25 * 1024 * 1024,
            }), { status: 200, headers: { "Content-Type": "application/json" } }));
          }
          return origFetch(url, init);
        };
      })()`);

      await evalPage(`document.getElementById("btn-connect").click()`);
      await waitUntil(
        () => evalPage<boolean>(`!document.getElementById("overlay-progress").hidden && (document.getElementById("overlay-detail").textContent || "").includes("44%")`),
        "determinate download progress rendered",
      );

      const progressSnapshot = await evalPage<{
        label: string;
        fillWidth: string;
        overlayMsg: string;
        statusText: string;
        primaryBtnText: string;
      }>(`({
        label: document.getElementById("overlay-detail").textContent || "",
        fillWidth: document.getElementById("overlay-progress-fill").style.width,
        overlayMsg: document.getElementById("overlay-message").textContent || "",
        statusText: document.getElementById("status-text").textContent || "",
        primaryBtnText: document.getElementById("overlay-primary-btn").textContent || "",
      })`);
      assert.equal(progressSnapshot.label, "11.0 MB of 25.0 MB (44%)");
      assert.equal(progressSnapshot.fillWidth, "44%");
      assert.equal(progressSnapshot.overlayMsg, "Downloading streaming service...");
      assert.equal(progressSnapshot.statusText, "Downloading streaming service... (44%)");
      assert.equal(progressSnapshot.primaryBtnText, "Cancel");

      // Cancel via inline overlay button
      await evalPage(`document.getElementById("overlay-primary-btn").click()`);
      await waitUntil(
        () => evalPage<boolean>(`document.getElementById("btn-connect").textContent === "Connect"`),
        "cancelled via inline Cancel",
      );

      // 2. Token auth recovery flow (X-Clip-Token, sessionStorage only, never localStorage)
      await evalPage(`(() => {
        const origFetch = window.__restoreFetch ? (window.__restoreFetch(), window.fetch) : window.fetch;
        window.__restoreFetch = () => { window.fetch = origFetch; };
        window.__seenAuthTokens = [];
        window.fetch = (url, init) => {
          const u = String(url);
          if (u.includes("/api/")) {
            const hdrs = (init && init.headers) || {};
            const token = hdrs["X-Clip-Token"] || hdrs["x-clip-token"] || "";
            window.__seenAuthTokens.push(token);
            if (token !== "secret-clip-42") {
              return Promise.resolve(new Response(JSON.stringify({
                error: "Invalid clip token",
                code: "unauthenticated",
              }), { status: 401, headers: { "Content-Type": "application/json" } }));
            }
          }
          return origFetch(url, init);
        };
      })()`);

      await evalPage(`document.getElementById("btn-connect").click()`);
      await waitUntil(
        () => evalPage<boolean>(`!document.getElementById("overlay-token-form").hidden`),
        "inline token form displayed on unauthenticated error",
      );
      assert.equal(
        await evalPage<boolean>(`document.getElementById("overlay-primary-btn").hidden`),
        true,
        "generic Retry button must be hidden when inline token form is shown",
      );

      // Submit token via inline form
      await evalPage(`(() => {
        document.getElementById("overlay-token-input").value = "secret-clip-42";
        document.getElementById("overlay-token-submit").click();
      })()`);
      await waitUntil(
        () => evalPage<boolean>(`document.getElementById("btn-connect").textContent === "Disconnect"`),
        "connected after submitting clip token",
      );

      const tokenStorageCheck = await evalPage<{
        sessionVal: string | null;
        localKeys: string[];
        seenTokens: string[];
      }>(`({
        sessionVal: sessionStorage.getItem("bb-clip-token"),
        localKeys: Object.keys(localStorage),
        seenTokens: window.__seenAuthTokens || [],
      })`);
      assert.equal(tokenStorageCheck.sessionVal, "secret-clip-42");
      assert.equal(
        tokenStorageCheck.localKeys.some((k) => k.toLowerCase().includes("token")),
        false,
        "clip token must never be stored in localStorage",
      );
      assert.ok(tokenStorageCheck.seenTokens.includes("secret-clip-42"));

      // 3. Permanent streamer error hides Retry button and highlights View Debug Log
      await evalPage(`document.getElementById("btn-connect").click()`);
      await waitUntil(
        () => evalPage<boolean>(`document.getElementById("btn-connect").textContent === "Connect"`),
        "disconnected before permanent error check",
      );
      await evalPage(`(() => {
        const origFetch = window.__restoreFetch ? (window.__restoreFetch(), window.fetch) : window.fetch;
        window.__restoreFetch = () => { window.fetch = origFetch; };
        window.fetch = (url, init) => {
          if (String(url).includes("/api/stream.status")) {
            return Promise.resolve(new Response(JSON.stringify({
              state: "error",
              error_code: "streamer_opt_out",
              error: "Streamer auto-download is disabled by BB_NO_STREAMER=1",
            }), { status: 200, headers: { "Content-Type": "application/json" } }));
          }
          return origFetch(url, init);
        };
      })()`);

      await evalPage(`document.getElementById("btn-connect").click()`);
      await waitUntil(
        () => evalPage<boolean>(`document.getElementById("video-overlay").classList.contains("error")`),
        "permanent streamer error shown",
      );
      const permanentState = await evalPage<{
        primaryHidden: boolean;
        debugHidden: boolean;
        message: string;
        detail: string;
      }>(`({
        primaryHidden: document.getElementById("overlay-primary-btn").hidden,
        debugHidden: document.getElementById("overlay-debug-btn").hidden,
        message: document.getElementById("overlay-message").textContent || "",
        detail: document.getElementById("overlay-detail").textContent || "",
      })`);
      assert.equal(permanentState.primaryHidden, true, "Retry button must be hidden on permanent streamer error");
      assert.equal(permanentState.debugHidden, false, "View Debug Log must be visible on permanent streamer error");
      assert.match(permanentState.message, /disabled/i);
      assert.match(permanentState.detail, /BB_NO_STREAMER/i);

      // 4. Manual Refresh Tabs button reloads tab list while disconnected
      await evalPage(`window.__restoreFetch && window.__restoreFetch()`);
      mockTabs = [
        { tab: "t9", title: "Refreshed Tab", url: "https://refreshed.example", active: true },
      ];
      await evalPage(`document.getElementById("refresh-tabs-btn").click()`);
      await waitUntil(
        () => evalPage<boolean>(`(document.querySelector("#tab-list .tab-title")?.textContent || "") === "Refreshed Tab"`),
        "manual Refresh Tabs reloaded tab list",
      );
    } finally {
      await evalPage(`window.__restoreFetch && window.__restoreFetch(); sessionStorage.removeItem("bb-clip-token");`).catch(() => {});
    }
  });
});
