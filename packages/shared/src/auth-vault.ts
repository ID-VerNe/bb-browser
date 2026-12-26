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
  scryptSync,
} from "node:crypto";
import { execFileSync } from "node:child_process";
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
