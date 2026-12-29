/**
 * `bb-browser skills` — 离线内置 skill 查看与安装（#287）。
 *
 * 不连接 daemon / Chrome：skills 数据随 npm 包发布在根目录 `skills/`，
 * 本模块只做本地文件读取、frontmatter 解析、路径安全校验与目录复制。
 *
 * 支持的子命令：
 *   list [--json]
 *   get <name> [--ref <file>] [--json]
 *   install [name|all] [--target agents|claude|all] [--global]
 *           [--dir <path>] [--force] [--json]
 */

import { promises as fs, existsSync, type Dirent } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { BUILD_VERSION } from "@bb-browser/shared";
import { CliUsageError } from "../cli-errors.js";

const SKILLS_DIRNAME = "skills";
const SKILL_FILE = "SKILL.md";
const REFERENCES_DIR = "references";

const USAGE_LINES = [
  "用法：",
  "  bb-browser skills [list] [--json]",
  "  bb-browser skills get <name> [--ref <file>] [--json]",
  "  bb-browser skills install [name|all] [--target agents|claude|all] [--global] [--dir <path>] [--force] [--json]",
].join("\n");

export type SkillTarget = "agents" | "claude" | "all";
export type InstallStatus = "installed" | "unchanged" | "replaced";

export interface SkillInfo {
  name: string;
  description: string;
  /** Number of files under `references/` (0 for skills without references). */
  references: number;
  referenceFiles: string[];
}

export interface InstallResultItem {
  skill: string;
  target: "agents" | "claude" | "dir";
  dest: string;
  status: InstallStatus;
}

export interface SkillsCommandOptions {
  json?: boolean;
  target?: string;
  dir?: string;
  ref?: string;
  global?: boolean;
  force?: boolean;
  /** Test seam: project working directory (defaults to process.cwd()). */
  cwd?: string;
  /** Test seam: user home directory (defaults to os.homedir()). */
  home?: string;
  /** Test seam: explicit bundled skills root. */
  skillsRoot?: string;
  /** Raw stdout sink (defaults to process.stdout.write). */
  write?: (chunk: string) => void;
}

// ---------------------------------------------------------------------------
// Skills root resolution
// ---------------------------------------------------------------------------

const HERE = path.dirname(fileURLToPath(import.meta.url));

/**
 * Find the bundled `skills/` directory by walking up from `startDir` until a
 * directory containing `skills/<name>/SKILL.md` is found. This covers every
 * layout the CLI ships in:
 *
 * - root `dist/cli.js`                 -> `<pkg>/skills`
 * - `packages/cli/dist/index.js`       -> `<repo>/skills`
 * - `packages/cli/src/commands/*.ts`   -> `<repo>/skills` (tsx tests)
 *
 * `skillsRoot` is an explicit override (tests / custom installs).
 */
