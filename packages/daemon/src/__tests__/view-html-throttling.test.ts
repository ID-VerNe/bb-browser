import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const VIEW_HTML = readFileSync(new URL("../../../../web/view.html", import.meta.url), "utf-8");

function extractModuleScript(html: string): string {
  const match = html.match(/<script type="module">([\s\S]*?)<\/script>/);
  assert.ok(match, "expected <script type=\"module\"> in web/view.html");
  return match[1];
}

const VIEW_SCRIPT = extractModuleScript(VIEW_HTML);

interface ListenerRecord {
  fn: (event?: any) => void;
  options: any;
}

class MockElement {
  id: string;
  tagName: string;
  hidden = false;
  disabled = false;
  value = "";
  className = "";
  dataset: Record<string, string> = {};
  style: Record<string, string> = {};
  onclick: ((e?: any) => any) | null = null;
  videoWidth = 1000;
  videoHeight = 500;
  srcObject: any = null;
  scrollTop = 0;
  clientHeight = 0;
  title = "";
  tabIndex = 0;
  parentElement: MockElement | null = null;
  children: MockElement[] = [];
  capturedPointerIds = new Set<number>();
  scrollIntoViewCalls: any[] = [];
  focused = false;
  private _textContent = "";
  textContentWrites = 0;
  scrollHeightReads = 0;
  getBoundingClientRectCalls = 0;
  rect = { left: 0, top: 0, width: 1000, height: 500 };
  listeners = new Map<string, ListenerRecord[]>();
  private classes = new Set<string>();

  classList = {
    add: (...names: string[]) => {
      for (const n of names) this.classes.add(n);
    },
    remove: (...names: string[]) => {
      for (const n of names) this.classes.delete(n);
    },
    toggle: (name: string, force?: boolean) => {
      if (force === undefined) {
        if (this.classes.has(name)) {
          this.classes.delete(name);
          return false;
        }
        this.classes.add(name);
        return true;
      }
      if (force) this.classes.add(name);
      else this.classes.delete(name);
      return force;
    },
    contains: (name: string) => this.classes.has(name),
  };

  constructor(id: string, tagName = "div") {
    this.id = id;
    this.tagName = tagName;
  }

  get textContent(): string {
    return this._textContent;
  }

  set textContent(v: string) {
    this.textContentWrites++;
    this._textContent = String(v);
  }

  get scrollHeight(): number {
    this.scrollHeightReads++;
    return this._textContent.length;
  }

  getBoundingClientRect() {
    this.getBoundingClientRectCalls++;
    return { ...this.rect };
  }

  addEventListener(type: string, fn: (event?: any) => void, options?: any) {
    const list = this.listeners.get(type) ?? [];
    list.push({ fn, options });
    this.listeners.set(type, list);
  }

  dispatch(type: string, event: any = {}) {
    for (const rec of this.listeners.get(type) ?? []) {
      rec.fn(event);
    }
  }

  focus() {
    this.focused = true;
  }
  blur() {
    this.focused = false;
  }
  setPointerCapture(pointerId: number) {
    this.capturedPointerIds.add(pointerId);
  }
  releasePointerCapture(pointerId: number) {
    this.capturedPointerIds.delete(pointerId);
  }
  hasPointerCapture(pointerId: number) {
    return this.capturedPointerIds.has(pointerId);
  }
  scrollIntoView(opts?: any) {
    this.scrollIntoViewCalls.push(opts);
  }
  private matchesSelector(sel: string): boolean {
    if (sel.startsWith(".")) {
      const cls = sel.slice(1);
      return this.classes.has(cls) || this.className.split(/\s+/).includes(cls);
    }
    return this.tagName.toLowerCase() === sel.toLowerCase();
  }
  querySelector(sel: string): MockElement | null {
    const parts = sel.trim().split(/\s+/);
    const find = (node: MockElement, idx: number): MockElement | null => {
      for (const child of node.children) {
        if (child.matchesSelector(parts[idx])) {
          if (idx === parts.length - 1) return child;
          const nested = find(child, idx + 1);
          if (nested) return nested;
        }
        const deep = find(child, idx);
        if (deep) return deep;
      }
      return null;
    };
    return find(this, 0);
  }
  querySelectorAll(sel: string): MockElement[] {
    const out: MockElement[] = [];
    const walk = (node: MockElement) => {
      for (const child of node.children) {
        if (child.matchesSelector(sel)) out.push(child);
        walk(child);
      }
    };
    walk(this);
    return out;
  }
  closest(sel: string): MockElement | null {
    if (this.matchesSelector(sel)) return this;
    for (let cur = this.parentElement; cur; cur = cur.parentElement) {
      if (cur.matchesSelector(sel)) return cur;
    }
    return null;
  }
  contains(node: any): boolean {
    if (!node) return false;
    if (node === this) return true;
    for (const child of this.children) {
      if (child.contains(node)) return true;
    }
    return false;
  }
  private attributes = new Map<string, string>();
  setAttribute(name: string, value: string) {
    this.attributes.set(name, String(value));
  }
  getAttribute(name: string) {
    return this.attributes.get(name) ?? null;
  }
  removeAttribute(name: string) {
    this.attributes.delete(name);
  }
  appendChild(child: MockElement) {
    child.parentElement = this;
    this.children.push(child);
    return child;
  }
  insertBefore(child: MockElement, ref: MockElement | null) {
    const existingIdx = this.children.indexOf(child);
    if (existingIdx !== -1) this.children.splice(existingIdx, 1);
    child.parentElement = this;
    if (!ref) {
      this.children.push(child);
    } else {
      const idx = this.children.indexOf(ref);
      if (idx === -1) this.children.push(child);
      else this.children.splice(idx, 0, child);
    }
    return child;
  }
  remove() {
    if (this.parentElement) {
      const idx = this.parentElement.children.indexOf(this);
      if (idx !== -1) this.parentElement.children.splice(idx, 1);
      this.parentElement = null;
    }
  }
}

interface HarnessOptions {
  withResizeObserver?: boolean;
  initialDebugEnabled?: boolean;
  coarsePointer?: boolean;
  innerWidth?: number;
  onFetch?: (url: string, body: any, init?: any) => Promise<{ ok: boolean; status?: number; json?: () => Promise<any>; text?: () => Promise<string> } | null> | null;
}

