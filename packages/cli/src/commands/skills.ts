/**
 * `bb-browser skills` — inspect and install bundled AI agent skills offline.
 *
 * All subcommands run locally without starting the daemon or Chrome (same
 * pattern as `config.ts`). Bundled skills are resolved relative to
 * `import.meta.url` so both the published npm bundle (`dist/cli.js`) and
 * workspace development (`packages/cli/src/`) serve version-matched files.
 */

import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { BUILD_VERSION } from "@bb-browser/shared";
import { CliCommandError, CliUsageError } from "../cli-errors.js";

export type SkillInstallTarget = "agents" | "claude" | "all";
export type SkillInstallStatus = "installed" | "overwritten" | "unchanged";

export interface BundledSkillInfo {
  name: string;
  description: string;
  references: string[];
  referenceCount: number;
}

export interface InstallDestination {
  skillName: string;
  destParentDir: string;
  destDir: string;
}

export interface SkillInstallResult {
  name: string;
  path: string;
  status: SkillInstallStatus;
  files: string[];
}

export interface SkillsCommandOptions {
  json?: boolean;
  target?: string;
  dir?: string;
  ref?: string;
  global?: boolean;
  force?: boolean;
  /** Test seams. */
  skillsRoot?: string;
  cwd?: string;
  homeDir?: string;
  version?: string;
  out?: (line: string) => void;
  write?: (chunk: string) => void;
}

const VALID_TARGETS = new Set<string>(["agents", "claude", "all"]);
const DEFAULT_SKILL_NAME = "bb-browser";

const USAGE_LINES = [
  "用法：",
  "  bb-browser skills list [--json]",
  "  bb-browser skills get <name> [--ref <file>] [--json]",
  "  bb-browser skills install [name|all] [--target <agents|claude|all>] [--global] [--dir <path>] [--force] [--json]",
];

function usageError(message: string): CliUsageError {
  return new CliUsageError(message, USAGE_LINES.join("\n"));
}

/**
 * Resolve the bundled `skills/` directory relative to `import.meta.url`.
 * Works from `dist/cli.js` (npm/npx), `packages/cli/dist/index.js` (workspace
 * build), and `packages/cli/src/commands/skills.ts` (local dev / tsx).
 */
export function resolveBundledSkillsDir(fromUrl: string = import.meta.url): string {
  const currentDir = path.dirname(fileURLToPath(fromUrl));
  const candidates = [
    // Release bundle: dist/cli.js (or dist/chunk-*.js) -> ../skills
    path.resolve(currentDir, "../skills"),
    // Workspace CLI build: packages/cli/dist/index.js -> ../../../skills
    path.resolve(currentDir, "../../../skills"),
    // Local dev / tsx: packages/cli/src/commands/skills.ts -> ../../../../skills
    path.resolve(currentDir, "../../../../skills"),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate) && statSync(candidate).isDirectory()) {
      return candidate;
    }
  }
  throw new CliCommandError(
    "Cannot find bundled skills directory. Reinstall @id-verne/bb-browser or run from the repository checkout.",
  );
}

/**
 * Parse YAML frontmatter (`name` and `description`) from a SKILL.md document.
 * Handles both LF and CRLF line endings.
 */
export function parseSkillFrontmatter(markdown: string): {
  name?: string;
  description?: string;
} {
  const match = markdown.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!match) return {};

  const result: { name?: string; description?: string } = {};
  const lines = match[1].split(/\r?\n/);

  for (const line of lines) {
    // Only parse top-level key: value pairs (no leading indentation).
    const kv = line.match(/^(name|description)\s*:\s*(.*)$/);
    if (!kv) continue;
    const key = kv[1] as "name" | "description";
    let value = kv[2].trim();
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1);
    }
    result[key] = value;
  }

  return result;
}

/**
 * Validate a skill name as a safe single directory segment (rejects Unix and
 * Windows path separators, traversal segments, drive prefixes, and null bytes).
 */
export function validateSkillName(name: string): void {
  if (
    !name ||
    name === "." ||
    name === ".." ||
    name.includes("\0") ||
    name.includes("/") ||
    name.includes("\\") ||
    name.includes("..") ||
    /^[a-zA-Z]:/.test(name)
  ) {
    throw usageError(`Invalid skill name: ${JSON.stringify(name)}`);
  }
}

