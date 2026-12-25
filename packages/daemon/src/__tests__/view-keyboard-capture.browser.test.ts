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
      text: params.key === "Enter" ? "\r" : undefined,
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

  async function loadFreshView(): Promise<void> {
    assert.ok(cdp, "cdp connected");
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
            res.end(JSON.stringify({ tabs: [{ tab: "t1", title: "Example", url: "https://example.com", active: true }] }));
            return;
          }
          if (url === "/api/stream.start") {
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

  it("keeps focus in #url-input on Enter and allows Tab/Shift+Tab to chrome controls", async (t: TestContext) => {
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

    const activeAfterEnter = await evalPage<string>(`document.activeElement?.id || ""`);
    assert.equal(activeAfterEnter, "url-input", "pressing Enter in #url-input must not blur into a trap");

    await dispatchKey({ key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 });
    const afterTab = await evalPage<string>(`document.activeElement?.id || ""`);
    assert.equal(afterTab, "btn-go");

    await dispatchKey({ key: "Tab", code: "Tab", windowsVirtualKeyCode: 9, modifiers: 8 });
    await dispatchKey({ key: "Tab", code: "Tab", windowsVirtualKeyCode: 9, modifiers: 8 });
    const afterShiftTab = await evalPage<string>(`document.activeElement?.id || ""`);
    assert.equal(afterShiftTab, "btn-reload");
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
});
