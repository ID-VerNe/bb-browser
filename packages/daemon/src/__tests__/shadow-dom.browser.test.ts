/**
 * Shadow DOM refs, producer side, in a real browser (upstream #181).
 *
 * The chain a ref carries is built by `buildDomTree.js` inside the page:
 * `getRootNode().host` is the only reliable answer to "which tree is this node
 * in", and it is not available to the daemon, which only sees the flat node
 * map. Nothing in the unit suite runs that script, and the two bugs this test
 * guards against were both producer-side, so a page is the only honest place to
 * check it:
 *
 *  - indexing: two same-tag children directly under one shadow root must come
 *    out as `tag[1]` / `tag[2]`. With no index both collapse onto the first and
 *    the second ref clicks the first element with no error.
 *  - tree membership: a light-DOM child of a host that owns a shadow root lives
 *    in the host's own tree. Walking parentNode instead of getRootNode() counts
 *    a boundary that was never crossed, so the leaf path is looked up in the
 *    wrong root — the same-shaped decoy there gets clicked, silently.
 *  - nested boundaries: a chain of three segments must resolve, and the resolver
 *    must stay anchored at each root's direct children. A root holding a
 *    look-alike one level deeper than the target is where a depth-agnostic
 *    lookup (`querySelector('section > div > button')`) silently picks the
 *    look-alike instead.
 *
 * Chrome is launched from the machine; when no browser is available the suite
 * skips instead of failing, so `pnpm test` stays green on machines without one.
 */

import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { CdpConnection } from "../cdp-connection.js";
import { TabStateManager } from "../tab-state.js";
import { dispatchRequest } from "../command-dispatch.js";

const FIXTURE = `<!doctype html>
<html><body>
<button id="light" type="button">light</button>
<outer-shell></outer-shell>
<deep-shell></deep-shell>
<script>
  window.__hits = [];
  const mark = (id) => window.__hits.push(id);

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
      // #target is light DOM of inner-x but projected into its shadow root via
      // <slot>. Its tree is outer-shell's shadow root, not inner-x's.
      // alpha and beta are direct children of the shadow root on purpose: their
      // parent is the DocumentFragment, which is exactly the case where
      // parentElement is null and no index used to be emitted.
      root.innerHTML = '<section><inner-x><button id="target" type="button">real-target</button></inner-x></section>'
        + '<button id="alpha" type="button">alpha</button><button id="beta" type="button">beta</button>';
      root.querySelector('#target').addEventListener('click', () => mark('target'));
      root.querySelector('#alpha').addEventListener('click', () => mark('alpha'));
      root.querySelector('#beta').addEventListener('click', () => mark('beta'));
    }
  });

  // Two shadow boundaries stacked: refs here need three chain segments, which is
  // where a per-root path stops being a single hop.
  customElements.define('inner-item', class extends HTMLElement {
    constructor() {
      super();
      const root = this.attachShadow({ mode: 'open' });
      // Same tail shape as the real target, one level deeper: a lookup that is
      // not anchored at the root's direct children takes this one first.
      // Only one direct-child SECTION (inside the FIXTURE string, so no
      // backticks here): the target's path then carries no sibling index, so a
      // depth-agnostic lookup has nothing but the tag to go on and takes the
      // decoy. Give the target an index and nth-of-type rescues the lookup —
      // that is alpha/beta's job, not this one's.
      root.innerHTML = '<x-wrap><div><section><div>'
        + '<button id="anch-victim" type="button">anch-victim</button>'
        + '</div></section></div></x-wrap>'
        + '<section><div><button id="anch-real" type="button">anch-real</button></div></section>';
      for (const id of ['anch-victim', 'anch-real']) {
        root.querySelector('#' + id).addEventListener('click', () => mark(id));
      }
    }
  });

  customElements.define('deep-shell', class extends HTMLElement {
    constructor() {
      super();
      const root = this.attachShadow({ mode: 'open' });
      root.innerHTML = '<inner-item></inner-item>';
    }
  });

  document.getElementById('light').addEventListener('click', () => mark('light'));
</script>
</body></html>`;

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

