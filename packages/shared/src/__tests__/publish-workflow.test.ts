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
  mkdtempSync,
  readFileSync,
  rmSync,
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
  it("gates prepare-and-build workflow_run to base repository main pushes while preserving workflow_dispatch", () => {
    const job = extractJobBlock(PUBLISH_YML, "prepare-and-build");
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
    const job = extractJobBlock(PUBLISH_YML, "prepare-and-build");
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
    const job = extractJobBlock(PUBLISH_YML, "prepare-and-build");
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

describe("publish.yml per-job concurrency, timeouts, and preserved guardrails", () => {
  it("removes top-level concurrency and defines distinct per-job concurrency and timeouts", () => {
    assert.doesNotMatch(PUBLISH_YML, /^concurrency:/m, "top-level concurrency must be removed");

    const expected: Record<
      string,
      { group: string; cancelInProgress: boolean; timeoutMinutes: number }
    > = {
      "prepare-and-build": {
        group: "publish-prepare",
        cancelInProgress: false,
        timeoutMinutes: 15,
      },
      "publish-npm": {
        group: "publish-npm",
        cancelInProgress: false,
        timeoutMinutes: 10,
      },
      "promote-latest": {
        group: "publish-promote-latest",
        cancelInProgress: true,
        timeoutMinutes: 55,
      },
      "github-release": {
        group: "publish-github-release",
        cancelInProgress: false,
        timeoutMinutes: 10,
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
    assert.equal(seenGroups.size, 4, "all four jobs must use distinct concurrency groups");
  });

  it("preserves least-privilege permissions, provenance attestation, dry_run, and repair_tag", () => {
    const prepare = extractJobBlock(PUBLISH_YML, "prepare-and-build");
    const publishNpm = extractJobBlock(PUBLISH_YML, "publish-npm");
    const promoteLatest = extractJobBlock(PUBLISH_YML, "promote-latest");
    const githubRelease = extractJobBlock(PUBLISH_YML, "github-release");

    assert.match(prepare, /actions\/attest-build-provenance@v2/);
    assert.match(prepare, /id-token: write/);
    assert.match(prepare, /attestations: write/);
    assert.match(prepare, /INPUT_REPAIR_TAG/);

    assert.match(publishNpm, /inputs\.dry_run != true/);
    assert.match(publishNpm, /needs\.prepare-and-build\.outputs\.mode == 'normal'/);
    assert.match(publishNpm, /npm publish "\$TARBALL" --provenance --access public --tag latest/);

    assert.match(promoteLatest, /needs\.publish-npm\.result == 'success'/);
    assert.match(promoteLatest, /id-token: write/);

    assert.match(githubRelease, /contents: write/);
    assert.match(githubRelease, /needs\.prepare-and-build\.outputs\.mode == 'repair'/);
    assert.match(githubRelease, /inputs\.dry_run != true/);
  });
});

describe("promote-latest monotonic version guard", () => {
  const promoteJob = extractJobBlock(PUBLISH_YML, "promote-latest");
  const promoteScript = extractStepRunScript(promoteJob, "Point latest at the published version");

  function runPromoteScript(targetVersion: string, currentLatest: string | null) {
    const workDir = mkdtempSync(path.join(tmpdir(), "bb-promote-latest-"));
    try {
      const binDir = path.join(workDir, "bin");
      const logFile = path.join(workDir, "npm-calls.log");
      execFileSync("mkdir", ["-p", binDir]);

      // Mock npm binary: records all calls, returns target version for `npm view <spec> version`,
      // and returns `currentLatest` (or exits 1 if null) for `npm view <pkg> dist-tags.latest`.
      const mockNpmPath = path.join(binDir, "npm");
      const mockNpm = `#!/usr/bin/env bash
set -euo pipefail
echo "$*" >> "${logFile}"
case "$*" in
  "--version")
    echo "11.21.0"
    ;;
  "view @id-verne/bb-browser@"*" version")
    echo "${targetVersion}"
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

      const res = spawnSync("bash", ["-c", promoteScript], {
        cwd: workDir,
        env: {
          ...process.env,
          PATH: `${binDir}:${process.env.PATH ?? ""}`,
          VERSION: targetVersion,
        },
        encoding: "utf8",
      });

      const calls = readFileSync(logFile, "utf8").trim().split(/\r?\n/);
      return { res, calls };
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
    it(`skips npm dist-tag add when latest >= target (${tc.name})`, () => {
      const { res, calls } = runPromoteScript(tc.target, tc.latest);
      assert.equal(res.status, 0, `expected exit 0, stderr: ${res.stderr}`);
      assert.equal(
        calls.some((line) => line.startsWith("dist-tag add ")),
        false,
        `expected dist-tag add to be skipped, got calls: ${JSON.stringify(calls)}`,
      );
      assert.match(res.stdout, /skipping dist-tag add/);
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
    it(`runs npm dist-tag add when latest < target (${tc.name})`, () => {
      const { res, calls } = runPromoteScript(tc.target, tc.latest);
      assert.equal(res.status, 0, `expected exit 0, stderr: ${res.stderr}`);
      assert.ok(
        calls.includes(`dist-tag add @id-verne/bb-browser@${tc.target} latest`),
        `expected dist-tag add call, got calls: ${JSON.stringify(calls)}`,
      );
    });
  }
});
