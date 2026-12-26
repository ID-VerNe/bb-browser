import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  deleteVaultProfile,
  getVaultProfile,
  listVaultProfiles,
  saveVaultProfile,
  VAULT_FILE_NAME,
  type Request,
} from "@bb-browser/shared";
import {
  assertHubCommandAllowed,
  assertDomainAllowed,
  generateContentBoundaryNonce,
  isHostAllowed,
  isSubresourceUrlAllowed,
  parseAllowedDomains,
  wrapWithContentBoundary,
} from "../security.js";
import { createRoute, planPausedRequest, toFetchPatterns } from "../network-routes.js";
import { dispatchRequest } from "../command-dispatch.js";
import type { CdpConnection, CdpTargetInfo } from "../cdp-connection.js";
import { TabStateManager } from "../tab-state.js";

function withTempVault<T>(fn: (vaultDir: string) => T | Promise<T>): Promise<T> {
  const dir = mkdtempSync(path.join(tmpdir(), "bb-vault-test-"));
  return Promise.resolve(fn(dir)).finally(() => {
    rmSync(dir, { recursive: true, force: true });
  });
}

describe("AES-256-GCM Auth Vault", () => {
  it("encrypts, decrypts, lists without plaintext password, and deletes profiles", async () => {
    await withTempVault((vaultDir) => {
      const vaultOpts = {
        vaultDir,
        env: { BB_AUTH_VAULT_KEY: "test-master-secret-key-12345" },
        disableKeychain: true,
      };
      const secretPassword = "S3cr3t!Password#999";

      const saved = saveVaultProfile(
        {
          name: "github-test",
          url: "https://github.com/login",
          username: "octocat",
          password: secretPassword,
        },
        vaultOpts,
      );

      assert.equal(saved.name, "github-test");
      assert.equal(saved.origin, "https://github.com");
      assert.equal(saved.username, "octocat");
      assert.equal(saved.hasPassword, true);
      assert.equal("password" in saved, false);

      // Verify on-disk file is encrypted and has 0600 permissions on POSIX
      const vaultFile = path.join(vaultDir, VAULT_FILE_NAME);
      const rawContent = readFileSync(vaultFile, "utf8");
      assert.equal(rawContent.includes(secretPassword), false);
      assert.equal(rawContent.includes("octocat"), false);
      if (process.platform !== "win32") {
        assert.equal(statSync(vaultFile).mode & 0o777, 0o600);
      }

      // List returns masked summaries without password
      const profiles = listVaultProfiles(vaultOpts);
      assert.equal(profiles.length, 1);
      assert.equal(profiles[0].name, "github-test");
      assert.equal(JSON.stringify(profiles).includes(secretPassword), false);

      // Decrypt succeeds with matching key
      const loaded = getVaultProfile("github-test", vaultOpts);
      assert.ok(loaded);
      assert.equal(loaded.username, "octocat");
      assert.equal(loaded.password, secretPassword);
      assert.equal(loaded.origin, "https://github.com");

      // Wrong key fails decryption (GCM auth tag mismatch)
      assert.throws(
        () =>
          getVaultProfile("github-test", {
            vaultDir,
            env: { BB_AUTH_VAULT_KEY: "wrong-key" },
            disableKeychain: true,
          }),
        /Failed to decrypt auth vault/,
      );

      // Tampered ciphertext fails decryption
      const parsed = JSON.parse(rawContent) as { ciphertext: string };
      const buf = Buffer.from(parsed.ciphertext, "base64");
      buf[0] ^= 0xff;
      const tampered = JSON.stringify({ ...parsed, ciphertext: buf.toString("base64") });
      writeFileSync(vaultFile, tampered, { mode: 0o600 });
      assert.throws(
        () => listVaultProfiles(vaultOpts),
        /Failed to decrypt auth vault/,
      );

      // Restore valid file and test delete
      writeFileSync(vaultFile, rawContent, { mode: 0o600 });
      assert.equal(deleteVaultProfile("github-test", vaultOpts), true);
      assert.equal(deleteVaultProfile("github-test", vaultOpts), false);
      assert.deepEqual(listVaultProfiles(vaultOpts), []);
    });
  });

  it("fails closed when vault.enc has overly permissive POSIX mode", async () => {
    if (process.platform === "win32") return;
    await withTempVault((vaultDir) => {
      const vaultOpts = {
        vaultDir,
        env: { BB_AUTH_VAULT_KEY: "test-key" },
        disableKeychain: true,
      };
      saveVaultProfile(
        {
          name: "site",
          url: "https://example.com/login",
          username: "alice",
          password: "secret",
        },
        vaultOpts,
      );

      const vaultFile = path.join(vaultDir, VAULT_FILE_NAME);
      chmodSync(vaultFile, 0o644);

      assert.throws(
        () => listVaultProfiles(vaultOpts),
        /insecure permissions \(0644\); expected 0600/,
      );
      assert.throws(
        () => getVaultProfile("site", vaultOpts),
        /insecure permissions \(0644\); expected 0600/,
      );
    });
  });

  it("denies auth commands for remote Hub callers by default", () => {
    assert.throws(
      () => assertHubCommandAllowed("auth", {}),
      /not available to remote callers/,
    );
  });
});

