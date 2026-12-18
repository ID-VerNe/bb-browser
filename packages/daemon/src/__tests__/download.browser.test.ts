/**
 * E2E for the download command (#107): real Chrome + local HTTP fixture.
 *
 * Verifies byte-for-byte downloads by URL and by element ref, plus the two
 * local-path guards. Hub gating is covered by security.test.ts via the
 * "every command is classified" test.
 */

import { describe, it, before, after, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, openSync, closeSync, readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import os from "node:os";
import path from "node:path";
import { CdpConnection } from "../cdp-connection.js";
import { TabStateManager } from "../tab-state.js";
import { dispatchRequest } from "../command-dispatch.js";
import { browserConnectTimeoutMs } from "./helpers/browser-ready.js";

// 1x1 transparent PNG.
const PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const PNG = Buffer.from(PNG_BASE64, "base64");
// >1MB so IO.read returns multiple chunks: concatenating per-chunk base64
// strings corrupts the second chunk (mid-stream '=' padding).
const BIG_PNG = Buffer.alloc(1_500_000, 0xab);
// cursor:pointer makes the <img> heuristically interactive so snapshot assigns it a ref.
const PAGE = `<!doctype html><meta charset=utf-8><title>download fixture</title><img id="photo" src="/img.png" alt="photo" style="cursor:pointer">`;

const CHROME = (() => {
  const fromEnv = process.env.BB_BROWSER_CHROME;
  if (fromEnv && existsSync(fromEnv)) return fromEnv;
  const candidates = process.platform === "win32"
    ? [
        "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
        "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
        path.join(process.env.LOCALAPPDATA ?? "", "Google", "Chrome", "Application", "chrome.exe"),
      ]
    : ["/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/chromium"];
  return candidates.find((c) => c && existsSync(c)) ?? null;
})();

async function killChrome(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.pid == null) return;
  if (process.platform === "win32") spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"]);
  else {
    try { process.kill(-child.pid, "SIGKILL"); } catch { child.kill("SIGKILL"); }
  }
  await new Promise((r) => setTimeout(r, 150));
}

