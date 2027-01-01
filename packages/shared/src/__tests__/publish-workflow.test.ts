/**
 * Regression tests for `.github/workflows/publish.yml` security gating,
 * per-job concurrency/timeouts, commit ancestry verification, and monotonic
 * `promote-latest` dist-tag guard (#306).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../../../..");
const PUBLISH_YML_PATH = path.join(REPO_ROOT, ".github/workflows/publish.yml");
const PUBLISH_YML = readFileSync(PUBLISH_YML_PATH, "utf8");

/**
 * Extract a top-level job block (from `  <jobName>:` to the next 2-space key or EOF).
 */
function extractJobBlock(yaml: string, jobName: string): string {
  const lines = yaml.split(/\r?\n/);
  const startIdx = lines.findIndex((line) => line === `  ${jobName}:`);
  assert.notEqual(startIdx, -1, `Expected job "${jobName}" in publish.yml`);
  let endIdx = lines.length;
  for (let i = startIdx + 1; i < lines.length; i++) {
    if (/^ {2}[a-z0-9_-]+:\s*$/.test(lines[i])) {
      endIdx = i;
      break;
    }
  }
  return lines.slice(startIdx, endIdx).join("\n");
}

/**
 * Extract the `run: |` bash script body for a named step inside a job block.
 */
function extractStepRunScript(jobBlock: string, stepName: string): string {
  const lines = jobBlock.split(/\r?\n/);
  const stepIdx = lines.findIndex((line) => line.trim() === `- name: ${stepName}`);
  assert.notEqual(stepIdx, -1, `Expected step "${stepName}"`);
  let runIdx = -1;
  for (let i = stepIdx + 1; i < lines.length; i++) {
    if (/^\s+- name:\s/.test(lines[i])) break;
    if (/^\s+run:\s*\|/.test(lines[i])) {
      runIdx = i;
      break;
    }
  }
  assert.notEqual(runIdx, -1, `Expected multiline run script for step "${stepName}"`);
  const runIndent = lines[runIdx].match(/^(\s*)/)?.[1].length ?? 0;
  const scriptLines: string[] = [];
  let contentIndent: number | null = null;
  for (let i = runIdx + 1; i < lines.length; i++) {
    const line = lines[i];
    if (line.trim() === "") {
      scriptLines.push("");
      continue;
    }
    const indent = line.match(/^(\s*)/)?.[1].length ?? 0;
    if (indent <= runIndent) break;
    if (contentIndent === null) contentIndent = indent;
    scriptLines.push(line.slice(contentIndent));
  }
  return scriptLines.join("\n");
}

