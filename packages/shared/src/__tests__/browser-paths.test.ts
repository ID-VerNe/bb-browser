/**
 * System browser discovery (#81).
 *
 * The host is pinned: every test injects `exists` / `which` stubs and an env
 * object, so the probe ordering is asserted the same way on any machine and in
 * CI (Linux) as it would be on Windows.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  browserProbes,
  resolveSystemBrowser,
  type BrowserResolveDeps,
} from "../browser-paths.js";

const WIN_CHROME = "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
const WIN_CHROME_X86 = "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe";
const WIN_EDGE_X86 = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
const WIN_EDGE = "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe";
const WIN_BRAVE = "C:\\Program Files\\BraveSoftware\\Brave-Browser\\Application\\brave.exe";
const LOCAL_APP_DATA = "C:\\Users\\test\\AppData\\Local";
const WIN_CHROME_USER = `${LOCAL_APP_DATA}\\Google\\Chrome\\Application\\chrome.exe`;
const WIN_CHROME_DEV = `${LOCAL_APP_DATA}\\Google\\Chrome Dev\\Application\\chrome.exe`;

/** Builds deps where only `present` exists; records every `which` call. */
function deps(
  present: string[],
  whichHits: Record<string, string> = {},
): BrowserResolveDeps & { whichCalls: string[] } {
  const whichCalls: string[] = [];
  return {
    exists: (p) => present.includes(p),
    which: (name) => {
      whichCalls.push(name);
      return whichHits[name] ?? null;
    },
    whichCalls,
  };
}

/** Absolute-or-PATH probes as plain strings, for order assertions. */
function probeList(platform: NodeJS.Platform, env?: NodeJS.ProcessEnv): string[] {
  return browserProbes(platform, env).map((p) => ("path" in p ? p.path : `PATH:${p.onPath}`));
}

describe("browserProbes", () => {
  it("orders win32 production Chrome before the x86 build", () => {
    const probes = probeList("win32", { LOCALAPPDATA: LOCAL_APP_DATA });

    assert.equal(probes[0], WIN_CHROME);
    assert.equal(probes[1], WIN_CHROME_X86);
  });

  it("puts every per-user win32 install between Chrome and Edge", () => {
    const probes = probeList("win32", { LOCALAPPDATA: LOCAL_APP_DATA });

    assert.deepEqual(probes.slice(2, 6), [
      WIN_CHROME_USER,
      WIN_CHROME_DEV,
      `${LOCAL_APP_DATA}\\Google\\Chrome SxS\\Application\\chrome.exe`,
      `${LOCAL_APP_DATA}\\Google\\Chrome Beta\\Application\\chrome.exe`,
    ]);
    assert.ok(probes.indexOf(WIN_CHROME_USER) < probes.indexOf(WIN_EDGE_X86));
    assert.equal(probes.at(-1), WIN_BRAVE);
  });

  it("skips per-user win32 entries when LOCALAPPDATA is missing", () => {
    const probes = probeList("win32", {});

    assert.equal(probes.length, 5);
    assert.ok(!probes.some((p) => p.includes("AppData")));
    assert.equal(probes.at(-1), WIN_BRAVE);
  });

  it("returns an empty list for unsupported platforms", () => {
    assert.deepEqual(browserProbes("freebsd" as NodeJS.Platform), []);
  });

  it("keeps the linux PATH probe for google-chrome ahead of bare /usr/bin/chromium", () => {
    const probes = probeList("linux");
    const googlePath = probes.indexOf("PATH:google-chrome");
    const chromiumPath = probes.indexOf("/usr/bin/chromium");

    assert.ok(googlePath >= 0, "google-chrome must still be probed on PATH");
    assert.ok(chromiumPath >= 0);
    assert.ok(
      googlePath < chromiumPath,
      "Ubuntu's /usr/bin/chromium is a snap wrapper that rejects --user-data-dir; " +
        "a google-chrome the user is actually signed into must win",
    );
  });

  it("keeps Chromium PATH probes adjacent to their absolute counterparts", () => {
    const probes = probeList("linux");

    assert.ok(probes.indexOf("PATH:chromium-browser") > probes.indexOf("/usr/bin/chromium-browser"));
    assert.ok(probes.indexOf("PATH:chromium-browser") < probes.indexOf("/usr/bin/microsoft-edge"));
  });

  it("covers darwin variants, with Arc last", () => {
    const probes = probeList("darwin");

    assert.ok(probes.includes("/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge"));
    assert.equal(probes.at(-1), "/Applications/Arc.app/Contents/MacOS/Arc");
  });
});