describe("--allowed-domains policy & sub-resource blocking", () => {
  it("parses exact hostnames and dot-separated wildcards and rejects invalid patterns", () => {
    assert.deepEqual(
      parseAllowedDomains("Example.COM, *.sub.example.com, 127.0.0.1"),
      ["example.com", "*.sub.example.com", "127.0.0.1"],
    );

    assert.throws(() => parseAllowedDomains("*"), /Invalid --allowed-domains/);
    assert.throws(() => parseAllowedDomains("*example.com"), /Invalid --allowed-domains/);
    assert.throws(() => parseAllowedDomains("https://example.com"), /Invalid --allowed-domains/);
    assert.throws(() => parseAllowedDomains("example.com/path"), /Invalid --allowed-domains/);
    assert.throws(() => parseAllowedDomains("example.com:8080"), /Invalid --allowed-domains/);
  });

  it("matches exact hostnames and dot-separated subdomains only (never substrings)", () => {
    const allowed = parseAllowedDomains("example.com,*.trusted.org");

    assert.equal(isHostAllowed("example.com", allowed), true);
    assert.equal(isHostAllowed("EXAMPLE.COM.", allowed), true);
    assert.equal(isHostAllowed("sub.example.com", allowed), false);
    assert.equal(isHostAllowed("notexample.com", allowed), false);
    assert.equal(isHostAllowed("example.com.evil.com", allowed), false);

    assert.equal(isHostAllowed("api.trusted.org", allowed), true);
    assert.equal(isHostAllowed("a.b.trusted.org", allowed), true);
    assert.equal(isHostAllowed("trusted.org", allowed), false);
    assert.equal(isHostAllowed("untrusted.org", allowed), false);

    assert.throws(
      () => assertDomainAllowed("https://notexample.com/page", allowed),
      /blocked by --allowed-domains/,
    );
    assert.doesNotThrow(() => assertDomainAllowed("https://api.trusted.org/v1", allowed));
  });

  it("blocks disallowed sub-resources in Fetch interception while allowing allowlisted hosts and data/blob", () => {
    const allowed = parseAllowedDomains("example.com,*.cdn.example.com");

    assert.equal(isSubresourceUrlAllowed("https://example.com/app.js", allowed), true);
    assert.equal(isSubresourceUrlAllowed("https://static.cdn.example.com/a.css", allowed), true);
    assert.equal(isSubresourceUrlAllowed("https://evil.com/steal.js", allowed), false);
    assert.equal(isSubresourceUrlAllowed("wss://evil.com/ws", allowed), false);
    assert.equal(isSubresourceUrlAllowed("data:image/png;base64,AAAA", allowed), true);
    assert.equal(isSubresourceUrlAllowed("blob:https://example.com/123", allowed), true);

    // Fetch patterns include wildcard "*" when allowedDomains is active
    assert.deepEqual(toFetchPatterns([], allowed), [{ urlPattern: "*", requestStage: "Request" }]);

    // Disallowed sub-resource is aborted even when no user route matches
    assert.deepEqual(
      planPausedRequest([], "https://evil.com/track.js", "Script", allowed),
      { action: "abort", blockedByAllowlist: true },
    );
    // Allowlisted sub-resource continues when no user route matches
    assert.deepEqual(
      planPausedRequest([], "https://static.cdn.example.com/app.js", "Script", allowed),
      { action: "continue" },
    );

    // Allowlist takes priority over matching (pattern, resourceType) fulfill routes on disallowed hosts,
    // while allowed hosts still match user (pattern, resourceType) rules
    const routes = [createRoute("*/api/*", { body: '{"ok":true}', resourceType: "fetch" })];
    assert.deepEqual(
      planPausedRequest(routes, "https://evil.com/api/leak", "Fetch", allowed),
      { action: "abort", blockedByAllowlist: true },
    );
    assert.equal(
      planPausedRequest(routes, "https://example.com/api/data", "Fetch", allowed).action,
      "fulfill",
    );
    assert.equal(
      planPausedRequest(routes, "https://example.com/api/data", "Image", allowed).action,
      "continue",
    );
  });

  it("enforces --allowed-domains on navigation for both CLI and Hub callers", async () => {
    const tabManager = new TabStateManager();
    const target: CdpTargetInfo = { id: "t1", type: "page", title: "Home", url: "https://example.com/" };
    tabManager.addTab("t1");
    const cdp = {
      tabManager,
      allowedDomains: parseAllowedDomains("example.com"),
      currentTargetId: "t1",
      getTargets: async () => [target],
      ensurePageTarget: async () => target,
      attachAndEnable: async () => "s1",
      browserCommand: async () => ({ targetId: "t2" }),
      pageCommand: async () => ({}),
    } as unknown as CdpConnection;

    // CLI caller blocked on disallowed domain
    const cliBlocked = await dispatchRequest(
      cdp,
      { method: "goto", url: "https://evil.com/", tabId: "t1" } satisfies Request,
      { source: "cli" },
    );
    assert.match(cliBlocked.error?.message ?? "", /blocked by --allowed-domains/);

    // Hub caller also blocked on disallowed domain
    const hubBlocked = await dispatchRequest(
      cdp,
      { method: "open", url: "https://evil.com/" } satisfies Request,
      { source: "hub" },
    );
    assert.match(hubBlocked.error?.message ?? "", /blocked by --allowed-domains/);

    // CLI caller allowed on allowlisted domain
    const cliAllowed = await dispatchRequest(
      cdp,
      { method: "goto", url: "https://example.com/docs", tabId: "t1" } satisfies Request,
      { source: "cli" },
    );
    assert.equal(cliAllowed.error, undefined);
  });
});

