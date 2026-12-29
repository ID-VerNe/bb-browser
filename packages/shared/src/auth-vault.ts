/**
 * AES-256-GCM encrypted credential vault for autonomous browser logins.
 *
 * Stores login profiles in `<BB_BROWSER_HOME || ~/.bb-browser>/vault.enc`
 * encrypted with AES-256-GCM and a per-save random salt + 12-byte IV.
 *
 * Key derivation priority:
 *   1. Explicit secret via `BB_AUTH_VAULT_KEY` / `BB_BROWSER_VAULT_KEY`
 *   2. OS keychain (macOS Keychain / Linux secret-tool), when available
 *   3. Machine-local `0600` key file at `<vaultDir>/.vault.key`
 *
 * POSIX guardrails:
 *   - `vault.enc` (and `.vault.key`) are written with mode `0600`
 *   - Reading or overwriting a file with group/other permissions (`mode & 0o077 !== 0`)
 *     fails closed with an actionable error.
 */

import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
  scrypt,
  scryptSync,
} from "node:crypto";
import { execFile, execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import {
  chmod,
  mkdir,
  readFile,
  rename,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export const VAULT_FILE_NAME = "vault.enc";
const VAULT_KEY_FILE_NAME = ".vault.key";
const VAULT_VERSION = 1;
const KEYCHAIN_SERVICE = "bb-browser-auth-vault";
const KEYCHAIN_ACCOUNT = "master-key";
const PROFILE_NAME_PATTERN = /^[a-zA-Z0-9._-]+$/;
const MAX_PROFILE_NAME_LENGTH = 64;

export interface VaultProfile {
  name: string;
  url: string;
  origin: string;
  username: string;
  password: string;
  usernameSelector?: string;
  passwordSelector?: string;
  submitSelector?: string;
  createdAt: string;
  updatedAt: string;
}

export interface VaultProfileSummary {
  name: string;
  url: string;
  origin: string;
  username: string;
  hasPassword: true;
  usernameSelector?: string;
  passwordSelector?: string;
  submitSelector?: string;
  createdAt: string;
  updatedAt: string;
}

export interface SaveVaultProfileInput {
  name: string;
  url: string;
  username: string;
  password: string;
  usernameSelector?: string;
  passwordSelector?: string;
  submitSelector?: string;
}

export interface VaultOptions {
  /** Override vault directory (defaults to BB_BROWSER_HOME or ~/.bb-browser). */
  vaultDir?: string;
  /** Environment variables (for key resolution & BB_BROWSER_HOME). */
  env?: NodeJS.ProcessEnv;
  /** Disable OS keychain lookup (useful for deterministic unit tests). */
  disableKeychain?: boolean;
}

interface EncryptedVaultEnvelope {
  version: number;
  alg: "aes-256-gcm";
  kdf: "scrypt";
  salt: string;
  iv: string;
  tag: string;
  ciphertext: string;
}

interface VaultPayload {
  version: number;
  profiles: Record<string, VaultProfile>;
}

/** Validate a vault profile identifier. */
export function validateProfileName(name: unknown): string {
  if (typeof name !== "string" || name.length === 0) {
    throw new Error("Profile name is required");
  }
  if (name.length > MAX_PROFILE_NAME_LENGTH) {
    throw new Error(
      `Invalid profile name "${name}": exceeds maximum length of ${MAX_PROFILE_NAME_LENGTH}`,
    );
  }
  if (!PROFILE_NAME_PATTERN.test(name) || name === "." || name === "..") {
    throw new Error(
      `Invalid profile name "${name}": only alphanumeric characters, dots, hyphens, and underscores are allowed`,
    );
  }
  return name;
}

/** Normalize and validate a login profile URL, returning canonical href + origin. */
export function normalizeProfileUrl(rawUrl: unknown): { url: string; origin: string } {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) {
    throw new Error("Profile url is required");
  }
  const trimmed = rawUrl.trim();
  const withScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)
    ? trimmed
    : `https://${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(withScheme);
  } catch {
    throw new Error(`Invalid profile URL: "${rawUrl}"`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Profile URL must use http:// or https://, got "${parsed.protocol}"`);
  }
  if (!parsed.origin || parsed.origin === "null") {
    throw new Error(`Profile URL must have a valid origin: "${rawUrl}"`);
  }
  return { url: parsed.href, origin: parsed.origin };
}

