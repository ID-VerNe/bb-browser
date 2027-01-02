/**
 * Security regression tests for the daemon's invoke paths.
 *
 * Covers the three findings in issue #246:
 *   1. clip data path traversal (clipName / data path must stay inside root)
 *   2. missing caller authorization on the Hub provider
 *   3. file:// and other dangerous schemes reaching CDP
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Request } from "@bb-browser/shared";
import { COMMANDS, commandToJsonSchema, getCommand } from "@bb-browser/shared";
import { dispatchRequest } from "../command-dispatch.js";
import type { CdpConnection, CdpTargetInfo } from "../cdp-connection.js";
import { TabStateManager } from "../tab-state.js";
import {
  assertDataCommandTokenUnsupported,
  assertHubCommandAllowed,
  assertNavigableUrl,
  assertRemoteUrlPublic,
  isPathInside,
  isPrivateHost,
  parseHostname,
  REMOTE_ALLOWED_COMMANDS,
  REMOTE_SENSITIVE_COMMANDS,
  resolveWithExistingAncestor,
  resolveWithExistingAncestorAsync,
  resolveWithinRoot,
  resolveWithinRootAsync,
  sanitizeClipName,
  timingSafeStringEqual,
  verifyClipToken,
} from "../security.js";
import { HubBridge } from "../hub-bridge.js";
import { HttpServer, isLoopbackOrigin } from "../http-server.js";

// ---------------------------------------------------------------------------
// 1. clipName / data path containment
// ---------------------------------------------------------------------------

describe("sanitizeClipName", () => {
  it("accepts real clip aliases", () => {
    for (const name of ["browser", "todo-a3f1", "clip_1", "v0.14.2", "A"]) {
      assert.equal(sanitizeClipName(name), name);
    }
  });

  it("rejects traversal and separator payloads", () => {
    const payloads = [
      "../etc",
      "..",
      ".",
      "../../dist",
      "/etc/passwd",
      "a/b",
      "..\\windows",
      "C:\\Windows",
      "clip name",
      "",
      "   ",
      "clip\u0000name",
      "a".repeat(65),
      // Windows aliases these to devices, and strips the trailing dot.
      "CON",
      "nul.txt",
      "browser.",
      "com1",
    ];
    for (const payload of payloads) {
      assert.throws(() => sanitizeClipName(payload), /clip name|required/i, `accepted: ${JSON.stringify(payload)}`);
    }
  });

  it("rejects non-string input", () => {
    assert.throws(() => sanitizeClipName(undefined), /required/i);
    assert.throws(() => sanitizeClipName(42), /required/i);
  });
});

describe("resolveWithinRoot", () => {
  it("resolves nested paths inside the root", () => {
    const root = join(tmpdir(), "bb-sec-root");
    const nested = resolveWithinRoot(root, "screenshots", "1.png");
    assert.ok(nested.startsWith(root));
    assert.equal(resolveWithinRoot(root), root);
  });

  it("rejects escaping segments and absolute paths", () => {
    const root = join(tmpdir(), "bb-sec-root");
    assert.throws(() => resolveWithinRoot(root, "../outside"), /escapes/);
    assert.throws(() => resolveWithinRoot(root, "a", "../../outside"), /escapes/);
    assert.throws(() => resolveWithinRoot(root, "/etc/passwd"), /escapes/);
    if (process.platform === "win32") {
      assert.throws(() => resolveWithinRoot(root, "C:\\Windows\\win.ini"), /escapes/);
    }
  });

  it("rejects symlink escapes", (t) => {
    const base = mkdtempSync(join(tmpdir(), "bb-sec-symlink-"));
    const root = join(base, "data");
    const outside = join(base, "outside");
    mkdirSync(root, { recursive: true });
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, "secret.txt"), "secret");
    try {
      try {
        symlinkSync(outside, join(root, "link"), "dir");
      } catch {
        t.skip("symlink creation not permitted on this platform");
        return;
      }
      assert.throws(() => resolveWithinRoot(root, "link", "secret.txt"), /escapes/);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});

describe("isPathInside & resolveWithExistingAncestor", () => {
  it("checks path containment on segment boundaries", () => {
    const root = join(tmpdir(), "bb-home");
    assert.equal(isPathInside(root, root), true);
    assert.equal(isPathInside(root, join(root, "daemon.json")), true);
    assert.equal(isPathInside(root, join(root, "sub", "nested.png")), true);
    assert.equal(isPathInside(root, join(tmpdir(), "bb-home-other", "ok.png")), false);
    assert.equal(isPathInside(root, tmpdir()), false);
  });

  it("walks upward to the deepest existing ancestor through symlinks", (t) => {
    const base = mkdtempSync(join(tmpdir(), "bb-sec-ancestor-"));
    const home = join(base, "bb-home");
    const link = join(base, "link-to-home");
    mkdirSync(home, { recursive: true });
    try {
      try {
        symlinkSync(home, link, "dir");
      } catch {
        t.skip("symlink creation not permitted on this platform");
        return;
      }

      const canonicalHome = resolveWithExistingAncestor(home);
      const singleMissing = resolveWithExistingAncestor(join(link, "new-subdir", "canary.png"));
      const deepMissing = resolveWithExistingAncestor(join(link, "a", "b", "c", "canary.png"));

      assert.equal(singleMissing, join(canonicalHome, "new-subdir", "canary.png"));
      assert.equal(deepMissing, join(canonicalHome, "a", "b", "c", "canary.png"));
      assert.equal(isPathInside(canonicalHome, singleMissing), true);
      assert.equal(isPathInside(canonicalHome, deepMissing), true);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("canonicalizes non-existent home under a symlinked parent", (t) => {
    const base = mkdtempSync(join(tmpdir(), "bb-sec-home-parent-"));
    const realParent = join(base, "real-parent");
    const linkParent = join(base, "link-parent");
    mkdirSync(realParent, { recursive: true });
    try {
      try {
        symlinkSync(realParent, linkParent, "dir");
      } catch {
        t.skip("symlink creation not permitted on this platform");
        return;
      }

      const canonicalHome = resolveWithExistingAncestor(join(realParent, "future-home"));
      const canonicalViaLink = resolveWithExistingAncestor(
        join(linkParent, "future-home", "nested", "canary.png"),
      );

      assert.equal(isPathInside(canonicalHome, canonicalViaLink), true);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});

describe("resolveWithinRootAsync & resolveWithExistingAncestorAsync", () => {
  it("resolves nested paths and rejects traversal escapes asynchronously", async () => {
    const root = join(tmpdir(), "bb-sec-root-async");
    const nested = await resolveWithinRootAsync(root, "screenshots", "1.png");
    assert.ok(nested.startsWith(root));
    assert.equal(await resolveWithinRootAsync(root), root);

    await assert.rejects(() => resolveWithinRootAsync(root, "../outside"), /escapes/);
    await assert.rejects(() => resolveWithinRootAsync(root, "a", "../../outside"), /escapes/);
    await assert.rejects(() => resolveWithinRootAsync(root, "/etc/passwd"), /escapes/);
  });

  it("rejects symlink escapes asynchronously", async (t) => {
    const base = mkdtempSync(join(tmpdir(), "bb-sec-symlink-async-"));
    const root = join(base, "data");
    const outside = join(base, "outside");
    mkdirSync(root, { recursive: true });
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, "secret.txt"), "secret");
    try {
      try {
        symlinkSync(outside, join(root, "link"), "dir");
      } catch {
        t.skip("symlink creation not permitted on this platform");
        return;
      }
      await assert.rejects(() => resolveWithinRootAsync(root, "link", "secret.txt"), /escapes/);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("walks upward through symlinks for non-existent ancestors asynchronously", async (t) => {
    const base = mkdtempSync(join(tmpdir(), "bb-sec-ancestor-async-"));
    const realParent = join(base, "real-parent");
    const linkParent = join(base, "link-parent");
    mkdirSync(realParent, { recursive: true });
    try {
      try {
        symlinkSync(realParent, linkParent, "dir");
      } catch {
        t.skip("symlink creation not permitted on this platform");
        return;
      }

      const canonicalHome = await resolveWithExistingAncestorAsync(join(realParent, "future-home"));
      const canonicalViaLink = await resolveWithExistingAncestorAsync(
        join(linkParent, "future-home", "a", "b", "canary.png"),
      );

      assert.equal(canonicalViaLink, join(canonicalHome, "a", "b", "canary.png"));
      assert.equal(isPathInside(canonicalHome, canonicalViaLink), true);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// 2. caller authorization
// ---------------------------------------------------------------------------

describe("assertHubCommandAllowed", () => {
  it("blocks state-leaking commands for remote callers", () => {
    for (const command of REMOTE_SENSITIVE_COMMANDS) {
      assert.throws(() => assertHubCommandAllowed(command, {}), /not available to remote callers/);
    }
  });

  it("allows ordinary browser commands", () => {
    for (const command of ["open", "snap", "click", "fill", "tab_list", "tab_select", "stream.start", "site_run"]) {
      assert.doesNotThrow(() => assertHubCommandAllowed(command, {}));
    }
  });

  it("classifies #298 find as remote-allowed read-only locator resolution", () => {
    // find only evaluates a static matcher against the active frame and
    // returns structured matches; it accepts no arbitrary JS. When an action
    // is requested it delegates to already-classified interaction methods.
    assert.ok(
      (REMOTE_ALLOWED_COMMANDS as readonly string[]).includes("find"),
      "find must be in REMOTE_ALLOWED_COMMANDS",
    );
    assert.ok(
      !(REMOTE_SENSITIVE_COMMANDS as readonly string[]).includes("find"),
      "find must not be classified remote-sensitive",
    );
    assert.doesNotThrow(() => assertHubCommandAllowed("find", {}));
  });

  it("classifies the #288 pointer primitives as remote-sensitive", () => {
    // mouse is an unbound coordinate/button/wheel primitive and drag is a
    // multi-step gesture whose target is only a drop point. dblclick is
    // structurally ref-bound like click, but it is a newly added real-input
    // command and is handled under the uniform new-input default-deny policy.
    // Local CLI is unaffected (the gate only applies to the "hub" source).
    for (const command of ["dblclick", "drag", "mouse"]) {
      assert.ok(
        (REMOTE_SENSITIVE_COMMANDS as readonly string[]).includes(command),
        `${command} must be in REMOTE_SENSITIVE_COMMANDS`,
      );
      assert.throws(
        () => assertHubCommandAllowed(command, {}),
        /not available to remote callers/,
        `${command} must be refused for Hub callers`,
      );
    }
    // The pre-existing ref-bound click remains remote-allowed for historical
    // compatibility; this asymmetry is deliberate and documented in
    // security.ts. Unifying the policy is a separate decision.
    assert.doesNotThrow(() => assertHubCommandAllowed("click", {}));
  });

  it("classifies the #289 emulation primitives as remote-sensitive", () => {
    // resize/emulate are stateful rendering/fingerprint overrides (viewport,
    // UA, touch, CSS media) on the shared managed browser. The original #249
    // prototype listed them remote-allowed; the current default-deny policy
    // for newly added stateful browser overrides classifies them sensitive.
    for (const command of ["resize", "emulate"]) {
      assert.ok(
        (REMOTE_SENSITIVE_COMMANDS as readonly string[]).includes(command),
        `${command} must be in REMOTE_SENSITIVE_COMMANDS`,
      );
      assert.throws(
        () => assertHubCommandAllowed(command, {}),
        /not available to remote callers/,
        `${command} must be refused for Hub callers`,
      );
    }
    // Local CLI source bypasses the hub gate entirely; dispatch-level CLI
    // coverage lives in command-dispatch.test.ts.
  });

  it("classifies the #294 pdf export as remote-sensitive", () => {
    // pdf renders page content and writes a file into the daemon data dir
    // (and may return the base64 bytes), so it joins download/upload in the
    // remote-sensitive default-deny set. Screenshot stays remote-allowed for
    // historical / Clip-Web-UI compatibility; see security.ts for the
    // documented asymmetry.
    assert.ok(
      (REMOTE_SENSITIVE_COMMANDS as readonly string[]).includes("pdf"),
      "pdf must be in REMOTE_SENSITIVE_COMMANDS",
    );
    assert.throws(
      () => assertHubCommandAllowed("pdf", {}),
      /not available to remote callers/,
      "pdf must be refused for Hub callers by default",
    );
    assert.doesNotThrow(
      () => assertHubCommandAllowed("pdf", { BB_ALLOW_SENSITIVE_REMOTE: "1" }),
      "BB_ALLOW_SENSITIVE_REMOTE=1 must opt in",
    );
    // The pre-existing screenshot command remains remote-allowed.
    assert.doesNotThrow(() => assertHubCommandAllowed("screenshot", {}));
  });

  it("classifies init_script as remote-sensitive", () => {
    assert.ok(
      (REMOTE_SENSITIVE_COMMANDS as readonly string[]).includes("init_script"),
      "init_script must be in REMOTE_SENSITIVE_COMMANDS",
    );
    assert.throws(
      () => assertHubCommandAllowed("init_script", {}),
      /not available to remote callers/,
      "init_script must be refused for Hub callers by default",
    );
    assert.doesNotThrow(
      () => assertHubCommandAllowed("init_script", { BB_ALLOW_SENSITIVE_REMOTE: "1" }),
      "BB_ALLOW_SENSITIVE_REMOTE=1 must opt in",
    );
  });

  it("denies unknown commands by default", () => {
    assert.throws(() => assertHubCommandAllowed("someFutureCommand", {}), /not classified as remote-safe/);
    assert.throws(() => assertHubCommandAllowed("", {}), /not classified as remote-safe/);
  });

  it("classifies every command in COMMANDS as allowed or sensitive", () => {
    const allowed = new Set<string>(REMOTE_ALLOWED_COMMANDS);
    const sensitive = new Set<string>(REMOTE_SENSITIVE_COMMANDS);
    const unclassified = COMMANDS.map((c) => c.method).filter(
      (method) => !allowed.has(method) && !sensitive.has(method),
    );
    assert.deepEqual(
      unclassified,
      [],
      `add new commands to REMOTE_ALLOWED_COMMANDS or REMOTE_SENSITIVE_COMMANDS in security.ts: ${unclassified.join(", ")}`,
    );
  });

  it("honours the opt-in env flag", () => {
    assert.doesNotThrow(() => assertHubCommandAllowed("eval", { BB_ALLOW_SENSITIVE_REMOTE: "1" }));
  });

  it("covers the stream commands, which are not in COMMANDS", () => {
    // stream.* is registered from a separate list, so the completeness check
    // above cannot see them — deleting one from the allowlist must still fail.
    for (const command of ["stream.status", "stream.start", "stream.answer", "stream.close", "stream.switch"]) {
      assert.ok((REMOTE_ALLOWED_COMMANDS as readonly string[]).includes(command), `${command} missing from the allowlist`);
      assert.doesNotThrow(() => assertHubCommandAllowed(command, {}));
    }
  });
});

describe("timingSafeStringEqual", () => {
  it("returns true for exact matches", () => {
    assert.equal(timingSafeStringEqual("s3cret-token", "s3cret-token"), true);
    assert.equal(timingSafeStringEqual("", ""), true);
    assert.equal(timingSafeStringEqual("Bearer tokén-🔑-中文", "Bearer tokén-🔑-中文"), true);
  });

  it("returns false for empty strings, prefix matches, different lengths, and Unicode mismatches", () => {
    assert.equal(timingSafeStringEqual("", "s3cret"), false);
    assert.equal(timingSafeStringEqual("s3cret", ""), false);
    assert.equal(timingSafeStringEqual("s3c", "s3cret"), false);
    assert.equal(timingSafeStringEqual("s3cret", "s3c"), false);
    assert.equal(timingSafeStringEqual("short", "much-longer-token-value"), false);
    assert.equal(timingSafeStringEqual("s3cret1", "s3cret2"), false);
    assert.equal(timingSafeStringEqual("Bearer s3cret ", "Bearer s3cret"), false);
    assert.equal(timingSafeStringEqual("tokén-🔑", "token-🔑"), false);
    assert.equal(timingSafeStringEqual("🔑", "🔐"), false);
    assert.equal(timingSafeStringEqual("中文", "中"), false);
  });
});

describe("verifyClipToken", () => {
  it("is a no-op when no token is configured", () => {
    assert.doesNotThrow(() => verifyClipToken(undefined, {}));
    assert.doesNotThrow(() => verifyClipToken("anything", {}));
  });

  it("accepts the configured token", () => {
    assert.doesNotThrow(() => verifyClipToken("s3cret", { BB_CLIP_TOKEN: "s3cret" }));
    assert.doesNotThrow(() => verifyClipToken("s3cret", { PINIX_CLIP_TOKEN: "s3cret" }));
  });

  it("rejects missing or wrong tokens", () => {
    assert.throws(() => verifyClipToken(undefined, { BB_CLIP_TOKEN: "s3cret" }), /Invalid clip token/);
    assert.throws(() => verifyClipToken("", { BB_CLIP_TOKEN: "s3cret" }), /Invalid clip token/);
    assert.throws(() => verifyClipToken("wrong", { BB_CLIP_TOKEN: "s3cret" }), /Invalid clip token/);
  });
});

describe("assertDataCommandTokenUnsupported", () => {
  it("is a no-op when no token is configured", () => {
    assert.doesNotThrow(() => assertDataCommandTokenUnsupported({}));
  });

  it("refuses with a diagnosable error when a token is configured", () => {
    const env = { BB_CLIP_TOKEN: "s3cret" };
    assert.throws(
      () => assertDataCommandTokenUnsupported(env),
      (err: unknown) => {
        const msg = (err as Error).message;
        assert.match(msg, /DataCommand/);
        assert.match(msg, /clip_token/);
        assert.doesNotMatch(msg, /Invalid clip token/);
        return true;
      },
    );
  });
});

// ---------------------------------------------------------------------------
// 3. URL policy
// ---------------------------------------------------------------------------

describe("assertNavigableUrl", () => {
  it("allows http(s) and about:blank for every caller", () => {
    for (const source of ["cli", "hub"] as const) {
      assert.doesNotThrow(() => assertNavigableUrl("https://example.com", source));
      assert.doesNotThrow(() => assertNavigableUrl("about:blank", source));
      assert.doesNotThrow(() => assertNavigableUrl("example.com", source));
      assert.doesNotThrow(() => assertNavigableUrl("  https://example.com  ", source));
    }
    // Local CLI keeps loopback access (dev servers)
    assert.doesNotThrow(() => assertNavigableUrl("http://127.0.0.1:3000", "cli"));
    assert.doesNotThrow(() => assertNavigableUrl("http://localhost:8000/app", "cli"));
  });

  it("keeps remote callers off loopback and private networks", () => {
    const blocked = [
      "http://127.0.0.1:19824/status",
      "http://localhost:8080/admin",
      "http://app.localhost/",
      "http://10.1.2.3/",
      "http://172.16.0.1/",
      "http://192.168.1.1/",
      "http://169.254.169.254/latest/meta-data/",
      "http://[::1]:9000/",
      "http://[fd00::1]/",
    ];
    for (const url of blocked) {
      assert.throws(() => assertNavigableUrl(url, "hub"), /Host not allowed for remote/, `accepted: ${url}`);
    }
    // Public hosts stay reachable
    assert.doesNotThrow(() => assertNavigableUrl("http://8.8.8.8/", "hub"));
    assert.doesNotThrow(() => assertNavigableUrl("https://172.32.0.1/", "hub"));
  });

  it("honours the private-network opt-in", () => {
    process.env.BB_ALLOW_PRIVATE_NETWORK_REMOTE = "1";
    try {
      assert.doesNotThrow(() => assertNavigableUrl("http://127.0.0.1:3000", "hub"));
    } finally {
      delete process.env.BB_ALLOW_PRIVATE_NETWORK_REMOTE;
    }
  });

  it("blocks file:// for remote callers but not locally", () => {
    assert.doesNotThrow(() => assertNavigableUrl("file:///etc/hostname", "cli"));
    assert.throws(() => assertNavigableUrl("file:///etc/hostname", "hub"), /not allowed for remote/);
    assert.throws(() => assertNavigableUrl("FILE:///C:/Windows/win.ini", "hub"), /not allowed for remote/);
    assert.throws(() => assertNavigableUrl("  File:///etc/passwd", "hub"), /not allowed for remote/);
  });

  it("blocks script and data schemes for every caller", () => {
    const payloads = [
      "javascript:alert(1)",
      "JavaScript:alert(1)",
      " javascript:alert(1)",
      "\tjavascript:alert(1)",
      "vbscript:msgbox(1)",
      "data:text/html,<script>alert(1)</script>",
      "view-source:file:///etc/hostname",
      "blob:https://example.com/uuid",
      "chrome://settings",
      "devtools://devtools/bundled/inspector.html",
    ];
    for (const source of ["cli", "hub"] as const) {
      for (const payload of payloads) {
        assert.throws(() => assertNavigableUrl(payload, source), /Scheme not allowed/, `${source} accepted: ${payload}`);
      }
    }
  });

  it("does not mistake a scheme for host:port", () => {
    // `javascript:0/…`, `data:80/…` and `vbscript:1` all have the shape of
    // `host:port`, and an early return there handed raw script to CDP.
    const payloads = [
      "javascript:0/(window.__pwn=6)",
      "javascript:1",
      "javascript:0/1",
      "JavaScript:0/x",
      "vbscript:1",
      "data:80/<script>alert(1)</script>",
      "data:80/x",
      "chrome:1/x",
      // Unknown-scheme names that also look like host:port: blocked as schemes
      // rather than shrugged off as a hostname we cannot vouch for.
      "webcal:1/x",
      "skype:1/x",
      "pwa:1/x",
      "isolated-app:1/x",
      "chrome-devtools:1",
    ];
    for (const source of ["cli", "hub"] as const) {
      for (const payload of payloads) {
        assert.throws(
          () => assertNavigableUrl(payload, source),
          /Scheme not allowed/,
          `${source} accepted: ${payload}`,
        );
      }
    }
  });

  it("blocks about: pages other than blank", () => {
    assert.throws(() => assertNavigableUrl("about:settings", "hub"), /Scheme not allowed/);
    assert.throws(() => assertNavigableUrl("about:srcdoc", "hub"), /Scheme not allowed/);
  });

  it("still allows scheme-less hosts and explicit ports", () => {
    // `host:port` is not a scheme — reading it as one rejected dev servers.
    for (const source of ["cli", "hub"] as const) {
      assert.doesNotThrow(() => assertNavigableUrl("localhost:3000", source));
      assert.doesNotThrow(() => assertNavigableUrl("example.com:8443/app", source));
      assert.doesNotThrow(() => assertNavigableUrl("8.8.8.8:53", source));
    }
  });

  it("blocks schemes hidden behind Chrome's ignored characters", () => {
    // Chrome strips TAB/LF/CR/NUL anywhere in the URL before parsing, so these
    // all run as javascript: even though they do not look like it.
    const payloads = [
      "java\tscript:alert(1)",
      "java\nscript:alert(1)",
      "java\rscript:alert(1)",
      "\u0000javascript:alert(1)",
      " \t\n javascript:alert(1)",
      "jav\tascript:alert(1)",
    ];
    for (const source of ["cli", "hub"] as const) {
      for (const payload of payloads) {
        assert.throws(
          () => assertNavigableUrl(payload, source),
          /Scheme not allowed/,
          `${source} accepted: ${JSON.stringify(payload)}`,
        );
      }
    }
  });

  it("blocks IPv4-mapped and compressed IPv6 private ranges", () => {
    const blocked = [
      "http://[::ffff:127.0.0.1]/",
      "http://[::ffff:10.0.0.1]/",
      "http://[fd::1]/",
      "http://[fc::1]/",
      "http://[fe80::1]/",
      "http://[::1]/",
      "http://localhost.:8080/", // FQDN spelling of localhost
      "http://127.0.0.1.:8080/",
      "http://127.0.0.1.nip.io/", // only caught after DNS — see assertRemoteUrlPublic
    ];
    for (const url of blocked.slice(0, -1)) {
      assert.throws(() => assertNavigableUrl(url, "hub"), /Host not allowed for remote/, `accepted: ${url}`);
    }
    // A hostname that merely *looks* local is not a literal IP; DNS decides.
    assert.doesNotThrow(() => assertNavigableUrl("http://127.0.0.1.nip.io/", "hub"));
  });

  it("rejects empty input", () => {
    assert.throws(() => assertNavigableUrl("   ", "cli"), /Missing url/);
    assert.throws(() => assertNavigableUrl(undefined, "cli"), /Missing url/);
  });
});

describe("isPrivateHost", () => {
  it("flags loopback, RFC1918, CGNAT, link-local and IPv6 local ranges", () => {
    const privateHosts = [
      "localhost",
      "app.localhost",
      "127.0.0.1",
      "127.1.2.3",
      "0.0.0.0",
      "10.0.0.1",
      "172.16.0.1",
      "172.31.255.255",
      "192.168.0.1",
      "169.254.169.254",
      "100.64.0.1",
      "::1",
      "::",
      "::ffff:127.0.0.1",
      "::ffff:7f00:1",
      "::ffff:192.168.1.1",
      "fd00::1",
      "fd::1",
      "fc::1",
      "fe80::1",
      "fe80:1234::1",
      "fe80::1%eth0",
      // Special-use IPv4 ranges (RFC 6890)
      "0.1.2.3",
      "192.0.0.1",
      "198.18.0.1",
      "198.19.255.254",
      "224.0.0.1",
      "239.255.255.250",
      "240.0.0.1",
      "255.255.255.255",
      // IPv6 transition, embedding, and multicast ranges
      "64:ff9b::7f00:1",
      "64:ff9b::127.0.0.1",
      "64:ff9b:1::10.0.0.1",
      "::ffff:0:7f00:1",
      "::ffff:0:127.0.0.1",
      "::7f00:1",
      "::127.0.0.1",
      "2002:7f00:1::",
      "2002:c0a8:101::1",
      "ff02::1",
      "ff00::1",
    ];
    for (const host of privateHosts) {
      assert.equal(isPrivateHost(host), true, `missed: ${host}`);
    }
  });

  it("leaves public addresses alone", () => {
    for (const host of [
      "8.8.8.8",
      "1.1.1.1",
      "172.32.0.1",
      "11.0.0.1",
      "192.0.1.1",
      "198.20.0.1",
      "223.255.255.255",
      "example.com",
      "::ffff:8.8.8.8",
      "2001:db8::1",
      "2002:0808:0808::1",
    ]) {
      assert.equal(isPrivateHost(host), false, `false positive: ${host}`);
    }
  });
});

describe("assertRemoteUrlPublic", () => {
  const noDns = async () => {
    throw new Error("no DNS in tests");
  };

  it("rejects private literals without needing DNS", async () => {
    for (const url of ["http://127.0.0.1:19824/status", "http://[::ffff:127.0.0.1]/", "localhost:3000"]) {
      await assert.rejects(assertRemoteUrlPublic(url, {}, noDns), /Host not allowed for remote/, `accepted: ${url}`);
    }
  });

  it("rejects hostnames that resolve to a private address", async () => {
    // 127.0.0.1.nip.io and friends answer with loopback; a literal-only check
    // misses every one of them.
    await assert.rejects(
      assertRemoteUrlPublic("http://rebind.example/", {}, async () => ["127.0.0.1"]),
      /rebind\.example \(127\.0\.0\.1\)/,
    );
    await assert.rejects(
      assertRemoteUrlPublic("https://rebind.example/", {}, async () => ["8.8.8.8", "10.1.2.3"]),
      /10\.1\.2\.3/,
    );
    await assert.rejects(
      assertRemoteUrlPublic("https://rebind.example/", {}, async () => ["::ffff:192.168.1.9"]),
      /Host not allowed/,
    );
  });

  it("allows hostnames that resolve to public addresses", async () => {
    await assert.doesNotThrow(() =>
      assertRemoteUrlPublic("https://example.com/", {}, async () => ["93.184.216.34"]),
    );
  });

  it("treats a resolver failure as non-fatal", async () => {
    await assert.doesNotThrow(() => assertRemoteUrlPublic("https://example.com/", {}, noDns));
  });

  it("honours the private-network opt-in", async () => {
    await assert.doesNotThrow(() =>
      assertRemoteUrlPublic("http://127.0.0.1:3000", { BB_ALLOW_PRIVATE_NETWORK_REMOTE: "1" }, noDns),
    );
  });
});

describe("parseHostname", () => {
  it("normalises brackets and case", () => {
    // WHATWG URL rewrites a dotted IPv4 tail into hex.
    assert.equal(parseHostname("http://[::FFFF:127.0.0.1]/"), "::ffff:7f00:1");
    assert.equal(parseHostname("https://Example.COM/x"), "example.com");
    assert.equal(parseHostname("not a url"), null);
  });
});

// ---------------------------------------------------------------------------
// Dispatch-level: remote invokes must not reach CDP
// ---------------------------------------------------------------------------

class FakeCdp {
  readonly tabManager = new TabStateManager();
  readonly targetId = "target-existing";
  readonly connected = true;
  readonly host = "127.0.0.1";
  readonly port = 9222;
  readonly target: CdpTargetInfo = {
    id: this.targetId,
    type: "page",
    title: "Existing",
    url: "https://old.example",
  };
  currentTargetId: string | undefined = this.target.id;
  pageCommands: Array<{ method: string; params: Record<string, unknown> }> = [];
  browserCommands: Array<{ method: string; params: Record<string, unknown> }> = [];
  evaluatedScripts: string[] = [];

  constructor() {
    this.tabManager.addTab(this.target.id);
  }

  async waitUntilReady(): Promise<void> {}

  async attachAndEnable(): Promise<void> {}

  async getTargets(): Promise<CdpTargetInfo[]> {
    return [this.target];
  }

  async ensurePageTarget(): Promise<CdpTargetInfo> {
    return this.target;
  }

  async pageCommand<T = unknown>(_targetId: string, method: string, params: Record<string, unknown> = {}): Promise<T> {
    this.pageCommands.push({ method, params });
    return {} as T;
  }

  async browserCommand<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    this.browserCommands.push({ method, params });
    if (method === "Target.createTarget") return { targetId: this.target.id } as T;
    return {} as T;
  }

  async evaluate<T = unknown>(_targetId?: string, expression?: string): Promise<T> {
    if (typeof expression === "string") {
      this.evaluatedScripts.push(expression);
    }
    return undefined as T;
  }

  async evaluateJsonSafe<T = unknown>(): Promise<T> {
    return undefined as T;
  }
}

function fakeConnection(): CdpConnection {
  return new FakeCdp() as unknown as CdpConnection;
}

describe("dispatchRequest url policy", () => {
  it("rejects a remote open of file:// without touching CDP", async () => {
    const cdp = fakeConnection();
    const response = await dispatchRequest(
      cdp,
      { method: "open", url: "file:///etc/hostname", tabId: "targ" } as Request,
      { source: "hub" },
    );

    assert.ok(response.error, "expected an error response");
    assert.match(response.error!.message, /not allowed for remote/i);
    assert.equal((cdp as unknown as FakeCdp).pageCommands.length, 0);
  });

  it("rejects a remote tab_new of file:// without creating a target", async () => {
    const cdp = fakeConnection();
    const response = await dispatchRequest(
      cdp,
      { method: "tab_new", url: "file:///etc/hostname" } as Request,
      { source: "hub" },
    );

    assert.ok(response.error);
    assert.equal((cdp as unknown as FakeCdp).browserCommands.length, 0);
  });

  it("still allows a local CLI open of file://", async () => {
    const cdp = fakeConnection();
    const response = await dispatchRequest(
      cdp,
      { method: "open", url: "file:///tmp/report.html", tabId: "targ" } as Request,
      { source: "cli" },
    );

    assert.equal(response.error, undefined);
    const navigations = (cdp as unknown as FakeCdp).pageCommands.filter((c) => c.method === "Page.navigate");
    assert.equal(navigations.length, 1);
    assert.equal(navigations[0].params.url, "file:///tmp/report.html");
  });

  it("rejects javascript: navigation for remote and local callers", async () => {
    for (const source of ["cli", "hub"] as const) {
      const cdp = fakeConnection();
      const response = await dispatchRequest(
        cdp,
        { method: "open", url: "javascript:alert(1)", tabId: "targ" } as Request,
        { source },
      );
      assert.ok(response.error, `${source} accepted javascript:`);
      assert.equal((cdp as unknown as FakeCdp).pageCommands.length, 0);
    }
  });

  it("allows ordinary remote https navigation", async () => {
    const cdp = fakeConnection();
    // Literal public IP: no DNS, so the test stays hermetic.
    const response = await dispatchRequest(
      cdp,
      { method: "open", url: "http://8.8.8.8/", tabId: "targ" } as Request,
      { source: "hub" },
    );

    assert.equal(response.error, undefined);
    const navigations = (cdp as unknown as FakeCdp).pageCommands.filter((c) => c.method === "Page.navigate");
    assert.equal(navigations.length, 1);
  });

  it("rejects remote loopback / IPv4-mapped targets before navigating", async () => {
    for (const url of ["http://127.0.0.1:19824/status", "http://[::ffff:127.0.0.1]/", "localhost:3000"]) {
      const cdp = fakeConnection();
      const response = await dispatchRequest(
        cdp,
        { method: "open", url, tabId: "targ" } as Request,
        { source: "hub" },
      );
      assert.ok(response.error, `hub accepted ${url}`);
      assert.match(response.error!.message, /Host not allowed for remote/);
      assert.equal((cdp as unknown as FakeCdp).pageCommands.length, 0, `${url} reached CDP`);
    }
  });

  it("rejects remote tab_new and goto of loopback targets", async () => {
    // `open` is not the only navigation entry point; each one needs the guard.
    const cases: Array<[string, Record<string, unknown>]> = [
      ["tab_new", { method: "tab_new", url: "http://127.0.0.1:9222/json" }],
      ["goto", { method: "goto", url: "127.0.0.1:19824", tabId: "targ" }],
    ];
    for (const [label, request] of cases) {
      const cdp = fakeConnection();
      const response = await dispatchRequest(cdp, request as unknown as Request, { source: "hub" });
      assert.ok(response.error, `${label} accepted a loopback target`);
      assert.match(response.error!.message, /Host not allowed for remote/);
      assert.equal((cdp as unknown as FakeCdp).pageCommands.length, 0, `${label} reached CDP`);
      assert.equal((cdp as unknown as FakeCdp).browserCommands.length, 0, `${label} created a target`);
    }
  });

  it("rejects remote open, goto, tab_new, and download on IPv6 transition, multicast, and special-use IPv4 literals", async () => {
    // download is a sensitive remote command (blocked before URL checks by
    // default); opt in so this test exercises the host/URL policy itself.
    await withSensitiveRemote("1", async () => {
    const blockedUrls = [
      "http://[64:ff9b::7f00:1]/marker",
      "http://[::ffff:0:7f00:1]/marker",
      "http://[::7f00:1]/marker",
      "http://[2002:7f00:1::]/marker",
      "http://[ff02::1]/marker",
      "http://198.18.0.1/marker",
    ];
    for (const url of blockedUrls) {
      const requests: Array<[string, Record<string, unknown>]> = [
        ["open", { method: "open", url, tabId: "targ" }],
        ["goto", { method: "goto", url, tabId: "targ" }],
        ["tab_new", { method: "tab_new", url }],
        ["download", { method: "download", url, path: "blocked-download.bin", tabId: "targ" }],
      ];
      for (const [label, request] of requests) {
        const cdp = fakeConnection();
        const response = await dispatchRequest(cdp, request as unknown as Request, { source: "hub" });
        assert.ok(response.error, `${label} accepted ${url}`);
        assert.match(response.error!.message, /Host not allowed for remote/);
        assert.equal((cdp as unknown as FakeCdp).pageCommands.length, 0, `${label} reached CDP for ${url}`);
        assert.equal((cdp as unknown as FakeCdp).browserCommands.length, 0, `${label} created a target for ${url}`);
      }
    }
    });
  });

  it("rejects remote download when hostname resolves to loopback or private IP without touching CDP", async () => {
    // Same as above: enable the remote download opt-in so the DNS guard runs.
    await withSensitiveRemote("1", async () => {
    for (const resolved of [["127.0.0.1"], ["::1"], ["10.0.0.5"], ["64:ff9b::7f00:1"]]) {
      const cdp = fakeConnection();
      const response = await dispatchRequest(
        cdp,
        { method: "download", url: "http://internal-target.example/marker", path: "ssrf-download.bin", tabId: "targ" } as Request,
        { source: "hub", resolveAddresses: async () => resolved },
      );
      assert.ok(response.error, `hub download accepted hostname resolving to ${resolved.join(",")}`);
      assert.match(response.error!.message, /Host not allowed for remote/);
      const networkLoads = (cdp as unknown as FakeCdp).pageCommands.filter(
        (c) => c.method === "Network.loadNetworkResource",
      );
      assert.equal(networkLoads.length, 0);
      assert.equal((cdp as unknown as FakeCdp).pageCommands.length, 0);
    }
    });
  });

  it("rejects a remote javascript: url that looks like host:port", async () => {
    const cdp = fakeConnection();
    const payload = "javascript:0/(window.__pwn=6)";
    const response = await dispatchRequest(
      cdp,
      { method: "open", url: payload, tabId: "targ" } as Request,
      { source: "hub" },
    );
    assert.ok(response.error, "hub accepted javascript: disguised as host:port");
    assert.equal((cdp as unknown as FakeCdp).pageCommands.length, 0);
  });

  it("rejects port-shaped denied schemes on open and goto without touching CDP", async () => {
    // Issue #141: `javascript:0/x`, `data:80/x`, `webcal:1/x` match
    // `host:port`, but the token before the colon is a known denied scheme.
    // They must pass through the normalizer unchanged, then be refused by the
    // guard before any target is created or navigation is issued.
    const payloads = ["javascript:0/(window.__pwn=6)", "data:80/x", "webcal:1/x"];
    for (const source of ["cli", "hub"] as const) {
      for (const payload of payloads) {
        for (const method of ["open", "goto"] as const) {
          const cdp = fakeConnection();
          const response = await dispatchRequest(
            cdp,
            { method, url: payload, tabId: "targ" } as Request,
            { source },
          );
          assert.ok(response.error, `${source}/${method} accepted ${payload}`);
          assert.match(response.error!.message, /Scheme not allowed/);
          assert.equal((cdp as unknown as FakeCdp).pageCommands.length, 0, `${payload} reached CDP`);
          assert.equal((cdp as unknown as FakeCdp).browserCommands.length, 0, `${payload} created a target`);
        }
      }
    }
  });

  it("keeps about:blank and file:// intact for goto", async () => {
    const cdp = fakeConnection();

    const about = await dispatchRequest(
      cdp,
      { method: "goto", url: "about:blank", tabId: "targ" } satisfies Request,
      { source: "cli" },
    );
    assert.equal(about.error, undefined);
    let navigations = (cdp as unknown as FakeCdp).pageCommands.filter((c) => c.method === "Page.navigate");
    assert.equal(navigations[navigations.length - 1].params.url, "about:blank");

    const file = await dispatchRequest(
      cdp,
      { method: "goto", url: "file:///tmp/report.html", tabId: "targ" } satisfies Request,
      { source: "cli" },
    );
    assert.equal(file.error, undefined);
    navigations = (cdp as unknown as FakeCdp).pageCommands.filter((c) => c.method === "Page.navigate");
    assert.equal(navigations[navigations.length - 1].params.url, "file:///tmp/report.html");
  });

  it("lets local CLI open loopback dev servers", async () => {
    const cdp = fakeConnection();
    const response = await dispatchRequest(
      cdp,
      { method: "goto", url: "localhost:3000/app", tabId: "targ" } as Request,
      { source: "cli" },
    );

    assert.equal(response.error, undefined);
    const navigations = (cdp as unknown as FakeCdp).pageCommands.filter((c) => c.method === "Page.navigate");
    assert.equal(navigations.length, 1);
    assert.equal(navigations[0].params.url, "https://localhost:3000/app");
  });

  it("rejects eval with injected domain values for both cli and hub without creating a target", async () => {
    const injectedDomains = [
      "127.0.0.1:19824/status#marker",
      "attacker.com@internal:8080/path",
      "example.com/path?a=1",
      "https://example.com",
      "example.com:443",
      "example.com?foo=bar",
      "example.com#frag",
      "example.com extra",
      "   ",
      "[::1]",
      "..",
      "example.com..",
      "127.1",
    ];
    for (const source of ["cli", "hub"] as const) {
      const check = async () => {
        for (const domain of injectedDomains) {
          const cdp = fakeConnection();
          const response = await dispatchRequest(
            cdp,
            { method: "eval", domain, script: "1+1" } as Request,
            { source },
          );
          assert.ok(response.error, `${source} accepted injected domain ${JSON.stringify(domain)}`);
          assert.match(response.error!.message, /Invalid domain/);
          assert.equal((cdp as unknown as FakeCdp).browserCommands.length, 0, `${source}/${domain} called Target.createTarget`);
          assert.equal((cdp as unknown as FakeCdp).pageCommands.length, 0, `${source}/${domain} reached page CDP`);
        }
      };
      // Hub eval is refused before dispatch unless the operator opts into
      // sensitive remote commands; opt in here so domain validation is exercised.
      if (source === "hub") await withSensitiveRemote("1", check);
      else await check();
    }
  });

  it("rejects remote eval domain routing to loopback hosts when private-network opt-in is unset", async () => {
    const previous = process.env.BB_ALLOW_PRIVATE_NETWORK_REMOTE;
    delete process.env.BB_ALLOW_PRIVATE_NETWORK_REMOTE;
    try {
      await withSensitiveRemote("1", async () => {
        for (const domain of ["127.0.0.1", "localhost", "localhost.", "LOCALHOST"]) {
          const cdp = fakeConnection();
          const response = await dispatchRequest(
            cdp,
            { method: "eval", domain, script: "1+1" } as Request,
            { source: "hub" },
          );
          assert.ok(response.error, `hub eval accepted private domain ${domain}`);
          assert.match(response.error!.message, /Host not allowed for remote/);
          assert.equal((cdp as unknown as FakeCdp).browserCommands.length, 0, `hub eval ${domain} called Target.createTarget`);
        }
      });
    } finally {
      if (previous === undefined) delete process.env.BB_ALLOW_PRIVATE_NETWORK_REMOTE;
      else process.env.BB_ALLOW_PRIVATE_NETWORK_REMOTE = previous;
    }
  });

  it("normalizes mixed-case and trailing-dot eval domains when matching existing tabs", async () => {
    for (const domain of ["OLD.EXAMPLE", "old.example.", "  Old.Example.  "]) {
      const cdp = fakeConnection();
      const response = await dispatchRequest(
        cdp,
        { method: "eval", domain, script: "1+1" } as Request,
        { source: "cli" },
      );
      assert.equal(response.error, undefined, `valid domain ${JSON.stringify(domain)} was rejected: ${response.error?.message}`);
      assert.equal((cdp as unknown as FakeCdp).browserCommands.length, 0, `valid domain ${JSON.stringify(domain)} unexpectedly created a target`);
    }
  });
});

// ---------------------------------------------------------------------------
// Hub layer: the gate must live on the real invoke/data entry points
// ---------------------------------------------------------------------------

/** Captures what HubBridge pushes back to the Hub. */
class CaptureQueue {
  readonly messages: any[] = [];
  push(message: unknown): void {
    this.messages.push(message);
  }
  /** The single result payload of an invoke or data command. */
  result(): { case?: string; value?: { requestId?: string; error?: { message?: string } } } {
    const payload = this.messages[0]?.payload;
    assert.ok(payload, "bridge produced no result");
    return payload;
  }
  errorMessage(): string {
    const payload = this.result();
    return payload.value?.error?.message ?? "";
  }
}