describe("--content-boundaries & auth login dispatch", () => {
  it("generates unique CSPRNG nonces and wraps untrusted content markers", () => {
    const n1 = generateContentBoundaryNonce();
    const n2 = generateContentBoundaryNonce();
    assert.equal(n1.length, 32);
    assert.notEqual(n1, n2);

    const wrapped = wrapWithContentBoundary("hello world", n1);
    assert.equal(
      wrapped,
      `<<<BB_BROWSER_UNTRUSTED_CONTENT nonce="${n1}">>>\nhello world\n<<<END_BB_BROWSER_UNTRUSTED_CONTENT nonce="${n1}">>>`,
    );
  });

  it("wraps get and eval responses when contentBoundaryNonce is set", async () => {
    const tabManager = new TabStateManager();
    const target: CdpTargetInfo = { id: "t1", type: "page", title: "Untrusted Title", url: "https://example.com/" };
    tabManager.addTab("t1");
    const cdp = {
      tabManager,
      allowedDomains: [],
      currentTargetId: "t1",
      getTargets: async () => [target],
      ensurePageTarget: async () => target,
      attachAndEnable: async () => "s1",
      browserCommand: async () => ({}),
      evaluate: async (_id: string, expr: string) =>
        expr === "document.title" ? "Untrusted Title" : "page-secret-text",
      evaluateJsonSafe: async () => "page-secret-text",
      pageCommandWithTimeout: async (_id: string, method: string) => {
        if (method === "Runtime.evaluate") {
          return { result: { type: "string", value: "page-secret-text" } };
        }
        return {};
      },
      pageCommand: async (_id: string, method: string) => {
        if (method === "Runtime.evaluate") {
          return { result: { type: "string", value: "page-secret-text" } };
        }
        return {};
      },
    } as unknown as CdpConnection;

    const nonce = "deadbeef0123456789abcdef01234567";

    const getRes = await dispatchRequest(
      cdp,
      { method: "get", attribute: "title", tabId: "t1" } satisfies Request,
      { contentBoundaryNonce: nonce },
    );
    assert.equal(getRes.error, undefined);
    assert.ok(getRes.result?.value?.includes(`<<<BB_BROWSER_UNTRUSTED_CONTENT nonce="${nonce}"`));
    assert.ok(getRes.result?.value?.includes(`<<<END_BB_BROWSER_UNTRUSTED_CONTENT nonce="${nonce}">>>`));

    const evalRes = await dispatchRequest(
      cdp,
      { method: "eval", script: "'hi'", tabId: "t1" } satisfies Request,
      { contentBoundaryNonce: nonce },
    );
    assert.equal(evalRes.error, undefined);
    assert.ok(String(evalRes.result?.result).includes(`<<<BB_BROWSER_UNTRUSTED_CONTENT nonce="${nonce}"`));
    assert.ok(String(evalRes.result?.result).includes("page-secret-text"));
  });

  it("auth login enforces origin match, fills via CDP, and never leaks password in response or trace", async () => {
    await withTempVault(async (vaultDir) => {
      const vaultOptions = {
        vaultDir,
        env: { BB_AUTH_VAULT_KEY: "vault-secret" },
        disableKeychain: true,
      };
      const secretPass = "UltraSecretPass!42";
      saveVaultProfile(
        {
          name: "corp",
          url: "https://login.example.com/signin",
          username: "alice@example.com",
          password: secretPass,
        },
        vaultOptions,
      );

      const insertedTexts: string[] = [];
      let currentUrl = "https://evil.example.com/signin";
      const tabManager = new TabStateManager();
      tabManager.addTab("t1");
      tabManager.traceStart();

      const cdp = {
        tabManager,
        allowedDomains: [],
        currentTargetId: "t1",
        getTargets: async () => [{ id: "t1", type: "page", title: "Login", url: currentUrl }],
        ensurePageTarget: async () => ({ id: "t1", type: "page", title: "Login", url: currentUrl }),
        attachAndEnable: async () => "s1",
        browserCommand: async () => ({}),
        pageCommand: async (_id: string, method: string, params?: Record<string, unknown>) => {
          if (method === "Runtime.evaluate") {
            const expr = String(params?.expression ?? "");
            if (expr === "location.href") {
              return { result: { type: "string", value: currentUrl } };
            }
            return { result: { type: "object", objectId: "obj-1", value: { ok: true } } };
          }
          if (method === "DOM.describeNode") {
            return { node: { backendNodeId: 101 } };
          }
          if (method === "DOM.resolveNode") {
            return { object: { objectId: "obj-resolved" } };
          }
          if (method === "DOM.focus" || method === "Runtime.callFunctionOn") {
            return { result: { type: "undefined" } };
          }
          if (method === "Input.insertText") {
            insertedTexts.push(String(params?.text ?? ""));
            return {};
          }
          return {};
        },
        sessionCommand: async (_sid: string, method: string, params?: Record<string, unknown>) => {
          if (method === "DOM.getDocument") {
            return { root: { nodeId: 1 } };
          }
          if (method === "DOM.querySelector") {
            return { nodeId: 2 };
          }
          if (method === "Runtime.evaluate") {
            return { result: { type: "object", objectId: "obj-1" } };
          }
          if (method === "DOM.describeNode") {
            return { node: { backendNodeId: 101 } };
          }
          if (method === "DOM.resolveNode") {
            return { object: { objectId: "obj-resolved" } };
          }
          if (method === "Runtime.callFunctionOn") {
            return { result: { value: { ok: true, focused: true } } };
          }
          if (method === "Input.insertText") {
            insertedTexts.push(String(params?.text ?? ""));
            return {};
          }
          return { result: { type: "undefined" } };
        },
      } as unknown as CdpConnection;

      // Mismatched origin MUST fail and NOT insert text or leak password
      const mismatch = await dispatchRequest(
        cdp,
        { method: "auth", action: "login", profile: "corp", tabId: "t1" } satisfies Request,
        { vaultOptions },
      );
      assert.match(mismatch.error?.message ?? "", /origin mismatch/i);
      assert.equal(JSON.stringify(mismatch).includes(secretPass), false);
      assert.equal(insertedTexts.length, 0);

      // Matching origin succeeds, fills username + password via CDP, never leaks password
      currentUrl = "https://login.example.com/signin?next=/home";
      const okLogin = await dispatchRequest(
        cdp,
        { method: "auth", action: "login", profile: "corp", tabId: "t1", noSubmit: true } satisfies Request,
        { vaultOptions },
      );
      assert.equal(okLogin.error, undefined);
      assert.equal(okLogin.result?.authResult?.profile, "corp");
      assert.equal(okLogin.result?.authResult?.origin, "https://login.example.com");
      assert.equal(okLogin.result?.authResult?.submitted, false);
      assert.deepEqual(insertedTexts, ["alice@example.com", secretPass]);

      // Neither response nor trace timeline contains the password
      assert.equal(JSON.stringify(okLogin).includes(secretPass), false);
      const traceEvents = tabManager.traceSession?.timeline ?? [];
      assert.equal(JSON.stringify(traceEvents).includes(secretPass), false);
      assert.ok(tabManager.currentSeq() > 0);
    });
  });
});