function createViewHarness(options: HarnessOptions = {}) {
  const { withResizeObserver = true, initialDebugEnabled = false, coarsePointer = false, innerWidth = 1280, onFetch } = options;

  const elements = new Map<string, MockElement>();
  const getEl = (id: string) => {
    let el = elements.get(id);
    if (!el) {
      el = new MockElement(id);
      elements.set(id, el);
    }
    return el;
  };

  let nowMs = 1000;
  let nextTimerId = 1;
  const timers = new Map<number, { fn: () => void; runAt: number; interval?: number }>();
  let nextRafId = 1;
  const rafs = new Map<number, (ts: number) => void>();

  const storage = new Map<string, string>();
  if (initialDebugEnabled) {
    storage.set("bb-view-debug", "1");
  }

  let copiedText: string | null = null;
  let clipboardFailError: Error | null = null;
  let currentSelection: any = null;
  const apiCalls: Array<{ url: string; body: any }> = [];

  const windowListeners = new Map<string, ListenerRecord[]>();
  const documentListeners = new Map<string, ListenerRecord[]>();

  const resizeObserverCallbacks: Array<() => void> = [];
  const resizeObserverTargets: MockElement[] = [];

  class MockResizeObserver {
    private cb: () => void;
    constructor(cb: () => void) {
      this.cb = cb;
      resizeObserverCallbacks.push(cb);
    }
    observe(target: MockElement) {
      resizeObserverTargets.push(target);
    }
    disconnect() {}
  }

  const sentPackets: Array<{ opcode: number; view: DataView }> = [];
  let createdPc: any = null;
  const registerPc = (pc: any) => {
    createdPc = pc;
  };
  let answerSentResolve: (() => void) | null = null;
  const answerSentPromise = new Promise<void>((resolve) => {
    answerSentResolve = resolve;
  });

  class MockRTCPeerConnection {
    iceGatheringState = "complete";
    iceConnectionState = "new";
    localDescription = { sdp: "v=0\r\n" };
    ondatachannel: ((e: any) => void) | null = null;
    ontrack: ((e: any) => void) | null = null;
    oniceconnectionstatechange: (() => void) | null = null;
    onicegatheringstatechange: (() => void) | null = null;
    onicecandidate: ((e: any) => void) | null = null;
    constructor() {
      registerPc(this);
    }
    async setRemoteDescription() {}
    async addIceCandidate() {}
    async createAnswer() {
      return { type: "answer", sdp: "v=0\r\n" };
    }
    async setLocalDescription(desc: any) {
      this.localDescription = desc;
    }
    close() {}
  }

  class MockRTCIceCandidate {
    constructor(public init: any) {}
  }

  const documentObj = {
    hidden: false,
    activeElement: null,
    getElementById: (id: string) => getEl(id),
    createElement: (tag: string) => new MockElement("", tag),
    addEventListener: (type: string, fn: (event?: any) => void, opts?: any) => {
      const list = documentListeners.get(type) ?? [];
      list.push({ fn, options: opts });
      documentListeners.set(type, list);
    },
  };

  const windowObj: Record<string, any> = {
    innerWidth,
    matchMedia: (query: string) => ({
      matches: query.includes("pointer: coarse") ? coarsePointer : false,
      media: query,
    }),
    getSelection: () => currentSelection,
    addEventListener: (type: string, fn: (event?: any) => void, opts?: any) => {
      const list = windowListeners.get(type) ?? [];
      list.push({ fn, options: opts });
      windowListeners.set(type, list);
    },
  };

  const context: Record<string, any> = {
    window: windowObj,
    document: documentObj,
    localStorage: {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => storage.set(k, String(v)),
    },
    navigator: {
      clipboard: {
        writeText: async (text: string) => {
          if (clipboardFailError) throw clipboardFailError;
          copiedText = text;
        },
      },
    },
    performance: {
      now: () => nowMs,
    },
    Date,
    Math,
    JSON,
    Array,
    ArrayBuffer,
    DataView,
    Uint8Array,
    TextEncoder,
    TextDecoder,
    String,
    Number,
    Boolean,
    Set,
    Map,
    Error,
    Promise,
    AbortController,
    console: {
      debug: () => {},
      log: () => {},
      warn: () => {},
      error: () => {},
    },
    RTCPeerConnection: MockRTCPeerConnection,
    RTCIceCandidate: MockRTCIceCandidate,
    MediaStream: class {},
    fetch: async (url: string, init?: any) => {
      let body: any = {};
      try { body = init?.body ? JSON.parse(init.body) : {}; } catch {}
      apiCalls.push({ url, body });
      if (onFetch) {
        const custom = await onFetch(url, body, init);
        if (custom) return custom;
      }
      if (url === "/api/stream.start") {
        return {
          ok: true,
          status: 200,
          json: async () => ({ offer_sdp: "v=0\r\n", candidates: [] }),
        };
      }
      if (url === "/api/stream.answer") {
        answerSentResolve?.();
        return { ok: true, status: 200, json: async () => ({}) };
      }
      if (url === "/api/stream.close") {
        return { ok: true, status: 200, json: async () => ({}) };
      }
      return { ok: true, status: 200, json: async () => ({ tabs: [] }) };
    },
    setTimeout: (fn: () => void, ms = 0) => {
      const id = nextTimerId++;
      timers.set(id, { fn, runAt: nowMs + ms });
      return id;
    },
    clearTimeout: (id: number) => {
      timers.delete(id);
    },
    setInterval: (fn: () => void, ms = 0) => {
      const id = nextTimerId++;
      timers.set(id, { fn, runAt: nowMs + ms, interval: ms });
      return id;
    },
    clearInterval: (id: number) => {
      timers.delete(id);
    },
    requestAnimationFrame: (cb: (ts: number) => void) => {
      const id = nextRafId++;
      rafs.set(id, cb);
      return id;
    },
    cancelAnimationFrame: (id: number) => {
      rafs.delete(id);
    },
  };

  if (withResizeObserver) {
    context.ResizeObserver = MockResizeObserver;
  }

  vm.createContext(context);
  vm.runInContext(VIEW_SCRIPT, context, { filename: "web/view.html" });

  async function connectSession() {
    getEl("btn-connect").dispatch("click");
    await answerSentPromise;
    await Promise.resolve();
    assert.ok(createdPc, "expected RTCPeerConnection to be created");
    const mockDc = {
      label: "input",
      binaryType: "arraybuffer",
      readyState: "open",
      onopen: null as (() => void) | null,
      onclose: null as (() => void) | null,
      send: (buf: ArrayBuffer) => {
        const view = new DataView(buf);
        sentPackets.push({ opcode: view.getUint8(0), view });
      },
      close: () => {
        mockDc.readyState = "closed";
      },
    };
    createdPc.ondatachannel?.({ channel: mockDc });
    mockDc.onopen?.();
    return mockDc;
  }

  function flushRafs() {
    const entries = [...rafs.entries()];
    rafs.clear();
    for (const [, cb] of entries) {
      cb(nowMs);
    }
  }

  function advanceTime(ms: number) {
    nowMs += ms;
    for (const [id, timer] of [...timers.entries()]) {
      if (!timers.has(id)) continue;
      if (timer.runAt <= nowMs) {
        if (timer.interval !== undefined) {
          timer.runAt = nowMs + timer.interval;
        } else {
          timers.delete(id);
        }
        timer.fn();
      }
    }
  }

  function dispatchWindow(type: string, event: any = {}) {
    for (const rec of windowListeners.get(type) ?? []) {
      rec.fn(event);
    }
  }

  function dispatchDocument(type: string, event: any = {}) {
    for (const rec of documentListeners.get(type) ?? []) {
      rec.fn(event);
    }
  }

  function triggerResizeObserver() {
    for (const cb of resizeObserverCallbacks) cb();
  }

  return {
    getEl,
    documentObj,
    windowObj,
    windowListeners,
    resizeObserverTargets,
    sentPackets,
    apiCalls,
    rafs,
    timers,
    getPc: () => createdPc,
    getCopiedText: () => copiedText,
    setClipboardFailError: (err: Error | null) => { clipboardFailError = err; },
    setSelection: (sel: any) => { currentSelection = sel; },
    connectSession,
    flushRafs,
    advanceTime,
    dispatchWindow,
    dispatchDocument,
    triggerResizeObserver,
  };
}