export function resolveSkillsRoot(
  startDir: string = HERE,
  skillsRootOverride?: string,
): string {
  if (skillsRootOverride) return path.resolve(skillsRootOverride);

  let dir = path.resolve(startDir);
  for (let depth = 0; depth < 8; depth++) {
    const marker = path.join(dir, SKILLS_DIRNAME, "bb-browser", SKILL_FILE);
    if (existsSync(marker)) {
      return path.join(dir, SKILLS_DIRNAME);
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new CliUsageError(
    `找不到内置 skills 目录（从 ${startDir} 向上未发现 skills/bb-browser/SKILL.md）。` +
      "请确认安装完整。",
    USAGE_LINES,
  );
}

// ---------------------------------------------------------------------------
// Frontmatter
// ---------------------------------------------------------------------------

/**
 * Parse the subset of YAML frontmatter we care about (`name`, `description`).
 * Values may be quoted; multi-line folded scalars (`>` / `|`) are not expanded
 * because the shipped skills use single-line values.
 */
export function parseFrontmatter(raw: string): {
  name?: string;
  description?: string;
} {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(raw);
  if (!match) return {};

  const result: Record<string, string> = {};
  for (const line of match[1].split(/\r?\n/)) {
    const kv = /^([A-Za-z0-9_-]+):\s*(.*?)\s*$/.exec(line);
    if (!kv) continue;
    let value = kv[2];
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    result[kv[1]] = value;
  }
  return { name: result.name, description: result.description };
}

// ---------------------------------------------------------------------------
// Discovery / reading
// ---------------------------------------------------------------------------

const SKILL_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** Validate a skill directory name (no separators, no traversal). */
export function assertValidSkillName(name: string | undefined): asserts name is string {
  if (!name || !SKILL_NAME_RE.test(name) || name === "." || name === "..") {
    throw new CliUsageError(
      `非法 skill 名称：${JSON.stringify(name ?? "")}（只允许字母、数字、.、_、-，且不能含路径分隔符）`,
      USAGE_LINES,
    );
  }
}

async function listReferenceFiles(skillDir: string): Promise<string[]> {
  const refDir = path.join(skillDir, REFERENCES_DIR);
  let entries: Dirent[];
  try {
    entries = await fs.readdir(refDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const files: string[] = [];
  for (const entry of entries) {
    if (entry.isFile()) files.push(entry.name);
  }
  return files.sort();
}

export async function listSkills(skillsRoot: string): Promise<SkillInfo[]> {
  let entries: Dirent[];
  try {
    entries = await fs.readdir(skillsRoot, { withFileTypes: true });
  } catch {
    throw new CliUsageError(
      `skills 目录不存在或不可读：${skillsRoot}`,
      USAGE_LINES,
    );
  }

  const skills: SkillInfo[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const skillDir = path.join(skillsRoot, entry.name);
    const skillFile = path.join(skillDir, SKILL_FILE);
    let raw: string;
    try {
      raw = await fs.readFile(skillFile, "utf8");
    } catch {
      // A directory without SKILL.md is not a skill (e.g. stray files).
      continue;
    }
    const fm = parseFrontmatter(raw);
    const referenceFiles = await listReferenceFiles(skillDir);
    skills.push({
      name: fm.name || entry.name,
      description: fm.description ?? "",
      references: referenceFiles.length,
      referenceFiles,
    });
  }
  return skills.sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Validate `ref` (a file under `references/`) and return its absolute path.
 * Rejects absolute paths, drive letters, `..` segments and backslash
 * separators so a crafted `--ref` cannot escape the skill directory.
 */
export function resolveReferencePath(
  skillDir: string,
  ref: string,
  pathImpl: typeof path = path,
): string {
  if (!ref || ref.includes("\0")) {
    throw new CliUsageError("缺少 --ref 文件名", USAGE_LINES);
  }
  if (
    pathImpl.isAbsolute(ref) ||
    ref.startsWith("/") ||
    ref.startsWith("\\") ||
    /^[A-Za-z]:/.test(ref) ||
    ref.includes("\\")
  ) {
    throw new CliUsageError(
      `非法 --ref 路径：${JSON.stringify(ref)}（只允许 references/ 下的相对文件名）`,
      USAGE_LINES,
    );
  }

  const segments = ref.split(/[\\/]+/).filter((s) => s.length > 0);
  if (segments.some((seg) => seg === "..")) {
    throw new CliUsageError(
      `非法 --ref 路径：${JSON.stringify(ref)}（不允许包含 .. 段）`,
      USAGE_LINES,
    );
  }

  const target = pathImpl.resolve(skillDir, REFERENCES_DIR, ref);
  const relative = pathImpl.relative(
    pathImpl.resolve(skillDir),
    pathImpl.resolve(target),
  );
  if (relative.startsWith("..") || pathImpl.isAbsolute(relative)) {
    throw new CliUsageError(
      `非法 --ref 路径：${JSON.stringify(ref)}（解析后超出 skill 目录）`,
      USAGE_LINES,
    );
  }
  return target;
}

export interface SkillFileContent {
  skill: string;
  ref: string | null;
  content: string;
  absPath: string;
}

export async function getSkillFile(
  skillsRoot: string,
  name: string,
  ref?: string,
): Promise<SkillFileContent> {
  assertValidSkillName(name);
  const skillDir = path.join(skillsRoot, name);
  const skillFile = path.join(skillDir, SKILL_FILE);

  if (!(await pathExists(skillFile))) {
    throw new CliUsageError(
      `未知 skill：${name}（${SKILL_FILE} 不存在）。可用 bb-browser skills list 查看已内置的 skill。`,
      USAGE_LINES,
    );
  }

  let content: string;
  let absPath: string;
  let resolvedRef: string | null = null;

  if (ref === undefined || ref === "") {
    absPath = skillFile;
    content = await fs.readFile(absPath, "utf8");
  } else {
    resolvedRef = ref;
    absPath = resolveReferencePath(skillDir, ref);
    try {
      content = await fs.readFile(absPath, "utf8");
    } catch {
      const files = await listReferenceFiles(skillDir);
      const available = files.length > 0 ? files.join(", ") : "（references/ 为空）";
      throw new CliUsageError(
        `skill "${name}" 下不存在参考文件：${ref}。可用文件：${available}`,
        USAGE_LINES,
      );
    }
  }

  return { skill: name, ref: resolvedRef, content, absPath };
}

// ---------------------------------------------------------------------------
// Install
// ---------------------------------------------------------------------------

export interface InstallTargetRoot {
  kind: "agents" | "claude" | "dir";
  root: string;
}

export function resolveInstallTargets(
  options: SkillsCommandOptions,
): InstallTargetRoot[] {
  const cwd = options.cwd ?? process.cwd();
  const home = options.home ?? os.homedir();

  if (options.dir) {
    if (options.global) {
      throw new CliUsageError(
        "--dir 不能与 --global 同时使用（--dir 已显式指定目标目录）。",
        USAGE_LINES,
      );
    }
    if (options.target && options.target !== "agents") {
      throw new CliUsageError(
        "--dir 不能与 --target 同时使用（--dir 已显式指定目标目录）。",
        USAGE_LINES,
      );
    }
    return [{ kind: "dir", root: path.resolve(cwd, options.dir) }];
  }

  const target = (options.target ?? "agents") as SkillTarget;
  if (target !== "agents" && target !== "claude" && target !== "all") {
    throw new CliUsageError(
      `非法 --target：${JSON.stringify(target)}（可选 agents、claude、all，默认 agents）`,
      USAGE_LINES,
    );
  }

  const base = options.global ? home : cwd;
  const roots: InstallTargetRoot[] = [];
  if (target === "agents" || target === "all") {
    roots.push({ kind: "agents", root: path.join(base, ".agents", "skills") });
  }
  if (target === "claude" || target === "all") {
    roots.push({ kind: "claude", root: path.join(base, ".claude", "skills") });
  }
  return roots;
}

/** Recursively list files under dir, returning forward-slash relative paths. */
async function listAllFiles(dir: string, base: string = dir): Promise<string[]> {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await listAllFiles(full, base)));
    } else if (entry.isFile()) {
      files.push(path.relative(base, full).split(path.sep).join("/"));
    }
  }
  return files.sort();
}

/**
 * Like listAllFiles, but returns `null` when `dir` is not an enumerable
 * directory (a regular file, a broken symlink, or a permission error on
 * readdir). The install preflight uses this so a non-directory target is
 * classified as a conflict instead of throwing a raw ENOTDIR and bypassing
 * the friendly --force prompt.
 */
async function listAllFilesOrNull(
  dir: string,
  base: string = dir,
): Promise<string[] | null> {
  let entries: Dirent[];
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return null;
  }
  const files: string[] = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const nested = await listAllFilesOrNull(full, base);
      if (nested === null) return null;
      files.push(...nested);
    } else if (entry.isFile()) {
      files.push(path.relative(base, full).split(path.sep).join("/"));
    }
  }
  return files.sort();
}