describe("publish.yml workflow_run gating and ancestry verification", () => {
  it("gates release workflow_run to base repository main pushes while preserving workflow_dispatch", () => {
    const job = extractJobBlock(PUBLISH_YML, "release");
    assert.match(job, /github\.event_name == 'workflow_dispatch'/);
    assert.match(job, /github\.event\.workflow_run\.conclusion == 'success'/);
    assert.match(job, /github\.event\.workflow_run\.event == 'push'/);
    assert.match(job, /github\.event\.workflow_run\.head_branch == 'main'/);
    assert.match(
      job,
      /github\.event\.workflow_run\.head_repository\.full_name == github\.repository/,
    );
  });

  it("verifies commit ancestry immediately after actions/checkout@v7 for workflow_run", () => {
    const job = extractJobBlock(PUBLISH_YML, "release");
    const checkoutIdx = job.indexOf("uses: actions/checkout@v7");
    const verifyIdx = job.indexOf("- name: Verify commit is on base repository main");
    const prepareIdx = job.indexOf("- name: Prepare release mode");
    const pnpmIdx = job.indexOf("pnpm install");

    assert.ok(checkoutIdx !== -1, "actions/checkout@v7 must be present");
    assert.ok(verifyIdx > checkoutIdx, "ancestry verification must follow checkout");
    assert.ok(verifyIdx < prepareIdx, "ancestry verification must precede Prepare release mode");
    assert.ok(verifyIdx < pnpmIdx, "ancestry verification must precede pnpm install");

    const verifySection = job.slice(verifyIdx, prepareIdx);
    assert.match(verifySection, /if:\s*\$\{\{\s*github\.event_name == 'workflow_run'\s*\}\}/);
    assert.match(verifySection, /git fetch\b.*refs\/heads\/main:refs\/remotes\/origin\/main/);
    assert.match(verifySection, /git merge-base --is-ancestor HEAD refs\/remotes\/origin\/main/);
  });

  it("accepts origin/main tip and ancestors and rejects diverged commits", () => {
    const job = extractJobBlock(PUBLISH_YML, "release");
    const verifyScript = extractStepRunScript(job, "Verify commit is on base repository main");

    const workDir = mkdtempSync(path.join(tmpdir(), "bb-publish-ancestry-"));
    try {
      const originDir = path.join(workDir, "origin.git");
      const cloneDir = path.join(workDir, "clone");
      const gitEnv = {
        ...process.env,
        GIT_AUTHOR_NAME: "Test",
        GIT_AUTHOR_EMAIL: "test@example.com",
        GIT_COMMITTER_NAME: "Test",
        GIT_COMMITTER_EMAIL: "test@example.com",
      };

      const runGit = (args: string[], cwd?: string) =>
        execFileSync("git", args, { cwd, env: gitEnv, stdio: "pipe", encoding: "utf8" });

      runGit(["init", "--bare", "--initial-branch=main", originDir]);
      runGit(["clone", originDir, cloneDir]);

      writeFileSync(path.join(cloneDir, "file.txt"), "first\n");
      runGit(["add", "file.txt"], cloneDir);
      runGit(["commit", "-m", "first"], cloneDir);
      const firstSha = runGit(["rev-parse", "HEAD"], cloneDir).trim();

      writeFileSync(path.join(cloneDir, "file.txt"), "second\n");
      runGit(["add", "file.txt"], cloneDir);
      runGit(["commit", "-m", "second"], cloneDir);
      const secondSha = runGit(["rev-parse", "HEAD"], cloneDir).trim();

      runGit(["push", "origin", "main"], cloneDir);

      // Create a diverged (fork-like) commit not on origin/main
      runGit(["checkout", "-b", "fork-main", firstSha], cloneDir);
      writeFileSync(path.join(cloneDir, "fork.txt"), "untrusted\n");
      runGit(["add", "fork.txt"], cloneDir);
      runGit(["commit", "-m", "fork commit"], cloneDir);
      const forkSha = runGit(["rev-parse", "HEAD"], cloneDir).trim();

      const runVerify = (sha: string) => {
        runGit(["checkout", "--detach", sha], cloneDir);
        return spawnSync("bash", ["-c", verifyScript], {
          cwd: cloneDir,
          env: gitEnv,
          encoding: "utf8",
        });
      };

      assert.equal(runVerify(secondSha).status, 0, "main tip should pass ancestry check");
      assert.equal(runVerify(firstSha).status, 0, "older main ancestor should pass ancestry check");
      const forkRes = runVerify(forkSha);
      assert.notEqual(forkRes.status, 0, "diverged commit must fail ancestry check");
      assert.match(forkRes.stdout + forkRes.stderr, /is not an ancestor of refs\/remotes\/origin\/main/);
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  });
});

describe("publish.yml consolidated release concurrency, timeouts, and preserved guardrails", () => {
  it("removes top-level concurrency and defines only release and promote-latest with distinct concurrency groups", () => {
    assert.doesNotMatch(PUBLISH_YML, /^concurrency:/m, "top-level concurrency must be removed");
    assert.doesNotMatch(PUBLISH_YML, /^ {2}prepare-and-build:\s*$/m);
    assert.doesNotMatch(PUBLISH_YML, /^ {2}publish-npm:\s*$/m);
    assert.doesNotMatch(PUBLISH_YML, /^ {2}github-release:\s*$/m);

    const expected: Record<
      string,
      { group: string; cancelInProgress: boolean; timeoutMinutes: number }
    > = {
      release: {
        group: "publish-release",
        cancelInProgress: false,
        timeoutMinutes: 25,
      },
      "promote-latest": {
        group: "publish-promote-latest",
        cancelInProgress: true,
        timeoutMinutes: 55,
      },
    };

    const seenGroups = new Set<string>();
    for (const [jobName, cfg] of Object.entries(expected)) {
      const job = extractJobBlock(PUBLISH_YML, jobName);
      assert.match(
        job,
        new RegExp(
          `^    concurrency:\\n      group: ${cfg.group}\\n      cancel-in-progress: ${cfg.cancelInProgress}$`,
          "m",
        ),
        `${jobName} concurrency mismatch`,
      );
      assert.match(
        job,
        new RegExp(`^    timeout-minutes: ${cfg.timeoutMinutes}$`, "m"),
        `${jobName} timeout-minutes mismatch`,
      );
      seenGroups.add(cfg.group);
    }
    assert.equal(seenGroups.size, 2, "release and promote-latest must use distinct concurrency groups");
  });

  it("serializes critical release steps in order with Node 22 build -> Node 24 OIDC publish and no tarball artifact transfer", () => {
    const release = extractJobBlock(PUBLISH_YML, "release");
    const orderedSteps = [
      "- name: Check out repository",
      "- name: Verify commit is on base repository main",
      "- name: Prepare release mode",
      "- name: Decide whether to publish",
      "- name: Resolve version",
      "- name: Set up Node.js",
      "- name: Install dependencies",
      "- name: Build",
      "- name: Package tarball",
      "- name: Attest build provenance",
      "- name: Set up Node.js for npm publish",
      "- name: Publish to npm",
      "- name: Tag the commit",
      "- name: Create or repair GitHub Release",
    ];

    let prevIdx = -1;
    for (const step of orderedSteps) {
      const idx = release.indexOf(step);
      assert.ok(idx !== -1, `Expected step "${step}" in release job`);
      assert.ok(idx > prevIdx, `Expected "${step}" to appear after previous step`);
      prevIdx = idx;
    }

    assert.doesNotMatch(release, /actions\/upload-artifact/);
    assert.doesNotMatch(release, /actions\/download-artifact/);

    const node24Start = release.indexOf("- name: Set up Node.js for npm publish");
    const publishStart = release.indexOf("- name: Publish to npm");
    const node24Section = release.slice(node24Start, publishStart);
    assert.match(node24Section, /uses: actions\/setup-node@v7/);
    assert.match(node24Section, /node-version:\s*"?24"?/);
    assert.doesNotMatch(node24Section, /^\s*registry-url:/m);
  });

  it("preserves permissions, provenance attestation, dry_run, repair_tag, and documents single-job permissions tradeoff", () => {
    const release = extractJobBlock(PUBLISH_YML, "release");
    const promoteLatest = extractJobBlock(PUBLISH_YML, "promote-latest");

    assert.match(PUBLISH_YML, /Security tradeoff:.*contents: write.*id-token: write.*attestations: write/s);
    assert.match(PUBLISH_YML, /draft GitHub Release creation/i);
    assert.match(PUBLISH_YML, /promote-latest.*id-token: write.*contents: write/s);

    assert.match(release, /contents: write/);
    assert.match(release, /id-token: write/);
    assert.match(release, /attestations: write/);
    assert.match(release, /actions\/attest-build-provenance@v4/);
    assert.match(release, /INPUT_REPAIR_TAG/);
    assert.match(release, /inputs\.dry_run != true/);
    assert.match(release, /steps\.prepare\.outputs\.mode == 'normal'/);
    assert.match(release, /steps\.prepare\.outputs\.mode == 'repair'/);
    assert.match(release, /npm publish "\$TARBALL" --provenance --access public --tag latest/);

    assert.match(promoteLatest, /^ {4}needs: release$/m);
    assert.match(promoteLatest, /needs\.release\.outputs\.published == 'true'/);
    assert.match(promoteLatest, /contents: write/);
    assert.match(promoteLatest, /id-token: write/);
  });
});

describe("Decide whether to publish path filtering", () => {
  const releaseJob = extractJobBlock(PUBLISH_YML, "release");
  const decideScript = extractStepRunScript(releaseJob, "Decide whether to publish");

  function runDecideForFiles(files: Record<string, string>): { skip: string; stdout: string } {
    const workDir = mkdtempSync(path.join(tmpdir(), "bb-publish-paths-"));
    try {
      const repoDir = path.join(workDir, "repo");
      const outputFile = path.join(workDir, "github-output.txt");
      writeFileSync(outputFile, "", "utf8");
      const gitEnv = {
        ...process.env,
        GIT_AUTHOR_NAME: "Test",
        GIT_AUTHOR_EMAIL: "test@example.com",
        GIT_COMMITTER_NAME: "Test",
        GIT_COMMITTER_EMAIL: "test@example.com",
        EVENT_NAME: "workflow_run",
        GITHUB_OUTPUT: outputFile,
      };

      const runGit = (args: string[], cwd?: string) =>
        execFileSync("git", args, { cwd, env: gitEnv, stdio: "pipe", encoding: "utf8" });

      runGit(["init", "--initial-branch=main", repoDir]);
      writeFileSync(path.join(repoDir, "README.md"), "base\n");
      runGit(["add", "README.md"], repoDir);
      runGit(["commit", "-m", "initial"], repoDir);
      runGit(["tag", "v2026.1226.162232"], repoDir);

      for (const [relPath, content] of Object.entries(files)) {
        const absPath = path.join(repoDir, relPath);
        execFileSync("mkdir", ["-p", path.dirname(absPath)]);
        writeFileSync(absPath, content, "utf8");
      }
      runGit(["add", "."], repoDir);
      runGit(["commit", "-m", "change"], repoDir);

      const res = spawnSync("bash", ["-c", decideScript], {
        cwd: repoDir,
        env: gitEnv,
        encoding: "utf8",
      });
      assert.equal(res.status, 0, `expected exit 0, stderr: ${res.stderr}`);
      const output = readFileSync(outputFile, "utf8");
      const match = output.match(/^skip=(true|false)$/m);
      assert.ok(match, `expected skip output in: ${output}`);
      return { skip: match[1], stdout: res.stdout };
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  }

  it("sets skip=true for non-shipped docs, workflows, and packages test/markdown changes", () => {
    assert.equal(
      runDecideForFiles({ "README.md": "# docs\n", ".github/workflows/ci.yml": "name: CI\n" }).skip,
      "true",
    );
    assert.equal(
      runDecideForFiles({ "packages/daemon/src/__tests__/harness-scenarios.md": "# scenarios\n" })
        .skip,
      "true",
    );
    assert.equal(
      runDecideForFiles({
        "packages/shared/src/__tests__/publish-workflow.test.ts": "// test\n",
        "packages/cli/src/foo.test.ts": "// test\n",
        "packages/cli/src/bar.spec.mjs": "// spec\n",
        "packages/cli/README.md": "# readme\n",
      }).skip,
      "true",
    );
  });

  it("sets skip=false for shipped package sources, skills, web assets, and root build files", () => {
    for (const relPath of [
      "packages/cli/src/index.ts",
      "packages/shared/buildDomTree.js",
      "skills/bb-browser/SKILL.md",
      "skills/bb-browser/references/site-system.md",
      "web/view.html",
      "package.json",
    ]) {
      assert.equal(
        runDecideForFiles({ [relPath]: "updated\n" }).skip,
        "false",
        `expected skip=false for ${relPath}`,
      );
    }
  });

  it("sets skip=false for every shipped directory entry in root package.json files (except dist)", () => {
    const pkg = JSON.parse(readFileSync(path.join(REPO_ROOT, "package.json"), "utf8")) as {
      files: string[];
    };
    const shippedDirs = pkg.files.filter((entry) => {
      if (entry === "dist") return false;
      const abs = path.join(REPO_ROOT, entry);
      return existsSync(abs) && statSync(abs).isDirectory();
    });
    assert.ok(shippedDirs.includes("skills"), "expected skills in root package.json files");
    assert.ok(shippedDirs.includes("web"), "expected web in root package.json files");

    for (const dir of shippedDirs) {
      const samplePath = `${dir}/nested/file.md`;
      assert.equal(
        runDecideForFiles({ [samplePath]: "updated\n" }).skip,
        "false",
        `expected skip=false for shipped directory entry ${dir} (${samplePath})`,
      );
    }
  });
});

describe("Create or repair GitHub Release draft and npm visibility guard", () => {
  const releaseJob = extractJobBlock(PUBLISH_YML, "release");
  const releaseScript = extractStepRunScript(releaseJob, "Create or repair GitHub Release");

  function runReleaseScript(options: {
    mode: "normal" | "repair";
    npmVisible?: boolean;
    existingRelease?: { isDraft: boolean; assets: string[] } | null;
  }) {
    const workDir = mkdtempSync(path.join(tmpdir(), "bb-release-gh-"));
    try {
      const binDir = path.join(workDir, "bin");
      const runnerTemp = path.join(workDir, "temp");
      const npmLog = path.join(workDir, "npm.log");
      const ghLog = path.join(workDir, "gh.log");
      execFileSync("mkdir", ["-p", binDir, runnerTemp]);

      const version = "2026.1230.133406";
      const tag = `v${version}`;
      const tarballName = `id-verne-bb-browser-${version}.tgz`;
      const assetPath = path.join(runnerTemp, tarballName);
      const checksumPath = path.join(runnerTemp, `${tarballName}.sha256`);
      writeFileSync(assetPath, "tarball-bytes", "utf8");
      writeFileSync(checksumPath, "deadbeef  tarball\n", "utf8");

      const npmVisible = options.npmVisible ?? true;
      writeFileSync(
        path.join(binDir, "npm"),
        `#!/usr/bin/env bash
set -euo pipefail
echo "$*" >> "${npmLog}"
if [ "$1" = "view" ]; then
  ${npmVisible ? `echo "${version}"` : "exit 1"}
  exit 0
fi
echo "unexpected npm call: $*" >&2
exit 1
`,
        "utf8",
      );
      chmodSync(path.join(binDir, "npm"), 0o755);

      const existing = options.existingRelease ?? null;
      const assetsOutput = existing ? existing.assets.join("\n") : "";
      const isDraftOutput = existing ? String(existing.isDraft) : "false";
      writeFileSync(
        path.join(binDir, "gh"),
        `#!/usr/bin/env bash
set -euo pipefail
echo "$*" >> "${ghLog}"
if [ "$1" = "release" ] && [ "$2" = "view" ]; then
  ${existing ? "" : "exit 1"}
  if [[ "$*" == *"--json assets"* ]]; then
    printf '%s\\n' "${assetsOutput}"
    exit 0
  fi
  if [[ "$*" == *"--json isDraft"* ]]; then
    echo "${isDraftOutput}"
    exit 0
  fi
  exit 0
fi
exit 0
`,
        "utf8",
      );
      chmodSync(path.join(binDir, "gh"), 0o755);

      const res = spawnSync("bash", ["-c", releaseScript], {
        cwd: workDir,
        env: {
          ...process.env,
          PATH: `${binDir}:${process.env.PATH ?? ""}`,
          RUNNER_TEMP: runnerTemp,
          GITHUB_REPOSITORY: "ID-VerNe/bb-browser",
          GH_TOKEN: "test-token",
          RELEASE_MODE: options.mode,
          VERSION: version,
          TAG: tag,
          COMMIT: "abcdef1234567890",
          TARBALL_NAME: tarballName,
          ASSET: assetPath,
          CHECKSUM: checksumPath,
        },
        encoding: "utf8",
      });

      const npmCalls = existsSync(npmLog)
        ? readFileSync(npmLog, "utf8").trim().split(/\r?\n/).filter(Boolean)
        : [];
      const ghCalls = existsSync(ghLog)
        ? readFileSync(ghLog, "utf8").trim().split(/\r?\n/).filter(Boolean)
        : [];
      return { res, npmCalls, ghCalls, tarballName };
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  }

  it("creates a draft GitHub Release with tarball and checksum in normal mode", () => {
    const { res, ghCalls, tarballName } = runReleaseScript({ mode: "normal" });
    assert.equal(res.status, 0, `expected exit 0, stderr: ${res.stderr}`);
    const createCall = ghCalls.find((c) => c.startsWith("release create "));
    assert.ok(createCall, `expected gh release create call, got: ${JSON.stringify(ghCalls)}`);
    assert.match(createCall, /--draft\b/);
    assert.ok(createCall.includes(tarballName), "tarball must be attached");
    assert.ok(createCall.includes(`${tarballName}.sha256`), "checksum must be attached");
  });

  it("fails repair mode loudly without touching GitHub if version is absent on npm", () => {
    const { res, npmCalls, ghCalls } = runReleaseScript({
      mode: "repair",
      npmVisible: false,
    });
    assert.notEqual(res.status, 0, "repair mode must fail when npm view returns 404");
    assert.ok(
      npmCalls.includes("view @id-verne/bb-browser@2026.1230.133406 version"),
      `expected npm view check, got: ${JSON.stringify(npmCalls)}`,
    );
    assert.equal(ghCalls.length, 0, `expected no gh calls on npm miss, got: ${JSON.stringify(ghCalls)}`);
    assert.match(res.stdout + res.stderr, /not visible on npm/);
  });

  it("creates a non-draft GitHub Release in repair mode when npm view succeeds", () => {
    const { res, npmCalls, ghCalls } = runReleaseScript({
      mode: "repair",
      npmVisible: true,
    });
    assert.equal(res.status, 0, `expected exit 0, stderr: ${res.stderr}`);
    assert.ok(npmCalls.includes("view @id-verne/bb-browser@2026.1230.133406 version"));
    const createCall = ghCalls.find((c) => c.startsWith("release create "));
    assert.ok(createCall, `expected gh release create call, got: ${JSON.stringify(ghCalls)}`);
    assert.doesNotMatch(createCall, /--draft\b/);
  });

  it("publishes an existing draft release in repair mode once npm view succeeds", () => {
    const tarballName = "id-verne-bb-browser-2026.1230.133406.tgz";
    const { res, ghCalls } = runReleaseScript({
      mode: "repair",
      npmVisible: true,
      existingRelease: { isDraft: true, assets: [tarballName, `${tarballName}.sha256`] },
    });
    assert.equal(res.status, 0, `expected exit 0, stderr: ${res.stderr}`);
    assert.ok(
      ghCalls.includes("release edit v2026.1230.133406 --repo ID-VerNe/bb-browser --draft=false"),
      `expected gh release edit --draft=false, got: ${JSON.stringify(ghCalls)}`,
    );
  });
});

describe("promote-latest monotonic version guard", () => {
  const promoteJob = extractJobBlock(PUBLISH_YML, "promote-latest");
  const promoteScript = extractStepRunScript(promoteJob, "Point latest at the published version");

  function runPromoteScript(
    targetVersion: string,
    currentLatest: string | null,
    options?: { npmVisible?: boolean },
  ) {
    const workDir = mkdtempSync(path.join(tmpdir(), "bb-promote-latest-"));
    try {
      const binDir = path.join(workDir, "bin");
      const logFile = path.join(workDir, "npm-calls.log");
      const ghLogFile = path.join(workDir, "gh-calls.log");
      execFileSync("mkdir", ["-p", binDir]);

      const npmVisible = options?.npmVisible ?? true;

      // Mock npm binary: records all calls, returns target version (or exits 1) for
      // `npm view <spec> version`, and returns `currentLatest` (or exits 1 if null)
      // for `npm view <pkg> dist-tags.latest`.
      const mockNpmPath = path.join(binDir, "npm");
      const mockNpm = `#!/usr/bin/env bash
set -euo pipefail
echo "$*" >> "${logFile}"
case "$*" in
  "--version")
    echo "11.21.0"
    ;;
  "view @id-verne/bb-browser@"*" version")
    ${npmVisible ? `echo "${targetVersion}"` : "exit 1"}
    ;;
  "view @id-verne/bb-browser dist-tags.latest")
    ${currentLatest === null ? "exit 1" : `echo "${currentLatest}"`}
    ;;
  "dist-tag add "*)
    echo "+latest: ${targetVersion}"
    ;;
  "dist-tag ls "*)
    echo "latest: ${currentLatest ?? targetVersion}"
    ;;
  *)
    echo "unexpected npm call: $*" >&2
    exit 1
    ;;
esac
`;
      writeFileSync(mockNpmPath, mockNpm, "utf8");
      chmodSync(mockNpmPath, 0o755);

      const mockGhPath = path.join(binDir, "gh");
      writeFileSync(
        mockGhPath,
        `#!/usr/bin/env bash
set -euo pipefail
echo "$*" >> "${ghLogFile}"
`,
        "utf8",
      );
      chmodSync(mockGhPath, 0o755);

      // No-op sleep so the 135-attempt timeout path runs immediately in tests.
      const mockSleepPath = path.join(binDir, "sleep");
      writeFileSync(mockSleepPath, "#!/usr/bin/env bash\nexit 0\n", "utf8");
      chmodSync(mockSleepPath, 0o755);

      const res = spawnSync("bash", ["-c", promoteScript], {
        cwd: workDir,
        env: {
          ...process.env,
          PATH: `${binDir}:${process.env.PATH ?? ""}`,
          GITHUB_REPOSITORY: "ID-VerNe/bb-browser",
          GH_TOKEN: "test-token",
          VERSION: targetVersion,
        },
        encoding: "utf8",
      });

      const calls = existsSync(logFile)
        ? readFileSync(logFile, "utf8").trim().split(/\r?\n/).filter(Boolean)
        : [];
      const ghCalls = existsSync(ghLogFile)
        ? readFileSync(ghLogFile, "utf8").trim().split(/\r?\n/).filter(Boolean)
        : [];
      return { res, calls, ghCalls };
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  }

  const skipCases: Array<{ name: string; target: string; latest: string }> = [
    {
      name: "equal version",
      target: "2026.1225.141131",
      latest: "2026.1225.141131",
    },
    {
      name: "newer month-day boundary (2026.1001.100 > 2026.930.235959)",
      target: "2026.930.235959",
      latest: "2026.1001.100",
    },
    {
      name: "newer patch/time boundary (100000 > 95959)",
      target: "2026.1225.95959",
      latest: "2026.1225.100000",
    },
    {
      name: "newer year boundary with zero patch (2027.101.0 > 2026.1231.235959)",
      target: "2026.1231.235959",
      latest: "2027.101.0",
    },
  ];

  for (const tc of skipCases) {
    it(`skips npm dist-tag add and publishes draft with --latest=false when latest >= target (${tc.name})`, () => {
      const { res, calls, ghCalls } = runPromoteScript(tc.target, tc.latest);
      assert.equal(res.status, 0, `expected exit 0, stderr: ${res.stderr}`);
      assert.equal(
        calls.some((line) => line.startsWith("dist-tag add ")),
        false,
        `expected dist-tag add to be skipped, got calls: ${JSON.stringify(calls)}`,
      );
      assert.match(res.stdout, /skipping dist-tag add/);
      assert.ok(
        ghCalls.includes(
          `release edit v${tc.target} --repo ID-VerNe/bb-browser --draft=false --latest=false`,
        ),
        `expected gh release edit --draft=false --latest=false, got: ${JSON.stringify(ghCalls)}`,
      );
    });
  }

  const promoteCases: Array<{ name: string; target: string; latest: string | null }> = [
    {
      name: "older month-day boundary (2026.930.235959 < 2026.1001.100)",
      target: "2026.1001.100",
      latest: "2026.930.235959",
    },
    {
      name: "older by one second",
      target: "2026.1225.141131",
      latest: "2026.1225.141130",
    },
    {
      name: "older patch/time boundary (95959 < 100000)",
      target: "2026.1225.100000",
      latest: "2026.1225.95959",
    },
    {
      name: "older year boundary (2026.1231.235959 < 2027.101.0)",
      target: "2027.101.0",
      latest: "2026.1231.235959",
    },
    {
      name: "missing latest dist-tag",
      target: "2026.1225.141131",
      latest: null,
    },
  ];

  for (const tc of promoteCases) {
    it(`runs npm dist-tag add and publishes draft with --latest=true when latest < target (${tc.name})`, () => {
      const { res, calls, ghCalls } = runPromoteScript(tc.target, tc.latest);
      assert.equal(res.status, 0, `expected exit 0, stderr: ${res.stderr}`);
      assert.ok(
        calls.includes(`dist-tag add @id-verne/bb-browser@${tc.target} latest`),
        `expected dist-tag add call, got calls: ${JSON.stringify(calls)}`,
      );
      assert.ok(
        ghCalls.includes(
          `release edit v${tc.target} --repo ID-VerNe/bb-browser --draft=false --latest=true`,
        ),
        `expected gh release edit --draft=false --latest=true, got: ${JSON.stringify(ghCalls)}`,
      );
    });
  }

  it("never publishes the draft release and emits an actionable error when npm view times out", () => {
    const { res, ghCalls } = runPromoteScript("2026.1230.133406", null, { npmVisible: false });
    assert.notEqual(res.status, 0, "expected non-zero exit on npm visibility timeout");
    assert.equal(
      ghCalls.length,
      0,
      `gh release edit must not run on npm timeout, got: ${JSON.stringify(ghCalls)}`,
    );
    const output = res.stdout + res.stderr;
    assert.match(output, /Draft GitHub Release v2026\.1230\.133406 remained unpublished/);
    assert.match(output, /git push origin :refs\/tags\/v2026\.1230\.133406/);
    assert.match(output, /repair_tag=v2026\.1230\.133406/);
  });
});