function readMovePackets(packets: Array<{ opcode: number; view: DataView }>) {
  return packets
    .filter((p) => p.opcode === 0x01)
    .map((p) => [p.view.getUint16(3), p.view.getUint16(5)]);
}

describe("web/view.html pointer throttling and debug log ring buffer", () => {
  it("caches videoEl.getBoundingClientRect() and invalidates on ResizeObserver, window resize/scroll, and video resize", async () => {
    const h = createViewHarness({ withResizeObserver: true });
    await h.connectSession();

    const videoEl = h.getEl("video");
    const overlay = h.getEl("input-overlay");

    assert.equal(h.resizeObserverTargets.includes(videoEl), true);
    const resizeListener = h.windowListeners.get("resize")?.[0];
    const scrollListener = h.windowListeners.get("scroll")?.[0];
    assert.equal(resizeListener?.options?.passive, true);
    assert.equal(scrollListener?.options?.passive, true);

    // Multiple frames of pointermove should only read getBoundingClientRect once while cached
    overlay.dispatch("pointermove", { clientX: 100, clientY: 50, buttons: 0 });
    h.flushRafs();
    overlay.dispatch("pointermove", { clientX: 200, clientY: 100, buttons: 0 });
    h.flushRafs();
    assert.equal(videoEl.getBoundingClientRectCalls, 1);

    // ResizeObserver invalidates cache
    videoEl.rect = { left: 100, top: 0, width: 1000, height: 500 };
    h.triggerResizeObserver();
    overlay.dispatch("pointermove", { clientX: 200, clientY: 100, buttons: 0 });
    h.flushRafs();
    assert.equal(videoEl.getBoundingClientRectCalls, 2);
    assert.deepEqual(readMovePackets(h.sentPackets).at(-1), [100, 100]);

    // window resize invalidates cache
    h.dispatchWindow("resize");
    overlay.dispatch("pointermove", { clientX: 300, clientY: 100, buttons: 0 });
    h.flushRafs();
    assert.equal(videoEl.getBoundingClientRectCalls, 3);

    // window scroll invalidates cache
    h.dispatchWindow("scroll");
    overlay.dispatch("pointermove", { clientX: 350, clientY: 100, buttons: 0 });
    h.flushRafs();
    assert.equal(videoEl.getBoundingClientRectCalls, 4);

    // videoEl resize event invalidates cache
    videoEl.dispatch("resize");
    overlay.dispatch("pointermove", { clientX: 400, clientY: 100, buttons: 0 });
    h.flushRafs();
    assert.equal(videoEl.getBoundingClientRectCalls, 5);
  });

  it("falls back cleanly when ResizeObserver is unavailable and guards zero-sized rects against NaN", async () => {
    const h = createViewHarness({ withResizeObserver: false });
    await h.connectSession();

    const videoEl = h.getEl("video");
    const overlay = h.getEl("input-overlay");

    videoEl.rect = { left: 0, top: 0, width: 0, height: 0 };
    overlay.dispatch("pointermove", { clientX: 250, clientY: 125, buttons: 0 });
    h.flushRafs();
    assert.deepEqual(readMovePackets(h.sentPackets), [[0, 0]]);

    // Window resize still invalidates cached rect when ResizeObserver is absent
    videoEl.rect = { left: 0, top: 0, width: 1000, height: 500 };
    h.dispatchWindow("resize");
    overlay.dispatch("pointermove", { clientX: 250, clientY: 125, buttons: 0 });
    h.flushRafs();
    assert.deepEqual(readMovePackets(h.sentPackets), [[0, 0], [250, 125]]);
  });

  it("coalesces multiple pointermove events within one frame into a single DataChannel packet with latest coords", async () => {
    const h = createViewHarness();
    await h.connectSession();

    const overlay = h.getEl("input-overlay");
    for (let i = 1; i <= 10; i++) {
      overlay.dispatch("pointermove", { clientX: i * 10, clientY: i * 5, buttons: 1 });
    }
    assert.equal(h.rafs.size, 1, "only one requestAnimationFrame should be scheduled");
    assert.equal(readMovePackets(h.sentPackets).length, 0, "no packet sent before animation frame");

    h.flushRafs();
    assert.deepEqual(readMovePackets(h.sentPackets), [[100, 50]]);
  });

  it("cancels pending pointermove on pointerdown, flushes before pointerup, and cancels on disconnect cleanup", async () => {
    const h = createViewHarness();
    await h.connectSession();

    const overlay = h.getEl("input-overlay");

    // Queue a pointermove, then pointerdown at new coordinates
    overlay.dispatch("pointermove", { clientX: 10, clientY: 10, buttons: 0 });
    assert.equal(h.rafs.size, 1);
    overlay.dispatch("pointerdown", { clientX: 300, clientY: 200, button: 0, pointerId: 1, preventDefault() {} });
    assert.equal(h.rafs.size, 0, "pointerdown must cancel pending pointermove rAF");
    assert.equal(overlay.capturedPointerIds.has(1), true, "pointerdown must capture pointerId");
    h.flushRafs();
    assert.deepEqual(
      h.sentPackets.filter((p) => p.opcode === 0x01 || p.opcode === 0x05).map((p) => p.opcode),
      [0x01, 0x05],
    );
    assert.deepEqual(readMovePackets(h.sentPackets), [[300, 200]]);

    // Queue a drag pointermove, then pointerup before rAF fires -> must flush move before button up
    h.sentPackets.length = 0;
    overlay.dispatch("pointermove", { clientX: 600, clientY: 250, buttons: 1 });
    assert.equal(h.rafs.size, 1);
    overlay.dispatch("pointerup", { button: 0, buttons: 0, pointerId: 1, preventDefault() {} });
    assert.equal(h.rafs.size, 0, "pointerup must cancel/flush pending pointermove rAF");
    assert.equal(overlay.capturedPointerIds.has(1), false, "pointerup must release pointer capture");
    assert.deepEqual(
      h.sentPackets.map((p) => p.opcode),
      [0x01, 0x06],
    );
    assert.deepEqual(readMovePackets(h.sentPackets), [[600, 250]]);

    // Queue a pointermove, then disconnect -> cleanup cancels pending rAF
    h.sentPackets.length = 0;
    overlay.dispatch("pointermove", { clientX: 700, clientY: 300, buttons: 0 });
    assert.equal(h.rafs.size, 1);
    h.getEl("btn-connect").dispatch("click");
    assert.equal(h.rafs.size, 0, "cleanup must cancel pending pointermove rAF");
    h.flushRafs();
    assert.equal(readMovePackets(h.sentPackets).length, 0);
  });

  it("maintains chronological 500-entry ring buffer wrap-around and throttles DOM flushes to <=10 Hz", async () => {
    const h = createViewHarness({ initialDebugEnabled: true });
    await h.connectSession();

    const overlay = h.getEl("input-overlay");
    const debugLogEl = h.getEl("debug-log");
    const debugCopyBtn = h.getEl("debug-copy");
    const debugClearBtn = h.getEl("debug-clear");

    // Reset counters after initial connect
    debugLogEl.textContentWrites = 0;
    debugLogEl.scrollHeightReads = 0;

    // Emit 750 wheel events over 1000 ms (simulating high-frequency logging)
    for (let i = 1; i <= 750; i++) {
      overlay.dispatch("wheel", { deltaX: 0, deltaY: i, preventDefault() {} });
      if (i % 3 === 0) {
        h.advanceTime(4); // 250 steps * 4ms = 1000ms
        h.flushRafs();
      }
    }

    assert.ok(
      debugLogEl.textContentWrites <= 10,
      `expected <= 10 DOM textContent writes over 1s, got ${debugLogEl.textContentWrites}`,
    );
    assert.ok(
      debugLogEl.scrollHeightReads <= 10,
      `expected <= 10 scrollHeight reads over 1s, got ${debugLogEl.scrollHeightReads}`,
    );

    // Verify ring buffer wrap-around ordering (latest 500 entries: deltaY 251..750)
    const events = h.windowObj.__bbViewDebug.events;
    assert.equal(events.length, 500);
    assert.equal(events[0].detail.deltaY, 251);
    assert.equal(events[499].detail.deltaY, 750);
    for (let i = 0; i < 500; i++) {
      assert.equal(events[i].detail.deltaY, 251 + i);
    }

    // dump() and Copy button return matching chronological 500-line output
    const dumped = h.windowObj.__bbViewDebug.dump();
    const lines = dumped.split("\n");
    assert.equal(lines.length, 500);
    assert.match(lines[0], /"deltaY":251/);
    assert.match(lines[499], /"deltaY":750/);

    await debugCopyBtn.onclick?.();
    assert.equal(h.getCopiedText(), dumped);

    // Clear flushes immediately without waiting 100 ms
    const writesBeforeClear = debugLogEl.textContentWrites;
    debugClearBtn.onclick?.();
    assert.equal(debugLogEl.textContentWrites, writesBeforeClear + 1);
    assert.equal(h.windowObj.__bbViewDebug.events.length, 1);
    assert.equal(h.windowObj.__bbViewDebug.events[0].event, "clear");

    // Disabling debug cancels any pending flush timer and does zero DOM work
    overlay.dispatch("wheel", { deltaX: 0, deltaY: 999, preventDefault() {} });
    const writesBeforeDisable = debugLogEl.textContentWrites;
    h.windowObj.__bbViewDebug.disable();
    h.advanceTime(250);
    h.flushRafs();
    assert.equal(debugLogEl.textContentWrites, writesBeforeDisable);

    // Enabling debug flushes immediately without waiting 100 ms
    h.windowObj.__bbViewDebug.enable();
    assert.equal(debugLogEl.textContentWrites, writesBeforeDisable + 1);
  });

  it("gates keyboard on isComposing, passes Dead/Process keys, and forwards non-ASCII & AltGr via opcode 0x07", async () => {
    const h = createViewHarness();
    await h.connectSession();
    h.getEl("btn-keyboard-capture").dispatch("click");
    h.sentPackets.length = 0;

    const imeInput = h.getEl("ime-input");
    const readInsertTexts = () =>
      h.sentPackets
        .filter((p) => p.opcode === 0x07)
        .map((p) => new TextDecoder().decode(new Uint8Array(p.view.buffer, 3, p.view.getUint16(1))));

    // While composing, keydown/keyup must be ignored
    imeInput.dispatch("compositionstart");
    let prevented = false;
    h.dispatchDocument("keydown", { key: "a", code: "KeyA", preventDefault: () => { prevented = true; } });
    h.dispatchDocument("keyup", { key: "a", code: "KeyA", preventDefault: () => { prevented = true; } });
    assert.equal(prevented, false);
    assert.equal(h.sentPackets.length, 0);

    // compositioncancel resets isComposing and clears imeInput.value
    imeInput.value = "partial";
    imeInput.dispatch("compositioncancel");
    assert.equal(imeInput.value, "");

    // Dead and Process keys pass through without preventDefault
    let deadPrevented = false;
    let processPrevented = false;
    h.dispatchDocument("keydown", { key: "Dead", code: "Quote", preventDefault: () => { deadPrevented = true; } });
    h.dispatchDocument("keydown", { key: "Process", code: "KeyA", preventDefault: () => { processPrevented = true; } });
    assert.equal(deadPrevented, false);
    assert.equal(processPrevented, false);
    assert.equal(h.sentPackets.length, 0);

    // Direct non-ASCII character (é) and AltGr character (€) send 0x07 insertText and clear imeInput.value
    imeInput.value = "stale";
    let nonAsciiPrevented = false;
    h.dispatchDocument("keydown", { key: "é", code: "Digit2", preventDefault: () => { nonAsciiPrevented = true; } });
    assert.equal(nonAsciiPrevented, true);
    assert.equal(imeInput.value, "");

    let altGrPrevented = false;
    h.dispatchDocument("keydown", {
      key: "€",
      code: "KeyE",
      ctrlKey: true,
      altKey: true,
      getModifierState: (m: string) => m === "AltGraph",
      preventDefault: () => { altGrPrevented = true; },
    });
    assert.equal(altGrPrevented, true);
    assert.deepEqual(readInsertTexts(), ["é", "€"]);

    // Meta+non-ASCII shortcut should NOT send insertText
    h.sentPackets.length = 0;
    h.dispatchDocument("keydown", { key: "é", code: "Digit2", metaKey: true, preventDefault() {} });
    assert.deepEqual(readInsertTexts(), []);
  });

  it("releases all pressed pointer buttons on pointercancel, lostpointercapture, blur, visibilitychange, and cleanup", async () => {
    const h = createViewHarness();
    await h.connectSession();
    const overlay = h.getEl("input-overlay");

    const readButtonUps = () => h.sentPackets.filter((p) => p.opcode === 0x06).map((p) => p.view.getUint8(3));

    // pointercancel releases held button
    h.sentPackets.length = 0;
    overlay.dispatch("pointerdown", { clientX: 50, clientY: 50, button: 0, pointerId: 10, preventDefault() {} });
    overlay.dispatch("pointercancel", { pointerId: 10 });
    assert.deepEqual(readButtonUps(), [0]);

    // lostpointercapture releases held button
    h.sentPackets.length = 0;
    overlay.dispatch("pointerdown", { clientX: 50, clientY: 50, button: 2, pointerId: 11, preventDefault() {} });
    overlay.dispatch("lostpointercapture", { pointerId: 11 });
    assert.deepEqual(readButtonUps(), [2]);

    // window blur releases held button
    h.sentPackets.length = 0;
    overlay.dispatch("pointerdown", { clientX: 50, clientY: 50, button: 1, pointerId: 12, preventDefault() {} });
    h.dispatchWindow("blur");
    assert.deepEqual(readButtonUps(), [1]);

    // visibilitychange (hidden) releases held button
    h.sentPackets.length = 0;
    overlay.dispatch("pointerdown", { clientX: 50, clientY: 50, button: 0, pointerId: 13, preventDefault() {} });
    h.documentObj.hidden = true;
    h.dispatchDocument("visibilitychange");
    h.documentObj.hidden = false;
    assert.deepEqual(readButtonUps(), [0]);

    // cleanupResources on disconnect releases held button before dc closes
    h.sentPackets.length = 0;
    overlay.dispatch("pointerdown", { clientX: 50, clientY: 50, button: 0, pointerId: 14, preventDefault() {} });
    h.getEl("btn-connect").dispatch("click");
    assert.deepEqual(readButtonUps(), [0]);
  });

  it("flushes pending pointermove before wheel, normalizes deltaMode, accumulates sub-pixels, skips (0,0), and clamps Int16", async () => {
    const h = createViewHarness();
    await h.connectSession();
    const overlay = h.getEl("input-overlay");

    const readScrolls = () =>
      h.sentPackets
        .filter((p) => p.opcode === 0x02)
        .map((p) => [p.view.getInt16(3), p.view.getInt16(5)]);

    // Pending move flushes before wheel scroll
    h.sentPackets.length = 0;
    overlay.dispatch("pointermove", { clientX: 400, clientY: 200, buttons: 0 });
    overlay.dispatch("wheel", { deltaX: 0, deltaY: 12, deltaMode: 0, preventDefault() {} });
    assert.deepEqual(h.sentPackets.map((p) => p.opcode), [0x01, 0x02]);
    assert.deepEqual(readMovePackets(h.sentPackets), [[400, 200]]);
    assert.deepEqual(readScrolls(), [[0, 12]]);

    // Sub-pixel deltas accumulate without sending (0,0) frames
    h.sentPackets.length = 0;
    overlay.dispatch("wheel", { deltaX: 0.4, deltaY: 0.4, deltaMode: 0, preventDefault() {} });
    overlay.dispatch("wheel", { deltaX: 0.4, deltaY: 0.4, deltaMode: 0, preventDefault() {} });
    assert.equal(readScrolls().length, 0, "sub-pixel sums < 1 must not send (0,0)");
    overlay.dispatch("wheel", { deltaX: 0.4, deltaY: 0.4, deltaMode: 0, preventDefault() {} });
    assert.deepEqual(readScrolls(), [[1, 1]]);

    // DOM_DELTA_LINE (1) scales by 40px and DOM_DELTA_PAGE (2) scales by video rect (1000x500)
    h.sentPackets.length = 0;
    overlay.dispatch("wheel", { deltaX: 0, deltaY: 3, deltaMode: 1, preventDefault() {} });
    overlay.dispatch("wheel", { deltaX: 1, deltaY: 1, deltaMode: 2, preventDefault() {} });
    assert.deepEqual(readScrolls(), [[0, 120], [1000, 500]]);

    // Large deltas clamp to Int16 [-32768, 32767] without wraparound
    h.sentPackets.length = 0;
    overlay.dispatch("wheel", { deltaX: -99999, deltaY: 99999, deltaMode: 0, preventDefault() {} });
    assert.deepEqual(readScrolls(), [[-32768, 32767]]);
  });

  it("adds 5s ICE disconnect grace period, calls stream.close on failConnection, and clears statusRes", async () => {
    const h = createViewHarness();
    const dc = await h.connectSession();
    const pc = h.getPc();
    const statusText = h.getEl("status-text");
    const statusRes = h.getEl("status-resolution");

    // Populate resolution
    h.getEl("video").dispatch("resize");
    assert.equal(statusRes.textContent, "1000x500");

    // Transient ICE disconnected -> Reconnecting... -> recovers within 5s
    h.apiCalls.length = 0;
    pc.iceConnectionState = "disconnected";
    pc.oniceconnectionstatechange?.();
    assert.equal(statusText.textContent, "Reconnecting...");
    assert.equal(h.windowObj.__bbViewDebug.state(), "connected");

    h.advanceTime(3000);
    assert.equal(h.windowObj.__bbViewDebug.state(), "connected");
    assert.equal(h.apiCalls.some((c) => c.url === "/api/stream.close"), false);

    pc.iceConnectionState = "connected";
    pc.oniceconnectionstatechange?.();
    assert.equal(statusText.textContent, "Connected");

    // Advancing past 5s after recovery must NOT tear down session
    h.advanceTime(5000);
    assert.equal(h.windowObj.__bbViewDebug.state(), "connected");

    // Prolonged ICE disconnected (> 5s) calls stream.close, clears statusRes, and enters error
    h.apiCalls.length = 0;
    pc.iceConnectionState = "disconnected";
    pc.oniceconnectionstatechange?.();
    h.advanceTime(5000);
    assert.equal(h.windowObj.__bbViewDebug.state(), "error");
    assert.equal(h.apiCalls.some((c) => c.url === "/api/stream.close"), true);
    assert.equal(statusRes.textContent, "");

    // Verify dc.onclose also calls stream.close on a fresh session
    const h2 = createViewHarness();
    const dc2 = await h2.connectSession();
    h2.apiCalls.length = 0;
    dc2.onclose?.();
    assert.equal(h2.windowObj.__bbViewDebug.state(), "error");
    assert.equal(h2.apiCalls.some((c) => c.url === "/api/stream.close"), true);
    void dc;
  });

  it("formats Chrome CDP disconnects before 500, avoids raw fetchTabs status overwrite, rolls back failed selectTab, disconnects on last tab close, and refreshes after history nav", async () => {
    let tabsResponse: any = {
      ok: true,
      status: 200,
      json: async () => ({
        tabs: [
          { tab: "t1", title: "One", url: "https://one.example", active: true },
          { tab: "t2", title: "Two", url: "https://two.example", active: false },
        ],
      }),
    };
    let failSwitch = false;
    let failStartWithCdp = false;

    const h = createViewHarness({
      onFetch: async (url) => {
        if (url === "/api/stream.start" && failStartWithCdp) {
          return {
            ok: false,
            status: 500,
            text: async () => "Chrome not connected (CDP at 127.0.0.1:9222)",
          };
        }
        if (url === "/api/tab_list") return tabsResponse;
        if (url === "/api/stream.switch" && failSwitch) {
          return { ok: false, status: 500, text: async () => "switch failed" };
        }
        if (url === "/api/close") {
          tabsResponse = { ok: true, status: 200, json: async () => ({ tabs: [] }) };
          return { ok: true, status: 200, json: async () => ({ ok: true }) };
        }
        return null;
      },
    });

    // Chrome CDP 500 error maps to Chrome-disconnected guidance rather than generic 500
    failStartWithCdp = true;
    h.getEl("btn-connect").dispatch("click");
    await new Promise((r) => setImmediate(r));
    assert.match(h.getEl("status-text").textContent, /Chrome is not connected/i);

    // Connect cleanly
    failStartWithCdp = false;
    await h.connectSession();
    await new Promise((r) => setImmediate(r));
    assert.equal(h.getEl("url-input").value, "https://one.example");

    // Failed selectTab rolls back activeTabId and urlInput.value
    failSwitch = true;
    const secondTabBtn = h.getEl("tab-list").querySelectorAll(".tab-btn")[1];
    assert.ok(secondTabBtn, "expected second tab button");
    secondTabBtn.dispatch("click");
    await new Promise((r) => setImmediate(r));
    assert.equal(h.getEl("url-input").value, "https://one.example");
    const firstTab = h.getEl("tab-list").querySelectorAll(".tab")[0];
    assert.equal(firstTab.classList.contains("active"), true);

    // Failed fetchTabs shows friendly message (never raw "Tab list failed:")
    tabsResponse = { ok: false, status: 500, text: async () => "boom" };
    h.advanceTime(5000);
    await new Promise((r) => setImmediate(r));
    assert.equal(
      h.getEl("status-text").textContent,
      "Could not refresh tabs. Showing the last known list.",
    );

    // Back, forward, and reload trigger delayed fetchTabs() after 1000ms
    tabsResponse = {
      ok: true,
      status: 200,
      json: async () => ({ tabs: [{ tab: "t1", title: "One", url: "https://one.example", active: true }] }),
    };
    for (const btnId of ["btn-back", "btn-forward", "btn-reload"]) {
      h.apiCalls.length = 0;
      await h.getEl(btnId).onclick?.();
      assert.equal(h.apiCalls.some((c) => c.url === "/api/tab_list"), false);
      h.advanceTime(1000);
      assert.equal(h.apiCalls.some((c) => c.url === "/api/tab_list"), true, `${btnId} must trigger delayed fetchTabs`);
    }

    // Closing the last active tab clears urlInput.value and disconnects
    const onlyCloseBtn = h.getEl("tab-list").querySelectorAll(".tab-close")[0];
    assert.ok(onlyCloseBtn);
    onlyCloseBtn.dispatch("click", { stopPropagation() {} });
    await new Promise((r) => setImmediate(r));
    assert.equal(h.getEl("url-input").value, "");
    assert.equal(h.windowObj.__bbViewDebug.state(), "disconnected");
  });

  it("supports sticky-bottom & selection-aware debug log pausing, Jump to latest, and Copy feedback", async () => {
    const h = createViewHarness({ initialDebugEnabled: true });
    await h.connectSession();

    const overlay = h.getEl("input-overlay");
    const debugLogEl = h.getEl("debug-log");
    const debugCountEl = h.getEl("debug-count");
    const debugJumpBtn = h.getEl("debug-jump");
    const debugCopyBtn = h.getEl("debug-copy");
    const debugCopyStatus = h.getEl("debug-copy-status");

    // Flush initial connection events so scrollHeight exceeds clientHeight + 16px
    h.advanceTime(150);
    h.flushRafs();

    // Scroll up (> 16px from bottom) pauses DOM textContent writes
    debugLogEl.clientHeight = 100;
    debugLogEl.scrollTop = 0;
    debugLogEl.dispatch("scroll");
    assert.equal(debugJumpBtn.hidden, false);
    assert.match(debugCountEl.textContent, /\(paused\)/);

    const writesWhilePaused = debugLogEl.textContentWrites;
    overlay.dispatch("wheel", { deltaX: 0, deltaY: 50, preventDefault() {} });
    h.advanceTime(200);
    h.flushRafs();
    assert.equal(debugLogEl.textContentWrites, writesWhilePaused, "paused debug log must not overwrite textContent");
    assert.equal(debugLogEl.scrollTop, 0, "paused debug log must not reset scrollTop");

    // Jump to latest resumes and flushes immediately
    debugJumpBtn.onclick?.();
    assert.equal(debugJumpBtn.hidden, true);
    assert.equal(debugLogEl.textContentWrites, writesWhilePaused + 1);

    // Active selection inside #debug-log pauses flushes
    h.setSelection({ isCollapsed: false, rangeCount: 1, anchorNode: debugLogEl, focusNode: debugLogEl });
    const writesDuringSelection = debugLogEl.textContentWrites;
    overlay.dispatch("wheel", { deltaX: 0, deltaY: 60, preventDefault() {} });
    h.advanceTime(200);
    h.flushRafs();
    assert.equal(debugLogEl.textContentWrites, writesDuringSelection);
    assert.equal(debugJumpBtn.hidden, false);

    // Clearing selection resumes live flushing
    h.setSelection(null);
    h.dispatchDocument("selectionchange");
    assert.equal(debugJumpBtn.hidden, true);
    assert.equal(debugLogEl.textContentWrites, writesDuringSelection + 1);

    // Copy button shows "Copied" for 2s and updates aria-live status
    await debugCopyBtn.onclick?.();
    assert.equal(debugCopyBtn.textContent, "Copied");
    assert.match(debugCopyStatus.textContent, /copied/i);
    h.advanceTime(2000);
    assert.equal(debugCopyBtn.textContent, "Copy");

    // Copy failure shows "Copy failed" for 2s
    h.setClipboardFailError(new Error("denied"));
    await debugCopyBtn.onclick?.();
    assert.equal(debugCopyBtn.textContent, "Copy failed");
    assert.match(debugCopyStatus.textContent, /failed/i);
    h.advanceTime(2000);
    assert.equal(debugCopyBtn.textContent, "Copy");
  });

  it("observes layout containers in ResizeObserver and invalidates cachedVideoRect on debug, connection, and status shifts", async () => {
    const h = createViewHarness({ withResizeObserver: true });
    await h.connectSession();

    for (const id of ["video", "video-container", "toolbar", "tab-bar", "url-bar", "debug-panel", "status-bar"]) {
      assert.equal(
        h.resizeObserverTargets.includes(h.getEl(id)),
        true,
        `ResizeObserver must observe #${id}`,
      );
    }

    const videoEl = h.getEl("video");
    const overlay = h.getEl("input-overlay");
    const debugToggle = h.getEl("debug-toggle");
    const btnKeyboardCapture = h.getEl("btn-keyboard-capture");

    // Initial read
    overlay.dispatch("pointermove", { clientX: 200, clientY: 100, buttons: 0 });
    h.flushRafs();
    assert.equal(videoEl.getBoundingClientRectCalls, 1);

    // Steady-state move stays cached
    overlay.dispatch("pointermove", { clientX: 250, clientY: 120, buttons: 0 });
    h.flushRafs();
    assert.equal(videoEl.getBoundingClientRectCalls, 1);

    // Opening debug panel shifts video vertically without resizing videoEl -> must invalidate cache
    videoEl.rect = { left: 0, top: 80, width: 1000, height: 500 };
    debugToggle.onclick?.();
    overlay.dispatch("pointermove", { clientX: 200, clientY: 180, buttons: 0 });
    h.flushRafs();
    assert.equal(videoEl.getBoundingClientRectCalls, 2, "toggling debug panel must invalidate cachedVideoRect");
    assert.deepEqual(readMovePackets(h.sentPackets).at(-1), [200, 100]);

    // Toggling keyboard capture updates capture hint / button label -> must invalidate cache
    videoEl.rect = { left: 0, top: 90, width: 1000, height: 500 };
    btnKeyboardCapture.dispatch("click");
    overlay.dispatch("pointermove", { clientX: 200, clientY: 190, buttons: 0 });
    h.flushRafs();
    assert.equal(videoEl.getBoundingClientRectCalls, 3, "capture UI text change must invalidate cachedVideoRect");
    assert.deepEqual(readMovePackets(h.sentPackets).at(-1), [200, 100]);

    // Without ResizeObserver, debug panel toggle still invalidates cache
    const noRo = createViewHarness({ withResizeObserver: false });
    await noRo.connectSession();
    const noRoVideo = noRo.getEl("video");
    const noRoOverlay = noRo.getEl("input-overlay");
    noRoOverlay.dispatch("pointermove", { clientX: 100, clientY: 50, buttons: 0 });
    noRo.flushRafs();
    assert.equal(noRoVideo.getBoundingClientRectCalls, 1);
    noRoVideo.rect = { left: 0, top: 40, width: 1000, height: 500 };
    noRo.getEl("debug-toggle").onclick?.();
    noRoOverlay.dispatch("pointermove", { clientX: 100, clientY: 90, buttons: 0 });
    noRo.flushRafs();
    assert.equal(noRoVideo.getBoundingClientRectCalls, 2);
    assert.deepEqual(readMovePackets(noRo.sentPackets).at(-1), [100, 50]);
  });

  it("handles cold-start provisioning phases beyond 15s, dedicated 20s handshake timeout, and AbortSignal on cancel", async () => {
    let statusPolls = 0;
    const h = createViewHarness({
      onFetch: async (url) => {
        if (url === "/api/stream.status") {
          statusPolls += 1;
          if (statusPolls <= 20) {
            return { ok: true, status: 200, json: async () => ({ state: "downloading" }) };
          }
          if (statusPolls <= 25) {
            return { ok: true, status: 200, json: async () => ({ state: "starting" }) };
          }
          return { ok: true, status: 200, json: async () => ({ state: "ready" }) };
        }
        return null;
      },
    });

    const btnConnect = h.getEl("btn-connect");
    const overlayMsg = h.getEl("overlay-message");
    const statusText = h.getEl("status-text");

    const flushMicrotasks = async () => {
      for (let i = 0; i < 8; i++) await Promise.resolve();
    };

    btnConnect.dispatch("click");
    await flushMicrotasks();
    assert.equal(overlayMsg.textContent, "Downloading streaming service...");
    assert.equal(statusText.textContent, "Downloading streaming service...");

    // Advance 20 seconds (> old 15s timeout) while still downloading
    for (let i = 0; i < 20; i++) {
      h.advanceTime(1000);
      await flushMicrotasks();
    }
    assert.equal(btnConnect.textContent, "Cancel", "must not time out at 20s during downloading");
    assert.equal(overlayMsg.textContent, "Starting streaming service...");

    // Finish starting phase -> transitions to Establishing video connection... and calls stream.start
    for (let i = 0; i < 6; i++) {
      h.advanceTime(1000);
      await flushMicrotasks();
    }
    assert.ok(h.apiCalls.some((c) => c.url === "/api/stream.start"), "must proceed to stream.start once ready");

    // Warm start with hanging stream.start times out at 20s handshake budget (not 75s)
    const signals: AbortSignal[] = [];
    const warm = createViewHarness({
      onFetch: async (url, _body, init) => {
        if (url === "/api/stream.status") {
          return { ok: true, status: 200, json: async () => ({ state: "ready" }) };
        }
        if (url === "/api/stream.start") {
          if (init?.signal) signals.push(init.signal);
          return new Promise(() => {}); // hang forever
        }
        return null;
      },
    });
    warm.getEl("btn-connect").dispatch("click");
    await flushMicrotasks();
    assert.equal(signals.length, 1);
    assert.equal(signals[0].aborted, false);
    warm.advanceTime(20000);
    await flushMicrotasks();
    assert.equal(signals[0].aborted, true, "handshake timeout must abort in-flight stream.start");
    assert.equal(warm.getEl("video-overlay").classList.contains("error"), true);

    // Clicking Cancel during setup aborts active fetch immediately
    const cancelSignals: AbortSignal[] = [];
    const cancelHarness = createViewHarness({
      onFetch: async (url, _body, init) => {
        if (url === "/api/stream.status") {
          if (init?.signal) cancelSignals.push(init.signal);
          return new Promise(() => {});
        }
        return null;
      },
    });
    cancelHarness.getEl("btn-connect").dispatch("click");
    await flushMicrotasks();
    assert.equal(cancelSignals.length, 1);
    assert.equal(cancelSignals[0].aborted, false);
    cancelHarness.getEl("btn-connect").dispatch("click"); // Cancel
    assert.equal(cancelSignals[0].aborted, true, "Cancel must abort in-flight fetch");
    assert.equal(cancelHarness.getEl("overlay-message").textContent, "Connection cancelled");
  });

  it("handles touch scroll, clean taps without keyboard capture, long-press drag, multi-touch safety, and touch capture hints", async () => {
    const h = createViewHarness({ coarsePointer: true, innerWidth: 390 });
    await h.connectSession();

    const overlay = h.getEl("input-overlay");
    const captureHint = h.getEl("capture-hint");
    const btnKeyboardCapture = h.getEl("btn-keyboard-capture");

    assert.equal(captureHint.textContent.includes("Shift+Escape"), false, "touch viewport must not mention Shift+Escape");

    // 1. Single-finger drag past threshold emits sendScroll (natural direction) and no button down
    overlay.dispatch("pointerdown", { pointerType: "touch", pointerId: 10, clientX: 200, clientY: 300, button: 0, preventDefault() {} });
    overlay.dispatch("pointermove", { pointerType: "touch", pointerId: 10, clientX: 200, clientY: 260, buttons: 1 });
    overlay.dispatch("pointermove", { pointerType: "touch", pointerId: 10, clientX: 200, clientY: 249.4, buttons: 1 });
    overlay.dispatch("pointermove", { pointerType: "touch", pointerId: 10, clientX: 200, clientY: 248.4, buttons: 1 });
    overlay.dispatch("pointerup", { pointerType: "touch", pointerId: 10, clientX: 200, clientY: 248.4, button: 0, buttons: 0, preventDefault() {} });

    const scrollPackets = h.sentPackets
      .filter((p) => p.opcode === 0x02)
      .map((p) => [p.view.getInt16(3), p.view.getInt16(5)]);
    assert.deepEqual(scrollPackets, [[0, 40], [0, 10], [0, 1]]);
    assert.equal(h.sentPackets.some((p) => p.opcode === 0x05), false, "touch scroll must not emit sendButtonDown");
    assert.equal(btnKeyboardCapture.getAttribute("aria-pressed"), "false", "touch must not capture keyboard");

    // 2. Short single-finger tap emits move + buttonDown(0) + buttonUp(0) and keeps keyboard uncaptured
    h.sentPackets.length = 0;
    overlay.dispatch("pointerdown", { pointerType: "touch", pointerId: 11, clientX: 150, clientY: 120, button: 0, preventDefault() {} });
    overlay.dispatch("pointermove", { pointerType: "touch", pointerId: 11, clientX: 153, clientY: 122, buttons: 1 });
    overlay.dispatch("pointerup", { pointerType: "touch", pointerId: 11, clientX: 153, clientY: 122, button: 0, buttons: 0, preventDefault() {} });
    assert.deepEqual(h.sentPackets.map((p) => p.opcode), [0x01, 0x05, 0x06]);
    assert.equal(btnKeyboardCapture.getAttribute("aria-pressed"), "false", "touch tap must leave keyboardCaptured false");

    // 3. Long-press initiates drag (button 0 down, move, button 0 up on lift)
    h.sentPackets.length = 0;
    overlay.dispatch("pointerdown", { pointerType: "touch", pointerId: 12, clientX: 100, clientY: 100, button: 0, preventDefault() {} });
    h.advanceTime(450);
    assert.deepEqual(h.sentPackets.map((p) => p.opcode), [0x01, 0x05]);
    overlay.dispatch("pointermove", { pointerType: "touch", pointerId: 12, clientX: 180, clientY: 140, buttons: 1 });
    h.flushRafs();
    overlay.dispatch("pointerup", { pointerType: "touch", pointerId: 12, clientX: 180, clientY: 140, button: 0, buttons: 0, preventDefault() {} });
    assert.deepEqual(h.sentPackets.map((p) => p.opcode), [0x01, 0x05, 0x01, 0x06]);

    // 4. Multi-touch cancels pending gesture without duplicate buttonDown or stray tap
    h.sentPackets.length = 0;
    overlay.dispatch("pointerdown", { pointerType: "touch", pointerId: 20, clientX: 100, clientY: 100, button: 0, preventDefault() {} });
    overlay.dispatch("pointerdown", { pointerType: "touch", pointerId: 21, clientX: 200, clientY: 200, button: 0, preventDefault() {} });
    overlay.dispatch("pointerup", { pointerType: "touch", pointerId: 20, clientX: 100, clientY: 100, button: 0, buttons: 0, preventDefault() {} });
    overlay.dispatch("pointerup", { pointerType: "touch", pointerId: 21, clientX: 200, clientY: 200, button: 0, buttons: 0, preventDefault() {} });
    assert.equal(h.sentPackets.length, 0, "multi-touch must cancel pending single-finger gesture cleanly");

    // 5. Explicit toolbar keyboard capture shows touch-friendly release hint
    btnKeyboardCapture.dispatch("click");
    assert.equal(btnKeyboardCapture.getAttribute("aria-pressed"), "true");
    assert.match(captureHint.textContent, /Release Keyboard/i);
    assert.equal(captureHint.textContent.includes("Shift+Escape"), false);
  });

  it("validates blank/multi-word URLs, guards concurrent tab actions, surfaces new-tab switch errors, shows ICE reconnect banner, and enforces 15s invoke timeout", async () => {
    let failNewTabSwitch = true;
    let stallReload = false;
    let domainBlockedOpen = false;
    const h = createViewHarness({
      onFetch: async (url, _body, init) => {
        if (url === "/api/open" && domainBlockedOpen) {
          return {
            ok: false,
            status: 403,
            text: async () => JSON.stringify({ error: "Domain blocked by policy", code: "domain_blocked" }),
          };
        }
        if (url === "/api/tab_new") {
          return { ok: true, status: 200, json: async () => ({ tab: "t2" }) };
        }
        if (url === "/api/stream.switch" && failNewTabSwitch) {
          return {
            ok: false,
            status: 500,
            text: async () => JSON.stringify({ error: "switch exploded", code: "internal" }),
          };
        }
        if (url === "/api/reload" && stallReload) {
          return new Promise((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => {
              const err = new Error("Aborted");
              err.name = "AbortError";
              reject(err);
            });
          });
        }
        return null;
      },
    });

    await h.connectSession();
    h.apiCalls.length = 0;

    // 1. Whitespace-only and multi-word non-URL inputs must NOT call /api/open
    const urlInput = h.getEl("url-input");
    urlInput.value = "   ";
    await h.getEl("btn-go").onclick?.();
    assert.equal(h.apiCalls.some((c) => c.url === "/api/open"), false, "blank URL must not invoke open");
    assert.match(h.getEl("status-text").textContent, /Enter a URL to navigate/i);

    urlInput.value = "hello world search query";
    await h.getEl("btn-go").onclick?.();
    assert.equal(h.apiCalls.some((c) => c.url === "/api/open"), false, "multi-word query must not invoke open");
    assert.match(h.getEl("status-text").textContent, /Enter a valid URL/i);

    // 2. domain_blocked error code overrides generic navigate message (even on HTTP 403)
    domainBlockedOpen = true;
    urlInput.value = "blocked.example.com";
    await h.getEl("btn-go").onclick?.();
    assert.match(h.getEl("status-text").textContent, /blocked by the daemon domain allowlist/i);
    domainBlockedOpen = false;

    // 3. newTabBtn.onclick surfaces stream.switch failure instead of swallowing it and resyncs tabs
    h.apiCalls.length = 0;
    await h.getEl("new-tab-btn").onclick?.();
    assert.equal(h.apiCalls.some((c) => c.url === "/api/tab_list"), true, "newTabBtn must resync via fetchTabs");
    assert.match(h.getEl("status-text").textContent, /switch|tab/i);
    failNewTabSwitch = false;

    // 4. ICE disconnected shows #reconnect-banner and clears it on recovery
    const reconnectBanner = h.getEl("reconnect-banner");
    assert.equal(reconnectBanner.hidden, true);
    const pc = h.getPc();
    pc.iceConnectionState = "disconnected";
    pc.oniceconnectionstatechange?.();
    assert.equal(reconnectBanner.hidden, false, "ICE disconnected must show #reconnect-banner");
    pc.iceConnectionState = "connected";
    pc.oniceconnectionstatechange?.();
    assert.equal(reconnectBanner.hidden, true, "ICE recovery must hide #reconnect-banner");

    // 5. Stalled navigation RPC aborts after default 15s invoke() timeout
    stallReload = true;
    const reloadPromise = h.getEl("btn-reload").onclick?.();
    h.advanceTime(15000);
    await reloadPromise;
    assert.match(h.getEl("status-text").textContent, /timed out/i);
  });
});