async function pathExists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

type DestinationKind = "missing" | "directory" | "non-directory";

/**
 * Lexical destination kind via `lstat`. A symlink is reported as
 * "non-directory" even when it points at a directory: without --force it is
 * treated as a conflict, and with --force `fs.rm` removes the link itself
 * (it does not follow and delete the linked tree).
 */
async function getDestinationKind(p: string): Promise<DestinationKind> {
  try {
    const st = await fs.lstat(p);
    return st.isDirectory() ? "directory" : "non-directory";
  } catch {
    return "missing";
  }
}

/**
 * Whether destination is a byte-identical copy of the source tree.
 * Any missing/extra/different/unreadable file means "changed" (requires
 * --force). A non-enumerable destination (regular file, broken symlink) is
 * not identical rather than throwing ENOTDIR/EACCES.
 */
async function treesIdentical(src: string, dest: string): Promise<boolean> {
  const srcFiles = await listAllFiles(src);
  const destFiles = await listAllFilesOrNull(dest);
  if (destFiles === null) return false;
  if (srcFiles.length !== destFiles.length) return false;

  const destSet = new Set(destFiles);
  for (const rel of srcFiles) {
    if (!destSet.has(rel)) return false;
    try {
      const [a, b] = await Promise.all([
        fs.readFile(path.join(src, rel)),
        fs.readFile(path.join(dest, rel)),
      ]);
      if (!a.equals(b)) return false;
    } catch {
      // An unreadable destination file is a difference; --force can remove it.
      return false;
    }
  }
  return true;
}

