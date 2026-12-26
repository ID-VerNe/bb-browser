/**
 * Shared CDP discovery helper tests.
 *
 * Covers every helper extracted from `@bb-browser/cli` and `@bb-browser/daemon`:
 * `isLocalHost`, `defaultDevToolsActivePortFiles`, `parseDevToolsActivePort`,
 * `tryDevToolsActivePortSync`, `tryDevToolsActivePort`, and `whichOnPath`.
 */

import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { ExecSyncOptionsWithStringEncoding } from "node:child_process";
import os from "node:os";
import path from "node:path";

import {
  defaultDevToolsActivePortFiles,
  isLocalHost,
  parseDevToolsActivePort,
  tryDevToolsActivePort,
  tryDevToolsActivePortSync,
  whichOnPath,
} from "../index.js";

describe("isLocalHost", () => {
  it("accepts all loopback host spellings", () => {
    for (const host of ["127.0.0.1", "localhost", "::1", "[::1]"]) {
      assert.equal(isLocalHost(host), true, host);
    }
  });

  it("rejects non-loopback and ambiguous hosts", () => {
    for (const host of ["0.0.0.0", "127.0.0.2", "192.168.1.10", "example.com", ""]) {
      assert.equal(isLocalHost(host), false, host);
    }
  });
});

describe("defaultDevToolsActivePortFiles", () => {
  it("honors BB_BROWSER_DEVTOOLS_ACTIVE_PORT_FILE override", () => {
    const files = defaultDevToolsActivePortFiles({
      platform: "linux",
      env: { BB_BROWSER_DEVTOOLS_ACTIVE_PORT_FILE: "/custom/DevToolsActivePort" },
      homeDir: "/home/alice",
    });
    assert.deepEqual(files, ["/custom/DevToolsActivePort"]);
  });

  it("returns macOS Chrome, Edge, and Brave paths on darwin", () => {
    const files = defaultDevToolsActivePortFiles({
      platform: "darwin",
      env: {},
      homeDir: "/Users/alice",
    });
    assert.deepEqual(files, [
      "/Users/alice/Library/Application Support/Google/Chrome/DevToolsActivePort",
      "/Users/alice/Library/Application Support/Google/Chrome Beta/DevToolsActivePort",
      "/Users/alice/Library/Application Support/Google/Chrome Canary/DevToolsActivePort",
      "/Users/alice/Library/Application Support/Microsoft Edge/DevToolsActivePort",
      "/Users/alice/Library/Application Support/BraveSoftware/Brave-Browser/DevToolsActivePort",
    ]);
  });

  it("returns Windows User Data paths when LOCALAPPDATA is set on win32", () => {
    const files = defaultDevToolsActivePortFiles({
      platform: "win32",
      env: { LOCALAPPDATA: "C:\\Users\\alice\\AppData\\Local" },
    });
    assert.deepEqual(files, [
      "C:\\Users\\alice\\AppData\\Local\\Google\\Chrome\\User Data\\DevToolsActivePort",
      "C:\\Users\\alice\\AppData\\Local\\Microsoft\\Edge\\User Data\\DevToolsActivePort",
      "C:\\Users\\alice\\AppData\\Local\\BraveSoftware\\Brave-Browser\\User Data\\DevToolsActivePort",
    ]);
  });

  it("filters out relative paths when LOCALAPPDATA is missing on win32", () => {
    const files = defaultDevToolsActivePortFiles({
      platform: "win32",
      env: {},
    });
    assert.deepEqual(files, []);
  });

  it("returns Linux config paths on linux", () => {
    const files = defaultDevToolsActivePortFiles({
      platform: "linux",
      env: {},
      homeDir: "/home/alice",
    });
    assert.deepEqual(files, [
      "/home/alice/.config/google-chrome/DevToolsActivePort",
      "/home/alice/.config/chromium/DevToolsActivePort",
      "/home/alice/.config/microsoft-edge/DevToolsActivePort",
      "/home/alice/.config/BraveSoftware/Brave-Browser/DevToolsActivePort",
    ]);
  });
});

