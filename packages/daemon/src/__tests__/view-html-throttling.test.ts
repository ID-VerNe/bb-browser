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

  focus() {}
  blur() {}
  querySelector() {
    return null;
  }
  querySelectorAll() {
    return [];
  }
  closest() {
    return null;
  }
  contains() {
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
  appendChild() {}
  insertBefore() {}
  remove() {}
}

interface HarnessOptions {
  withResizeObserver?: boolean;
  initialDebugEnabled?: boolean;
}

function createViewHarness(options: HarnessOptions = {}) {
  const { withResizeObserver = true, initialDebugEnabled = false } = options;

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
    String,
    Error,
    Promise,
    console: {
      debug: () => {},
      log: () => {},
      warn: () => {},
      error: () => {},
    },
    RTCPeerConnection: MockRTCPeerConnection,
    RTCIceCandidate: MockRTCIceCandidate,
    MediaStream: class {},
    fetch: async (url: string) => {
      if (url === "/api/stream.start") {
        return {
          ok: true,
          json: async () => ({ offer_sdp: "v=0\r\n", candidates: [] }),
        };
      }
      if (url === "/api/stream.answer") {
        answerSentResolve?.();
        return { ok: true, json: async () => ({}) };
      }
      if (url === "/api/stream.close") {
        return { ok: true, json: async () => ({}) };
      }
      return { ok: true, json: async () => ({ tabs: [] }) };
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

  function triggerResizeObserver() {
    for (const cb of resizeObserverCallbacks) cb();
  }

  return {
    getEl,
    windowObj,
    windowListeners,
    resizeObserverTargets,
    sentPackets,
    rafs,
    timers,
    getCopiedText: () => copiedText,
    connectSession,
    flushRafs,
    advanceTime,
    dispatchWindow,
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

    // Multiple frames of mousemove should only read getBoundingClientRect once while cached
    overlay.dispatch("mousemove", { clientX: 100, clientY: 50, buttons: 0 });
    h.flushRafs();
    overlay.dispatch("mousemove", { clientX: 200, clientY: 100, buttons: 0 });
    h.flushRafs();
    assert.equal(videoEl.getBoundingClientRectCalls, 1);

    // ResizeObserver invalidates cache
    videoEl.rect = { left: 100, top: 0, width: 1000, height: 500 };
    h.triggerResizeObserver();
    overlay.dispatch("mousemove", { clientX: 200, clientY: 100, buttons: 0 });
    h.flushRafs();
    assert.equal(videoEl.getBoundingClientRectCalls, 2);
    assert.deepEqual(readMovePackets(h.sentPackets).at(-1), [100, 100]);

    // window resize invalidates cache
    h.dispatchWindow("resize");
    overlay.dispatch("mousemove", { clientX: 300, clientY: 100, buttons: 0 });
    h.flushRafs();
    assert.equal(videoEl.getBoundingClientRectCalls, 3);

    // window scroll invalidates cache
    h.dispatchWindow("scroll");
    overlay.dispatch("mousemove", { clientX: 350, clientY: 100, buttons: 0 });
    h.flushRafs();
    assert.equal(videoEl.getBoundingClientRectCalls, 4);

    // videoEl resize event invalidates cache
    videoEl.dispatch("resize");
    overlay.dispatch("mousemove", { clientX: 400, clientY: 100, buttons: 0 });
    h.flushRafs();
    assert.equal(videoEl.getBoundingClientRectCalls, 5);
  });

  it("falls back cleanly when ResizeObserver is unavailable and guards zero-sized rects against NaN", async () => {
    const h = createViewHarness({ withResizeObserver: false });
    await h.connectSession();

    const videoEl = h.getEl("video");
    const overlay = h.getEl("input-overlay");

    videoEl.rect = { left: 0, top: 0, width: 0, height: 0 };
    overlay.dispatch("mousemove", { clientX: 250, clientY: 125, buttons: 0 });
    h.flushRafs();
    assert.deepEqual(readMovePackets(h.sentPackets), [[0, 0]]);

    // Window resize still invalidates cached rect when ResizeObserver is absent
    videoEl.rect = { left: 0, top: 0, width: 1000, height: 500 };
    h.dispatchWindow("resize");
    overlay.dispatch("mousemove", { clientX: 250, clientY: 125, buttons: 0 });
    h.flushRafs();
    assert.deepEqual(readMovePackets(h.sentPackets), [[0, 0], [250, 125]]);
  });

  it("coalesces multiple mousemove events within one frame into a single DataChannel packet with latest coords", async () => {
    const h = createViewHarness();
    await h.connectSession();

    const overlay = h.getEl("input-overlay");
    for (let i = 1; i <= 10; i++) {
      overlay.dispatch("mousemove", { clientX: i * 10, clientY: i * 5, buttons: 1 });
    }
    assert.equal(h.rafs.size, 1, "only one requestAnimationFrame should be scheduled");
    assert.equal(readMovePackets(h.sentPackets).length, 0, "no packet sent before animation frame");

    h.flushRafs();
    assert.deepEqual(readMovePackets(h.sentPackets), [[100, 50]]);
  });

  it("cancels pending mousemove on mousedown, flushes before mouseup, and cancels on disconnect cleanup", async () => {
    const h = createViewHarness();
    await h.connectSession();

    const overlay = h.getEl("input-overlay");

    // Queue a mousemove, then mousedown at new coordinates
    overlay.dispatch("mousemove", { clientX: 10, clientY: 10, buttons: 0 });
    assert.equal(h.rafs.size, 1);
    overlay.dispatch("mousedown", { clientX: 300, clientY: 200, button: 0, preventDefault() {} });
    assert.equal(h.rafs.size, 0, "mousedown must cancel pending mousemove rAF");
    h.flushRafs();
    assert.deepEqual(
      h.sentPackets.filter((p) => p.opcode === 0x01 || p.opcode === 0x05).map((p) => p.opcode),
      [0x01, 0x05],
    );
    assert.deepEqual(readMovePackets(h.sentPackets), [[300, 200]]);

    // Queue a drag mousemove, then mouseup before rAF fires -> must flush move before button up
    h.sentPackets.length = 0;
    overlay.dispatch("mousemove", { clientX: 600, clientY: 250, buttons: 1 });
    assert.equal(h.rafs.size, 1);
    overlay.dispatch("mouseup", { button: 0, preventDefault() {} });
    assert.equal(h.rafs.size, 0, "mouseup must cancel/flush pending mousemove rAF");
    assert.deepEqual(
      h.sentPackets.map((p) => p.opcode),
      [0x01, 0x06],
    );
    assert.deepEqual(readMovePackets(h.sentPackets), [[600, 250]]);

    // Queue a mousemove, then disconnect -> cleanup cancels pending rAF
    h.sentPackets.length = 0;
    overlay.dispatch("mousemove", { clientX: 700, clientY: 300, buttons: 0 });
    assert.equal(h.rafs.size, 1);
    h.getEl("btn-connect").dispatch("click");
    assert.equal(h.rafs.size, 0, "cleanup must cancel pending mousemove rAF");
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
});
