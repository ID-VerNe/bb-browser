/**
 * Refs behind shadow / frame boundaries, producer side, in a real browser
 * (upstream #181, #172).
 *
 * The chain a ref carries is built by `buildDomTree.js` inside the page:
 * `getRootNode()` is the only reliable answer to "which tree is this node in",
 * and it is not available to the daemon, which only sees the flat node map.
 * Nothing in the unit suite runs that script — it is injected as page source —
 * so a real page is the only honest place to check it:
 *
 *  - indexing: two same-tag children directly under one shadow root must come
 *    out as `tag[1]` / `tag[2]`. With no index both collapse onto the first and
 *    the second ref clicks the first element with no error.
 *  - tree membership: a light-DOM child of a host that owns a shadow root lives
 *    in the host's own tree. Walking parentNode instead of getRootNode() counts
 *    a boundary that was never crossed, so the leaf path is looked up in the
 *    wrong root — the same-shaped decoy there gets clicked, silently.
 *  - frames: an iframe is a separate document and its content coordinates are
 *    relative to that document's viewport. Both the chain and the click point
 *    have to be translated, so both are asserted here.
 *
 * Fixtures are served over HTTP rather than `file://` on purpose: same-origin
 * and cross-origin iframes are the point, and `file://` pages all share one
 * opaque origin unless Chrome is started with a special flag.
 *
 * Chrome is launched from the machine. Launch outcomes are split three ways
 * (#68) so an environment that cannot start the browser does not masquerade as
 * a traversal regression:
 *
 *  - no binary on this machine            -> the whole describe skips.
 *  - binary present but it exits early,
 *    never opens a CDP port, or spawns
 *    with an error                        -> environment-unavailable: a
 *                                             `::warning::` with the Chrome
 *                                             stdout/stderr tail is logged and
 *                                             every test skips; the suite does
 *                                             not fail.
 *  - browser up, an assertion fails       -> the test fails red as before.
 *
 * The launch gets one retry with `--disable-dev-shm-usage`; each attempt waits
 * up to 30s for `DevToolsActivePort`, so the total budget stays bounded.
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
import { dispatchRequest } from "../command-dispatch.js";
import {
  FIXTURE_SCRIPT_READY,
  browserConnectTimeoutMs,
  stageWaitOptions,
  waitForReady,
} from "./helpers/browser-ready.js";

/**
 * `top` holds a shadow tree, a same-origin frame, a frame with a shadow root
 * inside it, and a cross-origin frame. Every interactive element records its
 * hit on `top.__hits`, so a click that lands in a frame is observed the same
 * way as one that lands in the top document.
 */