describe("parseDevToolsActivePort", () => {
  it("parses LF and CRLF payloads when port and browser path match", () => {
    assert.deepEqual(
      parseDevToolsActivePort("9222\n/devtools/browser/abc-123\n", "127.0.0.1", 9222),
      {
        host: "127.0.0.1",
        port: 9222,
        browserWebSocketUrl: "ws://127.0.0.1:9222/devtools/browser/abc-123",
      },
    );

    assert.deepEqual(
      parseDevToolsActivePort("9222\r\n/devtools/browser/def-456\r\n", "localhost", 9222),
      {
        host: "localhost",
        port: 9222,
        browserWebSocketUrl: "ws://localhost:9222/devtools/browser/def-456",
      },
    );
  });

  it("returns null on port mismatch, invalid path, or malformed content", () => {
    assert.equal(parseDevToolsActivePort("9333\n/devtools/browser/abc", "127.0.0.1", 9222), null);
    assert.equal(parseDevToolsActivePort("9222\n/not-devtools/abc", "127.0.0.1", 9222), null);
    assert.equal(parseDevToolsActivePort("9222\n", "127.0.0.1", 9222), null);
    assert.equal(parseDevToolsActivePort("", "127.0.0.1", 9222), null);
  });

  it("accepts any valid port when port is omitted", () => {
    assert.deepEqual(
      parseDevToolsActivePort("19321\n/devtools/browser/personal-guid\n", "127.0.0.1"),
      {
        host: "127.0.0.1",
        port: 19321,
        browserWebSocketUrl: "ws://127.0.0.1:19321/devtools/browser/personal-guid",
      },
    );
    assert.equal(parseDevToolsActivePort("0\n/devtools/browser/bad", "127.0.0.1"), null);
    assert.equal(parseDevToolsActivePort("70000\n/devtools/browser/bad", "127.0.0.1"), null);
    assert.equal(parseDevToolsActivePort("9222abc\n/devtools/browser/bad", "127.0.0.1"), null);
  });
});