/**
 * Validate a `--ref` file path relative to `<skill>/references/`.
 * Rejects absolute paths (Unix & Windows), UNC paths, drive prefixes, null
 * bytes, and any `..` traversal segment regardless of separator style.
 */
export function validateRefPath(ref: string): string {
  if (!ref || ref.trim() === "" || ref.includes("\0")) {
    throw usageError(`Invalid --ref path: ${JSON.stringify(ref)}`);
  }
  if (
    ref.startsWith("/") ||
    ref.startsWith("\\") ||
    /^[a-zA-Z]:/.test(ref)
  ) {
    throw usageError(`Invalid --ref path (must be relative to references/): ${JSON.stringify(ref)}`);
  }

  const normalized = ref.replace(/\\/g, "/");
  const segments = normalized.split("/");
  for (const segment of segments) {
    if (segment === "" || segment === "." || segment === "..") {
      throw usageError(`Invalid --ref path (path traversal rejected): ${JSON.stringify(ref)}`);
    }
  }
  return segments.join("/");
}

/** Ensure `targetPath` is strictly contained within `baseDir`. */
function assertPathWithin(baseDir: string, targetPath: string, label: string): void {
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(targetPath);
  const rel = path.relative(resolvedBase, resolvedTarget);
  if (!rel || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw usageError(`Invalid ${label} (escapes bundled skills directory)`);
  }
}

/** Collect all relative POSIX file paths recursively inside `rootDir`, sorted. */
function collectRelativeFiles(rootDir: string, prefix = ""): string[] {
  if (!existsSync(rootDir) || !statSync(rootDir).isDirectory()) return [];
  const entries = readdirSync(rootDir, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  );
  const files: string[] = [];
  for (const entry of entries) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = path.join(rootDir, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectRelativeFiles(full, rel));
    } else if (entry.isFile()) {
      files.push(rel);
    }
  }
  return files;
}

/** Scan `skillsRoot` and return metadata for all bundled skills. */
export function listBundledSkills(skillsRoot: string): BundledSkillInfo[] {
  const entries = readdirSync(skillsRoot, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  );
  const skills: BundledSkillInfo[] = [];

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const skillDir = path.join(skillsRoot, entry.name);
    const skillFile = path.join(skillDir, "SKILL.md");
    if (!existsSync(skillFile) || !statSync(skillFile).isFile()) continue;

    const markdown = readFileSync(skillFile, "utf8");
    const frontmatter = parseSkillFrontmatter(markdown);
    const references = collectRelativeFiles(path.join(skillDir, "references"));

    skills.push({
      name: frontmatter.name || entry.name,
      description: frontmatter.description || "",
      references,
      referenceCount: references.length,
    });
  }

  return skills;
}

/**
 * Pure destination resolver for `skills install`. Accepts `pathImpl` so unit
 * tests can verify both Unix (`path.posix`) and Windows (`path.win32`) paths.
 */
export function resolveInstallDestinations(
  skillNames: string[],
  options: {
    target?: string;
    dir?: string;
    global?: boolean;
    cwd: string;
    homeDir: string;
  },
  pathImpl: typeof path.posix | typeof path.win32 = path,
): InstallDestination[] {
  if (options.dir !== undefined) {
    if (options.dir.trim() === "") {
      throw usageError("Invalid --dir: path cannot be empty");
    }
    if (options.target !== undefined || options.global) {
      throw usageError("--dir cannot be combined with --target or --global");
    }
    const destParentDir = pathImpl.resolve(options.cwd, options.dir);
    return skillNames.map((skillName) => ({
      skillName,
      destParentDir,
      destDir: pathImpl.join(destParentDir, skillName),
    }));
  }

  const target = (options.target ?? "agents") as string;
  if (!VALID_TARGETS.has(target)) {
    throw usageError(
      `Invalid --target ${JSON.stringify(target)} (expected agents, claude, or all)`,
    );
  }

  const baseDir = options.global ? options.homeDir : options.cwd;
  const targetRoots: string[] = [];
  if (target === "agents" || target === "all") {
    targetRoots.push(pathImpl.join(baseDir, ".agents", "skills"));
  }
  if (target === "claude" || target === "all") {
    targetRoots.push(pathImpl.join(baseDir, ".claude", "skills"));
  }

  const destinations: InstallDestination[] = [];
  for (const destParentDir of targetRoots) {
    for (const skillName of skillNames) {
      destinations.push({
        skillName,
        destParentDir,
        destDir: pathImpl.join(destParentDir, skillName),
      });
    }
  }
  return destinations;
}