const PAGES: Record<string, string> = {
  "/top": `<!doctype html>
<html><body>
<button id="light" type="button">light-button</button>
<outer-shell></outer-shell>
<iframe id="same-origin" src="/frame" width="400" height="120"></iframe>
<iframe id="with-shadow" src="/frame-shadow" width="400" height="120"></iframe>
<iframe id="cross-origin" src="http://localhost:__PORT__/frame" width="400" height="120"></iframe>
<frame-in-shadow></frame-in-shadow>
<script>
  window.__hits = [];
  const mark = (id) => top.__hits.push(id);

  customElements.define('inner-x', class extends HTMLElement {
    constructor() {
      super();
      const root = this.attachShadow({ mode: 'open' });
      // The decoy: a same-shaped subtree *inside* the host's own shadow root,
      // which is where a wrongly built chain ends up looking for projected
      // content. If the chain is mis-derived, this button is what gets hit.
      root.innerHTML = '<div class="wrap"><button id="victim" type="button">victim</button></div>'
        + '<slot></slot>';
      root.querySelector('#victim').addEventListener('click', () => mark('victim'));
    }
  });

  customElements.define('outer-shell', class extends HTMLElement {
    constructor() {
      super();
      const root = this.attachShadow({ mode: 'open' });
      // alpha and beta are direct children of the shadow root on purpose: their
      // parent is the DocumentFragment, which is exactly the case where
      // parentElement is null and no index used to be emitted.
      // #target is light DOM of inner-x but projected into its shadow root via
      // <slot>. Its tree is outer-shell's shadow root, not inner-x's.
      root.innerHTML = '<section><inner-x><button id="target" type="button">real-target</button></inner-x></section>'
        + '<button id="alpha" type="button">alpha</button><button id="beta" type="button">beta</button>';
      root.querySelector('#target').addEventListener('click', () => mark('target'));
      root.querySelector('#alpha').addEventListener('click', () => mark('alpha'));
      root.querySelector('#beta').addEventListener('click', () => mark('beta'));
    }
  });

  // A frame inside a shadow root. Its ref's chain is shadow -> frame -> element,
  // so the frame's path is relative to the shadow root, not to the document.
  // The top document also holds three same-tag iframes above it: a resolver that
  // looks the frame up from the document finds the first of those and clicks
  // there instead.
  customElements.define('frame-in-shadow', class extends HTMLElement {
    constructor() {
      super();
      const root = this.attachShadow({ mode: 'open' });
      // Border wider than half the button's height, so dropping the frame's
      // clientLeft/clientTop moves the press *past* the button instead of a few
      // pixels inside it: the guard is border > height/2, and 20 > 20/2 leaves
      // 10px of slack rather than 2. Any change to these numbers must keep that
      // inequality, or the clientLeft mutation stops being caught.
      root.innerHTML = '<iframe src="/frame-nested" style="width:300px;height:140px;border:20px solid #ddd"></iframe>';
    }
  });

  document.getElementById('light').addEventListener('click', () => mark('light'));
</script>
</body></html>`,

  "/frame": `<!doctype html>
<html><body>
<button id="framed" type="button">framed-button</button>
<iframe id="nested" src="/frame-deep" width="300" height="80"></iframe>
<script>
  window.__hits = [];
  document.getElementById('framed').addEventListener('click', () => top.__hits.push('framed'));
</script>
</body></html>`,

  "/frame-deep": `<!doctype html>
<html><body>
<button id="deep" type="button">deep-framed-button</button>
<script>
  document.getElementById('deep').addEventListener('click', () => top.__hits.push('deep'));
</script>
</body></html>`,

  "/frame-nested": `<!doctype html>
<html><body style="margin:0">
<button id="nested" type="button" style="margin:6px;height:20px;width:200px">nested-frame-button</button>
<script>
  document.getElementById('nested').addEventListener('click', () => top.__hits.push('nested-frame-button'));
</script>
</body></html>`,

  "/frame-shadow": `<!doctype html>
<html><body>
<frame-shell></frame-shell>
<script>
  customElements.define('frame-shell', class extends HTMLElement {
    constructor() {
      super();
      const root = this.attachShadow({ mode: 'open' });
      root.innerHTML = '<button id="in-frame-shadow" type="button">shadow-in-frame</button>';
      root.querySelector('#in-frame-shadow').addEventListener('click', () => top.__hits.push('shadow-in-frame'));
    }
  });
</script>
</body></html>`,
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
        : ["/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/chromium", "/usr/bin/chromium-browser"];

  return candidates.find((candidate) => candidate && existsSync(candidate)) ?? null;
}

/** Per-attempt wait for Chrome to write DevToolsActivePort; relaxed from 15s. */
const PORT_TIMEOUT_MS = 30_000;
/** First attempt bare, second attempt adds --disable-dev-shm-usage. */
const MAX_LAUNCH_ATTEMPTS = 2;
/** Lines of Chrome stdout/stderr kept for the warning / skip message. */
const LOG_TAIL_LINES = 20;

/** Wait for Chrome to write DevToolsActivePort, then return the port. */
async function waitForPort(profileDir: string, child: ChildProcess, timeoutMs = PORT_TIMEOUT_MS): Promise<number | null> {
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

/** Tail of the Chrome log: last non-empty lines, for diagnostics on skip/warn. */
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
    ...extraArgs,
    "about:blank",
  ];
}

/** Kill the whole tree either way: /T on Windows, the process group on POSIX. */
async function killChrome(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.pid == null) return;
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"]);
  } else {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      child.kill("SIGKILL"); // no group: fall back to the launcher
    }
  }
  await new Promise((resolve) => setTimeout(resolve, 200));
}

type LaunchResult =
  | { ok: true; port: number; child: ChildProcess; profileDir: string }
  | { ok: false; reason: string; logTail: string };

/**
 * Launch the binary and wait for a CDP port, retrying once with
 * `--disable-dev-shm-usage`. Every attempt writes Chrome stdout/stderr to its
 * own `chrome.log`; a failure is reported with the reason and log tail rather
 * than thrown, so the caller can classify it as environment-unavailable.
 */