interface PlannedCopy {
  skill: string;
  target: InstallTargetRoot["kind"];
  dest: string;
  status: InstallStatus;
}

interface Conflict {
  dest: string;
  reason: string;
}

export async function installSkills(
  skillsRoot: string,
  names: string[],
  options: SkillsCommandOptions,
): Promise<{ results: InstallResultItem[]; installed: number; unchanged: number; replaced: number }> {
  const targets = resolveInstallTargets(options);
  const force = options.force === true;

  // Validate every requested skill exists before touching any destination.
  const skillDirs = new Map<string, string>();
  for (const name of names) {
    assertValidSkillName(name);
    const dir = path.join(skillsRoot, name);
    if (!(await pathExists(path.join(dir, SKILL_FILE)))) {
      throw new CliUsageError(
        `未知 skill：${name}。可用 bb-browser skills list 查看内置 skill。`,
        USAGE_LINES,
      );
    }
    skillDirs.set(name, dir);
  }

  // Phase 1: preflight every (skill, target) destination. A modified target
  // without --force aborts the whole install before any write, so a multi
  // target / multi skill run can never leave a half-copied tree.
  const planned: PlannedCopy[] = [];
  const conflicts: Conflict[] = [];

  for (const name of names) {
    const src = skillDirs.get(name)!;
    for (const target of targets) {
      const dest = path.join(target.root, name);
      const kind = await getDestinationKind(dest);
      if (kind === "missing") {
        planned.push({ skill: name, target: target.kind, dest, status: "installed" });
        continue;
      }

      if (kind === "non-directory") {
        // A regular file, symlink or other non-directory entry cannot be a
        // skill tree. Without --force it is a conflict; with --force phase 2
        // unlinks it (fs.rm works on files/links) and copies the directory.
        if (force) {
          planned.push({ skill: name, target: target.kind, dest, status: "replaced" });
        } else {
          conflicts.push({
            dest,
            reason: "目标已存在且不是目录（可能是普通文件或符号链接）",
          });
        }
        continue;
      }

      let identical = false;
      try {
        identical = await treesIdentical(src, dest);
      } catch {
        // Unenumerable / unreadable destination directory: classify as a
        // conflict instead of letting a raw fs error escape preflight.
        identical = false;
      }

      if (identical) {
        planned.push({ skill: name, target: target.kind, dest, status: "unchanged" });
      } else if (force) {
        planned.push({ skill: name, target: target.kind, dest, status: "replaced" });
      } else {
        conflicts.push({ dest, reason: "目录内容与内置版本不同" });
      }
    }
  }

  if (conflicts.length > 0) {
    const list = conflicts
      .map((c) => `  - ${c.dest}（${c.reason}）`)
      .join("\n");
    throw new CliUsageError(
      `以下目标已存在，为避免覆盖你的修改已中止：\n${list}\n` +
        "确认无需保留后加 --force 覆盖；或先备份/删除对应目标。",
      USAGE_LINES,
    );
  }

  // Phase 2: execute.
  const results: InstallResultItem[] = [];
  for (const item of planned) {
    if (item.status === "unchanged") {
      results.push(item);
      continue;
    }
    await fs.mkdir(path.dirname(item.dest), { recursive: true });
    if (item.status === "replaced") {
      await fs.rm(item.dest, { recursive: true, force: true });
    }
    await fs.cp(skillDirs.get(item.skill)!, item.dest, { recursive: true });
    results.push(item);
  }

  const installed = results.filter((r) => r.status === "installed").length;
  const unchanged = results.filter((r) => r.status === "unchanged").length;
  const replaced = results.filter((r) => r.status === "replaced").length;
  return { results, installed, unchanged, replaced };
}