/**
 * Compare two skill directories recursively for exact file-set and byte
 * equality. Returns false if `destDir` is missing, not a directory, contains
 * symlinks/extra files, misses files, or has any differing file contents.
 */
function directoriesMatch(srcDir: string, destDir: string): boolean {
  if (!existsSync(destDir)) return false;
  const destStat = lstatSync(destDir);
  if (!destStat.isDirectory()) return false;

  const srcEntries = readdirSync(srcDir, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  );
  const destEntries = readdirSync(destDir, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  );

  if (srcEntries.length !== destEntries.length) return false;

  for (let i = 0; i < srcEntries.length; i++) {
    const srcEntry = srcEntries[i];
    const destEntry = destEntries[i];
    if (srcEntry.name !== destEntry.name) return false;

    const srcChild = path.join(srcDir, srcEntry.name);
    const destChild = path.join(destDir, destEntry.name);
    const destChildStat = lstatSync(destChild);

    if (srcEntry.isDirectory()) {
      if (!destChildStat.isDirectory()) return false;
      if (!directoriesMatch(srcChild, destChild)) return false;
    } else if (srcEntry.isFile()) {
      if (!destChildStat.isFile()) return false;
      const srcBuf = readFileSync(srcChild);
      const destBuf = readFileSync(destChild);
      if (!srcBuf.equals(destBuf)) return false;
    } else {
      return false;
    }
  }

  return true;
}

function handleList(
  skillsRoot: string,
  version: string,
  json: boolean,
  out: (line: string) => void,
): void {
  const skills = listBundledSkills(skillsRoot);
  if (json) {
    out(JSON.stringify({ version, skills }));
    return;
  }

  out(`bb-browser skills (v${version})`);
  if (skills.length === 0) {
    out("  (no bundled skills found)");
    return;
  }
  for (const skill of skills) {
    const refLabel = skill.referenceCount === 1 ? "1 reference" : `${skill.referenceCount} references`;
    out(`  ${skill.name} (${refLabel})`);
    if (skill.description) {
      out(`    ${skill.description}`);
    }
  }
}

function handleGet(
  args: string[],
  skillsRoot: string,
  version: string,
  options: SkillsCommandOptions,
  out: (line: string) => void,
  write: (chunk: string) => void,
): void {
  const name = args[1];
  if (!name) {
    throw usageError("Missing skill name. Usage: bb-browser skills get <name> [--ref <file>]");
  }
  if (args.length > 2) {
    throw usageError(`Unexpected argument: ${JSON.stringify(args[2])}`);
  }
  validateSkillName(name);

  const skillDir = path.resolve(skillsRoot, name);
  assertPathWithin(skillsRoot, skillDir, "skill name");
  const skillMdPath = path.join(skillDir, "SKILL.md");

  if (!existsSync(skillMdPath) || !statSync(skillMdPath).isFile()) {
    const available = listBundledSkills(skillsRoot).map((s) => s.name);
    const hint = available.length > 0 ? ` Available skills: ${available.join(", ")}` : "";
    throw usageError(`Skill "${name}" not found.${hint}`);
  }

  let filePath = skillMdPath;
  let relFile = "SKILL.md";
  let normalizedRef: string | undefined;

  if (options.ref !== undefined) {
    normalizedRef = validateRefPath(options.ref);
    const refsDir = path.join(skillDir, "references");
    const candidate = path.resolve(refsDir, normalizedRef);
    assertPathWithin(refsDir, candidate, "--ref path");

    if (!existsSync(candidate) || !statSync(candidate).isFile()) {
      const availableRefs = collectRelativeFiles(refsDir);
      const hint =
        availableRefs.length > 0
          ? ` Available references: ${availableRefs.join(", ")}`
          : ` Skill "${name}" has no reference files.`;
      throw usageError(`Reference "${normalizedRef}" not found in skill "${name}".${hint}`);
    }
    filePath = candidate;
    relFile = `references/${normalizedRef}`;
  }

  const content = readFileSync(filePath, "utf8");
  if (options.json) {
    out(
      JSON.stringify({
        name,
        version,
        file: relFile,
        ...(normalizedRef !== undefined ? { ref: normalizedRef } : {}),
        content,
      }),
    );
    return;
  }

  write(content);
}