/** Resolve the directory that holds `vault.enc`. */
export function resolveVaultDir(options: VaultOptions = {}): string {
  if (options.vaultDir) return options.vaultDir;
  const env = options.env ?? process.env;
  return env.BB_BROWSER_HOME || path.join(os.homedir(), ".bb-browser");
}

/** Resolve the full path to `vault.enc`. */
export function resolveVaultPath(options: VaultOptions = {}): string {
  return path.join(resolveVaultDir(options), VAULT_FILE_NAME);
}

/**
 * Fail closed on POSIX if a secret-bearing file is readable/writable by group
 * or others (anything wider than `0600`).
 */
export function assertStrictPosixFileMode(filePath: string): void {
  if (process.platform === "win32") return;
  if (!existsSync(filePath)) return;
  const st = statSync(filePath);
  const perms = st.mode & 0o777;
  if ((perms & 0o077) !== 0) {
    const octal = perms.toString(8).padStart(4, "0");
    throw new Error(
      `Refusing to use "${filePath}" with insecure permissions (${octal}); expected 0600. ` +
        `Run "chmod 600 ${filePath}" to fix.`,
    );
  }
}

function tryReadOsKeychain(): string | null {
  try {
    if (process.platform === "darwin") {
      const out = execFileSync(
        "security",
        ["find-generic-password", "-s", KEYCHAIN_SERVICE, "-a", KEYCHAIN_ACCOUNT, "-w"],
        { encoding: "utf8", timeout: 2000, stdio: ["ignore", "pipe", "ignore"] },
      ).trim();
      return out || null;
    }
    if (process.platform === "linux") {
      const out = execFileSync(
        "secret-tool",
        ["lookup", "service", KEYCHAIN_SERVICE, "account", KEYCHAIN_ACCOUNT],
        { encoding: "utf8", timeout: 2000, stdio: ["ignore", "pipe", "ignore"] },
      ).trim();
      return out || null;
    }
  } catch {
    // Keychain unavailable or entry missing — fall back to local key file.
  }
  return null;
}

function tryWriteOsKeychain(secretHex: string): boolean {
  try {
    if (process.platform === "darwin") {
      execFileSync(
        "security",
        [
          "add-generic-password",
          "-U",
          "-s",
          KEYCHAIN_SERVICE,
          "-a",
          KEYCHAIN_ACCOUNT,
          "-w",
          secretHex,
        ],
        { timeout: 2000, stdio: ["ignore", "ignore", "ignore"] },
      );
      return true;
    }
    if (process.platform === "linux") {
      execFileSync(
        "secret-tool",
        [
          "store",
          "--label",
          "bb-browser auth vault key",
          "service",
          KEYCHAIN_SERVICE,
          "account",
          KEYCHAIN_ACCOUNT,
        ],
        { input: secretHex, timeout: 2000, stdio: ["pipe", "ignore", "ignore"] },
      );
      return true;
    }
  } catch {
    // Keychain not available.
  }
  return false;
}

function atomicWriteStrictFile(filePath: string, data: string): void {
  const dir = path.dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    writeFileSync(tmpPath, data, { mode: 0o600, encoding: "utf8" });
    if (process.platform !== "win32") {
      chmodSync(tmpPath, 0o600);
    }
    renameSync(tmpPath, filePath);
    if (process.platform !== "win32") {
      chmodSync(filePath, 0o600);
    }
  } catch (error) {
    try {
      unlinkSync(tmpPath);
    } catch {}
    throw error;
  }
}

