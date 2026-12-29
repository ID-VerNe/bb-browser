import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { PROTOCOL_VERSION } from "@bb-browser/shared";
import {
  doctorCommand,
  formatDoctorTable,
  runDoctor,
  type DoctorDeps,
  type DoctorReport,
} from "../commands/doctor.js";

const HOME = path.join(os.tmpdir(), "bb-doctor-291-test");
const DAEMON_TOKEN = "SECRET-TOKEN-DO-NOT-LEAK-291";

interface MockFs {
  fsImpl: NonNullable<DoctorDeps["fs"]>;
  existsSync: (p: string) => boolean;
  dirs: Set<string>;
  files: Map<string, string>;
  writable: Set<string>;
  children: Map<string, string[]>;
  mutatingCalls: string[];
}

function createMockFs(opts: {
  dirs?: string[];
  files?: Record<string, string>;
  writable?: string[];
  children?: Record<string, string[]>;
  symlinkDirs?: string[];
  throwOnWrite?: boolean;
} = {}): MockFs {
  const dirs = new Set(opts.dirs ?? []);
  const files = new Map(Object.entries(opts.files ?? {}));
  const writable = new Set(opts.writable ?? [...dirs]);
  const children = new Map(Object.entries(opts.children ?? {}));
  const symlinkDirs = new Set(opts.symlinkDirs ?? []);
  const mutatingCalls: string[] = [];
  const throwOnWrite = opts.throwOnWrite ?? true;

  const notFound = (p: string) => {
    const error = new Error(`ENOENT: no such file or directory, stat '${p}'`);
    (error as NodeJS.ErrnoException).code = "ENOENT";
    return error;
  };

  const dirStat = {
    isDirectory: () => true,
    isFile: () => false,
    isSymbolicLink: () => false,
  };
  const fileStat = {
    isDirectory: () => false,
    isFile: () => true,
    isSymbolicLink: () => false,
  };

  const fsImpl = {
    async lstat(p: string) {
      // A directory symlink/junction: lstat reports the link itself, which is
      // not a directory, while stat follows it to the target directory.
      if (symlinkDirs.has(p)) {
        return {
          isDirectory: () => false,
          isFile: () => false,
          isSymbolicLink: () => true,
        };
      }
      if (dirs.has(p)) return dirStat;
      if (files.has(p)) return fileStat;
      throw notFound(p);
    },
    async stat(p: string) {
      if (symlinkDirs.has(p) || dirs.has(p)) return dirStat;
      if (files.has(p)) return fileStat;
      throw notFound(p);
    },
    async access(p: string, mode?: number) {
      const exists = dirs.has(p) || files.has(p);
      if (!exists) throw notFound(p);
      if ((mode ?? 0) & 2 && !writable.has(p)) {
        const error = new Error(`EACCES: permission denied, access '${p}'`);
        (error as NodeJS.ErrnoException).code = "EACCES";
        throw error;
      }
    },
    async readFile(p: string) {
      if (files.has(p)) return files.get(p)!;
      throw notFound(p);
    },
    async readdir(p: string) {
      if (!dirs.has(p)) throw notFound(p);
      return children.get(p) ?? [];
    },
    writeFile: async (..._args: unknown[]) => {
      mutatingCalls.push("writeFile");
      if (throwOnWrite) throw new Error("doctor must not write files");
    },
    mkdir: async (..._args: unknown[]) => {
      mutatingCalls.push("mkdir");
      if (throwOnWrite) throw new Error("doctor must not mkdir");
    },
    unlink: async (..._args: unknown[]) => {
      mutatingCalls.push("unlink");
      if (throwOnWrite) throw new Error("doctor must not unlink");
    },
    rename: async (..._args: unknown[]) => {
      mutatingCalls.push("rename");
      if (throwOnWrite) throw new Error("doctor must not rename");
    },
    appendFile: async (..._args: unknown[]) => {
      mutatingCalls.push("appendFile");
      if (throwOnWrite) throw new Error("doctor must not appendFile");
    },
    rm: async (..._args: unknown[]) => {
      mutatingCalls.push("rm");
      if (throwOnWrite) throw new Error("doctor must not rm");
    },
    rmdir: async (..._args: unknown[]) => {
      mutatingCalls.push("rmdir");
      if (throwOnWrite) throw new Error("doctor must not rmdir");
    },
  } as unknown as NonNullable<DoctorDeps["fs"]>;

  return {
    fsImpl,
    existsSync: (p) => dirs.has(p) || files.has(p),
    dirs,
    files,
    writable,
    children,
    mutatingCalls,
  };
}