function makeBridge(): { bridge: HubBridge; cdp: FakeCdp } {
  const fake = new FakeCdp();
  const bridge = new HubBridge({ hubUrl: "http://127.0.0.1:1", cdp: fake as unknown as CdpConnection });
  return { bridge, cdp: fake };
}

async function invoke(
  bridge: HubBridge,
  inv: Record<string, unknown>,
): Promise<CaptureQueue> {
  const queue = new CaptureQueue();
  // handleInvoke expects the protobuf bytes field, not a string.
  const input = typeof inv.input === "string" ? new TextEncoder().encode(inv.input) : inv.input;
  await (bridge as unknown as { handleInvoke: (q: unknown, i: unknown) => Promise<void> }).handleInvoke(
    queue,
    { requestId: "req-1", clipName: "browser", command: "open", ...inv, input },
  );
  return queue;
}

async function sendData(bridge: HubBridge, cmd: Record<string, unknown>): Promise<CaptureQueue> {
  const queue = new CaptureQueue();
  await (bridge as unknown as { handleData: (q: unknown, c: unknown) => Promise<void> }).handleData(
    queue,
    { requestId: "req-2", clipName: "browser", operation: "list", path: "", ...cmd },
  );
  return queue;
}

async function withClipToken<T>(token: string | undefined, fn: () => Promise<T>): Promise<T> {
  const previous = process.env.BB_CLIP_TOKEN;
  if (token === undefined) delete process.env.BB_CLIP_TOKEN;
  else process.env.BB_CLIP_TOKEN = token;
  try {
    return await fn();
  } finally {
    if (previous === undefined) delete process.env.BB_CLIP_TOKEN;
    else process.env.BB_CLIP_TOKEN = previous;
  }
}