function resolveMasterSecret(options: VaultOptions, createIfMissing: boolean): string | null {
  const env = options.env ?? process.env;
  const envKey = env.BB_AUTH_VAULT_KEY?.trim() || env.BB_BROWSER_VAULT_KEY?.trim();
  if (envKey) return envKey;

  const allowKeychain = !options.disableKeychain && env.BB_AUTH_NO_KEYCHAIN !== "1";
  if (allowKeychain) {
    const kc = tryReadOsKeychain();
    if (kc) return kc;
  }

  const keyFile = path.join(resolveVaultDir(options), VAULT_KEY_FILE_NAME);
  if (existsSync(keyFile)) {
    assertStrictPosixFileMode(keyFile);
    const raw = readFileSync(keyFile, "utf8").trim();
    if (!raw) {
      throw new Error(`Vault key file "${keyFile}" is empty`);
    }
    return raw;
  }

  if (!createIfMissing) return null;

  const generated = randomBytes(32).toString("hex");
  if (allowKeychain && tryWriteOsKeychain(generated)) {
    return generated;
  }
  atomicWriteStrictFile(keyFile, generated);
  return generated;
}

function deriveAesKey(secret: string, salt: Buffer): Buffer {
  return scryptSync(secret, salt, 32, { N: 16384, r: 8, p: 1 });
}

export function encryptVaultPayload(payload: VaultPayload, secret: string): string {
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const key = deriveAesKey(secret, salt);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const plaintext = Buffer.from(JSON.stringify(payload), "utf8");
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();

  const envelope: EncryptedVaultEnvelope = {
    version: VAULT_VERSION,
    alg: "aes-256-gcm",
    kdf: "scrypt",
    salt: salt.toString("base64"),
    iv: iv.toString("base64"),
    tag: tag.toString("base64"),
    ciphertext: encrypted.toString("base64"),
  };
  return JSON.stringify(envelope, null, 2);
}

export function decryptVaultPayload(raw: string, secret: string): VaultPayload {
  let envelope: EncryptedVaultEnvelope;
  try {
    envelope = JSON.parse(raw) as EncryptedVaultEnvelope;
  } catch {
    throw new Error("Vault file is corrupted (invalid JSON envelope)");
  }
  if (
    !envelope ||
    envelope.version !== VAULT_VERSION ||
    envelope.alg !== "aes-256-gcm" ||
    typeof envelope.salt !== "string" ||
    typeof envelope.iv !== "string" ||
    typeof envelope.tag !== "string" ||
    typeof envelope.ciphertext !== "string"
  ) {
    throw new Error("Vault file has an unsupported or corrupted envelope format");
  }

  const salt = Buffer.from(envelope.salt, "base64");
  const iv = Buffer.from(envelope.iv, "base64");
  const tag = Buffer.from(envelope.tag, "base64");
  const ciphertext = Buffer.from(envelope.ciphertext, "base64");

  const key = deriveAesKey(secret, salt);
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);

  let plaintext: string;
  try {
    plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
  } catch {
    throw new Error(
      "Failed to decrypt auth vault: wrong key (check BB_AUTH_VAULT_KEY) or tampered vault file",
    );
  }

  let payload: VaultPayload;
  try {
    payload = JSON.parse(plaintext) as VaultPayload;
  } catch {
    throw new Error("Decrypted vault payload is corrupted");
  }
  if (!payload || typeof payload.profiles !== "object" || payload.profiles === null) {
    return { version: VAULT_VERSION, profiles: {} };
  }
  return payload;
}

function readVault(options: VaultOptions): VaultPayload {
  const vaultPath = resolveVaultPath(options);
  if (!existsSync(vaultPath)) {
    return { version: VAULT_VERSION, profiles: {} };
  }
  assertStrictPosixFileMode(vaultPath);
  const secret = resolveMasterSecret(options, false);
  if (!secret) {
    throw new Error(
      "Cannot unlock auth vault: no vault key found. Set BB_AUTH_VAULT_KEY or ensure vault key file exists.",
    );
  }
  const raw = readFileSync(vaultPath, "utf8");
  return decryptVaultPayload(raw, secret);
}