interface MakeDepsResult {
  deps: DoctorDeps;
  mock: MockFs;
}

function makeDeps(
  overrides: Omit<Partial<DoctorDeps>, "fs"> & { fs?: MockFs } = {},
): MakeDepsResult {
  const mock = overrides.fs ?? createMockFs({ dirs: [HOME], writable: [HOME] });
  const base: DoctorDeps = {
    home: HOME,
    env: {},
    platform: "win32",
    arch: "x64",
    nodeVersion: "22.23.2",
    version: "test-291",
    fs: mock.fsImpl,
    existsSync: mock.existsSync,
    resolveExecutable: (name) => (name === "git" ? `C:\\bin\\${name}.exe` : null),
    canConnect: async () => true,
    canUpgradeWebSocket: async () => true,
    tryActivePort: async () => null,
    readManagedPort: async () => null,
    readDaemonInfo: async () => null,
    isProcessAlive: () => false,
    getDaemonStatus: async () => null,
    findPortOccupant: async () => null,
    isDaemonAnswered: async () => false,
    readProcVersion: async () => null,
  };
  const deps: DoctorDeps = {
    ...base,
    ...overrides,
    fs: mock.fsImpl,
  };
  return { deps, mock };
}

function check(report: DoctorReport, id: string) {
  const found = report.checks.find((c) => c.id === id);
  assert.ok(found, `missing check ${id}`);
  return found!;
}

afterEach(() => {
  process.exitCode = 0;
});