async function probeChrome(chromePath: string): Promise<LaunchResult> {
  let lastReason = "unknown launch failure";
  let lastLog = "(no log captured)";

  for (let attempt = 1; attempt <= MAX_LAUNCH_ATTEMPTS; attempt += 1) {
    const profileDir = mkdtempSync(path.join(os.tmpdir(), "bb-root-chain-"));
    const logFile = path.join(profileDir, "chrome.log");

    let fd = -1;
    try {
      fd = openSync(logFile, "a");
    } catch {
      fd = -1;
    }

    const extraArgs = attempt === 1 ? [] : ["--disable-dev-shm-usage"];
    const child = spawn(chromePath, chromeArgs(profileDir, extraArgs), {
      // Own process group on POSIX: SIGKILL to the launcher leaves Chrome's
      // renderer and zygote processes running, and they keep writing into the
      // profile directory after the suite is done.
      stdio: fd >= 0 ? ["ignore", fd, fd] : "ignore",
      detached: process.platform !== "win32",
    });
    if (fd >= 0) closeSync(fd); // the child keeps its own dup; parent copy can close

    let spawnError: string | null = null;
    child.on("error", (err) => {
      spawnError = err.message;
    });

    const port = await waitForPort(profileDir, child);
    if (port !== null) {
      return { ok: true, port, child, profileDir };
    }

    const exitCode = child.exitCode;
    lastReason =
      spawnError ??
      (exitCode !== null
        ? `process exited with code ${exitCode} before opening a CDP port`
        : `timed out after ${PORT_TIMEOUT_MS}ms waiting for DevToolsActivePort`);
    lastLog = readLogTail(logFile);

    await killChrome(child);
    await removeDir(profileDir);
  }

  return { ok: false, reason: lastReason, logTail: lastLog };
}

/**
 * An existing executable that is definitely not Chrome, used by the
 * self-check to exercise the environment-unavailable branch. It runs and exits
 * at once and never writes DevToolsActivePort — same shape as `/bin/false` on
 * POSIX, where `/usr/bin/false` is the fallback.
 */
function bogusChromePath(): string | null {
  if (process.platform === "win32") {
    const candidate = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "hostname.exe");
    return existsSync(candidate) ? candidate : null;
  }
  return ["/bin/false", "/usr/bin/false"].find((candidate) => existsSync(candidate)) ?? null;
}

/**
 * Readiness probe for `snapPage`.
 *
 * A frame only contributes refs once its document has parsed, and frames nest:
 * the fixture's outermost page holds `/frame`, which holds `/frame-deep`. Both
 * have to be complete before a snap can see everything, otherwise the innermost
 * button is simply missing from the snapshot and the failure looks like a
 * traversal bug rather than a race. Cross-origin frames are skipped by the
 * `contentDocument` access throwing — they never contribute refs anyway.
 */
/**
 * Remove a temp directory, tolerating a Chrome that is still dying.
 *
 * `rmSync` loses the race with a process that keeps writing into its profile
 * (ENOTEMPTY, EBUSY), and the retries `maxRetries` offers are bounded. The
 * directory is ours and disposable: after a handful of attempts, leave it to
 * the OS. Cleanup is not a test result, and failing the suite over it hides the
 * real ones.
 */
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

const READY_PROBE = `(() => {
  const allFramesComplete = (container) => {
    for (const frame of container.querySelectorAll('iframe')) {
      let inner = null;
      try {
        inner = frame.contentDocument;
      } catch {
        continue; // cross-origin: not readable, and not ours to wait for
      }
      if (!inner) continue;
      if (inner.readyState !== 'complete') return false;
      if (!allFramesComplete(inner)) return false;
    }
    // Frames inside shadow roots are invisible to document.querySelectorAll, so
    // the walk has to go through the roots too.
    for (const host of container.querySelectorAll('*')) {
      if (host.shadowRoot && !allFramesComplete(host.shadowRoot)) return false;
    }
    return true;
  };
  if (!Array.isArray(window.__hits)) return 'pending';
  if (document.readyState !== 'complete') return 'pending';
  return allFramesComplete(document) ? 'ready' : 'pending';
})()`;

const chromePath = findChrome();