describe("HubBridge invoke gate", () => {
  it("refuses an invoke with the wrong clip token", async () => {
    await withClipToken("s3cret", async () => {
      const { bridge, cdp } = makeBridge();
      const queue = await invoke(bridge, { clipToken: "wrong", input: '{"url":"http://8.8.8.8/"}' });
      assert.match(queue.errorMessage(), /Invalid clip token/);
      assert.equal(cdp.pageCommands.length, 0);
    });
  });

  it("refuses an invoke with no clip token when one is configured", async () => {
    await withClipToken("s3cret", async () => {
      const { bridge } = makeBridge();
      const queue = await invoke(bridge, { input: '{"url":"http://8.8.8.8/"}' });
      assert.match(queue.errorMessage(), /Invalid clip token/);
    });
  });

  it("refuses state-leaking commands even with a valid token", async () => {
    await withClipToken("s3cret", async () => {
      for (const command of ["cookies", "eval", "network", "source", "console"]) {
        const { bridge, cdp } = makeBridge();
        const queue = await invoke(bridge, { clipToken: "s3cret", command, input: "{}" });
        assert.match(queue.errorMessage(), /not available to remote callers/, `${command} was allowed`);
        assert.equal(cdp.pageCommands.length, 0);
        assert.equal(cdp.browserCommands.length, 0);
      }
    });
  });

  it("runs an allowed command through the hub-sourced dispatch path", async () => {
    await withClipToken("s3cret", async () => {
      const { bridge, cdp } = makeBridge();
      const queue = await invoke(bridge, { clipToken: "s3cret", input: '{"url":"http://8.8.8.8/","tab":"targ"}' });
      assert.equal(queue.errorMessage(), "");
      const navigations = cdp.pageCommands.filter((c) => c.method === "Page.navigate");
      assert.equal(navigations.length, 1);
      assert.equal(navigations[0].params.url, "http://8.8.8.8/");
    });
  });

  it("applies the remote host policy to allowed commands", async () => {
    const { bridge, cdp } = makeBridge();
    const queue = await invoke(bridge, { input: '{"url":"http://127.0.0.1:19824/status","tab":"targ"}' });
    assert.match(queue.errorMessage(), /Host not allowed for remote/);
    assert.equal(cdp.pageCommands.length, 0);
  });

  it("prevents caller input.method from overwriting request.method in executeBrowserCommand", async () => {
    const { bridge, cdp } = makeBridge();
    const exec = bridge as unknown as {
      executeBrowserCommand: (cmdName: string, input: Record<string, unknown>) => Promise<Record<string, unknown>>;
    };

    const snapResult = await exec.executeBrowserCommand("snap", { method: "eval", script: "1+1" });
    assert.ok("snapshotData" in snapResult, "expected snap result, not eval");
    assert.equal(
      cdp.evaluatedScripts.some((s) => s.includes("1+1")),
      false,
      "attacker script must never be evaluated",
    );
    assert.equal(
      cdp.pageCommands.some((c) => c.method === "Runtime.evaluate"),
      false,
      "Runtime.evaluate must not be invoked via method override",
    );

    // Also verify via handleInvoke with cookies override payload
    const queue = await invoke(bridge, {
      command: "snap",
      input: JSON.stringify({ method: "cookies", script: "1+1" }),
    });
    assert.equal(queue.errorMessage(), "");
    assert.equal(
      cdp.pageCommands.some((c) => c.method === "Network.getCookies"),
      false,
      "Network.getCookies must not be invoked via method override",
    );
  });
});