describe("doctor runDoctor", () => {
  it("reports all-ok healthy host and counts summaries", async () => {
    const cachedChrome = path.join(HOME, "browser", "chrome-win64", "chrome.exe");
    const mock = createMockFs({
      dirs: [HOME, path.join(HOME, "bb-sites"), path.join(HOME, "sites")],
      files: {
        [cachedChrome]: "binary",
        [path.join(HOME, "bb-sites", ".git")]: "",
      },
      children: { [path.join(HOME, "sites")]: ["adapter-a"] },
    });
    const { deps } = makeDeps({
      fs: mock,
      readDaemonInfo: async () => ({
        pid: 1234,
        host: "127.0.0.1",
        port: 19824,
        token: DAEMON_TOKEN,
      }),
      isProcessAlive: () => true,
      getDaemonStatus: async () => ({
        version: "test-291",
        protocolVersion: PROTOCOL_VERSION,
        cdpConnected: true,
      }),
    });

    const report = await runDoctor(deps);

    assert.equal(report.ok, true);
    assert.equal(report.platform, "win32 x64");
    assert.equal(report.version, "test-291");
    assert.equal(report.checks.length, 9);
    assert.equal(report.summary.fail, 0);
    assert.equal(report.summary.ok, report.summary.ok); // sanity
    assert.ok(report.summary.ok >= 6);

    assert.equal(check(report, "env.node").status, "ok");
    assert.equal(check(report, "env.home").status, "ok");
    assert.equal(check(report, "browser.binary").status, "ok");
    assert.equal(check(report, "cdp.reachability").status, "ok");
    assert.equal(check(report, "daemon.state").status, "ok");
    assert.equal(check(report, "sites.git").status, "ok");
    assert.equal(check(report, "sites.community").status, "ok");
    assert.equal(check(report, "sites.local").status, "ok");

    const serialized = JSON.stringify(report);
    assert.ok(!serialized.includes(DAEMON_TOKEN), "must not leak daemon token");
  });

  it("fails on old Node and sets ok=false", async () => {
    const { deps } = makeDeps({ nodeVersion: "16.20.0" });
    const report = await runDoctor(deps);
    assert.equal(check(report, "env.node").status, "fail");
    assert.equal(report.ok, false);
    assert.equal(report.summary.fail, 1);
  });

  it("fails when home is not writable", async () => {
    const mock = createMockFs({ dirs: [HOME], writable: [] });
    const { deps } = makeDeps({ fs: mock });
    const report = await runDoctor(deps);
    assert.equal(check(report, "env.home").status, "fail");
  });

  it("follows a directory symlink/junction when checking home type", async () => {
    // lstat sees a symlink (not a directory); stat follows it to the real dir.
    const mock = createMockFs({
      dirs: [HOME],
      writable: [HOME],
      symlinkDirs: [HOME],
    });
    const { deps } = makeDeps({ fs: mock });
    const report = await runDoctor(deps);
    assert.equal(check(report, "env.home").status, "ok");
  });

  it("warns when home is missing but a writable ancestor exists", async () => {
    const ancestor = os.tmpdir();
    const missingHome = path.join(ancestor, "bb-doctor-291-does-not-exist");
    const mock = createMockFs({ dirs: [ancestor], writable: [ancestor] });
    const { deps } = makeDeps({ fs: mock, home: missingHome });
    const report = await runDoctor(deps);
    const home = check(report, "env.home");
    assert.equal(home.status, "warn");
    assert.match(home.message, /尚不存在/);
  });

  it("warns on missing browser when auto-download is supported", async () => {
    const mock = createMockFs({ dirs: [HOME], writable: [HOME] });
    const { deps } = makeDeps({ fs: mock });
    const report = await runDoctor(deps);
    assert.equal(check(report, "browser.binary").status, "warn");
    assert.match(check(report, "browser.binary").hint ?? "", /下载/);
  });

  it("fails on unsupported platform without a browser (win32/arm64)", async () => {
    const mock = createMockFs({ dirs: [HOME], writable: [HOME] });
    const { deps } = makeDeps({ fs: mock, platform: "win32", arch: "arm64" });
    const report = await runDoctor(deps);
    assert.equal(check(report, "browser.binary").status, "fail");
  });

  it("fails on an explicit unreachable CDP target and gives WSL guidance", async () => {
    const { deps } = makeDeps({
      cdpHost: "192.168.1.10",
      cdpPort: 9222,
      canConnect: async () => false,
      canUpgradeWebSocket: async () => false,
      readProcVersion: async () => "Linux version 5.10 (microsoft)",
      env: { WSL_DISTRO_NAME: "Ubuntu" },
    });
    const report = await runDoctor(deps);
    const cdp = check(report, "cdp.reachability");
    assert.equal(cdp.status, "fail");
    assert.match(cdp.hint ?? "", /remote-debugging-address=0\.0\.0\.0/);
    assert.match(cdp.hint ?? "", /netsh interface portproxy/);
  });

  it("sanitizes BB_BROWSER_CDP_URL credentials and query", async () => {
    const secret = "supersecretpassword123";
    const { deps } = makeDeps({
      env: {
        BB_BROWSER_CDP_URL: `ws://user:${secret}@10.0.0.5:9222/devtools/browser/abc?token=${secret}`,
      },
      canConnect: async () => false,
      canUpgradeWebSocket: async () => false,
    });
    const report = await runDoctor(deps);
    const text = JSON.stringify(report);
    assert.ok(!text.includes(secret), "credentials/query must be stripped");
    assert.ok(text.includes("10.0.0.5:9222"));
  });

  it("reports info when no explicit CDP target is alive", async () => {
    const { deps } = makeDeps({
      canConnect: async () => false,
      tryActivePort: async () => null,
      readManagedPort: async () => null,
    });
    const report = await runDoctor(deps);
    assert.equal(check(report, "cdp.reachability").status, "info");
  });

  it("reports stale daemon pid as warn", async () => {
    const { deps } = makeDeps({
      readDaemonInfo: async () => ({
        pid: 4242,
        host: "127.0.0.1",
        port: 19824,
        token: DAEMON_TOKEN,
      }),
      isProcessAlive: () => false,
      findPortOccupant: async () => null,
    });
    const report = await runDoctor(deps);
    const daemon = check(report, "daemon.state");
    assert.equal(daemon.status, "warn");
    assert.match(daemon.message, /已退出/);
    assert.ok(!JSON.stringify(report).includes(DAEMON_TOKEN));
  });

  it("reports an orphan listener as warn with kill hint", async () => {
    const { deps } = makeDeps({
      readDaemonInfo: async () => null,
      findPortOccupant: async () => ({
        pid: 777,
        command: "node",
        killHint: "Windows: taskkill /PID 777 /F",
      }),
      isDaemonAnswered: async () => false,
    });
    const report = await runDoctor(deps);
    const daemon = check(report, "daemon.state");
    assert.equal(daemon.status, "warn");
    assert.match(daemon.hint ?? "", /taskkill/);
  });

  it("warns on daemon version/protocol mismatch and disconnected CDP", async () => {
    const { deps } = makeDeps({
      readDaemonInfo: async () => ({
        pid: 1,
        host: "127.0.0.1",
        port: 19824,
        token: DAEMON_TOKEN,
      }),
      isProcessAlive: () => true,
      getDaemonStatus: async () => ({
        version: "0.0.0-old",
        protocolVersion: 1,
        cdpConnected: false,
        cdpReconnecting: false,
      }),
    });
    const report = await runDoctor(deps);
    const daemon = check(report, "daemon.state");
    assert.equal(daemon.status, "warn");
    assert.match(daemon.message, /版本不一致/);
    assert.match(daemon.message, /协议版本不一致/);
    assert.match(daemon.message, /CDP 未连接/);
  });

  it("reports idle daemon (no record) as info", async () => {
    const { deps } = makeDeps({
      readDaemonInfo: async () => null,
      findPortOccupant: async () => null,
    });
    const report = await runDoctor(deps);
    assert.equal(check(report, "daemon.state").status, "info");
  });

  it("warns when git is missing", async () => {
    const { deps } = makeDeps({ resolveExecutable: () => null });
    const report = await runDoctor(deps);
    assert.equal(check(report, "sites.git").status, "warn");
  });

  it("classifies community/local site directories", async () => {
    const cloned = createMockFs({
      dirs: [HOME, path.join(HOME, "bb-sites")],
      files: { [path.join(HOME, "bb-sites", ".git")]: "" },
    });
    const { deps: clonedDeps } = makeDeps({ fs: cloned });
    const clonedReport = await runDoctor(clonedDeps);
    assert.equal(check(clonedReport, "sites.community").status, "ok");

    const nonGit = createMockFs({ dirs: [HOME, path.join(HOME, "bb-sites")] });
    const { deps: nonGitDeps } = makeDeps({ fs: nonGit });
    const nonGitReport = await runDoctor(nonGitDeps);
    assert.equal(check(nonGitReport, "sites.community").status, "warn");

    const local = createMockFs({
      dirs: [HOME, path.join(HOME, "sites")],
      children: { [path.join(HOME, "sites")]: ["a", "b"] },
    });
    const { deps: localDeps } = makeDeps({ fs: local });
    const localReport = await runDoctor(localDeps);
    assert.equal(check(localReport, "sites.local").status, "ok");
    assert.match(check(localReport, "sites.local").message, /2 个/);

    const absent = createMockFs({ dirs: [HOME] });
    const { deps: absentDeps } = makeDeps({ fs: absent });
    const absentReport = await runDoctor(absentDeps);
    assert.equal(check(absentReport, "sites.community").status, "info");
    assert.equal(check(absentReport, "sites.local").status, "info");
  });

  it("never mutates the filesystem during a full run", async () => {
    const mock = createMockFs({
      dirs: [HOME],
      files: { [path.join(HOME, "daemon.json")]: "{}" },
    });
    const { deps } = makeDeps({ fs: mock });
    await runDoctor(deps);
    assert.deepEqual(mock.mutatingCalls, []);
  });
});

