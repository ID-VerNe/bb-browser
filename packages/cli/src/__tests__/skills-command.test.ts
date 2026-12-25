/**
 * Unit and end-to-end tests for `bb-browser skills` (list / get / install).
 */

import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { BUILD_VERSION } from "@bb-browser/shared";
import { CliCommandError, CliUsageError } from "../cli-errors.js";
import {
  listBundledSkills,
  parseSkillFrontmatter,
  resolveBundledSkillsDir,
  resolveInstallDestinations,
  skillsCommand,
  validateRefPath,
  validateSkillName,
  type SkillsCommandOptions,
} from "../commands/skills.js";

const tempDirs: string[] = [];

function makeTempDir(prefix = "bb-skills-test-"): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function runSkills(args: string[], options: SkillsCommandOptions = {}) {
  const lines: string[] = [];
  let raw = "";
  skillsCommand(args, {
    ...options,
    out: (line) => lines.push(line),
    write: (chunk) => {
      raw += chunk;
    },
  });
  return { lines, raw };
}

describe("skill discovery & frontmatter parsing", () => {
  it("resolves the repository bundled skills/ directory", () => {
    const skillsRoot = resolveBundledSkillsDir();
    assert.ok(existsSync(path.join(skillsRoot, "bb-browser", "SKILL.md")));
    assert.ok(existsSync(path.join(skillsRoot, "bb-browser-openclaw", "SKILL.md")));
  });

  it("discovers bb-browser (4 references) and bb-browser-openclaw (0 references)", () => {
    const skills = listBundledSkills(resolveBundledSkillsDir());
    assert.deepEqual(
      skills.map((s) => s.name),
      ["bb-browser", "bb-browser-openclaw"],
    );
    assert.equal(skills[0].referenceCount, 4);
    assert.deepEqual(skills[0].references, [
      "adapter-development.md",
      "fetch-and-network.md",
      "site-system.md",
      "snapshot-refs.md",
    ]);
    assert.ok(skills[0].description.length > 0);
    assert.equal(skills[1].referenceCount, 0);
    assert.deepEqual(skills[1].references, []);
    assert.ok(skills[1].description.length > 0);
  });

  it("parses frontmatter with LF and CRLF line endings and quoted values", () => {
    const lf = "---\nname: \"demo-skill\"\ndescription: 'A test skill'\n---\n# Body\n";
    assert.deepEqual(parseSkillFrontmatter(lf), {
      name: "demo-skill",
      description: "A test skill",
    });

    const crlf = "---\r\nname: win-skill\r\ndescription: Works on Windows\r\n---\r\nBody\r\n";
    assert.deepEqual(parseSkillFrontmatter(crlf), {
      name: "win-skill",
      description: "Works on Windows",
    });

    assert.deepEqual(parseSkillFrontmatter("# No frontmatter"), {});
  });
});

describe("skills list", () => {
  it("prints text output with BUILD_VERSION and reference counts", () => {
    const { lines } = runSkills(["list"]);
    const text = lines.join("\n");
    assert.ok(text.includes(`v${BUILD_VERSION}`));
    assert.match(text, /bb-browser \(4 references\)/);
    assert.match(text, /bb-browser-openclaw \(0 references\)/);
  });

  it("defaults to list when no subcommand is provided", () => {
    const { lines } = runSkills([], { json: true, version: "1.2.3" });
    assert.equal(lines.length, 1);
    const payload = JSON.parse(lines[0]);
    assert.equal(payload.version, "1.2.3");
    assert.deepEqual(
      payload.skills.map((s: { name: string }) => s.name),
      ["bb-browser", "bb-browser-openclaw"],
    );
    assert.equal(payload.skills[0].referenceCount, 4);
    assert.equal(payload.skills[1].referenceCount, 0);
  });
});