function writeVault(payload: VaultPayload, options: VaultOptions): void {
  const vaultPath = resolveVaultPath(options);
  if (existsSync(vaultPath)) {
    assertStrictPosixFileMode(vaultPath);
  }
  const secret = resolveMasterSecret(options, true);
  if (!secret) {
    throw new Error("Failed to initialize auth vault encryption key");
  }
  const encrypted = encryptVaultPayload(payload, secret);
  atomicWriteStrictFile(vaultPath, encrypted);
}

function toSummary(profile: VaultProfile): VaultProfileSummary {
  return {
    name: profile.name,
    url: profile.url,
    origin: profile.origin,
    username: profile.username,
    hasPassword: true,
    ...(profile.usernameSelector ? { usernameSelector: profile.usernameSelector } : {}),
    ...(profile.passwordSelector ? { passwordSelector: profile.passwordSelector } : {}),
    ...(profile.submitSelector ? { submitSelector: profile.submitSelector } : {}),
    createdAt: profile.createdAt,
    updatedAt: profile.updatedAt,
  };
}

/** Save or update an encrypted login profile in the vault. Returns a masked summary (no password). */
export function saveVaultProfile(
  input: SaveVaultProfileInput,
  options: VaultOptions = {},
): VaultProfileSummary {
  const name = validateProfileName(input.name);
  const { url, origin } = normalizeProfileUrl(input.url);
  if (typeof input.username !== "string" || input.username.length === 0) {
    throw new Error("Username is required");
  }
  if (typeof input.password !== "string" || input.password.length === 0) {
    throw new Error("Password is required");
  }

  const vault = readVault(options);
  const now = new Date().toISOString();
  const existing = vault.profiles[name];
  const profile: VaultProfile = {
    name,
    url,
    origin,
    username: input.username,
    password: input.password,
    ...(input.usernameSelector?.trim() ? { usernameSelector: input.usernameSelector.trim() } : {}),
    ...(input.passwordSelector?.trim() ? { passwordSelector: input.passwordSelector.trim() } : {}),
    ...(input.submitSelector?.trim() ? { submitSelector: input.submitSelector.trim() } : {}),
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  };
  vault.profiles[name] = profile;
  writeVault(vault, options);
  return toSummary(profile);
}

/** Retrieve a full decrypted profile (daemon internal use only — never return to callers). */
export function getVaultProfile(
  name: string,
  options: VaultOptions = {},
): VaultProfile | undefined {
  const validName = validateProfileName(name);
  const vault = readVault(options);
  return vault.profiles[validName];
}

/** List all stored profiles with passwords stripped. */
export function listVaultProfiles(options: VaultOptions = {}): VaultProfileSummary[] {
  const vault = readVault(options);
  return Object.values(vault.profiles)
    .sort((a, b) => a.name.localeCompare(b.name))
    .map(toSummary);
}

/** Delete a profile by name. Returns true if it existed and was removed. */
export function deleteVaultProfile(name: string, options: VaultOptions = {}): boolean {
  const validName = validateProfileName(name);
  const vault = readVault(options);
  if (!Object.hasOwn(vault.profiles, validName)) {
    return false;
  }
  delete vault.profiles[validName];
  writeVault(vault, options);
  return true;
}

// ---------------------------------------------------------------------------
// Non-blocking async vault operations (libuv thread pool + child_process.execFile)
// ---------------------------------------------------------------------------

/** Per-vault-file promise queue serializing concurrent read-modify-write mutations. */
const vaultWriteQueues = new Map<string, Promise<void>>();

async function withVaultWriteLock<T>(vaultPath: string, fn: () => Promise<T>): Promise<T> {
  const key = path.resolve(vaultPath);
  const previous = vaultWriteQueues.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = previous.then(() => current);
  vaultWriteQueues.set(key, chained);

  await previous;
  try {
    return await fn();
  } finally {
    release();
    if (vaultWriteQueues.get(key) === chained) {
      vaultWriteQueues.delete(key);
    }
  }
}