// ---------------------------------------------------------------------------
// Command dispatch
// ---------------------------------------------------------------------------

function writeLine(write: (chunk: string) => void, line: string): void {
  write(`${line}\n`);
}

export async function skillsCommand(
  args: string[],
  options: SkillsCommandOptions = {},
): Promise<void> {
  const write = options.write ?? ((chunk: string) => process.stdout.write(chunk));
  const json = options.json === true;

  const sub = args[0] ?? "list";
  const skillsRoot = resolveSkillsRoot(undefined, options.skillsRoot);

  if (sub === "list") {
    if (args.length > 1) {
      throw new CliUsageError(
        `skills list 不接受额外参数：${args.slice(1).join(" ")}`,
        USAGE_LINES,
      );
    }
    const skills = await listSkills(skillsRoot);
    if (json) {
      write(
        JSON.stringify({
          version: BUILD_VERSION,
          skills: skills.map((s) => ({
            name: s.name,
            description: s.description,
            references: s.references,
            referenceFiles: s.referenceFiles,
          })),
        }),
      );
      write("\n");
      return;
    }
    writeLine(write, `内置 skills（${skills.length} 个，版本 ${BUILD_VERSION}）：`);
    for (const s of skills) {
      if (s.references > 0) {
        const desc = s.description.replace(/[。.\s]+$/, "");
        writeLine(write, `  ${s.name}  ${desc}（${s.references} 个参考文件）`);
      } else {
        writeLine(write, `  ${s.name}  ${s.description}`);
      }
    }
    return;
  }

  if (sub === "get") {
    const name = args[1];
    if (!name) {
      throw new CliUsageError("缺少 skill 名称。", USAGE_LINES);
    }
    const file = await getSkillFile(skillsRoot, name, options.ref);
    if (json) {
      write(JSON.stringify({ skill: file.skill, ref: file.ref, content: file.content }));
      write("\n");
      return;
    }
    // Verbatim: do not append an extra newline beyond the file's own bytes.
    write(file.content);
    return;
  }

  if (sub === "install") {
    const nameArg = args[1];
    const all = nameArg === undefined || nameArg === "all";
    let names: string[];
    if (all) {
      names = (await listSkills(skillsRoot)).map((s) => s.name);
      if (names.length === 0) {
        throw new CliUsageError("skills 目录中没有可安装的 skill。", USAGE_LINES);
      }
    } else {
      names = [nameArg];
    }

    const summary = await installSkills(skillsRoot, names, options);

    if (json) {
      write(
        JSON.stringify({
          version: BUILD_VERSION,
          skills: names,
          ...summary,
        }),
      );
      write("\n");
      return;
    }

    for (const r of summary.results) {
      const label =
        r.status === "installed"
          ? "已安装"
          : r.status === "replaced"
            ? "已覆盖"
            : "内容一致，跳过";
      const suffix = r.status === "replaced" ? "（--force）" : "";
      writeLine(write, `${label} ${r.skill} → ${r.dest}${suffix}`);
    }
    if (summary.installed + summary.replaced === 0) {
      writeLine(write, "所有目标均已是最新，无需写入。");
    }
    return;
  }

  throw new CliUsageError(
    `未知 skills 子命令：${JSON.stringify(sub)}（可用 list、get、install）`,
    USAGE_LINES,
  );
}