describe("skills get", () => {
  it("prints skills/bb-browser/SKILL.md verbatim in text mode", () => {
    const expected = readFileSync(
      path.join(resolveBundledSkillsDir(), "bb-browser", "SKILL.md"),
      "utf8",
    );
    const { raw, lines } = runSkills(["get", "bb-browser"]);
    assert.deepEqual(lines, []);
    assert.equal(raw, expected);
  });

  it("prints references/site-system.md verbatim with --ref", () => {
    const expected = readFileSync(
      path.join(resolveBundledSkillsDir(), "bb-browser", "references", "site-system.md"),
      "utf8",
    );
    const { raw } = runSkills(["get", "bb-browser"], { ref: "site-system.md" });
    assert.equal(raw, expected);
  });

  it("returns structured JSON with --json for SKILL.md and --ref", () => {
    const { lines: mainLines } = runSkills(["get", "bb-browser"], {
      json: true,
      version: "2.0.0",
    });
    assert.equal(mainLines.length, 1);
    const mainPayload = JSON.parse(mainLines[0]);
    assert.equal(mainPayload.name, "bb-browser");
    assert.equal(mainPayload.version, "2.0.0");
    assert.equal(mainPayload.file, "SKILL.md");
    assert.equal(mainPayload.ref, undefined);
    assert.equal(
      mainPayload.content,
      readFileSync(path.join(resolveBundledSkillsDir(), "bb-browser", "SKILL.md"), "utf8"),
    );

    const { lines: refLines } = runSkills(["get", "bb-browser"], {
      ref: "site-system.md",
      json: true,
      version: "2.0.0",
    });
    const refPayload = JSON.parse(refLines[0]);
    assert.equal(refPayload.file, "references/site-system.md");
    assert.equal(refPayload.ref, "site-system.md");
    assert.equal(
      refPayload.content,
      readFileSync(
        path.join(resolveBundledSkillsDir(), "bb-browser", "references", "site-system.md"),
        "utf8",
      ),
    );
  });

  it("rejects path traversal in <name> and --ref for both Unix and Windows styles", () => {
    const badNames = [
      "",
      ".",
      "..",
      "../package.json",
      "..\\package.json",
      "bb-browser/references",
      "bb-browser\\references",
      "/etc/passwd",
      "C:\\Windows\\System32",
      "bb-browser\0",
    ];
    for (const bad of badNames) {
      assert.throws(() => validateSkillName(bad), CliUsageError, `name=${JSON.stringify(bad)}`);
      assert.throws(
        () => runSkills(["get", bad]),
        CliUsageError,
        `skills get ${JSON.stringify(bad)}`,
      );
    }

    const badRefs = [
      "",
      "   ",
      "../SKILL.md",
      "..\\SKILL.md",
      "sub/../../SKILL.md",
      "sub\\..\\..\\SKILL.md",
      "/etc/passwd",
      "\\Windows\\win.ini",
      "\\\\server\\share\\file.md",
      "C:\\Users\\alice\\file.md",
      "C:file.md",
      "./site-system.md",
      "site-system.md\0",
    ];
    for (const bad of badRefs) {
      assert.throws(() => validateRefPath(bad), CliUsageError, `ref=${JSON.stringify(bad)}`);
      assert.throws(
        () => runSkills(["get", "bb-browser"], { ref: bad }),
        CliUsageError,
        `skills get --ref ${JSON.stringify(bad)}`,
      );
    }
  });

  it("rejects missing or unknown skill and reference names", () => {
    assert.throws(() => runSkills(["get"]), CliUsageError);
    assert.throws(() => runSkills(["get", "nonexistent"]), CliUsageError);
    assert.throws(
      () => runSkills(["get", "bb-browser"], { ref: "does-not-exist.md" }),
      CliUsageError,
    );
    assert.throws(
      () => runSkills(["get", "bb-browser-openclaw"], { ref: "site-system.md" }),
      CliUsageError,
    );
  });
});