async function withSensitiveRemote<T>(value: string | undefined, fn: () => Promise<T>): Promise<T> {
  const previous = process.env.BB_ALLOW_SENSITIVE_REMOTE;
  if (value === undefined) delete process.env.BB_ALLOW_SENSITIVE_REMOTE;
  else process.env.BB_ALLOW_SENSITIVE_REMOTE = value;
  try {
    return await fn();
  } finally {
    if (previous === undefined) delete process.env.BB_ALLOW_SENSITIVE_REMOTE;
    else process.env.BB_ALLOW_SENSITIVE_REMOTE = previous;
  }
}

describe("dispatchRequest hub command authorization", () => {
  it("rejects sensitive commands for hub callers when BB_ALLOW_SENSITIVE_REMOTE is unset", async () => {
    await withSensitiveRemote(undefined, async () => {
      const cdp = fakeConnection();
      const response = await dispatchRequest(
        cdp,
        { method: "eval", script: "1+1" } as Request,
        { source: "hub" },
      );

      assert.ok(response.error, "expected remote policy error");
      assert.match(response.error!.message, /not available to remote callers/);
      assert.equal((cdp as unknown as FakeCdp).pageCommands.length, 0);
      assert.equal((cdp as unknown as FakeCdp).browserCommands.length, 0);
      assert.equal((cdp as unknown as FakeCdp).evaluatedScripts.length, 0);
    });
  });

  it("allows sensitive commands for hub callers when BB_ALLOW_SENSITIVE_REMOTE=1", async () => {
    await withSensitiveRemote("1", async () => {
      const cdp = fakeConnection();
      const response = await dispatchRequest(
        cdp,
        { method: "network", action: "requests" } as Request,
        { source: "hub" },
      );
      assert.equal(response.error, undefined);
    });
  });

  it("keeps full access for local CLI callers when BB_ALLOW_SENSITIVE_REMOTE is unset", async () => {
    await withSensitiveRemote(undefined, async () => {
      const cdp = fakeConnection();
      const response = await dispatchRequest(
        cdp,
        { method: "network", action: "requests" } as Request,
        { source: "cli" },
      );
      assert.equal(response.error, undefined);
    });
  });
});