async function assertStrictPosixFileModeAsync(filePath: string): Promise<boolean> {
  let st;
  try {
    st = await stat(filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return false;
    }
    throw err;
  }
  if (process.platform !== "win32") {
    const perms = st.mode & 0o777;
    if ((perms & 0o077) !== 0) {
      const octal = perms.toString(8).padStart(4, "0");
      throw new Error(
        `Refusing to use "${filePath}" with insecure permissions (${octal}); expected 0600. ` +
          `Run "chmod 600 ${filePath}" to fix.`,
      );
    }
  }
  return true;
}

function execFileAsync(
  file: string,
  args: string[],
  options: { timeout: number; env?: NodeJS.ProcessEnv; input?: string },
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      file,
      args,
      {
        encoding: "utf8",
        timeout: options.timeout,
        env: options.env,
      },
      (err, stdout) => {
        if (err) {
          reject(err);
        } else {
          resolve(stdout);
        }
      },
    );
    if (options.input !== undefined && child.stdin) {
      child.stdin.end(options.input);
    }
  });
}

async function tryReadOsKeychainAsync(env: NodeJS.ProcessEnv): Promise<string | null> {
  try {
    if (process.platform === "darwin") {
      const out = (
        await execFileAsync(
          "security",
          ["find-generic-password", "-s", KEYCHAIN_SERVICE, "-a", KEYCHAIN_ACCOUNT, "-w"],
          { timeout: 2000, env },
        )
      ).trim();
      return out || null;
    }
    if (process.platform === "linux") {
      const out = (
        await execFileAsync(
          "secret-tool",
          ["lookup", "service", KEYCHAIN_SERVICE, "account", KEYCHAIN_ACCOUNT],
          { timeout: 2000, env },
        )
      ).trim();
      return out || null;
    }
  } catch {
    // Keychain unavailable or entry missing — fall back to local key file.
  }
  return null;
}

async function tryWriteOsKeychainAsync(
  secretHex: string,
  env: NodeJS.ProcessEnv,
): Promise<boolean> {
  try {
    if (process.platform === "darwin") {
      await execFileAsync(
        "security",
        [
          "add-generic-password",
          "-U",
          "-s",
          KEYCHAIN_SERVICE,
          "-a",
          KEYCHAIN_ACCOUNT,
          "-w",
          secretHex,
        ],
        { timeout: 2000, env },
      );
      return true;
    }
    if (process.platform === "linux") {
      await execFileAsync(
        "secret-tool",
        [
          "store",
          "--label",
          "bb-browser auth vault key",
          "service",
          KEYCHAIN_SERVICE,
          "account",
          KEYCHAIN_ACCOUNT,
        ],
        { timeout: 2000, env, input: secretHex },
      );
      return true;
    }
  } catch {
    // Keychain not available.
  }
  return false;
}

async function atomicWriteStrictFileAsync(filePath: string, data: string): Promise<void> {
  const dir = path.dirname(filePath);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    await writeFile(tmpPath, data, { mode: 0o600, encoding: "utf8" });
    if (process.platform !== "win32") {
      await chmod(tmpPath, 0o600);
    }
    await rename(tmpPath, filePath);
    if (process.platform !== "win32") {
      await chmod(filePath, 0o600);
    }
  } catch (error) {
    try {
      await unlink(tmpPath);
    } catch {
      // best effort cleanup
    }
    throw error;
  }
}