describe("skills install", () => {
  it("installs bb-browser into .agents/skills/bb-browser by default with references/", () => {
    const cwd = makeTempDir("bb-cwd-");
    const homeDir = makeTempDir("bb-home-");
    const { lines } = runSkills(["install"], { cwd, homeDir, version: "1.0.0" });

    const destDir = path.join(cwd, ".agents", "skills", "bb-browser");
    assert.ok(existsSync(path.join(destDir, "SKILL.md")));
    assert.ok(existsSync(path.join(destDir, "references", "site-system.md")));
    assert.ok(existsSync(path.join(destDir, "references", "adapter-development.md")));
    assert.ok(existsSync(path.join(destDir, "references", "fetch-and-network.md")));
    assert.ok(existsSync(path.join(destDir, "references", "snapshot-refs.md")));
    assert.equal(lines.length, 1);
    assert.ok(lines[0].includes(destDir));
  });

  it("supports --target claude, --target all, and installing all skills", () => {
    const cwd = makeTempDir("bb-cwd-");
    const homeDir = makeTempDir("bb-home-");

    runSkills(["install"], { cwd, homeDir, target: "claude" });
    assert.ok(existsSync(path.join(cwd, ".claude", "skills", "bb-browser", "SKILL.md")));
    assert.ok(!existsSync(path.join(cwd, ".agents", "skills", "bb-browser")));

    const { lines } = runSkills(["install", "all"], {
      cwd,
      homeDir,
      target: "all",
      json: true,
      version: "1.0.0",
    });
    const payload = JSON.parse(lines[0]);
    assert.equal(payload.version, "1.0.0");
    assert.equal(payload.installed.length, 4);
    assert.ok(existsSync(path.join(cwd, ".agents", "skills", "bb-browser", "SKILL.md")));
    assert.ok(existsSync(path.join(cwd, ".agents", "skills", "bb-browser-openclaw", "SKILL.md")));
    assert.ok(existsSync(path.join(cwd, ".claude", "skills", "bb-browser", "SKILL.md")));
    assert.ok(existsSync(path.join(cwd, ".claude", "skills", "bb-browser-openclaw", "SKILL.md")));
  });

  it("supports --global and --dir", () => {
    const cwd = makeTempDir("bb-cwd-");
    const homeDir = makeTempDir("bb-home-");

    runSkills(["install"], { cwd, homeDir, global: true, target: "claude" });
    assert.ok(existsSync(path.join(homeDir, ".claude", "skills", "bb-browser", "SKILL.md")));
    assert.ok(!existsSync(path.join(cwd, ".claude")));

    const customDir = path.join(cwd, "custom-skills");
    const { lines } = runSkills(["install", "bb-browser-openclaw"], {
      cwd,
      homeDir,
      dir: customDir,
      json: true,
    });
    const payload = JSON.parse(lines[0]);
    assert.equal(payload.installed[0].path, path.join(customDir, "bb-browser-openclaw"));
    assert.ok(existsSync(path.join(customDir, "bb-browser-openclaw", "SKILL.md")));
  });

  it("re-installs cleanly when unchanged, aborts on diff without --force, and overwrites with --force", () => {
    const cwd = makeTempDir("bb-cwd-");
    const homeDir = makeTempDir("bb-home-");
    const destDir = path.join(cwd, ".agents", "skills", "bb-browser");

    // First install
    const first = runSkills(["install"], { cwd, homeDir, json: true });
    assert.equal(JSON.parse(first.lines[0]).installed[0].status, "installed");

    // Identical re-install succeeds as unchanged
    const second = runSkills(["install"], { cwd, homeDir, json: true });
    assert.equal(JSON.parse(second.lines[0]).installed[0].status, "unchanged");

    // Modify installed file + add a stale extra file
    writeFileSync(path.join(destDir, "SKILL.md"), "# locally edited\n", "utf8");
    const staleFile = path.join(destDir, "stale.md");
    writeFileSync(staleFile, "stale", "utf8");

    // Without --force: aborts with hint mentioning --force
    assert.throws(
      () => runSkills(["install"], { cwd, homeDir }),
      (err: unknown) => {
        assert.ok(err instanceof CliCommandError);
        assert.match(err.message, /--force/);
        return true;
      },
    );
    assert.equal(readFileSync(path.join(destDir, "SKILL.md"), "utf8"), "# locally edited\n");

    // With --force: overwrites cleanly and removes stale files
    const forced = runSkills(["install"], { cwd, homeDir, force: true, json: true });
    assert.equal(JSON.parse(forced.lines[0]).installed[0].status, "overwritten");
    assert.equal(
      readFileSync(path.join(destDir, "SKILL.md"), "utf8"),
      readFileSync(path.join(resolveBundledSkillsDir(), "bb-browser", "SKILL.md"), "utf8"),
    );
    assert.ok(!existsSync(staleFile), "stale files should be removed on --force reinstall");
  });

  it("aborts before any write if one target in --target all has a conflict", () => {
    const cwd = makeTempDir("bb-cwd-");
    const homeDir = makeTempDir("bb-home-");
    const claudeDest = path.join(cwd, ".claude", "skills", "bb-browser");
    mkdirSync(claudeDest, { recursive: true });
    writeFileSync(path.join(claudeDest, "SKILL.md"), "custom", "utf8");

    assert.throws(
      () => runSkills(["install"], { cwd, homeDir, target: "all" }),
      CliCommandError,
    );
    // `.agents/skills/bb-browser` must not have been partially created.
    assert.ok(!existsSync(path.join(cwd, ".agents", "skills", "bb-browser")));
  });

  it("validates install flags and rejects invalid combinations", () => {
    const cwd = makeTempDir("bb-cwd-");
    const homeDir = makeTempDir("bb-home-");

    assert.throws(
      () => runSkills(["install"], { cwd, homeDir, target: "vscode" }),
      CliUsageError,
    );
    assert.throws(
      () => runSkills(["install"], { cwd, homeDir, dir: "/tmp/x", target: "claude" }),
      CliUsageError,
    );
    assert.throws(
      () => runSkills(["install"], { cwd, homeDir, dir: "/tmp/x", global: true }),
      CliUsageError,
    );
    assert.throws(
      () => runSkills(["install"], { cwd, homeDir, dir: "" }),
      CliUsageError,
    );
    assert.throws(
      () => runSkills(["install", "../escape"], { cwd, homeDir }),
      CliUsageError,
    );
    assert.throws(() => runSkills(["bogus"]), CliUsageError);
  });
});