describe("Hub network and trace filter schemas and mapping", () => {
  it("publishes httpMethod on network and traceType on trace in commandToJsonSchema", () => {
    const networkSchema = JSON.parse(commandToJsonSchema(getCommand("network")!)) as {
      properties: Record<string, unknown>;
    };
    assert.ok("httpMethod" in networkSchema.properties, "network schema must publish httpMethod");
    assert.equal("method" in networkSchema.properties, false, "network schema must not publish method");

    const traceSchema = JSON.parse(commandToJsonSchema(getCommand("trace")!)) as {
      properties: Record<string, unknown>;
    };
    assert.ok("traceType" in traceSchema.properties, "trace schema must publish traceType");
    assert.equal("type" in traceSchema.properties, false, "trace schema must not publish type");
  });

  it("maps canonical httpMethod and legacy method on Hub network calls", async () => {
    await withSensitiveRemote("1", async () => {
      const { bridge, cdp } = makeBridge();
      const tab = cdp.tabManager.getTab(cdp.targetId)!;
      tab.addNetworkRequest("req-get", {
        url: "https://api.example/items",
        method: "GET",
        type: "Fetch",
        timestamp: 1000,
      });
      tab.addNetworkRequest("req-post", {
        url: "https://api.example/items",
        method: "POST",
        type: "Fetch",
        timestamp: 1001,
      });

      const exec = bridge as unknown as {
        executeBrowserCommand: (
          cmdName: string,
          input: Record<string, unknown>,
        ) => Promise<{ networkRequests?: Array<{ method: string; url: string }> }>;
      };

      // Canonical httpMethod
      const canonical = await exec.executeBrowserCommand("network", {
        action: "requests",
        httpMethod: "POST",
      });
      assert.equal(canonical.networkRequests?.length, 1);
      assert.equal(canonical.networkRequests?.[0].method, "POST");

      // Legacy method
      const legacy = await exec.executeBrowserCommand("network", {
        action: "requests",
        method: "GET",
      });
      assert.equal(legacy.networkRequests?.length, 1);
      assert.equal(legacy.networkRequests?.[0].method, "GET");

      // Canonical wins when both are provided
      const both = await exec.executeBrowserCommand("network", {
        action: "requests",
        httpMethod: "POST",
        method: "GET",
      });
      assert.equal(both.networkRequests?.length, 1);
      assert.equal(both.networkRequests?.[0].method, "POST");
    });
  });

  it("maps canonical traceType and legacy type on Hub trace calls", async () => {
    await withSensitiveRemote("1", async () => {
      const { bridge, cdp } = makeBridge();
      cdp.tabManager.traceStart(cdp.targetId);
      const shortId = cdp.tabManager.getTab(cdp.targetId)!.shortId;
      cdp.tabManager.tracePush({
        seq: 1,
        ts: 1000,
        tab: shortId,
        type: "request",
        requestId: "r1",
        method: "GET",
        url: "https://api.example/a",
        resourceType: "Fetch",
      });
      cdp.tabManager.tracePush({
        seq: 2,
        ts: 1001,
        tab: shortId,
        type: "navigation",
        url: "https://api.example/b",
      });

      const exec = bridge as unknown as {
        executeBrowserCommand: (
          cmdName: string,
          input: Record<string, unknown>,
        ) => Promise<{ traceEvents?: Array<{ type: string }> }>;
      };

      // Canonical traceType
      const canonical = await exec.executeBrowserCommand("trace", {
        action: "events",
        traceType: "request",
      });
      assert.equal(canonical.traceEvents?.length, 1);
      assert.equal(canonical.traceEvents?.[0].type, "request");

      // Legacy type
      const legacy = await exec.executeBrowserCommand("trace", {
        action: "events",
        type: "navigation",
      });
      assert.equal(legacy.traceEvents?.length, 1);
      assert.equal(legacy.traceEvents?.[0].type, "navigation");

      // Canonical wins when both are provided
      const both = await exec.executeBrowserCommand("trace", {
        action: "events",
        traceType: "request",
        type: "navigation",
      });
      assert.equal(both.traceEvents?.length, 1);
      assert.equal(both.traceEvents?.[0].type, "request");
    });
  });
});