async function resolveMasterSecretAsync(
  options: VaultOptions,
  createIfMissing: boolean,
): Promise<string | null> {
  const env = options.env ?? process.env;
  const envKey = env.BB_AUTH_VAULT_KEY?.trim() || env.BB_BROWSER_VAULT_KEY?.trim();
  if (envKey) return envKey;

  const allowKeychain = !options.disableKeychain && env.BB_AUTH_NO_KEYCHAIN !== "1";
  if (allowKeychain) {
    const kc = await tryReadOsKeychainAsync(env);
    if (kc) return kc;
  }

  const keyFile = path.join(resolveVaultDir(options), VAULT_KEY_FILE_NAME);
  const keyFileExists = await assertStrictPosixFileModeAsync(keyFile);
  if (keyFileExists) {
    const raw = (await readFile(keyFile, "utf8")).trim();
    if (!raw) {
      throw new Error(`Vault key file "${keyFile}" is empty`);
    }
    return raw;
  }

  if (!createIfMissing) return null;

  const generated = randomBytes(32).toString("hex");
  if (allowKeychain && (await tryWriteOsKeychainAsync(generated, env))) {
    return generated;
  }
  await atomicWriteStrictFileAsync(keyFile, generated);
  return generated;
}

function deriveAesKeyAsync(secret: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(secret, salt, 32, { N: 16384, r: 8, p: 1 }, (err, derivedKey) => {
      if (err) reject(err);
      else resolve(derivedKey);
    });
  });
}

async function encryptVaultPayloadAsync(payload: VaultPayload, secret: string): Promise<string> {
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const key = await deriveAesKeyAsync(secret, salt);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const plaintext = Buffer.from(JSON.stringify(payload), "utf8");
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();

  const envelope: EncryptedVaultEnvelope = {
    version: VAULT_VERSION,
    alg: "aes-256-gcm",
    kdf: "scrypt",
    salt: salt.toString("base64"),
    iv: iv.toString("base64"),
    tag: tag.toString("base64"),
    ciphertext: encrypted.toString("base64"),
  };
  return JSON.stringify(envelope, null, 2);
}

async function decryptVaultPayloadAsync(raw: string, secret: string): Promise<VaultPayload> {
  let envelope: EncryptedVaultEnvelope;
  try {
    envelope = JSON.parse(raw) as EncryptedVaultEnvelope;
  } catch {
    throw new Error("Vault file is corrupted (invalid JSON envelope)");
  }
  if (
    !envelope ||
    envelope.version !== VAULT_VERSION ||
    envelope.alg !== "aes-256-gcm" ||
    typeof envelope.salt !== "string" ||
    typeof envelope.iv !== "string" ||
    typeof envelope.tag !== "string" ||
    typeof envelope.ciphertext !== "string"
  ) {
    throw new Error("Vault file has an unsupported or corrupted envelope format");
  }

  const salt = Buffer.from(envelope.salt, "base64");
  const iv = Buffer.from(envelope.iv, "base64");
  const tag = Buffer.from(envelope.tag, "base64");
  const ciphertext = Buffer.from(envelope.ciphertext, "base64");

  const key = await deriveAesKeyAsync(secret, salt);
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);

  let plaintext: string;
  try {
    plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
  } catch {
    throw new Error(
      "Failed to decrypt auth vault: wrong key (check BB_AUTH_VAULT_KEY) or tampered vault file",
    );
  }

  let payload: VaultPayload;
  try {
    payload = JSON.parse(plaintext) as VaultPayload;
  } catch {
    throw new Error("Decrypted vault payload is corrupted");
  }
  if (!payload || typeof payload.profiles !== "object" || payload.profiles === null) {
    return { version: VAULT_VERSION, profiles: {} };
  }
  return payload;
}

async function readVaultAsync(
  options: VaultOptions,
  preResolvedSecret?: string,
): Promise<{ vault: VaultPayload; exists: boolean; secret: string | null }> {
  const vaultPath = resolveVaultPath(options);
  const exists = await assertStrictPosixFileModeAsync(vaultPath);
  if (!exists) {
    return { vault: { version: VAULT_VERSION, profiles: {} }, exists: false, secret: preResolvedSecret ?? null };
  }
  const secret = preResolvedSecret ?? (await resolveMasterSecretAsync(options, false));
  if (!secret) {
    throw new Error(
      "Cannot unlock auth vault: no vault key found. Set BB_AUTH_VAULT_KEY or ensure vault key file exists.",
    );
  }
  const raw = await readFile(vaultPath, "utf8");
  const vault = await decryptVaultPayloadAsync(raw, secret);
  return { vault, exists: true, secret };
}

