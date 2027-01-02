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

const SCRYPT_KEY_LENGTH = 32;
const SCRYPT_OPTIONS = { N: 16384, r: 8, p: 1 } as const;

interface OsKeychainCommand {
  file: string;
  args: string[];
  input?: string;
}

interface ParsedVaultEnvelope {
  salt: Buffer;
  iv: Buffer;
  tag: Buffer;
  ciphertext: Buffer;
}

interface ValidatedSaveProfileInput {
  name: string;
  url: string;
  origin: string;
  username: string;
  password: string;
  usernameSelector?: string;
  passwordSelector?: string;
  submitSelector?: string;
}

function assertStrictPosixModeBits(filePath: string, mode: number): void {
  const perms = mode & 0o777;
  if ((perms & 0o077) !== 0) {
    const octal = perms.toString(8).padStart(4, "0");
    throw new Error(
      `Refusing to use "${filePath}" with insecure permissions (${octal}); expected 0600. ` +
        `Run "chmod 600 ${filePath}" to fix.`,
    );
  }
}

function getOsKeychainReadCommand(): OsKeychainCommand | null {
  if (process.platform === "darwin") {
    return {
      file: "security",
      args: ["find-generic-password", "-s", KEYCHAIN_SERVICE, "-a", KEYCHAIN_ACCOUNT, "-w"],
    };
  }
  if (process.platform === "linux") {
    return {
      file: "secret-tool",
      args: ["lookup", "service", KEYCHAIN_SERVICE, "account", KEYCHAIN_ACCOUNT],
    };
  }
  return null;
}

function getOsKeychainWriteCommand(secretHex: string): OsKeychainCommand | null {
  if (process.platform === "darwin") {
    return {
      file: "security",
      args: [
        "add-generic-password",
        "-U",
        "-s",
        KEYCHAIN_SERVICE,
        "-a",
        KEYCHAIN_ACCOUNT,
        "-w",
        secretHex,
      ],
    };
  }
  if (process.platform === "linux") {
    return {
      file: "secret-tool",
      args: [
        "store",
        "--label",
        "bb-browser auth vault key",
        "service",
        KEYCHAIN_SERVICE,
        "account",
        KEYCHAIN_ACCOUNT,
      ],
      input: secretHex,
    };
  }
  return null;
}

function getEnvMasterSecret(env: NodeJS.ProcessEnv): string | undefined {
  return env.BB_AUTH_VAULT_KEY?.trim() || env.BB_BROWSER_VAULT_KEY?.trim() || undefined;
}

function isKeychainAllowed(options: VaultOptions, env: NodeJS.ProcessEnv): boolean {
  return !options.disableKeychain && env.BB_AUTH_NO_KEYCHAIN !== "1";
}