describe("HubBridge data gate", () => {
  it("refuses data I/O with a configured token, with a diagnosable error", async () => {
    await withClipToken("s3cret", async () => {
      const { bridge } = makeBridge();
      // Wire shape: pinix.v2.DataCommand has no clip_token field — do not add
      // one to this object; the old false-positive test injected it in-process.
      const queue = await sendData(bridge, {});
      const message = queue.errorMessage();
      assert.notEqual(message, "", "expected a refusal error");
      assert.match(message, /DataCommand/);
      assert.match(message, /clip_token/);
      assert.doesNotMatch(message, /Invalid clip token/);
    });
  });

  it("still refuses when an in-process clipToken is attached", async () => {
    await withClipToken("s3cret", async () => {
      const { bridge } = makeBridge();
      // The wire never carries this field, so a process-injected copy must not
      // pass the gate even when its value matches the configured token.
      const queue = await sendData(bridge, { clipToken: "s3cret" });
      const message = queue.errorMessage();
      assert.match(message, /DataCommand/);
      assert.doesNotMatch(message, /Invalid clip token/);
    });
  });

  it("keeps clip data paths inside the per-clip directory", async () => {
    await withClipToken(undefined, async () => {
      // Forward slashes traverse on every platform; backslashes only do on
      // Windows, where `path.resolve` treats them as separators.
      const payloads: Array<[string, string]> = [
        ["clipName", "../../evil"],
        ["path", "../../../etc/passwd"],
        ["path", "../../windows"],
        ["path", "/etc/passwd"],
      ];
      if (process.platform === "win32") {
        payloads.push(["path", "..\\..\\windows"], ["path", "C:\\Windows\\win.ini"]);
      }
      for (const [field, value] of payloads) {
        const { bridge } = makeBridge();
        const queue = await sendData(bridge, { [field]: value });
        assert.notEqual(queue.errorMessage(), "", `${field}=${value} was accepted`);
        assert.match(queue.errorMessage(), /Invalid clip name|escapes|Unknown clip/i, `${field}=${value}`);
      }
    });
  });

  it("refuses data I/O for a clip this daemon does not serve", async () => {
    await withClipToken(undefined, async () => {
      const { bridge } = makeBridge();
      const queue = await sendData(bridge, { clipName: "some-other-clip", operation: "delete", path: "state.json" });
      assert.match(queue.errorMessage(), /Unknown clip/);
    });
  });
});