/** Wait for Chrome to write DevToolsActivePort, then return the port. */
async function waitForPort(profileDir: string, child: ChildProcess, timeoutMs = 15000): Promise<number | null> {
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

const chromePath = findChrome();

describe("buildDomTree shadow chains in a real browser", { skip: chromePath ? false : "no Chrome on this machine" }, () => {
  const tempDirs: string[] = [];
  let child: ChildProcess | null = null;
  let cdp: CdpConnection | null = null;

  before(async () => {
    if (!chromePath) return;
    const profileDir = mkdtempSync(path.join(os.tmpdir(), "bb-shadow-e2e-"));
    tempDirs.push(profileDir);
    child = spawn(
      chromePath,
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
      // Own process group on POSIX: SIGKILL to the launcher leaves Chrome's
      // renderer and zygote processes running, and they keep writing into the
      // profile directory after the suite is done.
      { stdio: "ignore", detached: process.platform !== "win32" },
    );

    const port = await waitForPort(profileDir, child);
    assert.ok(port, "Chrome did not open a CDP port");

    cdp = new CdpConnection("127.0.0.1", port, new TabStateManager());
    await cdp.connect();
  });

  after(async () => {
    cdp?.disconnect();
    if (child && child.exitCode === null) {
      // Kill the whole tree either way: /T on Windows, the process group
      // (`detached` above) on POSIX, so no renderer survives to keep writing.
      if (process.platform === "win32") spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"]);
      else {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {
          child.kill("SIGKILL"); // no group: fall back to the launcher
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    for (const dir of tempDirs) await removeDir(dir);
  });

  /** Open the fixture in a fresh tab and snapshot it. */
  async function snapFixture(): Promise<{
    tab: string;
    refs: Record<string, { shadowPath?: string[]; xpath?: string; name?: string }>;
  }> {
    assert.ok(cdp, "no CDP connection");

    const fixtureDir = mkdtempSync(path.join(os.tmpdir(), "bb-shadow-fixture-"));
    tempDirs.push(fixtureDir);
    const fixturePath = path.join(fixtureDir, "fixture.html");
    writeFileSync(fixturePath, FIXTURE, "utf8");
    const url = `file:///${fixturePath.replace(/\\/g, "/")}`;

    const opened = await dispatchRequest(cdp, { method: "open", url } as never, { source: "cli" });
    assert.equal(opened.error, undefined, `open failed: ${opened.error?.message ?? ""}`);
    const tab = (opened.result as { tab: string }).tab;

    // Custom elements upgrade after the load event, so wait for the fixture's
    // script to have run before snapshotting: an early snap sees an empty body.
    const deadline = Date.now() + 5000;
    for (;;) {
      const probe = await dispatchRequest(cdp, {
        method: "eval",
        tab,
        script: "Array.isArray(window.__hits) ? 'ready' : 'pending'",
      } as never, { source: "cli" });
      const value = (probe.result as { result?: unknown } | undefined)?.result;
      if (value === "ready") break;
      assert.ok(Date.now() < deadline, "fixture script never ran");
      await new Promise((resolve) => setTimeout(resolve, 50));
    }

    const snapshot = await dispatchRequest(cdp, { method: "snap", tab, interactive: true } as never, {
      source: "cli",
    });
    assert.equal(snapshot.error, undefined, `snap failed: ${snapshot.error?.message ?? ""}`);
    return { tab, refs: (snapshot.result as { snapshotData: { refs: never } }).snapshotData.refs };
  }

  async function hits(tab: string): Promise<string[]> {
    assert.ok(cdp, "no CDP connection");
    const evaluated = await dispatchRequest(cdp, { method: "eval", tab, script: "JSON.stringify(window.__hits)" } as never, {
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

  it("gives same-tag children of one shadow root distinct indices, and clicks the right one", async () => {
    const { tab, refs } = await snapFixture();

    const alpha = refs[refNamed(refs, "alpha")];
    const beta = refs[refNamed(refs, "beta")];

    // Both are <button> under the same shadow root: without the index the chain
    // would be identical for both and resolve to whichever came first.
    assert.ok(alpha.shadowPath && beta.shadowPath, "both refs must carry a chain");
    assert.notDeepEqual(alpha.shadowPath, beta.shadowPath);
    assert.match(alpha.shadowPath.at(-1)!, /button(\[1\])?$/);
    assert.match(beta.shadowPath.at(-1)!, /button\[2\]$/);

    const clicked = await dispatchRequest(cdp!, { method: "click", tab, ref: refNamed(refs, "beta") } as never, {
      source: "cli",
    });
    assert.equal(clicked.error, undefined, `click failed: ${clicked.error?.message ?? ""}`);
    assert.deepEqual(await hits(tab), ["beta"]);
  });

  it("keeps projected content in its own tree instead of the host's shadow root", async () => {
    const { tab, refs } = await snapFixture();

    const target = refs[refNamed(refs, "real-target")];
    assert.ok(target.shadowPath, "projected content under a shadow host still needs a chain");

    // outer-shell is the only boundary crossed: #target lives in outer-shell's
    // shadow root, not in inner-x's. Two segments, and the last one is the
    // element's own path there.
    assert.equal(target.shadowPath.length, 2, `chain was ${JSON.stringify(target.shadowPath)}`);
    assert.match(target.shadowPath[0], /outer-shell/);
    assert.match(target.shadowPath[1], /button/);

    const clicked = await dispatchRequest(cdp!, { method: "click", tab, ref: refNamed(refs, "real-target") } as never, {
      source: "cli",
    });
    assert.equal(clicked.error, undefined, `click failed: ${clicked.error?.message ?? ""}`);
    const hitsSoFar = await hits(tab);
    assert.deepEqual(hitsSoFar, ["target"], `clicked the wrong element: ${JSON.stringify(hitsSoFar)}`);
  });

  it("resolves a chain across two boundaries and does not take a deeper look-alike", async () => {
    const { tab, refs } = await snapFixture();

    const real = refs[refNamed(refs, "anch-real")];
    const victim = refs[refNamed(refs, "anch-victim")];
    assert.ok(real.shadowPath && victim.shadowPath, "both refs must carry a chain");

    // deep-shell -> inner-item -> the element: three segments, and the last one
    // is relative to inner-item's shadow root.
    assert.equal(real.shadowPath.length, 3, `chain was ${JSON.stringify(real.shadowPath)}`);
    // The candidate that exposed the aliasing bug: two refs in one root, two
    // siblings of the same tag. Sharing (or mutating) the cached array makes
    // both chains identical and neither resolves.
    assert.notDeepEqual(real.shadowPath, victim.shadowPath, "refs in one root must not share a chain");
    // Anchored at inner-item's shadow root, so it never descends into x-wrap
    // where the look-alike skeleton sits.
    assert.equal(real.shadowPath.at(-1), "section/div/button", `chain was ${JSON.stringify(real.shadowPath)}`);
    assert.equal(victim.shadowPath.at(-1), "x-wrap/div/section/div/button", "the decoy keeps its own path");

    const clicked = await dispatchRequest(cdp!, { method: "click", tab, ref: refNamed(refs, "anch-real") } as never, {
      source: "cli",
    });
    assert.equal(clicked.error, undefined, `click failed: ${clicked.error?.message ?? ""}`);
    const hitsSoFar = await hits(tab);
    assert.deepEqual(hitsSoFar, ["anch-real"], `clicked the wrong element: ${JSON.stringify(hitsSoFar)}`);
  });

  it("still resolves a top-level element through the plain xpath", async () => {
    const { tab, refs } = await snapFixture();

    assert.equal(refs[refNamed(refs, "light")].shadowPath, undefined);

    const clicked = await dispatchRequest(cdp!, { method: "click", tab, ref: refNamed(refs, "light") } as never, {
      source: "cli",
    });
    assert.equal(clicked.error, undefined, `click failed: ${clicked.error?.message ?? ""}`);
    assert.deepEqual(await hits(tab), ["light"]);
  });
});