describe("resolveSystemBrowser", () => {
  it("picks the first existing win32 candidate", () => {
    const found = resolveSystemBrowser("win32", deps([WIN_CHROME, WIN_CHROME_X86]), {
      LOCALAPPDATA: LOCAL_APP_DATA,
    });

    assert.equal(found, WIN_CHROME);
  });

  it("finds a per-user stable Chrome installed without admin rights (#81)", () => {
    const found = resolveSystemBrowser("win32", deps([WIN_CHROME_USER]), {
      LOCALAPPDATA: LOCAL_APP_DATA,
    });

    assert.equal(found, WIN_CHROME_USER);
  });

  it("prefers machine-wide win32 Chrome over the per-user copy", () => {
    const found = resolveSystemBrowser("win32", deps([WIN_CHROME_USER, WIN_CHROME]), {
      LOCALAPPDATA: LOCAL_APP_DATA,
    });

    assert.equal(found, WIN_CHROME);
  });

  it("falls back to Edge then Brave on win32", () => {
    const env = { LOCALAPPDATA: LOCAL_APP_DATA };

    assert.equal(resolveSystemBrowser("win32", deps([WIN_EDGE_X86, WIN_EDGE]), env), WIN_EDGE_X86);
    assert.equal(resolveSystemBrowser("win32", deps([WIN_EDGE, WIN_BRAVE]), env), WIN_EDGE);
    assert.equal(resolveSystemBrowser("win32", deps([WIN_BRAVE]), env), WIN_BRAVE);
  });

  it("never calls which on win32", () => {
    const d = deps([]);

    assert.equal(resolveSystemBrowser("win32", d, { LOCALAPPDATA: LOCAL_APP_DATA }), null);
    assert.deepEqual(d.whichCalls, []);
  });

  it("returns null on win32 instead of falling through to a download", () => {
    assert.equal(resolveSystemBrowser("win32", deps([]), {}), null);
  });

  it("prefers a darwin absolute path over a PATH hit", () => {
    const chrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
    const d = deps([chrome], { "google-chrome": "/opt/chrome" });

    assert.equal(resolveSystemBrowser("darwin", d), chrome);
  });

  it("prefers a PATH google-chrome over /usr/bin/chromium on linux", () => {
    // The regression this guards: an "all absolute paths, then PATH" pass would
    // return the snap wrapper first.
    const d = deps(["/usr/bin/chromium", "/usr/local/bin/google-chrome"], {
      "google-chrome": "/usr/local/bin/google-chrome",
    });

    assert.equal(resolveSystemBrowser("linux", d), "/usr/local/bin/google-chrome");
  });

  it("stops probing PATH once an absolute linux path hits", () => {
    const d = deps(["/usr/bin/google-chrome"], { "google-chrome": "/opt/elsewhere" });

    assert.equal(resolveSystemBrowser("linux", d), "/usr/bin/google-chrome");
    assert.deepEqual(d.whichCalls, []);
  });

  it("treats a which hit that does not exist as a miss and keeps walking", () => {
    const d = deps(["/snap/bin/chromium"], { "google-chrome": "/opt/stale/google-chrome" });

    assert.equal(resolveSystemBrowser("linux", d), "/snap/bin/chromium");
    assert.deepEqual(d.whichCalls, ["google-chrome", "google-chrome-stable"]);
  });

  it("returns null for unsupported platforms", () => {
    const d = deps(["/usr/bin/chromium"]);

    assert.equal(resolveSystemBrowser("freebsd" as NodeJS.Platform, d), null);
  });
});
