/**
 * System browser discovery (#81).
 *
 * The host is pinned: every test injects `isFile` / `which` stubs and an env
 * object, so the candidate ordering is asserted the same way on any machine and
 * in CI (Linux) as it would be on Windows.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  browserCandidates,
  browserPathNames,
  resolveSystemBrowser,
  type BrowserResolveDeps,
} from "../browser-paths.js";

const WIN_CHROME = "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
const WIN_CHROME_X86 = "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe";
const WIN_EDGE_X86 = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
const WIN_EDGE = "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe";
const WIN_BRAVE = "C:\\Program Files\\BraveSoftware\\Brave-Browser\\Application\\brave.exe";
const LOCAL_APP_DATA = "C:\\Users\\test\\AppData\\Local";

/** Builds deps where only `present` exists; records every `which` call. */
function deps(present: string[], whichHits: Record<string, string> = {}): BrowserResolveDeps & { whichCalls: string[] } {
  const whichCalls: string[] = [];
  return {
    isFile: (p) => present.includes(p),
    which: (name) => {
      whichCalls.push(name);
      return whichHits[name] ?? null;
    },
    whichCalls,
  };
}

describe("browserCandidates", () => {
  it("orders win32 production Chrome before the x86 build", () => {
    const candidates = browserCandidates("win32", { LOCALAPPDATA: LOCAL_APP_DATA });

    assert.equal(candidates[0], WIN_CHROME);
    assert.equal(candidates[1], WIN_CHROME_X86);
  });

  it("puts per-user win32 installs between Chrome and Edge, expanding LOCALAPPDATA", () => {
    const candidates = browserCandidates("win32", { LOCALAPPDATA: LOCAL_APP_DATA });
    const dev = `${LOCAL_APP_DATA}\\Google\\Chrome Dev\\Application\\chrome.exe`;
    const sxs = `${LOCAL_APP_DATA}\\Google\\Chrome SxS\\Application\\chrome.exe`;
    const beta = `${LOCAL_APP_DATA}\\Google\\Chrome Beta\\Application\\chrome.exe`;

    assert.deepEqual(candidates.slice(2, 5), [dev, sxs, beta]);
    assert.ok(candidates.indexOf(dev) < candidates.indexOf(WIN_EDGE_X86));
    assert.equal(candidates.at(-1), WIN_BRAVE);
  });

  it("skips per-user win32 entries when LOCALAPPDATA is missing", () => {
    const candidates = browserCandidates("win32", {});

    assert.equal(candidates.length, 5);
    assert.ok(!candidates.some((c) => c.includes("AppData")));
    assert.equal(candidates.at(-1), WIN_BRAVE);
  });

  it("returns an empty list for unsupported platforms", () => {
    assert.deepEqual(browserCandidates("freebsd" as NodeJS.Platform), []);
  });

  it("covers darwin variants and linux absolute paths", () => {
    assert.ok(browserCandidates("darwin").some((c) => c.endsWith("/Arc")));
    assert.ok(browserCandidates("linux").includes("/usr/bin/google-chrome"));
  });
});

describe("browserPathNames", () => {
  it("never probes PATH on win32 or darwin", () => {
    assert.deepEqual(browserPathNames("win32"), []);
    assert.deepEqual(browserPathNames("darwin"), []);
  });

  it("probes known Chromium names on linux", () => {
    assert.deepEqual(browserPathNames("linux"), [
      "google-chrome",
      "google-chrome-stable",
      "chromium-browser",
      "chromium",
    ]);
  });
});

describe("resolveSystemBrowser", () => {
  it("picks the first existing win32 candidate", () => {
    const env = { LOCALAPPDATA: LOCAL_APP_DATA };
    const found = resolveSystemBrowser("win32", deps([WIN_CHROME, WIN_CHROME_X86]), env);

    assert.equal(found, WIN_CHROME);
  });

  it("finds a win32 per-user Dev install when no machine-wide Chrome exists", () => {
    const dev = `${LOCAL_APP_DATA}\\Google\\Chrome Dev\\Application\\chrome.exe`;
    const found = resolveSystemBrowser("win32", deps([dev]), { LOCALAPPDATA: LOCAL_APP_DATA });

    assert.equal(found, dev);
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

  it("uses which on linux when no absolute path exists", () => {
    const d = deps(["/usr/local/bin/chromium"], { chromium: "/usr/local/bin/chromium" });

    assert.equal(resolveSystemBrowser("linux", d), "/usr/local/bin/chromium");
    assert.deepEqual(d.whichCalls, ["google-chrome", "google-chrome-stable", "chromium-browser", "chromium"]);
  });

  it("ignores a which hit that does not exist", () => {
    const d = deps([], { chromium: "/usr/bin/chromium" });

    assert.equal(resolveSystemBrowser("linux", d), null);
  });

  it("returns null for unsupported platforms", () => {
    const d = deps(["/usr/bin/chromium"]);

    assert.equal(resolveSystemBrowser("freebsd" as NodeJS.Platform, d), null);
  });
});