function sealVaultPayload(
  payload: VaultPayload,
  key: Buffer,
  salt: Buffer,
  iv: Buffer,
): string {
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

function parseVaultEnvelope(raw: string): ParsedVaultEnvelope {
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
  return {
    salt: Buffer.from(envelope.salt, "base64"),
    iv: Buffer.from(envelope.iv, "base64"),
    tag: Buffer.from(envelope.tag, "base64"),
    ciphertext: Buffer.from(envelope.ciphertext, "base64"),
  };
}

function openVaultEnvelope(parsed: ParsedVaultEnvelope, key: Buffer): VaultPayload {
  const decipher = createDecipheriv("aes-256-gcm", key, parsed.iv);
  decipher.setAuthTag(parsed.tag);

  let plaintext: string;
  try {
    plaintext = Buffer.concat([decipher.update(parsed.ciphertext), decipher.final()]).toString(
      "utf8",
    );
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

function validateSaveProfileInput(input: SaveVaultProfileInput): ValidatedSaveProfileInput {
  const name = validateProfileName(input.name);
  const { url, origin } = normalizeProfileUrl(input.url);
  if (typeof input.username !== "string" || input.username.length === 0) {
    throw new Error("Username is required");
  }
  if (typeof input.password !== "string" || input.password.length === 0) {
    throw new Error("Password is required");
  }
  const usernameSelector = input.usernameSelector?.trim() || undefined;
  const passwordSelector = input.passwordSelector?.trim() || undefined;
  const submitSelector = input.submitSelector?.trim() || undefined;
  return {
    name,
    url,
    origin,
    username: input.username,
    password: input.password,
    ...(usernameSelector ? { usernameSelector } : {}),
    ...(passwordSelector ? { passwordSelector } : {}),
    ...(submitSelector ? { submitSelector } : {}),
  };
}

function buildVaultProfile(
  validated: ValidatedSaveProfileInput,
  existing: VaultProfile | undefined,
  now: string,
): VaultProfile {
  return {
    name: validated.name,
    url: validated.url,
    origin: validated.origin,
    username: validated.username,
    password: validated.password,
    ...(validated.usernameSelector ? { usernameSelector: validated.usernameSelector } : {}),
    ...(validated.passwordSelector ? { passwordSelector: validated.passwordSelector } : {}),
    ...(validated.submitSelector ? { submitSelector: validated.submitSelector } : {}),
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  };
}

function sortVaultProfileSummaries(vault: VaultPayload): VaultProfileSummary[] {
  return Object.values(vault.profiles)
    .sort((a, b) => a.name.localeCompare(b.name))
    .map(toSummary);
}

/**
 * Fail closed on POSIX if a secret-bearing file is readable/writable by group
 * or others (anything wider than `0600`).
 */
export function assertStrictPosixFileMode(filePath: string): void {
  if (process.platform === "win32") return;
  if (!existsSync(filePath)) return;
  const st = statSync(filePath);
  assertStrictPosixModeBits(filePath, st.mode);
}

function tryReadOsKeychain(): string | null {
  const cmd = getOsKeychainReadCommand();
  if (!cmd) return null;
  try {
    const out = execFileSync(cmd.file, cmd.args, {
      encoding: "utf8",
      timeout: 2000,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return out || null;
  } catch {
    // Keychain unavailable or entry missing — fall back to local key file.
  }
  return null;
}

function tryWriteOsKeychain(secretHex: string): boolean {
  const cmd = getOsKeychainWriteCommand(secretHex);
  if (!cmd) return false;
  try {
    execFileSync(
      cmd.file,
      cmd.args,
      cmd.input !== undefined
        ? { input: cmd.input, timeout: 2000, stdio: ["pipe", "ignore", "ignore"] }
        : { timeout: 2000, stdio: ["ignore", "ignore", "ignore"] },
    );
    return true;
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
  const envKey = getEnvMasterSecret(env);
  if (envKey) return envKey;

  const allowKeychain = isKeychainAllowed(options, env);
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
  return scryptSync(secret, salt, SCRYPT_KEY_LENGTH, SCRYPT_OPTIONS);
}

export function encryptVaultPayload(payload: VaultPayload, secret: string): string {
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const key = deriveAesKey(secret, salt);
  return sealVaultPayload(payload, key, salt, iv);
}

export function decryptVaultPayload(raw: string, secret: string): VaultPayload {
  const parsed = parseVaultEnvelope(raw);
  const key = deriveAesKey(secret, parsed.salt);
  return openVaultEnvelope(parsed, key);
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
  const validated = validateSaveProfileInput(input);
  const vault = readVault(options);
  const now = new Date().toISOString();
  const profile = buildVaultProfile(validated, vault.profiles[validated.name], now);
  vault.profiles[validated.name] = profile;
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
  return sortVaultProfileSummaries(vault);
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
    assertStrictPosixModeBits(filePath, st.mode);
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
  const cmd = getOsKeychainReadCommand();
  if (!cmd) return null;
  try {
    const out = (await execFileAsync(cmd.file, cmd.args, { timeout: 2000, env })).trim();
    return out || null;
  } catch {
    // Keychain unavailable or entry missing — fall back to local key file.
  }
  return null;
}

async function tryWriteOsKeychainAsync(
  secretHex: string,
  env: NodeJS.ProcessEnv,
): Promise<boolean> {
  const cmd = getOsKeychainWriteCommand(secretHex);
  if (!cmd) return false;
  try {
    await execFileAsync(cmd.file, cmd.args, {
      timeout: 2000,
      env,
      ...(cmd.input !== undefined ? { input: cmd.input } : {}),
    });
    return true;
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
  const envKey = getEnvMasterSecret(env);
  if (envKey) return envKey;

  const allowKeychain = isKeychainAllowed(options, env);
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
    scrypt(secret, salt, SCRYPT_KEY_LENGTH, SCRYPT_OPTIONS, (err, derivedKey) => {
      if (err) reject(err);
      else resolve(derivedKey);
    });
  });
}

async function encryptVaultPayloadAsync(payload: VaultPayload, secret: string): Promise<string> {
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const key = await deriveAesKeyAsync(secret, salt);
  return sealVaultPayload(payload, key, salt, iv);
}

async function decryptVaultPayloadAsync(raw: string, secret: string): Promise<VaultPayload> {
  const parsed = parseVaultEnvelope(raw);
  const key = await deriveAesKeyAsync(secret, parsed.salt);
  return openVaultEnvelope(parsed, key);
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
  const validated = validateSaveProfileInput(input);
  const vaultPath = resolveVaultPath(options);
  return withVaultWriteLock(vaultPath, async () => {
    const { vault, secret: readSecret } = await readVaultAsync(options);
    const secret = readSecret ?? (await resolveMasterSecretAsync(options, true));
    if (!secret) {
      throw new Error("Failed to initialize auth vault encryption key");
    }

    const now = new Date().toISOString();
    const profile = buildVaultProfile(validated, vault.profiles[validated.name], now);
    vault.profiles[validated.name] = profile;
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
  return sortVaultProfileSummaries(vault);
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