describe("download command (#107)", { skip: CHROME ? false : "no Chrome on this machine" }, () => {
  let child: ChildProcess | null = null;
  let cdp: CdpConnection | null = null;
  let server: Server | null = null;
  let origin = "";
  let tempDir = "";
  let tab = "";
  let unavailable = "";

  before(async () => {
    if (!CHROME) return;
    tempDir = mkdtempSync(path.join(os.tmpdir(), "bb-download-"));
    server = createServer((req, res) => {
      const route = (req.url ?? "").split("?")[0];
      if (route === "/img.png") {
        res.writeHead(200, { "Content-Type": "image/png" });
        res.end(PNG);
      } else if (route === "/big.png") {
        res.writeHead(200, { "Content-Type": "image/png" });
        res.end(BIG_PNG);
      } else if (route === "/") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(PAGE);
      } else {
        res.writeHead(404).end();
      }
    });
    await new Promise<void>((r) => server!.listen(0, "127.0.0.1", () => r()));
    origin = `http://127.0.0.1:${(server!.address() as { port: number }).port}`;

    const profileDir = mkdtempSync(path.join(os.tmpdir(), "bb-download-chrome-"));
    const log = path.join(profileDir, "chrome.log");
    const fd = openSync(log, "a");
    child = spawn(CHROME, ["--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profileDir}`,
      "--no-first-run", "--no-default-browser-check", "--disable-gpu", "--no-sandbox", "about:blank"],
      { stdio: ["ignore", fd, fd], detached: process.platform !== "win32" });
    closeSync(fd);

    const portFile = path.join(profileDir, "DevToolsActivePort");
    const deadline = Date.now() + 30_000;
    let port = 0;
    while (Date.now() < deadline && child.exitCode === null) {
      if (existsSync(portFile)) {
        port = Number(readFileSync(portFile, "utf8").split("\n")[0]);
        if (Number.isInteger(port) && port > 0) break;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    if (!port) {
      unavailable = `Chrome did not open a CDP port: ${readFileSync(log, "utf8").slice(-300)}`;
      console.log(`::warning::${unavailable}`);
      await killChrome(child);
      return;
    }
    cdp = new CdpConnection("127.0.0.1", port, new TabStateManager(), undefined, {
      connectAttemptTimeoutMs: browserConnectTimeoutMs(),
    });
    await cdp.connect();

    const opened = await dispatchRequest(cdp, { method: "open", url: origin } as never, { source: "cli" });
    assert.equal(opened.error, undefined, `open failed: ${opened.error?.message ?? ""}`);
    tab = (opened.result as { tab: string }).tab;
    const readyDeadline = Date.now() + 10_000;
    for (;;) {
      const probe = await dispatchRequest(cdp, {
        method: "eval", tab, script: `document.querySelector('#photo')?.complete === true`,
      } as never, { source: "cli" });
      if ((probe.result as { result?: unknown } | undefined)?.result === true) break;
      assert.ok(Date.now() < readyDeadline, "fixture image never loaded");
      await new Promise((r) => setTimeout(r, 50));
    }
  });

  after(async () => {
    cdp?.disconnect();
    if (child && child.exitCode === null) await killChrome(child);
    if (server) await new Promise<void>((r) => server!.close(() => r()));
  });

  function skipIfUnavailable(t: TestContext): boolean {
    if (unavailable) { t.skip(unavailable); return true; }
    return false;
  }

  it("downloads an image by URL, byte-for-byte", async (t) => {
    if (skipIfUnavailable(t)) return;
    assert.ok(cdp);
    const output = path.join(tempDir, "by-url.png");
    const resp = await dispatchRequest(cdp, {
      method: "download", tab, url: `${origin}/img.png`, path: output,
    } as never, { source: "cli" });
    assert.equal(resp.error, undefined, `download failed: ${resp.error?.message ?? ""}`);
    assert.deepEqual(readFileSync(output), PNG);
    assert.equal(resp.result?.downloadedImage?.bytes, PNG.length);
    assert.match(resp.result?.downloadedImage?.mimeType ?? "", /image\/png/);
  });

  it("downloads an image by element ref", async (t) => {
    if (skipIfUnavailable(t)) return;
    assert.ok(cdp);
    const snap = await dispatchRequest(cdp, { method: "snap", tab } as never, { source: "cli" });
    assert.equal(snap.error, undefined, `snap failed: ${snap.error?.message ?? ""}`);
    const refs = (snap.result?.snapshotData?.refs ?? {}) as Record<string, unknown>;
    // The fixture has exactly one interactive element (the cursor:pointer <img>),
    // so its ref is the only one; the byte comparison below proves it resolved
    // to the image rather than another node.
    const refId = Object.keys(refs)[0];
    assert.ok(refId, `no refs in snapshot: ${JSON.stringify(refs)}`);
    const output = path.join(tempDir, "by-ref.png");
    const resp = await dispatchRequest(cdp, {
      method: "download", tab, ref: refId, path: output,
    } as never, { source: "cli" });
    assert.equal(resp.error, undefined, `download by ref failed: ${resp.error?.message ?? ""}`);
    assert.deepEqual(readFileSync(output), PNG);
  });

  it("downloads a multi-chunk image byte-for-byte", async (t) => {
    if (skipIfUnavailable(t)) return;
    assert.ok(cdp);
    const output = path.join(tempDir, "multi-chunk.png");
    const resp = await dispatchRequest(cdp, {
      method: "download", tab, url: `${origin}/big.png`, path: output,
    } as never, { source: "cli" });
    assert.equal(resp.error, undefined, `download failed: ${resp.error?.message ?? ""}`);
    // 1.5MB spans two IO.read chunks; string-concatenated base64 corrupts this.
    assert.deepEqual(readFileSync(output), BIG_PNG);
    assert.equal(resp.result?.downloadedImage?.bytes, BIG_PNG.length);
  });

  it("uses the CDP resource path (not the in-page fetch fallback)", async (t) => {
    if (skipIfUnavailable(t)) return;
    assert.ok(cdp);
    const seen: string[] = [];
    const original = cdp!.sessionCommand.bind(cdp!);
    const spy = async (...args: unknown[]) => {
      seen.push(String(args[1]));
      return (original as (...a: unknown[]) => Promise<unknown>)(...args);
    };
    (cdp as unknown as { sessionCommand: typeof spy }).sessionCommand = spy;
    try {
      const output = path.join(tempDir, "primary-path.png");
      const resp = await dispatchRequest(cdp, {
        method: "download", tab, url: `${origin}/img.png`, path: output,
      } as never, { source: "cli" });
      assert.equal(resp.error, undefined, `download failed: ${resp.error?.message ?? ""}`);
      assert.ok(seen.includes("Page.getFrameTree"), `no getFrameTree in ${seen.join(",")}`);
      assert.ok(seen.includes("Network.loadNetworkResource"), `no loadNetworkResource in ${seen.join(",")}`);
      assert.ok(seen.includes("IO.read"), `no IO.read in ${seen.join(",")}`);
      assert.deepEqual(readFileSync(output), PNG);
    } finally {
      (cdp as any).sessionCommand = original;
    }
  });

  it("rejects a directory as output path", async (t) => {
    if (skipIfUnavailable(t)) return;
    assert.ok(cdp);
    const resp = await dispatchRequest(cdp, {
      method: "download", tab, url: `${origin}/img.png`, path: tempDir,
    } as never, { source: "cli" });
    assert.match(resp.error?.message ?? "", /directory/);
  });

  it("rejects daemon state file as output path", async (t) => {
    if (skipIfUnavailable(t)) return;
    assert.ok(cdp);
    const stateFile = path.join(process.env.BB_BROWSER_HOME || path.join(os.homedir(), ".bb-browser"), "daemon.json");
    const resp = await dispatchRequest(cdp, {
      method: "download", tab, url: `${origin}/img.png`, path: stateFile,
    } as never, { source: "cli" });
    assert.match(resp.error?.message ?? "", /daemon home/);
  });
});