describe("root chains in a real browser", { skip: chromePath ? false : "no Chrome on this machine" }, () => {
  const tempDirs: string[] = [];
  let child: ChildProcess | null = null;
  let cdp: CdpConnection | null = null;
  let server: Server | null = null;
  let origin = "";
  /** Set when the browser cannot be launched here: tests skip, the suite does not fail. */
  let unavailableReason = "";

  before(async () => {
    if (!chromePath) return;

    // Serve the fixtures so iframes can be same-origin (and, via localhost vs
    // 127.0.0.1, deliberately cross-origin).
    server = createServer((req, res) => {
      const url = (req.url ?? "").split("?")[0];
      const body = PAGES[url];
      if (!body) {
        res.writeHead(404).end("not found");
        return;
      }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(body);
    });
    await new Promise<void>((resolve) => server!.listen(0, "0.0.0.0", () => resolve()));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    origin = `http://127.0.0.1:${port}`;
    for (const key of Object.keys(PAGES)) PAGES[key] = PAGES[key].replace(/__PORT__/g, String(port));

    const launch = await probeChrome(chromePath);
    if (!launch.ok) {
      // Environment problem, not a traversal regression: warn on CI and skip
      // the suite's tests instead of failing over a browser that cannot come up.
      unavailableReason = `Chrome could not start after ${MAX_LAUNCH_ATTEMPTS} attempt(s): ${launch.reason}`;
      console.log(
        `::warning::root-chain browser suite: ${unavailableReason}\n` +
          `Chrome stdout/stderr tail:\n${launch.logTail}`,
      );
      return;
    }

    child = launch.child;
    tempDirs.push(launch.profileDir);
    cdp = new CdpConnection("127.0.0.1", launch.port, new TabStateManager(), undefined, {
      connectAttemptTimeoutMs: browserConnectTimeoutMs(),
    });
    await cdp.connect();
  });

  after(async () => {
    cdp?.disconnect();
    if (child && child.exitCode === null) {
      await killChrome(child);
    }
    if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
    for (const dir of tempDirs) await removeDir(dir);
  });

  function skipIfUnavailable(t: TestContext): boolean {
    if (unavailableReason) {
      t.skip(unavailableReason);
      return true;
    }
    return false;
  }

  /** Open a page in a fresh tab and snapshot it. */
  async function snapPage(route = "/top"): Promise<{
    tab: string;
    refs: Record<string, { rootChain?: Array<{ kind?: string; path: string }>; xpath?: string; name?: string }>;
  }> {
    assert.ok(cdp, "no CDP connection");
    // Flow narrowing does not reach into the async probe below, so hold the
    // connection in a const that is already non-null here.
    const conn = cdp;

    const opened = await dispatchRequest(conn, { method: "open", url: `${origin}${route}` } as never, {
      source: "cli",
    });
    assert.equal(opened.error, undefined, `open failed: ${opened.error?.message ?? ""}`);
    const tab = (opened.result as { tab: string }).tab;

    // Custom elements upgrade after the load event, so wait for the fixture's
    // script to have run before snapshotting: an early snap sees an empty body.
    // The poll is stage-aware and configurable (#96): on a CI cold start this
    // deadline used to fail with "fixture script never ran", which read the
    // same as a traversal regression.
    await waitForReady({
      ...stageWaitOptions(FIXTURE_SCRIPT_READY),
      probe: async () => {
        const probe = await dispatchRequest(conn, {
          method: "eval",
          tab,
          script: READY_PROBE,
        } as never, { source: "cli" });
        const value = (probe.result as { result?: unknown } | undefined)?.result;
        return value === "ready"
          ? { ok: true as const, value }
          : { ok: false as const, detail: `ready probe returned ${JSON.stringify(value ?? null)}` };
      },
    });

    const snapshot = await dispatchRequest(cdp, { method: "snap", tab, interactive: true } as never, {
      source: "cli",
    });
    assert.equal(snapshot.error, undefined, `snap failed: ${snapshot.error?.message ?? ""}`);
    const refs = (snapshot.result?.snapshotData?.refs ?? {}) as Record<
      string,
      { rootChain?: Array<{ kind?: string; path: string }>; xpath?: string; name?: string }
    >;
    return { tab, refs };
  }

  async function hits(tab: string): Promise<string[]> {
    assert.ok(cdp, "no CDP connection");
    const evaluated = await dispatchRequest(cdp, { method: "eval", tab, script: "JSON.stringify(top.__hits)" } as never, {
      source: "cli",
    });
    assert.equal(evaluated.error, undefined, `eval failed: ${evaluated.error?.message ?? ""}`);
    return JSON.parse((evaluated.result as { result: string }).result);
  }

  function refNamed(refs: Record<string, { name?: string }>, name: string): string {
    const entry = Object.entries(refs).find(([, info]) => info.name === name);
    assert.ok(entry, `no ref named ${name} in ${JSON.stringify(Object.entries(refs).map(([id, i]) => [id, i.name]))}`);
    return entry[0];
  }

  async function clickNamed(tab: string, refs: Record<string, { name?: string }>, name: string): Promise<void> {
    const clicked = await dispatchRequest(cdp!, { method: "click", tab, ref: refNamed(refs, name) } as never, {
      source: "cli",
    });
    assert.equal(clicked.error, undefined, `click failed: ${clicked.error?.message ?? ""}`);
  }

  it("gives same-tag children of one shadow root distinct indices, and clicks the right one", async (t) => {
    if (skipIfUnavailable(t)) return;
    const { tab, refs } = await snapPage();

    const alpha = refs[refNamed(refs, "alpha")];
    const beta = refs[refNamed(refs, "beta")];

    // Both are <button> under the same shadow root: without the index the chain
    // would be identical for both and resolve to whichever came first.
    assert.ok(alpha.rootChain && beta.rootChain, "both refs must carry a chain");
    assert.notDeepEqual(alpha.rootChain, beta.rootChain);
    assert.match(alpha.rootChain.at(-1)!.path, /button(\[1\])?$/);
    assert.match(beta.rootChain.at(-1)!.path, /button\[2\]$/);

    await clickNamed(tab, refs, "beta");
    assert.deepEqual(await hits(tab), ["beta"]);
  });

  it("keeps projected content in its own tree instead of the host's shadow root", async (t) => {
    if (skipIfUnavailable(t)) return;
    const { tab, refs } = await snapPage();

    const target = refs[refNamed(refs, "real-target")];
    assert.ok(target.rootChain, "projected content under a shadow host still needs a chain");

    // outer-shell is the only boundary crossed: #target lives in outer-shell's
    // shadow root, not in inner-x's. Two segments, and the first one is the
    // host's document path.
    assert.equal(target.rootChain.length, 2, `chain was ${JSON.stringify(target.rootChain)}`);
    assert.equal(target.rootChain[0].kind, "shadow");
    assert.match(target.rootChain[0].path, /outer-shell/);
    assert.match(target.rootChain[1].path, /button/);
    assert.equal(target.rootChain[1].kind, undefined);

    await clickNamed(tab, refs, "real-target");
    assert.deepEqual(await hits(tab), ["target"]);
  });

  it("crosses a same-origin frame and clicks in that frame's coordinates", async (t) => {
    if (skipIfUnavailable(t)) return;
    const { tab, refs } = await snapPage();

    const framed = refs[refNamed(refs, "framed-button")];
    assert.ok(framed.rootChain, "a framed ref must carry a chain");
    assert.deepEqual(
      framed.rootChain.map((step) => step.kind),
      ["frame", undefined],
      `chain was ${JSON.stringify(framed.rootChain)}`,
    );
    assert.match(framed.rootChain[0].path, /iframe/);

    await clickNamed(tab, refs, "framed-button");
    assert.deepEqual(await hits(tab), ["framed"]);
  });

  it("crosses nested frames", async (t) => {
    if (skipIfUnavailable(t)) return;
    const { tab, refs } = await snapPage();

    const deep = refs[refNamed(refs, "deep-framed-button")];
    assert.deepEqual(
      deep.rootChain?.map((step) => step.kind),
      ["frame", "frame", undefined],
      `chain was ${JSON.stringify(deep.rootChain)}`,
    );

    await clickNamed(tab, refs, "deep-framed-button");
    assert.deepEqual(await hits(tab), ["deep"]);
  });

  it("runs eval in the frame selected by `frame` and back in the top document after `frame main`", async (t) => {
    if (skipIfUnavailable(t)) return;
    const { tab } = await snapPage();
    const conn = cdp!;

    const switched = await dispatchRequest(
      conn,
      { method: "frame", tab, selector: "#same-origin" } as never,
      { source: "cli" },
    );
    assert.equal(switched.error, undefined, `frame failed: ${switched.error?.message ?? ""}`);

    const inFrame = await dispatchRequest(
      conn,
      { method: "eval", tab, script: "location.pathname + ':' + !!document.getElementById('framed')" } as never,
      { source: "cli" },
    );
    assert.equal(inFrame.error, undefined, `eval in frame failed: ${inFrame.error?.message ?? ""}`);
    assert.equal((inFrame.result as { result: string }).result, "/frame:true");

    const main = await dispatchRequest(conn, { method: "frame_main", tab } as never, { source: "cli" });
    assert.equal(main.error, undefined, `frame main failed: ${main.error?.message ?? ""}`);

    const inTop = await dispatchRequest(
      conn,
      { method: "eval", tab, script: "location.pathname + ':' + !!document.getElementById('light')" } as never,
      { source: "cli" },
    );
    assert.equal(inTop.error, undefined, `eval in top failed: ${inTop.error?.message ?? ""}`);
    assert.equal((inTop.result as { result: string }).result, "/top:true");
  });

  it("crosses a frame into a shadow root inside it", async (t) => {
    if (skipIfUnavailable(t)) return;
    const { tab, refs } = await snapPage();

    const inside = refs[refNamed(refs, "shadow-in-frame")];
    assert.deepEqual(
      inside.rootChain?.map((step) => step.kind),
      ["frame", "shadow", undefined],
      `chain was ${JSON.stringify(inside.rootChain)}`,
    );

    await clickNamed(tab, refs, "shadow-in-frame");
    assert.deepEqual(await hits(tab), ["shadow-in-frame"]);
  });

  it("clicks into a frame that lives inside a shadow root", async (t) => {
    if (skipIfUnavailable(t)) return;
    // The hard shape: shadow -> frame -> element. The frame's path is relative to
    // the shadow root, so anything that re-resolves it from the document finds
    // one of the three same-tag frames above it and clicks in there instead.
    // The frame also has a 12px border and the button a margin, so dropping the
    // frame's clientLeft/clientTop moves the press off the button rather than a
    // few pixels inside it.
    const { tab, refs } = await snapPage();

    const ref = refs[refNamed(refs, "nested-frame-button")];
    assert.ok(ref.rootChain, "a ref behind a frame and a shadow root needs a chain");
    assert.deepEqual(
      ref.rootChain!.map((step) => step.kind ?? ""),
      ["shadow", "frame", ""],
      `chain was ${JSON.stringify(ref.rootChain)}`,
    );

    await clickNamed(tab, refs, "nested-frame-button");
    const hitsSoFar = await hits(tab);
    assert.deepEqual(hitsSoFar, ["nested-frame-button"], `clicked the wrong frame: ${JSON.stringify(hitsSoFar)}`);
  });

  it("leaves out cross-origin frame content instead of mis-resolving it", async (t) => {
    if (skipIfUnavailable(t)) return;
    const { refs } = await snapPage();

    // The cross-origin frame serves the same document as the same-origin one,
    // so its button would be indistinguishable by name. buildDomTree cannot
    // read its contentDocument, which is the point: nothing is emitted for it,
    // rather than an xpath that would resolve in this document.
    const framed = Object.entries(refs).filter(([, info]) => info.name === "framed-button");
    assert.equal(framed.length, 1, "only the same-origin frame's button may appear");
  });

  it("still resolves a top-level element through the plain xpath", async (t) => {
    if (skipIfUnavailable(t)) return;
    const { tab, refs } = await snapPage();

    assert.equal(refs[refNamed(refs, "light-button")].rootChain, undefined);

    await clickNamed(tab, refs, "light-button");
    assert.deepEqual(await hits(tab), ["light"]);
  });
});

/**
 * Self-check (#68): proves the environment-unavailable branch really skips
 * instead of failing. Feeds the probe an existing executable that is not
 * Chrome and never opens a CDP port; the probe must report unavailable with a
 * reason and a captured log tail, not throw or return a port.
 */
describe("root-chain launch probe self-check", () => {
  it("treats a non-Chrome executable as environment-unavailable (skip, not fail)", async (t) => {
    const bogus = bogusChromePath();
    if (!bogus) {
      t.skip("no guaranteed-failing executable available on this platform");
      return;
    }

    const launch = await probeChrome(bogus);
    assert.equal(launch.ok, false, "a non-Chrome binary must not be reported as a launched browser");
    if (launch.ok) return; // unreachable; narrows the union for the assertions below
    assert.ok(launch.reason, "a failure reason must be recorded");
    assert.ok(launch.logTail.length > 0, "the Chrome stdout/stderr tail must be captured");
  });
});