describe("tryDevToolsActivePortSync & tryDevToolsActivePort", () => {
  let tmpDir: string;
  let staleFile: string;
  let liveFile: string;
  let missingFile: string;
  let badPathFile: string;

  before(() => {
    tmpDir = mkdtempSync(path.join(os.tmpdir(), "bb-shared-cdp-discovery-"));
    staleFile = path.join(tmpDir, "stale-DevToolsActivePort");
    liveFile = path.join(tmpDir, "live-DevToolsActivePort");
    missingFile = path.join(tmpDir, "missing-DevToolsActivePort");
    badPathFile = path.join(tmpDir, "bad-DevToolsActivePort");

    writeFileSync(staleFile, "9222\n/devtools/browser/stale-guid\n", "utf8");
    writeFileSync(liveFile, "9222\n/devtools/browser/live-guid\n", "utf8");
    writeFileSync(badPathFile, "9222\n/invalid/path\n", "utf8");
  });

  after(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("sync lookup returns null for non-local hosts", () => {
    assert.equal(
      tryDevToolsActivePortSync("192.168.1.5", 9222, { files: [liveFile] }),
      null,
    );
  });

  it("sync lookup skips missing/invalid files and returns first valid match without probing", () => {
    const endpoint = tryDevToolsActivePortSync("127.0.0.1", 9222, {
      files: [missingFile, badPathFile, staleFile, liveFile],
    });
    assert.deepEqual(endpoint, {
      host: "127.0.0.1",
      port: 9222,
      browserWebSocketUrl: "ws://127.0.0.1:9222/devtools/browser/stale-guid",
    });
  });

  it("sync lookup returns null when no file matches the requested port", () => {
    assert.equal(
      tryDevToolsActivePortSync("127.0.0.1", 9333, { files: [staleFile, liveFile] }),
      null,
    );
  });

  it("async lookup returns null for non-local hosts", async () => {
    let verifierCalled = false;
    const endpoint = await tryDevToolsActivePort("10.0.0.2", 9222, {
      files: [liveFile],
      verifyLiveness: async () => {
        verifierCalled = true;
        return true;
      },
    });
    assert.equal(endpoint, null);
    assert.equal(verifierCalled, false);
  });

  it("async lookup without verifyLiveness returns the first valid match", async () => {
    const endpoint = await tryDevToolsActivePort("127.0.0.1", 9222, {
      files: [missingFile, staleFile, liveFile],
    });
    assert.deepEqual(endpoint, {
      host: "127.0.0.1",
      port: 9222,
      browserWebSocketUrl: "ws://127.0.0.1:9222/devtools/browser/stale-guid",
    });
  });

  it("async lookup rejects stale endpoints via verifyLiveness and falls through to live ones", async () => {
    const probed: string[] = [];
    const endpoint = await tryDevToolsActivePort("127.0.0.1", 9222, {
      files: [missingFile, staleFile, liveFile],
      verifyLiveness: async (wsUrl) => {
        probed.push(wsUrl);
        return wsUrl.endsWith("live-guid");
      },
    });
    assert.deepEqual(probed, [
      "ws://127.0.0.1:9222/devtools/browser/stale-guid",
      "ws://127.0.0.1:9222/devtools/browser/live-guid",
    ]);
    assert.deepEqual(endpoint, {
      host: "127.0.0.1",
      port: 9222,
      browserWebSocketUrl: "ws://127.0.0.1:9222/devtools/browser/live-guid",
    });
  });

  it("async lookup returns null when verifyLiveness rejects every candidate", async () => {
    const endpoint = await tryDevToolsActivePort("127.0.0.1", 9222, {
      files: [staleFile, liveFile],
      verifyLiveness: async () => false,
    });
    assert.equal(endpoint, null);
  });
});

describe("whichOnPath", () => {
  it("uses CLI defaults: no timeout, ignored stderr, and plain which command", () => {
    let capturedCommand = "";
    let capturedOptions: ExecSyncOptionsWithStringEncoding | undefined;

    const resolved = whichOnPath("google-chrome", {
      exec: (command, options) => {
        capturedCommand = command;
        capturedOptions = options;
        return "/usr/bin/google-chrome\n";
      },
    });

    assert.equal(resolved, "/usr/bin/google-chrome");
    assert.equal(capturedCommand, "which google-chrome");
    assert.deepEqual(capturedOptions, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    assert.equal("timeout" in (capturedOptions ?? {}), false);
  });

  it("uses daemon options: 3000ms timeout, 2>/dev/null redirection, and piped stdio", () => {
    let capturedCommand = "";
    let capturedOptions: ExecSyncOptionsWithStringEncoding | undefined;

    const resolved = whichOnPath("google-chrome", {
      timeoutMs: 3000,
      stderr: "devnull",
      exec: (command, options) => {
        capturedCommand = command;
        capturedOptions = options;
        return "  /usr/local/bin/google-chrome  \n";
      },
    });

    assert.equal(resolved, "/usr/local/bin/google-chrome");
    assert.equal(capturedCommand, "which google-chrome 2>/dev/null");
    assert.deepEqual(capturedOptions, {
      encoding: "utf8",
      stdio: ["pipe", "pipe", "pipe"],
      timeout: 3000,
    });
  });

  it("returns null on empty stdout or subprocess error", () => {
    assert.equal(
      whichOnPath("missing", { exec: () => "   \n" }),
      null,
    );
    assert.equal(
      whichOnPath("missing", {
        exec: () => {
          throw new Error("not found");
        },
      }),
      null,
    );
  });

  it("resolves a real executable on POSIX hosts", (t) => {
    if (process.platform === "win32") {
      t.skip("which is POSIX-only");
      return;
    }
    const resolved = whichOnPath("sh");
    assert.ok(resolved && path.isAbsolute(resolved), `expected absolute path for sh, got ${resolved}`);
  });
});