describe("doctor output and exit code", () => {
  it("renders a compact table with status tags and summary", async () => {
    const { deps } = makeDeps({ nodeVersion: "16.0.0" });
    const report = await runDoctor(deps);
    const text = formatDoctorTable(report);
    assert.match(text, /bb-browser doctor/);
    assert.match(text, /\[FAIL\]/);
    assert.match(text, /env\.node/);
    assert.match(text, /汇总：/);
  });

  it("emits a single-line {result} JSON envelope and sets exit code 1 on fail", async () => {
    const { deps } = makeDeps({ nodeVersion: "16.0.0" });
    const chunks: string[] = [];
    const report = await doctorCommand({
      ...deps,
      json: true,
      write: (c) => chunks.push(c),
    });

    assert.equal(process.exitCode, 1);
    assert.equal(report.ok, false);
    assert.equal(chunks.length, 1);
    const parsed = JSON.parse(chunks[0]);
    assert.ok(parsed.result, "must wrap report in {result}");
    assert.equal(parsed.result.ok, false);
    assert.equal(parsed.result.checks.length, 9);
    assert.equal(parsed.result.summary.fail >= 1, true);
  });

  it("does not set exit code 1 when there are only warnings", async () => {
    const mock = createMockFs({ dirs: [HOME], writable: [HOME] });
    const { deps } = makeDeps({ fs: mock, resolveExecutable: () => null });
    const chunks: string[] = [];
    const report = await doctorCommand({
      ...deps,
      json: true,
      write: (c) => chunks.push(c),
    });
    assert.equal(report.ok, true);
    assert.equal(process.exitCode, 0);
    const parsed = JSON.parse(chunks[0]);
    assert.equal(parsed.result.ok, true);
  });
});