// ---------------------------------------------------------------------------
// Daemon HTTP surface: cross-origin callers must be refused
// ---------------------------------------------------------------------------

describe("isLoopbackOrigin", () => {
  it("accepts only http(s) loopback origins", () => {
    for (const origin of ["http://127.0.0.1:3000", "http://localhost", "https://[::1]:8443"]) {
      assert.equal(isLoopbackOrigin(origin), true, `rejected ${origin}`);
    }
    for (const origin of [
      "https://evil.example",
      "null",
      "file://",
      "http://127.0.0.1.evil.example",
      "chrome-extension://abcdef",
    ]) {
      assert.equal(isLoopbackOrigin(origin), false, `accepted ${origin}`);
    }
  });
});

describe("daemon http server CORS", () => {
  it("403s a non-loopback Origin and keeps serving the CLI", async () => {
    const server = new HttpServer({
      host: "127.0.0.1",
      port: 0,
      cdp: fakeConnection(),
    });
    await server.start();
    const bound = (server as unknown as { server: { address(): { port: number } } }).server.address();
    const base = `http://127.0.0.1:${bound.port}`;
    try {
      const crossOrigin = await fetch(`${base}/status`, { headers: { Origin: "https://evil.example" } });
      assert.equal(crossOrigin.status, 403);
      assert.equal(crossOrigin.headers.get("access-control-allow-origin"), null);

      const local = await fetch(`${base}/status`, { headers: { Origin: "http://localhost:3000" } });
      assert.equal(local.status, 200);
      assert.equal(local.headers.get("access-control-allow-origin"), "http://localhost:3000");
      assert.notEqual(local.headers.get("access-control-allow-origin"), "*");

      const noOrigin = await fetch(`${base}/status`);
      assert.equal(noOrigin.status, 200, "local CLI requests must keep working");
    } finally {
      await server.stop();
    }
  });

  it("rejects POST /command eval with injected domain without calling Target.createTarget", async () => {
    const cdp = fakeConnection();
    const token = "verify-token";
    const server = new HttpServer({
      host: "127.0.0.1",
      port: 0,
      token,
      cdp,
    });
    await server.start();
    const bound = (server as unknown as { server: { address(): { port: number } } }).server.address();
    const base = `http://127.0.0.1:${bound.port}`;
    try {
      const resp = await fetch(`${base}/command`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          id: "verify-1",
          method: "eval",
          domain: "127.0.0.1:19824/status#marker",
          script: "1+1",
        }),
      });
      const body = (await resp.json()) as { error?: { message?: string } };
      assert.ok(body.error, "expected error response for injected domain");
      assert.match(body.error.message ?? "", /Invalid domain/);
      assert.equal((cdp as unknown as FakeCdp).browserCommands.length, 0, "injected domain called Target.createTarget");
    } finally {
      await server.stop();
    }
  });
});

