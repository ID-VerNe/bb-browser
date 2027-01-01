/**
 * #287: offline bundled `skills` command.
 *
 * Covers discovery/frontmatter, `get` verbatim output + path-traversal
 * rejection (Unix and Windows spellings), and `install` target resolution,
 * conflict preflight, idempotency, --force, --global, --dir and JSON output.
 *
 * Real filesystem fixtures live under `os.tmpdir()`; the shipped skills tree
 * is exercised through the default root resolution.
 */

import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import {
  resolveSkillsRoot,
  parseFrontmatter,
  listSkills,
  getSkillFile,
  resolveReferencePath,
  installSkills,
  resolveInstallTargets,
  skillsCommand,
} from "../commands/skills.js";
import { CliUsageError } from "../cli-errors.js";

const SKILL_MD = (name: string, description: string) =>
  `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n\nbody of ${name}\n`;

async function makeSkill(root: string, name: string, description: string, refs: string[] = []) {
  const dir = path.join(root, name);
  await mkdir(path.join(dir, "references"), { recursive: true });
  await writeFile(path.join(dir, "SKILL.md"), SKILL_MD(name, description), "utf8");
  for (const ref of refs) {
    await writeFile(path.join(dir, "references", ref), `# ref ${ref}\n`, "utf8");
  }
  return dir;
}

async function makeFixture(): Promise<{ root: string; cleanup: () => Promise<void> }> {
  const root = await mkdtemp(path.join(os.tmpdir(), "bb-skills-test-"));
  await makeSkill(root, "alpha", "Alpha skill", ["one.md", "two.md"]);
  await makeSkill(root, "beta", "Beta skill");
  return {
    root,
    cleanup: async () => {
      await rm(root, { recursive: true, force: true });
    },
  };
}

function collectWrites(): { chunks: string[]; write: (c: string) => void; text: string } {
  const chunks: string[] = [];
  return {
    chunks,
    write: (c: string) => chunks.push(c),
    get text() {
      return chunks.join("");
    },
  };
}

describe("skills root resolution and frontmatter", () => {
  it("resolves an explicit skills root and walks up from a start directory", async () => {
    const { root, cleanup } = await makeFixture();
    try {
      const explicit = resolveSkillsRoot(undefined, root);
      assert.equal(explicit, path.resolve(root));

      // start at a nested dir; the marker skills/bb-browser/SKILL.md is
      // absent in the fixture, so walk-up must fail with a usage error.
      const nested = path.join(root, "alpha", "references");
      assert.throws(
        () => resolveSkillsRoot(nested),
        /找不到内置 skills 目录/,
      );
    } finally {
      await cleanup();
    }
  });

  it("parses name/description including quoted values", () => {
    assert.deepEqual(
      parseFrontmatter("---\nname: foo\ndescription: bar baz\n---\n# x"),
      { name: "foo", description: "bar baz" },
    );
    assert.deepEqual(
      parseFrontmatter('---\nname: "quoted"\ndescription: \'single\'\n---\n'),
      { name: "quoted", description: "single" },
    );
    assert.deepEqual(parseFrontmatter("# no frontmatter"), {});
  });

  it("lists skills with reference counts and sorted names", async () => {
    const { root, cleanup } = await makeFixture();
    try {
      const skills = await listSkills(root);
      assert.deepEqual(
        skills.map((s) => s.name),
        ["alpha", "beta"],
      );
      assert.equal(skills[0].description, "Alpha skill");
      assert.equal(skills[0].references, 2);
      assert.deepEqual(skills[0].referenceFiles, ["one.md", "two.md"]);
      assert.equal(skills[1].references, 0);
    } finally {
      await cleanup();
    }
  });

  it("reads the shipped bundled skills from the repo tree", async () => {
    // Default resolution walks up from this test file to <repo>/skills.
    const root = resolveSkillsRoot();
    assert.ok(existsSync(path.join(root, "bb-browser", "SKILL.md")));
    const skills = await listSkills(root);
    const names = skills.map((s) => s.name);
    assert.ok(names.includes("bb-browser"));
    assert.ok(names.includes("bb-browser-openclaw"));
    const bb = skills.find((s) => s.name === "bb-browser")!;
    assert.equal(bb.references, 4);
  });

  it("declares $TURBO_ROOT$/skills/** in turbo.json inputs for CLI test tasks", async () => {
    const repoRoot = path.resolve(import.meta.dirname, "../../../..");
    const turboConfig = JSON.parse(
      await readFile(path.join(repoRoot, "turbo.json"), "utf8"),
    ) as {
      tasks: Record<string, { inputs?: string[] }>;
    };
    assert.ok(
      turboConfig.tasks["@bb-browser/cli#test"]?.inputs?.includes("$TURBO_ROOT$/skills/**"),
      "@bb-browser/cli#test must include $TURBO_ROOT$/skills/** in turbo.json inputs",
    );
    assert.ok(
      turboConfig.tasks["@bb-browser/cli#test:unit"]?.inputs?.includes("$TURBO_ROOT$/skills/**"),
      "@bb-browser/cli#test:unit must include $TURBO_ROOT$/skills/** in turbo.json inputs",
    );
  });
});