async function writeVaultAsync(
  payload: VaultPayload,
  options: VaultOptions,
  preResolvedSecret?: string,
): Promise<void> {
  const vaultPath = resolveVaultPath(options);
  await assertStrictPosixFileModeAsync(vaultPath);
  const secret = preResolvedSecret ?? (await resolveMasterSecretAsync(options, true));
  if (!secret) {
    throw new Error("Failed to initialize auth vault encryption key");
  }
  const encrypted = await encryptVaultPayloadAsync(payload, secret);
  await atomicWriteStrictFileAsync(vaultPath, encrypted);
}

/**
 * Async version of `saveVaultProfile`: offloads keychain lookup, scrypt KDF,
 * and file I/O off the event loop, resolves the master secret once, and
 * serializes concurrent writes per vault path.
 */
export async function saveVaultProfileAsync(
  input: SaveVaultProfileInput,
  options: VaultOptions = {},
): Promise<VaultProfileSummary> {
  const name = validateProfileName(input.name);
  const { url, origin } = normalizeProfileUrl(input.url);
  if (typeof input.username !== "string" || input.username.length === 0) {
    throw new Error("Username is required");
  }
  if (typeof input.password !== "string" || input.password.length === 0) {
    throw new Error("Password is required");
  }

  const vaultPath = resolveVaultPath(options);
  return withVaultWriteLock(vaultPath, async () => {
    const { vault, secret: readSecret } = await readVaultAsync(options);
    const secret = readSecret ?? (await resolveMasterSecretAsync(options, true));
    if (!secret) {
      throw new Error("Failed to initialize auth vault encryption key");
    }

    const now = new Date().toISOString();
    const existing = vault.profiles[name];
    const profile: VaultProfile = {
      name,
      url,
      origin,
      username: input.username,
      password: input.password,
      ...(input.usernameSelector?.trim() ? { usernameSelector: input.usernameSelector.trim() } : {}),
      ...(input.passwordSelector?.trim() ? { passwordSelector: input.passwordSelector.trim() } : {}),
      ...(input.submitSelector?.trim() ? { submitSelector: input.submitSelector.trim() } : {}),
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    vault.profiles[name] = profile;
    await writeVaultAsync(vault, options, secret);
    return toSummary(profile);
  });
}

/** Async version of `getVaultProfile` (daemon internal use only — never return to callers). */
export async function getVaultProfileAsync(
  name: string,
  options: VaultOptions = {},
): Promise<VaultProfile | undefined> {
  const validName = validateProfileName(name);
  const { vault } = await readVaultAsync(options);
  return vault.profiles[validName];
}

/** Async version of `listVaultProfiles`. */
export async function listVaultProfilesAsync(
  options: VaultOptions = {},
): Promise<VaultProfileSummary[]> {
  const { vault } = await readVaultAsync(options);
  return Object.values(vault.profiles)
    .sort((a, b) => a.name.localeCompare(b.name))
    .map(toSummary);
}

/**
 * Async version of `deleteVaultProfile`: resolves the master secret once,
 * serializes concurrent mutations per vault path, and returns true if deleted.
 */
export async function deleteVaultProfileAsync(
  name: string,
  options: VaultOptions = {},
): Promise<boolean> {
  const validName = validateProfileName(name);
  const vaultPath = resolveVaultPath(options);
  return withVaultWriteLock(vaultPath, async () => {
    const { vault, exists, secret } = await readVaultAsync(options);
    if (!exists || !Object.hasOwn(vault.profiles, validName)) {
      return false;
    }
    delete vault.profiles[validName];
    await writeVaultAsync(vault, options, secret ?? undefined);
    return true;
  });
}