describe("daemon http server auth", () => {
  it("accepts valid bearer tokens and rejects missing or invalid tokens with 401", async () => {
    const token = "test-secret-token-123";
    const server = new HttpServer({
      host: "127.0.0.1",
      port: 0,
      token,
      cdp: fakeConnection(),
      portFallback: false,
    });
    await server.start();
    const base = `http://127.0.0.1:${server.boundPort}`;
    try {
      const valid = await fetch(`${base}/status`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      assert.equal(valid.status, 200);

      const preflight = await fetch(`${base}/status`, {
        method: "OPTIONS",
        headers: { Origin: "http://localhost:3000" },
      });
      assert.equal(preflight.status, 204);

      const missing = await fetch(`${base}/status`);
      assert.equal(missing.status, 401);
      assert.deepEqual(await missing.json(), { error: "Unauthorized" });

      const invalidHeaders = [
        "",
        "Bearer ",
        `Bearer ${token.slice(0, 6)}`,
        `Bearer ${token}-extra`,
        `Bearer  ${token}`,
        `Basic ${token}`,
        "Bearer wrong-token",
      ];
      for (const header of invalidHeaders) {
        const res = await fetch(`${base}/status`, {
          headers: { Authorization: header },
        });
        assert.equal(res.status, 401, `expected 401 for Authorization=${JSON.stringify(header)}`);
        assert.deepEqual(await res.json(), { error: "Unauthorized" });
      }

      const unauthedCommand = await fetch(`${base}/command`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer wrong" },
        body: JSON.stringify({ method: "tab_list" }),
      });
      assert.equal(unauthedCommand.status, 401);

      const authedCommand = await fetch(`${base}/command`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ method: "tab_list" }),
      });
      assert.equal(authedCommand.status, 200);

      const unauthedShutdown = await fetch(`${base}/shutdown`, { method: "POST" });
      assert.equal(unauthedShutdown.status, 401);
    } finally {
      await server.stop();
    }
  });

  it("allows unauthenticated requests when no token is configured", async () => {
    const server = new HttpServer({
      host: "127.0.0.1",
      port: 0,
      cdp: fakeConnection(),
      portFallback: false,
    });
    await server.start();
    const base = `http://127.0.0.1:${server.boundPort}`;
    try {
      const res = await fetch(`${base}/status`);
      assert.equal(res.status, 200);
    } finally {
      await server.stop();
    }
  });
});