describe("skills get", () => {
  it("prints SKILL.md verbatim and a reference file", async () => {
    const { root, cleanup } = await makeFixture();
    try {
      const skill = await getSkillFile(root, "alpha");
      assert.equal(skill.ref, null);
      assert.match(skill.content, /# alpha/);

      const ref = await getSkillFile(root, "alpha", "one.md");
      assert.equal(ref.ref, "one.md");
      assert.match(ref.content, /# ref one\.md/);
    } finally {
      await cleanup();
    }
  });

  it("rejects unknown skills and missing references", async () => {
    const { root, cleanup } = await makeFixture();
    try {
      await assert.rejects(
        getSkillFile(root, "nope"),
        (e: unknown) => e instanceof CliUsageError && /未知 skill/.test(e.message),
      );
      await assert.rejects(
        getSkillFile(root, "alpha", "missing.md"),
        /不存在参考文件/,
      );
    } finally {
      await cleanup();
    }
  });

  it("rejects path traversal in --ref (Unix and Windows spellings)", () => {
    const skillDir = "/repo/skills/alpha";
    const bad = [
      "../SKILL.md",
      "../../etc/passwd",
      "/etc/passwd",
      "C:\\Windows\\system32\\drivers\\etc\\hosts",
      "..\\..\\SKILL.md",
      "foo/../../bar.md",
      "foo\\..\\..\\bar.md",
    ];
    for (const ref of bad) {
      assert.throws(
        () => resolveReferencePath(skillDir, ref, path.posix),
        /非法 --ref|超出 skill 目录/,
        `posix should reject ${ref}`,
      );
    }
    // Windows path semantics must also be blocked on a POSIX host.
    for (const ref of ["..\\..\\SKILL.md", "C:\\Windows\\x", "/etc/passwd"]) {
      assert.throws(
        () => resolveReferencePath("C:\\repo\\skills\\alpha", ref, path.win32),
        /非法 --ref|超出 skill 目录/,
        `win32 should reject ${ref}`,
      );
    }
  });

  it("allows a normal references file name", () => {
    const target = resolveReferencePath("/repo/skills/alpha", "site-system.md", path.posix);
    assert.equal(target, "/repo/skills/alpha/references/site-system.md");
  });

  it("emits structured JSON for get", async () => {
    const { root, cleanup } = await makeFixture();
    try {
      const out = collectWrites();
      await skillsCommand(["get", "alpha", "--ref", "one.md"], {
        skillsRoot: root,
        ref: "one.md",
        json: true,
        write: out.write,
      });
      const payload = JSON.parse(out.text) as { skill: string; ref: string; content: string };
      assert.equal(payload.skill, "alpha");
      assert.equal(payload.ref, "one.md");
      assert.match(payload.content, /# ref one\.md/);
    } finally {
      await cleanup();
    }
  });
});

describe("skills install", () => {
  let work: string;
  let skillsRoot: string;
  let cleanupSkills: () => Promise<void>;

  before(async () => {
    const fixture = await makeFixture();
    skillsRoot = fixture.root;
    cleanupSkills = fixture.cleanup;
    work = await mkdtemp(path.join(os.tmpdir(), "bb-skills-install-"));
  });

  after(async () => {
    await cleanupSkills();
    await rm(work, { recursive: true, force: true });
  });

  function cwdFor(suffix: string): string {
    return path.join(work, suffix);
  }

  it("installs into the project .agents/skills by default, preserving references", async () => {
    const cwd = cwdFor("agents-default");
    const out = collectWrites();
    await skillsCommand(["install", "alpha"], {
      skillsRoot,
      cwd,
      write: out.write,
    });

    const dest = path.join(cwd, ".agents", "skills", "alpha");
    assert.ok(existsSync(path.join(dest, "SKILL.md")));
    assert.ok(existsSync(path.join(dest, "references", "one.md")));
    assert.match(out.text, /已安装 alpha/);
  });

  it("supports --target claude and all", async () => {
    const cwd = cwdFor("targets");
    const claude = await installSkills(skillsRoot, ["beta"], {
      cwd,
      target: "claude",
    });
    assert.equal(claude.results[0].target, "claude");
    assert.ok(existsSync(path.join(cwd, ".claude", "skills", "beta", "SKILL.md")));

    const all = await installSkills(skillsRoot, ["alpha"], { cwd, target: "all" });
    assert.equal(all.results.length, 2);
    assert.ok(existsSync(path.join(cwd, ".agents", "skills", "alpha", "SKILL.md")));
    assert.ok(existsSync(path.join(cwd, ".claude", "skills", "alpha", "SKILL.md")));
  });

  it("supports --global into the injected home directory", async () => {
    const home = cwdFor("home");
    const summary = await installSkills(skillsRoot, ["beta"], {
      cwd: cwdFor("global-cwd"),
      home,
      global: true,
    });
    assert.equal(summary.results[0].target, "agents");
    assert.ok(
      existsSync(path.join(home, ".agents", "skills", "beta", "SKILL.md")),
    );
  });

  it("supports --dir as a custom skills parent", async () => {
    const cwd = cwdFor("dir");
    const summary = await installSkills(skillsRoot, ["alpha"], {
      cwd,
      dir: "vendor/skills",
    });
    assert.equal(summary.results[0].target, "dir");
    assert.ok(
      existsSync(path.join(cwd, "vendor", "skills", "alpha", "SKILL.md")),
    );
  });

  it("reports unchanged for identical reinstalls and does not rewrite", async () => {
    const cwd = cwdFor("idempotent");
    const first = await installSkills(skillsRoot, ["alpha"], { cwd });
    assert.equal(first.results[0].status, "installed");

    const dest = path.join(cwd, ".agents", "skills", "alpha", "SKILL.md");
    const before = await readFile(dest, "utf8");

    const second = await installSkills(skillsRoot, ["alpha"], { cwd });
    assert.equal(second.results[0].status, "unchanged");
    assert.equal(second.installed, 0);
    assert.equal(second.unchanged, 1);
    const after = await readFile(dest, "utf8");
    assert.equal(before, after);
  });

  it("aborts before any write when a target differs without --force", async () => {
    const cwd = cwdFor("conflict");
    // Install alpha only, then locally modify it.
    await installSkills(skillsRoot, ["alpha"], { cwd });
    const alphaFile = path.join(cwd, ".agents", "skills", "alpha", "SKILL.md");
    await writeFile(alphaFile, "locally modified\n", "utf8");

    await assert.rejects(
      installSkills(skillsRoot, ["alpha", "beta"], { cwd }),
      (e: unknown) => e instanceof CliUsageError && /--force/.test(e.message),
    );

    // Global preflight runs before any copy: beta (not previously installed)
    // must not appear, and the modified alpha must not be overwritten.
    assert.ok(
      !existsSync(path.join(cwd, ".agents", "skills", "beta")),
      "conflict abort must not leave partial installs",
    );
    assert.equal(await readFile(alphaFile, "utf8"), "locally modified\n");
  });

  it("replaces a modified target with --force", async () => {
    const cwd = cwdFor("force");
    await installSkills(skillsRoot, ["alpha"], { cwd });
    const alphaFile = path.join(cwd, ".agents", "skills", "alpha", "SKILL.md");
    await writeFile(alphaFile, "locally modified\n", "utf8");

    const summary = await installSkills(skillsRoot, ["alpha"], { cwd, force: true });
    assert.equal(summary.results[0].status, "replaced");
    assert.match(await readFile(alphaFile, "utf8"), /body of alpha/);
  });

  it("treats a regular-file destination as a conflict without --force", async () => {
    const cwd = cwdFor("file-target-no-force");
    const dest = path.join(cwd, ".agents", "skills", "alpha");
    await mkdir(path.dirname(dest), { recursive: true });
    await writeFile(dest, "I am a plain file, not a skill directory\n", "utf8");

    // Preflight must classify the file as a conflict and surface the
    // --force hint instead of crashing on ENOTDIR from readdir.
    await assert.rejects(
      installSkills(skillsRoot, ["alpha"], { cwd }),
      (e: unknown) =>
        e instanceof CliUsageError &&
        /--force/.test(e.message) &&
        /不是目录/.test(e.message),
    );

    // The file is left untouched and no skill tree is created underneath it.
    assert.equal(
      await readFile(dest, "utf8"),
      "I am a plain file, not a skill directory\n",
    );
    assert.ok(!existsSync(path.join(dest, "SKILL.md")));
  });

  it("removes a regular-file destination and copies the skill with --force", async () => {
    const cwd = cwdFor("file-target-force");
    const dest = path.join(cwd, ".agents", "skills", "alpha");
    await mkdir(path.dirname(dest), { recursive: true });
    await writeFile(dest, "I am a plain file\n", "utf8");

    const summary = await installSkills(skillsRoot, ["alpha"], { cwd, force: true });
    assert.equal(summary.results[0].status, "replaced");
    assert.equal(summary.replaced, 1);

    const skillFile = path.join(dest, "SKILL.md");
    assert.ok(existsSync(skillFile), "the file destination is replaced by a directory");
    assert.match(await readFile(skillFile, "utf8"), /body of alpha/);
    assert.ok(existsSync(path.join(dest, "references", "one.md")));
  });

  it("installs all skills when name is omitted or 'all'", async () => {
    const cwd = cwdFor("all-arg");
    const out = collectWrites();
    await skillsCommand(["install", "all"], {
      skillsRoot,
      cwd,
      json: true,
      write: out.write,
    });
    assert.ok(out.text.includes('"status":"installed"'));
    assert.ok(existsSync(path.join(cwd, ".agents", "skills", "alpha", "SKILL.md")));
    assert.ok(existsSync(path.join(cwd, ".agents", "skills", "beta", "SKILL.md")));
  });

  it("rejects invalid target and incompatible flag combinations", () => {
    assert.throws(
      () => resolveInstallTargets({ cwd: work, target: "bogus" }),
      /非法 --target/,
    );
    assert.throws(
      () => resolveInstallTargets({ cwd: work, dir: "x", global: true }),
      /--dir 不能与 --global/,
    );
    assert.throws(
      () => resolveInstallTargets({ cwd: work, dir: "x", target: "claude" }),
      /--dir 不能与 --target/,
    );
  });

  it("emits install JSON with statuses", async () => {
    const cwd = cwdFor("json");
    const out = collectWrites();
    await skillsCommand(["install", "beta"], {
      skillsRoot,
      cwd,
      json: true,
      write: out.write,
    });
    const payload = JSON.parse(out.text) as {
      version: string;
      skills: string[];
      results: Array<{ skill: string; status: string; dest: string }>;
      installed: number;
    };
    assert.equal(payload.skills[0], "beta");
    assert.equal(payload.results[0].status, "installed");
    assert.equal(payload.installed, 1);
    assert.ok(payload.results[0].dest.endsWith(path.join("beta")));
  });
});

describe("skills command dispatch", () => {
  it("list emits JSON and text", async () => {
    const { root, cleanup } = await makeFixture();
    try {
      const jsonOut = collectWrites();
      await skillsCommand(["list"], { skillsRoot: root, json: true, write: jsonOut.write });
      const payload = JSON.parse(jsonOut.text) as { skills: Array<{ name: string }> };
      assert.deepEqual(payload.skills.map((s) => s.name), ["alpha", "beta"]);

      const textOut = collectWrites();
      await skillsCommand([], { skillsRoot: root, write: textOut.write });
      assert.match(textOut.text, /内置 skills/);
      assert.match(textOut.text, /Alpha skill/);
    } finally {
      await cleanup();
    }
  });

  it("rejects unknown subcommands and missing get name", async () => {
    const { root, cleanup } = await makeFixture();
    try {
      await assert.rejects(
        skillsCommand(["frobnicate"], { skillsRoot: root }),
        /未知 skills 子命令/,
      );
      await assert.rejects(
        skillsCommand(["get"], { skillsRoot: root }),
        /缺少 skill 名称/,
      );
    } finally {
      await cleanup();
    }
  });

  it("runs through the built CLI without a daemon (packed artifact)", (t) => {
    const candidates = [
      path.resolve(import.meta.dirname, "../../../../dist/cli.js"),
      path.resolve(import.meta.dirname, "../../dist/index.js"),
    ];
    const entry = candidates.find((p) => existsSync(p));
    if (!entry) {
      t.skip("build the CLI (pnpm build) to run the packed entry check");
      return;
    }
    const result = spawnSync(process.execPath, [entry, "skills", "list", "--json"], {
      encoding: "utf8",
      timeout: 30000,
      cwd: process.cwd(),
    });
    assert.equal(result.status, 0, `skills list failed:\n${result.stderr}`);
    const payload = JSON.parse(result.stdout) as { skills: Array<{ name: string }> };
    assert.ok(payload.skills.some((s) => s.name === "bb-browser"));

    const get = spawnSync(
      process.execPath,
      [entry, "skills", "get", "bb-browser", "--ref", "site-system.md"],
      { encoding: "utf8", timeout: 30000 },
    );
    assert.equal(get.status, 0, `skills get failed:\n${get.stderr}`);
    assert.ok(get.stdout.length > 100);
  });
});