function handleInstall(
  args: string[],
  skillsRoot: string,
  version: string,
  options: SkillsCommandOptions,
  out: (line: string) => void,
): void {
  if (args.length > 2) {
    throw usageError(`Unexpected argument: ${JSON.stringify(args[2])}`);
  }

  const requestedName = args[1] ?? DEFAULT_SKILL_NAME;
  const availableSkills = listBundledSkills(skillsRoot);
  const availableNames = availableSkills.map((s) => s.name);

  let selectedSkillNames: string[];
  if (requestedName === "all") {
    if (availableNames.length === 0) {
      throw new CliCommandError("No bundled skills found to install.");
    }
    selectedSkillNames = availableNames;
  } else {
    validateSkillName(requestedName);
    const skillDir = path.resolve(skillsRoot, requestedName);
    assertPathWithin(skillsRoot, skillDir, "skill name");
    const skillMdPath = path.join(skillDir, "SKILL.md");
    if (!existsSync(skillMdPath) || !statSync(skillMdPath).isFile()) {
      const hint =
        availableNames.length > 0 ? ` Available skills: ${availableNames.join(", ")}` : "";
      throw usageError(`Skill "${requestedName}" not found.${hint}`);
    }
    selectedSkillNames = [requestedName];
  }

  const destinations = resolveInstallDestinations(selectedSkillNames, {
    target: options.target,
    dir: options.dir,
    global: options.global,
    cwd: options.cwd ?? process.cwd(),
    homeDir: options.homeDir ?? homedir(),
  });

  // Pre-check all destinations before writing anything so multi-target/all
  // installs do not leave partial writes when a conflict is detected.
  const plan = destinations.map((dest) => {
    const srcDir = path.resolve(skillsRoot, dest.skillName);
    const exists = existsSync(dest.destDir);
    const matches = exists && directoriesMatch(srcDir, dest.destDir);

    if (exists && !matches && !options.force) {
      throw new CliCommandError(
        `Destination already exists and differs from bundled skill "${dest.skillName}": ${dest.destDir}. Re-run with --force to overwrite.`,
      );
    }

    const status: SkillInstallStatus = !exists
      ? "installed"
      : matches
        ? "unchanged"
        : "overwritten";

    return { dest, srcDir, status };
  });

  const installed: SkillInstallResult[] = [];
  for (const item of plan) {
    const { dest, srcDir, status } = item;
    if (status === "overwritten") {
      rmSync(dest.destDir, { recursive: true, force: true });
    }
    if (status === "installed" || status === "overwritten") {
      mkdirSync(dest.destParentDir, { recursive: true });
      cpSync(srcDir, dest.destDir, { recursive: true });
    }
    installed.push({
      name: dest.skillName,
      path: dest.destDir,
      status,
      files: collectRelativeFiles(srcDir),
    });
  }

  if (options.json) {
    out(JSON.stringify({ version, installed }));
    return;
  }

  for (const item of installed) {
    const verb =
      item.status === "installed"
        ? "Installed"
        : item.status === "overwritten"
          ? "Updated"
          : "Up to date";
    out(`${verb} ${item.name} (v${version}) -> ${item.path}`);
  }
}

export function skillsCommand(
  args: string[],
  options: SkillsCommandOptions = {},
): void {
  const json = options.json === true;
  const out = options.out ?? ((line: string) => console.log(line));
  const write = options.write ?? ((chunk: string) => process.stdout.write(chunk));
  const version = options.version ?? BUILD_VERSION;
  const skillsRoot = options.skillsRoot ?? resolveBundledSkillsDir();

  const sub = args[0] ?? "list";

  switch (sub) {
    case "list": {
      if (args.length > 1) {
        throw usageError(`Unexpected argument: ${JSON.stringify(args[1])}`);
      }
      handleList(skillsRoot, version, json, out);
      return;
    }
    case "get": {
      handleGet(args, skillsRoot, version, options, out, write);
      return;
    }
    case "install": {
      handleInstall(args, skillsRoot, version, options, out);
      return;
    }
    default: {
      throw usageError(`Unknown skills subcommand "${sub}"`);
    }
  }
}
