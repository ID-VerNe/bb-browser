import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";
import {
  deleteVaultProfileAsync,
  getVaultProfile,
  getVaultProfileAsync,
  listVaultProfilesAsync,
  resolveVaultPath,
  saveVaultProfile,
  saveVaultProfileAsync,
} from "../auth-vault.js";

describe("auth-vault async helpers", () => {
  it("preserves encrypted envelope compatibility between sync and async vault helpers", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "bb-vault-compat-"));
    try {
      const env = { BB_AUTH_VAULT_KEY: "test-master-secret-compat" };
      const opts = { vaultDir: tmpDir, env, disableKeychain: true };

      // Write with sync API, read with async API
      saveVaultProfile(
        {
          name: "sync-site",
          url: "https://sync.example.com/login",
          username: "alice",
          password: "sync-password-1",
        },
        opts,
      );

      const loadedAsync = await getVaultProfileAsync("sync-site", opts);
      assert.equal(loadedAsync?.username, "alice");
      assert.equal(loadedAsync?.password, "sync-password-1");
      assert.equal(loadedAsync?.origin, "https://sync.example.com");

      // Write with async API, read with sync API
      const savedAsync = await saveVaultProfileAsync(
        {
          name: "async-site",
          url: "https://async.example.com/signin",
          username: "bob",
          password: "async-password-2",
        },
        opts,
      );
      assert.equal(savedAsync.hasPassword, true);
      assert.equal("password" in savedAsync, false);

      const loadedSync = getVaultProfile("async-site", opts);
      assert.equal(loadedSync?.username, "bob");
      assert.equal(loadedSync?.password, "async-password-2");

      const list = await listVaultProfilesAsync(opts);
      assert.deepEqual(
        list.map((p) => p.name),
        ["async-site", "sync-site"],
      );

      assert.equal(await deleteVaultProfileAsync("sync-site", opts), true);
      assert.equal(await deleteVaultProfileAsync("sync-site", opts), false);
      assert.equal(await getVaultProfileAsync("sync-site", opts), undefined);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("enforces strict POSIX 0600 permissions on vault.enc and .vault.key", async () => {
    if (process.platform === "win32") return;
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "bb-vault-perm-"));
    try {
      const opts = { vaultDir: tmpDir, env: {}, disableKeychain: true };
      await saveVaultProfileAsync(
        {
          name: "strict",
          url: "https://strict.example.com",
          username: "u",
          password: "p",
        },
        opts,
      );

      const vaultPath = resolveVaultPath(opts);
      const keyPath = path.join(tmpDir, ".vault.key");
      assert.equal((await stat(vaultPath)).mode & 0o777, 0o600);
      assert.equal((await stat(keyPath)).mode & 0o777, 0o600);

      // Widening vault.enc fails closed on read and write
      await chmod(vaultPath, 0o644);
      await assert.rejects(listVaultProfilesAsync(opts), /insecure permissions \(0644\); expected 0600/);
      await assert.rejects(
        saveVaultProfileAsync(
          { name: "strict", url: "https://strict.example.com", username: "u", password: "p2" },
          opts,
        ),
        /insecure permissions \(0644\); expected 0600/,
      );
      await chmod(vaultPath, 0o600);

      // Widening .vault.key also fails closed
      await chmod(keyPath, 0o640);
      await assert.rejects(getVaultProfileAsync("strict", opts), /insecure permissions \(0640\); expected 0600/);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("probes the OS keychain at most once per saveVaultProfileAsync and deleteVaultProfileAsync", async () => {
    if (process.platform !== "linux" && process.platform !== "darwin") return;
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "bb-vault-kc-"));
    try {
      const binDir = path.join(tmpDir, "bin");
      const logFile = path.join(tmpDir, "keychain-calls.log");
      const toolName = process.platform === "darwin" ? "security" : "secret-tool";
      const toolPath = path.join(binDir, toolName);
      await mkdir(binDir, { recursive: true });
      await writeFile(
        toolPath,
        `#!/bin/sh\necho "$1" >> "${logFile}"\necho "stub-keychain-secret-hex"\n`,
        { mode: 0o755 },
      );

      const env: NodeJS.ProcessEnv = {
        ...process.env,
        PATH: `${binDir}:${process.env.PATH ?? ""}`,
      };
      delete env.BB_AUTH_VAULT_KEY;
      delete env.BB_BROWSER_VAULT_KEY;
      delete env.BB_AUTH_NO_KEYCHAIN;
      const opts = { vaultDir: tmpDir, env, disableKeychain: false };

      // 1. Initial save on empty vault -> 1 keychain lookup
      await saveVaultProfileAsync(
        { name: "p1", url: "https://one.example.com", username: "u1", password: "pw1" },
        opts,
      );
      const callsAfterFirstSave = (await readFile(logFile, "utf8")).trim().split("\n").filter(Boolean);
      assert.equal(callsAfterFirstSave.length, 1, "first save should probe keychain once");

      // 2. Second save on existing vault -> 1 keychain lookup (reused across read + write)
      await saveVaultProfileAsync(
        { name: "p2", url: "https://two.example.com", username: "u2", password: "pw2" },
        opts,
      );
      const callsAfterSecondSave = (await readFile(logFile, "utf8")).trim().split("\n").filter(Boolean);
      assert.equal(
        callsAfterSecondSave.length,
        2,
        "second save must reuse resolved secret across read+write (1 additional probe)",
      );

      // 3. Delete on existing vault -> 1 keychain lookup (reused across read + write)
      assert.equal(await deleteVaultProfileAsync("p1", opts), true);
      const callsAfterDelete = (await readFile(logFile, "utf8")).trim().split("\n").filter(Boolean);
      assert.equal(
        callsAfterDelete.length,
        3,
        "delete must reuse resolved secret across read+write (1 additional probe)",
      );
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("serializes concurrent saveVaultProfileAsync mutations per path with zero lost profiles", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "bb-vault-race-"));
    try {
      const opts = {
        vaultDir: tmpDir,
        env: { BB_AUTH_VAULT_KEY: "race-test-secret" },
        disableKeychain: true,
      };

      const names = ["alpha", "beta", "gamma", "delta", "epsilon"];
      await Promise.all(
        names.map((name, i) =>
          saveVaultProfileAsync(
            {
              name,
              url: `https://${name}.example.com/login`,
              username: `user-${i}`,
              password: `pass-${i}`,
            },
            opts,
          ),
        ),
      );

      const profiles = await listVaultProfilesAsync(opts);
      assert.deepEqual(
        profiles.map((p) => p.name),
        ["alpha", "beta", "delta", "epsilon", "gamma"],
      );
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("keeps event-loop delay below 20 ms across all four async vault operations", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "bb-vault-el-"));
    try {
      const opts = {
        vaultDir: tmpDir,
        env: { BB_AUTH_VAULT_KEY: "event-loop-test-secret" },
        disableKeychain: true,
      };

      const histogram = monitorEventLoopDelay({ resolution: 1 });
      histogram.enable();
      try {
        await saveVaultProfileAsync(
          { name: "el-test", url: "https://el.example.com", username: "u", password: "p" },
          opts,
        );
        const list = await listVaultProfilesAsync(opts);
        assert.equal(list.length, 1);
        const fetched = await getVaultProfileAsync("el-test", opts);
        assert.equal(fetched?.password, "p");
        assert.equal(await deleteVaultProfileAsync("el-test", opts), true);
      } finally {
        histogram.disable();
      }

      const maxDelayMs = histogram.max / 1e6;
      assert.ok(
        maxDelayMs < 20,
        `expected max event-loop delay < 20ms across async vault ops, got ${maxDelayMs.toFixed(2)}ms`,
      );
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});