describe("cross-platform path resolution (Unix & Windows)", () => {
  it("resolves Unix paths with path.posix", () => {
    const projectAgents = resolveInstallDestinations(
      ["bb-browser"],
      { cwd: "/workspace/app", homeDir: "/home/alice" },
      path.posix,
    );
    assert.equal(projectAgents[0].destDir, "/workspace/app/.agents/skills/bb-browser");

    const globalClaude = resolveInstallDestinations(
      ["bb-browser"],
      { target: "claude", global: true, cwd: "/workspace/app", homeDir: "/home/alice" },
      path.posix,
    );
    assert.equal(globalClaude[0].destDir, "/home/alice/.claude/skills/bb-browser");

    const customDir = resolveInstallDestinations(
      ["bb-browser"],
      { dir: "custom/dir", cwd: "/workspace/app", homeDir: "/home/alice" },
      path.posix,
    );
    assert.equal(customDir[0].destDir, "/workspace/app/custom/dir/bb-browser");
  });

  it("resolves Windows paths with path.win32", () => {
    const projectAgents = resolveInstallDestinations(
      ["bb-browser"],
      { cwd: "C:\\Users\\alice\\repo", homeDir: "C:\\Users\\alice" },
      path.win32,
    );
    assert.equal(projectAgents[0].destDir, "C:\\Users\\alice\\repo\\.agents\\skills\\bb-browser");

    const globalClaude = resolveInstallDestinations(
      ["bb-browser"],
      {
        target: "claude",
        global: true,
        cwd: "C:\\Users\\alice\\repo",
        homeDir: "C:\\Users\\alice",
      },
      path.win32,
    );
    assert.equal(globalClaude[0].destDir, "C:\\Users\\alice\\.claude\\skills\\bb-browser");

    const customDir = resolveInstallDestinations(
      ["bb-browser"],
      { dir: "D:\\agent-skills", cwd: "C:\\Users\\alice\\repo", homeDir: "C:\\Users\\alice" },
      path.win32,
    );
    assert.equal(customDir[0].destDir, "D:\\agent-skills\\bb-browser");
  });
});

describe("built CLI end-to-end (dist/cli.js)", () => {
  it("runs skills list --json and skill install without starting daemon", (t) => {
    const cliEntry = path.resolve(import.meta.dirname, "../../../../dist/cli.js");
    if (!existsSync(cliEntry)) {
      t.skip("build release bundle (pnpm build) to run dist/cli.js end-to-end check");
      return;
    }

    const workDir = makeTempDir("bb-e2e-");
    const env = {
      ...process.env,
      BB_BROWSER_HOME: path.join(workDir, "bb-home"),
      BB_BROWSER_NO_AUTO_UPDATE: "1",
    };

    const listRes = spawnSync(process.execPath, [cliEntry, "skills", "list", "--json"], {
      cwd: workDir,
      env,
      encoding: "utf8",
      timeout: 30000,
    });
    assert.equal(listRes.status, 0, `skills list --json failed:\n${listRes.stderr}`);
    const listJson = JSON.parse(listRes.stdout);
    assert.deepEqual(
      listJson.skills.map((s: { name: string }) => s.name),
      ["bb-browser", "bb-browser-openclaw"],
    );

    // Run through the `skill` alias
    const installRes = spawnSync(
      process.execPath,
      [cliEntry, "skill", "install", "--json"],
      {
        cwd: workDir,
        env,
        encoding: "utf8",
        timeout: 30000,
      },
    );
    assert.equal(installRes.status, 0, `skill install --json failed:\n${installRes.stderr}`);
    const installJson = JSON.parse(installRes.stdout);
    assert.equal(installJson.installed[0].status, "installed");
    assert.ok(existsSync(path.join(workDir, ".agents", "skills", "bb-browser", "SKILL.md")));

    // Confirm no daemon state file was created
    assert.ok(!existsSync(path.join(workDir, "bb-home", "daemon.json")));
  });
});
